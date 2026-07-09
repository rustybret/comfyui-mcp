import { config } from "../config.js";
import { ModelError, ValidationError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
const CIVITAI_API_BASE = "https://civitai.com/api/v1";
function authHeaders() {
    const headers = {};
    if (config.civitaiApiToken) {
        headers["Authorization"] = `Bearer ${config.civitaiApiToken}`;
    }
    return headers;
}
async function civitaiGet(path) {
    const url = `${CIVITAI_API_BASE}${path}`;
    logger.debug("CivitAI API request", { url });
    const res = await fetch(url, { headers: authHeaders() });
    if (res.status === 404) {
        throw new ModelError(`CivitAI resource not found: ${path}`, {
            url,
            status: 404,
        });
    }
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new ModelError(`CivitAI API ${res.status}: ${res.statusText}`, {
            url,
            status: res.status,
            body,
        });
    }
    return (await res.json());
}
/** Pick the best file from a version's file list: primary first, else the first. */
function pickFile(version) {
    const files = version.files ?? [];
    return files.find((f) => f.primary) ?? files[0];
}
function resolveFromVersion(version, modelName) {
    const file = pickFile(version);
    const downloadUrl = file?.downloadUrl ??
        version.downloadUrl ??
        `https://civitai.com/api/download/models/${version.id}`;
    return {
        downloadUrl,
        filename: file?.name,
        versionId: version.id,
        modelName,
    };
}
/**
 * Resolve a CivitAI model-version id directly to a download URL.
 * Uses GET /api/v1/model-versions/{id}.
 */
export async function resolveCivitaiModelVersion(versionId) {
    const version = await civitaiGet(`/model-versions/${versionId}`);
    return resolveFromVersion(version);
}
/**
 * Resolve a CivitAI model id to a download URL.
 * Uses GET /api/v1/models/{id} and picks a model version.
 * If `versionId` is supplied, that specific version is used; otherwise the
 * latest (first listed) version is chosen.
 */
export async function resolveCivitaiModel(modelId, versionId) {
    const model = await civitaiGet(`/models/${modelId}`);
    const versions = model.modelVersions ?? [];
    if (versions.length === 0) {
        throw new ModelError(`CivitAI model ${modelId} has no downloadable versions.`, { modelId });
    }
    let version;
    if (versionId !== undefined) {
        version = versions.find((v) => v.id === versionId);
        if (!version) {
            throw new ValidationError(`Model ${modelId} has no version with id ${versionId}. ` +
                `Available versions: ${versions.map((v) => v.id).join(", ")}.`);
        }
    }
    else {
        version = versions[0];
    }
    return resolveFromVersion(version, model.name);
}
//# sourceMappingURL=civitai-resolver.js.map