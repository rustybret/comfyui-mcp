import { createHash } from "node:crypto";
const DEFAULT_TTL_MS = (() => {
    const raw = process.env.COMFYUI_ASSET_TTL_HOURS;
    const hours = raw ? Number(raw) : 24;
    return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
})();
const state = {
    records: new Map(),
    config: { ttlMs: DEFAULT_TTL_MS, now: Date.now },
};
function makeAssetId(promptId, img) {
    const hash = createHash("sha256")
        .update(`${promptId}\0${img.filename}\0${img.subfolder}\0${img.type}`)
        .digest("hex");
    return `a_${hash.slice(0, 8)}`;
}
function deepCloneWorkflow(wf) {
    return JSON.parse(JSON.stringify(wf));
}
function isExpired(record) {
    return state.config.now() - record.createdAt >= state.config.ttlMs;
}
export const AssetRegistry = {
    /**
     * Register all images produced by a completed prompt.
     * Returns the AssetRecords created (one per image).
     */
    register({ promptId, workflow, outputs }) {
        const snapshot = deepCloneWorkflow(workflow);
        const created = [];
        for (const output of outputs) {
            for (const img of output.images) {
                const assetId = makeAssetId(promptId, img);
                const record = {
                    assetId,
                    promptId,
                    nodeId: output.node_id,
                    filename: img.filename,
                    subfolder: img.subfolder,
                    type: img.type,
                    url: img.url,
                    workflow: snapshot,
                    createdAt: state.config.now(),
                };
                state.records.set(assetId, record);
                created.push(record);
            }
        }
        return created;
    },
    /** Look up a record by id. Returns undefined for missing or expired. */
    get(assetId) {
        const record = state.records.get(assetId);
        if (!record)
            return undefined;
        if (isExpired(record)) {
            state.records.delete(assetId);
            return undefined;
        }
        return record;
    },
    /** List records newest-first. */
    list({ limit, since } = {}) {
        const all = [...state.records.values()].filter((r) => !isExpired(r));
        const filtered = since !== undefined ? all.filter((r) => r.createdAt >= since) : all;
        filtered.sort((a, b) => b.createdAt - a.createdAt);
        return limit !== undefined ? filtered.slice(0, limit) : filtered;
    },
    /** Remove expired records. Returns number pruned. */
    prune() {
        let count = 0;
        for (const [id, record] of state.records) {
            if (isExpired(record)) {
                state.records.delete(id);
                count++;
            }
        }
        return count;
    },
    /** Test/diagnostic helper — wipe all records. */
    clear() {
        state.records.clear();
    },
    /** Test/diagnostic helper — override ttl and clock. */
    configure(opts) {
        if (opts.ttlMs !== undefined)
            state.config.ttlMs = opts.ttlMs;
        if (opts.now !== undefined)
            state.config.now = opts.now;
    },
    /** Inspect current size (debug only). */
    size() {
        return state.records.size;
    },
};
/**
 * Apply a flat override map to every node input in a workflow.
 * For each (key, value) in overrides, sets node.inputs[key] = value on any node
 * that already has that input. Returns a new workflow; does not mutate input.
 *
 * Example: { cfg: 8, seed: 12345 } → updates KSampler-style nodes only.
 */
export function applyOverrides(workflow, overrides) {
    const next = deepCloneWorkflow(workflow);
    if (!overrides)
        return next;
    for (const node of Object.values(next)) {
        if (!node.inputs)
            continue;
        for (const [key, value] of Object.entries(overrides)) {
            if (key in node.inputs) {
                node.inputs[key] = value;
            }
        }
    }
    return next;
}
//# sourceMappingURL=asset-registry.js.map