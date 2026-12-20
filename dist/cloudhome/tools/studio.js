import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { z } from "zod";
import { ConnectionError, ValidationError, errorToToolResult } from "../../utils/errors.js";
const DEFAULT_SCHEME = "http";
const DEFAULT_MASTER_HOST = "10.44.0.11:30188";
const DEFAULT_TOOLKIT_DIR = "/Volumes/Topper2TB/Git/comfyui-toolkit";
const LOADER_SPECS = {
    checkpoints: ["CheckpointLoaderSimple", "ckpt_name"],
    loras: ["LoraLoader", "lora_name"],
    vae: ["VAELoader", "vae_name"],
};
const FIELD_TO_MODEL_TYPE = {
    ckpt_name: "checkpoints",
    lora_1_name: "loras",
    lora_name: "loras",
    vae_name: "vae",
};
function resolveMasterUrl(override) {
    const fallback = `${DEFAULT_SCHEME}://${DEFAULT_MASTER_HOST}`;
    return (override ?? process.env.CLOUDHOME_COMFYUI_MASTER_URL ?? fallback)
        .trim()
        .replace(/\/+$/, "");
}
function resolveToolkitDir(override) {
    return resolve(override ?? process.env.UCS_TOOLKIT_DIR ?? DEFAULT_TOOLKIT_DIR);
}
async function fetchJson(url, timeoutMs, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
        }
        return (await res.json());
    }
    finally {
        clearTimeout(timer);
    }
}
function loadAppsManifest(toolkitDir) {
    const manifestPath = join(toolkitDir, "apps", "uc_art_apps_manifest.json");
    if (!existsSync(manifestPath))
        return [];
    const parsed = JSON.parse(readFileSync(manifestPath, "utf-8"));
    return Array.isArray(parsed.apps) ? parsed.apps : [];
}
async function discoverWorkers(masterUrl, timeoutMs) {
    try {
        const cfg = await fetchJson(`${masterUrl}/distributed/config`, timeoutMs);
        return (cfg.workers ?? []).filter((w) => w.enabled !== false && w.type !== "cloud" && w.host);
    }
    catch {
        return [];
    }
}
async function discoverWorkerModels(workers, timeoutMs) {
    const merged = {
        checkpoints: new Set(),
        loras: new Set(),
        vae: new Set(),
    };
    for (const w of workers) {
        const base = `${DEFAULT_SCHEME}://${w.host}:${w.port ?? 8189}`;
        for (const [modelType, [loader, key]] of Object.entries(LOADER_SPECS)) {
            try {
                const info = await fetchJson(`${base}/object_info/${loader}`, timeoutMs);
                const entry = info[loader]?.input?.required?.[key];
                if (Array.isArray(entry) && Array.isArray(entry[0])) {
                    for (const item of entry[0]) {
                        if (typeof item === "string" && item)
                            merged[modelType].add(item);
                    }
                }
            }
            catch {
                // Ignore offline/partial worker loader queries.
            }
        }
    }
    return {
        checkpoints: [...merged.checkpoints].sort(),
        loras: [...merged.loras].sort(),
        vae: [...merged.vae].sort(),
    };
}
function applyInputOverrides(graph, app, inputs) {
    const patched = [];
    for (const [key, value] of Object.entries(inputs)) {
        if (key.includes(".")) {
            const [nodeId, field] = key.split(".", 2);
            if (graph[nodeId]?.inputs && field) {
                graph[nodeId].inputs[field] = value;
                patched.push(`${nodeId}.${field}`);
            }
            continue;
        }
        const spec = app?.exposed_inputs.find((i) => i.field === key || i.label === key);
        if (spec && graph[spec.node_id]?.inputs) {
            graph[spec.node_id].inputs[spec.field] = value;
            patched.push(`${spec.node_id}.${spec.field}`);
        }
    }
    return patched;
}
/**
 * Registers a single schema-stable, action/verb-based MCP tool (`cloudhome_studio`)
 * that dynamically adapts to new UC Art workflows, App Mode definitions, and live
 * worker model catalogs without ever requiring MCP tool-list re-registration.
 */
export function registerCloudhomeStudioTool(server) {
    server.tool("cloudhome_studio", "Action/verb-based control plane for UC Art / Ultra Creative Studio ComfyUI workflows, " +
        "App Mode entries, and live distributed worker models. Adapts dynamically to changing " +
        "workflows and models without changing the MCP tool schema.", {
        action: z
            .enum(["discover", "inspect", "run", "status"])
            .describe("Verb to perform: discover catalog, inspect app/workflow, run job, or check status."),
        target: z
            .string()
            .optional()
            .describe("App ID (from discover) or workflow relative path for inspect/run."),
        inputs: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional()
            .describe("Generic input overrides by exposed field name or '<node_id>.<field>' for run."),
        prompt_id: z.string().optional().describe("ComfyUI prompt_id for status."),
        enabled_worker_ids: z
            .array(z.string())
            .optional()
            .describe("Optional explicit worker IDs; auto-discovers reachable workers when omitted."),
        master_url: z.string().optional().describe("Override ComfyUI-Distributed master URL."),
        toolkit_dir: z.string().optional().describe("Override local UCS toolkit directory."),
        timeout_ms: z.number().int().min(500).max(30000).optional().default(5000),
    }, async (args) => {
        try {
            const masterUrl = resolveMasterUrl(args.master_url);
            const toolkitDir = resolveToolkitDir(args.toolkit_dir);
            const timeoutMs = args.timeout_ms ?? 5000;
            if (args.action === "discover") {
                const apps = loadAppsManifest(toolkitDir);
                const workers = await discoverWorkers(masterUrl, timeoutMs);
                const models = await discoverWorkerModels(workers, timeoutMs);
                let syncedWorkflows = [];
                try {
                    const raw = await fetchJson(`${masterUrl}/userdata?dir=workflows`, timeoutMs);
                    if (Array.isArray(raw))
                        syncedWorkflows = raw.map(String);
                }
                catch {
                    syncedWorkflows = [];
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                master_url: masterUrl,
                                apps: apps.map(({ id, title, category, description, workflow }) => ({
                                    id,
                                    title,
                                    category,
                                    description,
                                    workflow,
                                })),
                                synced_workflows: syncedWorkflows,
                                workers: workers.map((w) => w.id ?? w.name ?? w.host),
                                models,
                            }, null, 2),
                        },
                    ],
                };
            }
            if (args.action === "inspect") {
                if (!args.target)
                    throw new ValidationError("target is required for action='inspect'");
                const apps = loadAppsManifest(toolkitDir);
                const app = apps.find((a) => a.id === args.target || a.workflow === args.target);
                if (!app)
                    throw new ValidationError(`Unknown UC Art app or workflow target: ${args.target}`);
                const workers = await discoverWorkers(masterUrl, timeoutMs);
                const models = await discoverWorkerModels(workers, timeoutMs);
                const enriched = app.exposed_inputs.map((inp) => {
                    const modelType = FIELD_TO_MODEL_TYPE[inp.field];
                    return modelType ? { ...inp, live_choices: models[modelType] ?? [] } : inp;
                });
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({ ...app, exposed_inputs: enriched }, null, 2),
                        },
                    ],
                };
            }
            if (args.action === "run") {
                if (!args.target)
                    throw new ValidationError("target is required for action='run'");
                const apps = loadAppsManifest(toolkitDir);
                const app = apps.find((a) => a.id === args.target || a.workflow === args.target);
                const workflowRel = app ? app.workflow : args.target;
                const workflowPath = resolve(toolkitDir, workflowRel);
                if (!workflowPath.startsWith(`${toolkitDir}/`) || !existsSync(workflowPath)) {
                    throw new ValidationError(`Workflow file not found inside toolkit directory: ${workflowRel}`);
                }
                const graph = JSON.parse(readFileSync(workflowPath, "utf-8"));
                const patched = applyInputOverrides(graph, app, args.inputs ?? {});
                let workerIds = args.enabled_worker_ids ?? [];
                if (workerIds.length === 0) {
                    const workers = await discoverWorkers(masterUrl, timeoutMs);
                    const reachable = [];
                    for (const w of workers) {
                        try {
                            await fetchJson(`${DEFAULT_SCHEME}://${w.host}:${w.port ?? 8189}/system_stats`, timeoutMs);
                            if (w.id)
                                reachable.push(w.id);
                        }
                        catch {
                            // Skip offline workers.
                        }
                    }
                    workerIds = reachable;
                }
                if (workerIds.length === 0) {
                    throw new ConnectionError(`No reachable distributed workers discovered on ${masterUrl}`);
                }
                const resp = await fetchJson(`${masterUrl}/distributed/queue`, timeoutMs, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        prompt: graph,
                        client_id: "comfyui-mcp-studio",
                        enabled_worker_ids: workerIds,
                    }),
                });
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                target: args.target,
                                prompt_id: resp.prompt_id ?? null,
                                dispatched_workers: workerIds,
                                patched_inputs: patched,
                            }, null, 2),
                        },
                    ],
                };
            }
            // action === "status"
            if (!args.prompt_id)
                throw new ValidationError("prompt_id is required for action='status'");
            const history = await fetchJson(`${masterUrl}/history/${encodeURIComponent(args.prompt_id)}`, timeoutMs);
            const entry = history[args.prompt_id];
            if (entry) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                prompt_id: args.prompt_id,
                                state: entry.status?.completed ? "completed" : "running",
                                outputs: entry.outputs ?? {},
                            }, null, 2),
                        },
                    ],
                };
            }
            const queue = await fetchJson(`${masterUrl}/queue`, timeoutMs);
            const inRunning = (queue.queue_running ?? []).some((q) => q[1] === args.prompt_id);
            const inPending = (queue.queue_pending ?? []).some((q) => q[1] === args.prompt_id);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            prompt_id: args.prompt_id,
                            state: inRunning ? "running" : inPending ? "queued" : "not_found",
                            outputs: {},
                        }, null, 2),
                    },
                ],
            };
        }
        catch (err) {
            return errorToToolResult(err);
        }
    });
}
//# sourceMappingURL=studio.js.map