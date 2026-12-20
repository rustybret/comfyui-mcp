import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { ConnectionError, ValidationError } from "../../utils/errors.js";

const DEFAULT_SCHEME = "http";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
} as const;

export interface DistributedWorker {
  readonly id?: string;
  readonly name?: string;
  readonly host?: string;
  readonly port?: number;
  readonly enabled?: boolean;
  readonly type?: string;
}

export interface StudioUploadRequest {
  readonly masterUrl: string;
  readonly filePath: string;
  readonly filename?: string;
  readonly subfolder?: string;
  readonly overwrite: boolean;
  readonly fanoutWorkers: boolean;
  readonly includeMacPeer: boolean;
  readonly enabledWorkerIds?: readonly string[];
  readonly timeoutMs: number;
}

export interface WorkerUploadOutcome {
  readonly worker_id: string;
  readonly uploaded: boolean;
  readonly stored_name?: string;
  readonly error?: string;
}

export interface StudioUploadResult {
  readonly stored_name: string;
  readonly master_uploaded: boolean;
  readonly worker_results: readonly WorkerUploadOutcome[];
}

export async function fetchJson<T>(url: string, timeoutMs: number, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverWorkers(
  masterUrl: string,
  timeoutMs: number,
): Promise<readonly DistributedWorker[]> {
  try {
    const cfg = await fetchJson<{ workers?: DistributedWorker[] }>(
      `${masterUrl}/distributed/config`,
      timeoutMs,
    );
    return (cfg.workers ?? []).filter((w) => w.enabled !== false && w.type !== "cloud" && w.host);
  } catch (err) {
    if (err instanceof Error) return [];
    throw err;
  }
}

function workerBaseUrl(worker: DistributedWorker): string {
  const port = worker.port ?? 8189;
  const scheme = port === 443 ? "https" : DEFAULT_SCHEME;
  return `${scheme}://${worker.host}:${port}`;
}

async function postUploadImage(
  baseUrl: string,
  fileBytes: Buffer,
  opts: { readonly targetName: string; readonly mimeType: string; readonly subfolder: string; readonly overwrite: boolean; readonly timeoutMs: number },
): Promise<string> {
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(fileBytes)], { type: opts.mimeType }), opts.targetName);
  form.append("type", "input");
  form.append("overwrite", opts.overwrite ? "true" : "false");
  if (opts.subfolder) {
    form.append("subfolder", opts.subfolder);
  }
  const parsed = await fetchJson<{ name?: string; subfolder?: string }>(
    `${baseUrl}/upload/image`,
    opts.timeoutMs,
    { method: "POST", body: form },
  );
  const name = parsed.name || opts.targetName;
  const subfolder = parsed.subfolder || opts.subfolder;
  return subfolder ? `${subfolder}/${name}` : name;
}

export async function uploadStudioImage(req: StudioUploadRequest): Promise<StudioUploadResult> {
  if (!req.filePath || !existsSync(req.filePath) || !statSync(req.filePath).isFile()) {
    throw new ValidationError(`Local image file not found: ${req.filePath}`);
  }
  const ext = extname(req.filePath).toLowerCase();
  const mimeType = MIME_BY_EXT[ext];
  if (!mimeType) {
    throw new ValidationError(
      `Unsupported image extension '${ext}'. Supported: ${Object.keys(MIME_BY_EXT).join(", ")}`,
    );
  }

  const fileBytes = readFileSync(req.filePath);
  const targetName = req.filename?.trim() || basename(req.filePath);
  const subfolder = (req.subfolder ?? "").trim().replace(/^\/+|\/+$/g, "");
  const uploadOpts = {
    targetName,
    mimeType,
    subfolder,
    overwrite: req.overwrite,
    timeoutMs: req.timeoutMs,
  };

  let storedName: string;
  try {
    storedName = await postUploadImage(req.masterUrl, fileBytes, uploadOpts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConnectionError(`Master image upload failed (${req.masterUrl}): ${msg}`);
  }

  const workerResults: WorkerUploadOutcome[] = [];
  if (req.fanoutWorkers) {
    const discovered = await discoverWorkers(req.masterUrl, req.timeoutMs);
    const explicitSet = req.enabledWorkerIds?.length ? new Set(req.enabledWorkerIds) : null;
    for (const worker of discovered) {
      const workerId = worker.id ?? worker.name ?? worker.host ?? "unknown";
      if (explicitSet && !explicitSet.has(workerId)) continue;
      if (!explicitSet && !req.includeMacPeer && workerId === "mac-peer") continue;
      try {
        const workerStored = await postUploadImage(workerBaseUrl(worker), fileBytes, uploadOpts);
        workerResults.push({ worker_id: workerId, uploaded: true, stored_name: workerStored });
      } catch (err) {
        workerResults.push({
          worker_id: workerId,
          uploaded: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    stored_name: storedName,
    master_uploaded: true,
    worker_results: workerResults,
  };
}
