import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConnectionError, ValidationError } from "../../utils/errors.js";
import { discoverWorkers, fetchJson } from "./studio-upload.js";
const DEFAULT_SCHEME = "http";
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
function loadAppsManifest(toolkitDir) {
    const manifestPath = join(toolkitDir, "apps", "uc_art_apps_manifest.json");
    if (!existsSync(manifestPath))
        return [];
    const parsed = JSON.parse(readFileSync(manifestPath, "utf-8"));
    return Array.isArray(parsed.apps) ? parsed.apps : [];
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
            catch (err) {
                if (!(err instanceof Error))
                    throw err;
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
            const nodeInputs = graph[nodeId]?.inputs;
            if (nodeInputs && field) {
                nodeInputs[field] = value;
                patched.push(`${nodeId}.${field}`);
            }
            continue;
        }
        const spec = app?.exposed_inputs.find((i) => i.field === key || i.label === key);
        const nodeInputs = spec ? graph[spec.node_id]?.inputs : undefined;
        if (spec && nodeInputs) {
            nodeInputs[spec.field] = value;
            patched.push(`${spec.node_id}.${spec.field}`);
        }
    }
    return patched;
}
export async function discoverStudioCatalog(opts) {
    const apps = loadAppsManifest(opts.toolkitDir);
    const workers = await discoverWorkers(opts.masterUrl, opts.timeoutMs);
    const models = await discoverWorkerModels(workers, opts.timeoutMs);
    let syncedWorkflows = [];
    try {
        const raw = await fetchJson(`${opts.masterUrl}/userdata?dir=workflows&recurse=true`, opts.timeoutMs);
        if (Array.isArray(raw))
            syncedWorkflows = raw.map(String);
    }
    catch (err) {
        if (!(err instanceof Error))
            throw err;
        syncedWorkflows = [];
    }
    return {
        master_url: opts.masterUrl,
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
    };
}
export async function inspectStudioTarget(opts) {
    const apps = loadAppsManifest(opts.toolkitDir);
    const app = apps.find((a) => a.id === opts.target || a.workflow === opts.target);
    if (!app)
        throw new ValidationError(`Unknown UC Art app or workflow target: ${opts.target}`);
    const workers = await discoverWorkers(opts.masterUrl, opts.timeoutMs);
    const models = await discoverWorkerModels(workers, opts.timeoutMs);
    const enriched = app.exposed_inputs.map((inp) => {
        const modelType = FIELD_TO_MODEL_TYPE[inp.field];
        return modelType ? { ...inp, live_choices: models[modelType] ?? [] } : inp;
    });
    return { ...app, exposed_inputs: enriched };
}
export async function runStudioTarget(opts) {
    const apps = loadAppsManifest(opts.toolkitDir);
    const app = apps.find((a) => a.id === opts.target || a.workflow === opts.target);
    const workflowRel = app ? app.workflow : opts.target;
    const workflowPath = resolve(opts.toolkitDir, workflowRel);
    if (!workflowPath.startsWith(`${opts.toolkitDir}/`) || !existsSync(workflowPath)) {
        throw new ValidationError(`Workflow file not found inside toolkit directory: ${workflowRel}`);
    }
    const graph = JSON.parse(readFileSync(workflowPath, "utf-8"));
    const patched = applyInputOverrides(graph, app, opts.inputs);
    let workerIds = [...(opts.enabledWorkerIds ?? [])];
    if (workerIds.length === 0) {
        const workers = await discoverWorkers(opts.masterUrl, opts.timeoutMs);
        const reachable = [];
        for (const w of workers) {
            try {
                await fetchJson(`${DEFAULT_SCHEME}://${w.host}:${w.port ?? 8189}/system_stats`, opts.timeoutMs);
                if (w.id)
                    reachable.push(w.id);
            }
            catch (err) {
                if (!(err instanceof Error))
                    throw err;
            }
        }
        workerIds = reachable;
    }
    if (workerIds.length === 0) {
        throw new ConnectionError(`No reachable distributed workers discovered on ${opts.masterUrl}`);
    }
    const resp = await fetchJson(`${opts.masterUrl}/distributed/queue`, opts.timeoutMs, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            prompt: graph,
            client_id: "comfyui-mcp-studio",
            enabled_worker_ids: workerIds,
        }),
    });
    return {
        target: opts.target,
        prompt_id: resp.prompt_id ?? null,
        dispatched_workers: workerIds,
        patched_inputs: patched,
    };
}
export async function getStudioPromptStatus(opts) {
    const history = await fetchJson(`${opts.masterUrl}/history/${encodeURIComponent(opts.promptId)}`, opts.timeoutMs);
    const entry = history[opts.promptId];
    if (entry) {
        return {
            prompt_id: opts.promptId,
            state: entry.status?.completed ? "completed" : "running",
            outputs: entry.outputs ?? {},
        };
    }
    const queue = await fetchJson(`${opts.masterUrl}/queue`, opts.timeoutMs);
    const inRunning = (queue.queue_running ?? []).some((q) => q[1] === opts.promptId);
    const inPending = (queue.queue_pending ?? []).some((q) => q[1] === opts.promptId);
    return {
        prompt_id: opts.promptId,
        state: inRunning ? "running" : inPending ? "queued" : "not_found",
        outputs: {},
    };
}
//# sourceMappingURL=studio-catalog.js.map