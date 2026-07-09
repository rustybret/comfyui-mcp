import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConnectionError, ValidationError, errorToToolResult } from "../../utils/errors.js";

/**
 * Cloudhome ComfyUI-Distributed master WireGuard NodePort. Same delegate-only
 * orchestrator cloudhome_list_workers targets — the public SSO hostname is not
 * reachable by headless agents. Override with CLOUDHOME_COMFYUI_MASTER_URL or
 * the tool's `master_url` input.
 */
const DEFAULT_MASTER_URL = "http://10.44.0.11:30188";

export function resolveMasterUrl(override?: string): string {
  const raw = (override ?? process.env.CLOUDHOME_COMFYUI_MASTER_URL ?? DEFAULT_MASTER_URL).trim();
  return raw.replace(/\/+$/, "");
}

/** A single worker entry as reported live by the master's /distributed/config. */
interface DistributedWorker {
  id?: string;
  name?: string;
  host?: string;
  port?: number;
  enabled?: boolean;
  type?: string;
}

interface DistributedConfig {
  master?: { host?: string };
  workers?: DistributedWorker[];
  settings?: Record<string, unknown>;
}

/** Shape returned by POST /distributed/queue on the master. */
interface DistributedQueueResponse {
  prompt_id?: string;
  number?: number;
  worker_count?: number;
  auto_prepare_supported?: boolean;
  node_errors?: Record<string, unknown>;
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

/** Live reachability probe of one worker's ComfyUI /system_stats. */
async function isWorkerReachable(base: string, timeoutMs: number): Promise<boolean> {
  try {
    await fetchJson<unknown>(`${base}/system_stats`, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * ComfyUI-Distributed fans out by detecting a DistributedCollector node in the
 * prompt graph. Without it the master falls back to plain local queueing — which
 * on the delegate-only, model-less Cloudhome master produces nothing / errors.
 * This is the exact repeated failure mode we guard against.
 */
export function hasDistributedCollector(workflow: Record<string, unknown>): boolean {
  return Object.values(workflow).some((node) => {
    if (node === null || typeof node !== "object") return false;
    const classType = (node as { class_type?: unknown }).class_type;
    return classType === "DistributedCollector";
  });
}

export function registerCloudhomeDistributedGenerateTool(server: McpServer): void {
  server.tool(
    "cloudhome_distributed_generate",
    "Dispatch an API-format ComfyUI workflow across Cloudhome's ComfyUI-Distributed workers " +
      "(fan-out). ALWAYS submits through the master orchestrator's POST /distributed/queue — never " +
      "the plain /prompt route, which 400s on the delegate-only, model-less Cloudhome master. The " +
      "workflow must already be Distributed-node-aware: it must contain a DistributedCollector node " +
      "(and typically DistributedSeed + DistributedModelName wildcard-checkpoint passthroughs) so the " +
      "master detects a distributed run and dispatches to the workers that actually hold the models. " +
      "enabled_worker_ids (from cloudhome_list_workers) is the ONLY reliable worker-selection " +
      "mechanism. Offline requested workers are dropped before submission so the job still dispatches " +
      "to the reachable ones (graceful degrade); if none are reachable the tool returns a structured " +
      "error rather than hanging. Returns the master prompt_id plus how many workers received work.",
    {
      workflow: z
        .record(z.string(), z.any())
        .describe(
          "ComfyUI workflow in API format (node ID -> {class_type, inputs}), same shape as " +
            "enqueue_workflow. MUST contain a DistributedCollector node for fan-out; author it with " +
            "DistributedSeed and DistributedModelName (wildcard checkpoint passthrough) per the " +
            "Cloudhome validated-workflow pattern.",
        ),
      enabled_worker_ids: z
        .array(z.string())
        .min(1)
        .describe(
          "Explicit worker IDs to target (from cloudhome_list_workers / master /distributed/config " +
            "workers[].id, e.g. \"vega64-altos-worker-02\", \"mac-peer\"). This is the only reliable " +
            "worker-selection mechanism. Must be non-empty.",
        ),
      master_url: z
        .string()
        .optional()
        .describe(
          "Override the master orchestrator base URL " +
            "(default: CLOUDHOME_COMFYUI_MASTER_URL env, else the WG NodePort http://10.44.0.11:30188).",
        ),
      client_id: z
        .string()
        .optional()
        .describe("client_id passed to the master (extra_data.client_id). Default cloudhome-distributed-generate."),
      delegate_master: z
        .boolean()
        .optional()
        .describe(
          "Passed through to /distributed/queue. If true, attempts workers-only execution for " +
            "DistributedCollector flows. Omit to let the master apply its own delegate-only policy.",
        ),
      trace_execution_id: z
        .string()
        .optional()
        .describe("Optional trace id echoed into master orchestration logs as [exec:<id>]."),
      skip_worker_precheck: z
        .boolean()
        .optional()
        .describe(
          "Skip the local reachability filter and send all enabled_worker_ids as-is (the master " +
            "still skips offline workers itself). Default false.",
        ),
      probe_timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Per-request timeout for the config fetch, worker probes, and the queue POST in ms. Default 8000."),
    },
    async (args) => {
      try {
        const masterUrl = resolveMasterUrl(args.master_url);
        const clientId = (args.client_id ?? "cloudhome-distributed-generate").trim() || "cloudhome-distributed-generate";
        const timeoutMs = args.probe_timeout_ms ?? 8000;
        const requestedIds = args.enabled_worker_ids.map((id) => id.trim()).filter((id) => id.length > 0);

        if (requestedIds.length === 0) {
          throw new ValidationError(
            "enabled_worker_ids must contain at least one non-empty worker ID. Call cloudhome_list_workers " +
              "to discover the live worker IDs (e.g. vega64-altos-worker-02).",
          );
        }

        // Guard the exact repeated failure mode: a plain, non-distributed workflow submitted to the
        // delegate-only master. Without a DistributedCollector the master falls back to local queueing,
        // which produces nothing on the model-less master. This tool only ever uses /distributed/queue.
        if (!hasDistributedCollector(args.workflow)) {
          throw new ValidationError(
            "workflow has no DistributedCollector node, so the master would fall back to plain local " +
              "queueing (worker_count 0) — which fails on the delegate-only, model-less Cloudhome master. " +
              "Author the workflow with DistributedCollector (+ DistributedSeed / DistributedModelName) " +
              "before dispatching. See k8s/base/apps/comfyui/workflows/*.json for the pattern.",
          );
        }

        // Discover the live worker inventory from the master (also confirms master reachability).
        let cfg: DistributedConfig;
        try {
          cfg = await fetchJson<DistributedConfig>(`${masterUrl}/distributed/config`, timeoutMs);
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

        const configWorkers = Array.isArray(cfg.workers) ? cfg.workers : [];
        const workerById = new Map<string, DistributedWorker>();
        for (const w of configWorkers) {
          if (w.id) workerById.set(w.id, w);
        }

        const unknownIds = requestedIds.filter((id) => !workerById.has(id));

        // Graceful degradation: drop unreachable requested workers before submission so the job still
        // dispatches to the reachable ones. The master also skips offline workers, but pre-filtering
        // gives an honest, structured account of what was dropped and why.
        let targetIds = requestedIds;
        let offlineIds: string[] = [];
        if (!args.skip_worker_precheck) {
          const known = requestedIds.filter((id) => workerById.has(id));
          const reachability = await Promise.all(
            known.map(async (id) => {
              const w = workerById.get(id)!;
              const base = `http://${w.host ?? ""}:${w.port ?? 8189}`;
              return { id, reachable: await isWorkerReachable(base, timeoutMs) };
            }),
          );
          targetIds = reachability.filter((r) => r.reachable).map((r) => r.id);
          offlineIds = reachability.filter((r) => !r.reachable).map((r) => r.id);

          if (targetIds.length === 0) {
            throw new ConnectionError(
              `None of the requested workers are reachable over the WireGuard mesh right now ` +
                `(offline: ${offlineIds.join(", ") || "none"}; unknown to master: ${unknownIds.join(", ") || "none"}). ` +
                `Call cloudhome_list_workers to see live status, or pass skip_worker_precheck to submit anyway.`,
            );
          }
        }

        // Submit ALWAYS through /distributed/queue (never /prompt).
        const payload: Record<string, unknown> = {
          prompt: args.workflow,
          client_id: clientId,
          enabled_worker_ids: targetIds,
        };
        if (args.delegate_master !== undefined) payload.delegate_master = args.delegate_master;
        if (args.trace_execution_id) payload.trace_execution_id = args.trace_execution_id;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let res: Response;
        try {
          res = await fetch(`${masterUrl}/distributed/queue`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
        } catch (err) {
          const cause = err instanceof Error ? err.message : String(err);
          return errorToToolResult(
            new ConnectionError(
              `Failed to POST ${masterUrl}/distributed/queue: ${cause}. Verify the master NodePort is reachable.`,
            ),
          );
        } finally {
          clearTimeout(timer);
        }

        const bodyText = await res.text();
        if (!res.ok) {
          return errorToToolResult(
            new ValidationError(
              `Master rejected /distributed/queue with HTTP ${res.status} ${res.statusText}: ${bodyText.slice(0, 500)}`,
            ),
          );
        }

        let parsed: DistributedQueueResponse;
        try {
          parsed = JSON.parse(bodyText) as DistributedQueueResponse;
        } catch {
          return errorToToolResult(
            new ValidationError(`Master returned non-JSON from /distributed/queue: ${bodyText.slice(0, 500)}`),
          );
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  status: "dispatched",
                  master_url: masterUrl,
                  submitted_via: "/distributed/queue",
                  prompt_id: parsed.prompt_id ?? null,
                  prompt_ids: parsed.prompt_id ? [parsed.prompt_id] : [],
                  worker_count: parsed.worker_count ?? null,
                  auto_prepare_supported: parsed.auto_prepare_supported ?? null,
                  node_errors: parsed.node_errors ?? {},
                  requested_worker_ids: requestedIds,
                  dispatched_worker_ids: targetIds,
                  dropped_offline_worker_ids: offlineIds,
                  unknown_worker_ids: unknownIds,
                  master_delegate_only: cfg.settings?.master_delegate_only ?? null,
                  dispatched_at: new Date().toISOString(),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return errorToToolResult(err);
      }
    },
  );
}
