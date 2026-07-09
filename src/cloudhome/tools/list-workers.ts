import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConnectionError, errorToToolResult } from "../../utils/errors.js";

/**
 * Cloudhome ComfyUI-Distributed master WireGuard NodePort. This is the
 * machine-reachable path to the delegate-only master orchestrator (the public
 * nimbus-comfyui.work.rustybret.com hostname is Authentik SSO-gated and cannot
 * be reached by headless agents). Override with CLOUDHOME_COMFYUI_MASTER_URL or
 * the tool's `master_url` input.
 */
const DEFAULT_MASTER_URL = "http://10.44.0.11:30188";

function resolveMasterUrl(override?: string): string {
  const raw = (override ?? process.env.CLOUDHOME_COMFYUI_MASTER_URL ?? DEFAULT_MASTER_URL).trim();
  return raw.replace(/\/+$/, "");
}

/** A single worker entry as reported live by the master's /distributed/config. */
interface DistributedWorker {
  id?: string;
  name?: string;
  host?: string;
  port?: number;
  cuda_device?: number;
  enabled?: boolean;
  type?: string;
}

interface DistributedConfig {
  master?: { host?: string };
  workers?: DistributedWorker[];
  settings?: Record<string, unknown>;
}

/** GET JSON with a hard timeout; throws on non-2xx or network failure. */
async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Count of entries a ComfyUI `/models/<type>` route returns; -1 on failure. */
async function modelCount(base: string, type: string, timeoutMs: number): Promise<number> {
  try {
    const list = await fetchJson<unknown[]>(`${base}/models/${type}`, timeoutMs);
    return Array.isArray(list) ? list.length : -1;
  } catch {
    return -1;
  }
}

interface WorkerStatus {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  reachable: boolean;
  gpu: string | null;
  comfyui_version: string | null;
  models: { checkpoints: number; loras: number; vae: number } | null;
  error: string | null;
}

/**
 * Probe one worker live: /system_stats for reachability + GPU/version, then a
 * best-effort model-count pass. Never throws — an unreachable worker yields
 * `reachable: false` with the failure reason recorded.
 */
async function probeWorker(
  worker: DistributedWorker,
  includeModels: boolean,
  probeTimeoutMs: number,
): Promise<WorkerStatus> {
  const host = worker.host ?? "";
  const port = worker.port ?? 8189;
  const url = `http://${host}:${port}`;
  const id = worker.id ?? `${host}:${port}`;
  const status: WorkerStatus = {
    id,
    name: worker.name ?? id,
    url,
    enabled: worker.enabled !== false,
    reachable: false,
    gpu: null,
    comfyui_version: null,
    models: null,
    error: null,
  };

  try {
    const stats = await fetchJson<{
      system?: { comfyui_version?: string };
      devices?: Array<{ name?: string }>;
    }>(`${url}/system_stats`, probeTimeoutMs);
    status.reachable = true;
    status.comfyui_version = stats.system?.comfyui_version ?? null;
    status.gpu = stats.devices?.[0]?.name ?? null;
  } catch (err) {
    status.error = err instanceof Error ? err.message : String(err);
    return status;
  }

  if (includeModels) {
    const [checkpoints, loras, vae] = await Promise.all([
      modelCount(url, "checkpoints", probeTimeoutMs),
      modelCount(url, "loras", probeTimeoutMs),
      modelCount(url, "vae", probeTimeoutMs),
    ]);
    status.models = { checkpoints, loras, vae };
  }

  return status;
}

export function registerCloudhomeListWorkersTool(server: McpServer): void {
  server.tool(
    "cloudhome_list_workers",
    "List the live status of every ComfyUI-Distributed worker in the Cloudhome cluster. " +
      "Discovers the worker inventory at CALL TIME from the master orchestrator's /distributed/config " +
      "(never a frozen/hardcoded list), then probes each worker directly over the WireGuard mesh: " +
      "reports id, url, enabled flag, reachable (live GET /system_stats with a short timeout), the GPU " +
      "name and ComfyUI version it reports, and best-effort model counts (checkpoints/loras/vae). " +
      "If the master itself is unreachable the tool returns a structured error naming the WireGuard/DNS " +
      "cause rather than throwing. Use this before cloudhome_distributed_generate to pick enabled_worker_ids.",
    {
      master_url: z
        .string()
        .optional()
        .describe(
          "Override the master orchestrator base URL " +
            "(default: CLOUDHOME_COMFYUI_MASTER_URL env, else the WG NodePort http://10.44.0.11:30188).",
        ),
      include_models: z
        .boolean()
        .optional()
        .describe("Include per-worker model counts (checkpoints/loras/vae). Default true."),
      probe_timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Per-request timeout for master + worker probes in ms. Default 5000."),
    },
    async (args) => {
      const masterUrl = resolveMasterUrl(args.master_url);
      const includeModels = args.include_models !== false;
      const probeTimeoutMs = args.probe_timeout_ms ?? 5000;

      let cfg: DistributedConfig;
      try {
        cfg = await fetchJson<DistributedConfig>(`${masterUrl}/distributed/config`, probeTimeoutMs);
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        return errorToToolResult(
          new ConnectionError(
            `Cloudhome ComfyUI-Distributed master unreachable at ${masterUrl}/distributed/config. ` +
              `Verify the WireGuard mesh is up and the master NodePort is routable ` +
              `(delegate-only master, WG-only DNS — the public SSO hostname is not usable here). ` +
              `Underlying cause: ${cause}`,
          ),
        );
      }

      const workers = Array.isArray(cfg.workers) ? cfg.workers : [];
      const statuses = await Promise.all(
        workers.map((w) => probeWorker(w, includeModels, probeTimeoutMs)),
      );

      const reachableCount = statuses.filter((s) => s.reachable).length;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                master_url: masterUrl,
                master_delegate_only: cfg.settings?.master_delegate_only ?? null,
                discovered_at: new Date().toISOString(),
                worker_count: statuses.length,
                reachable_count: reachableCount,
                workers: statuses,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
