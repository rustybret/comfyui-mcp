// Persisted panel settings for the orchestrator's background agent. Survives
// soft reloads and full restarts (it's a small JSON file on disk), so a setting
// like the adult-content consent gate stays put and is queryable across the
// session — the agent reads it before deciding whether to surface NSFW work.
//
// The NSFW gate is a SAFETY control: it defaults OFF (keep everything SFW), and
// only flips ON after an explicit, verified-adult opt-in (18+ and adult content
// legal in the user's region). It governs what the system SURFACES and records
// the user's consent. It never overrides hard limits (no minors, no real-person
// sexual deepfakes, no depictions of actual non-consensual acts).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logger } from "../utils/logger.js";
/** Settings file path. Overridable for tests. */
export function panelSettingsPath() {
    return (process.env.COMFYUI_MCP_PANEL_SETTINGS ||
        join(homedir(), ".comfyui-mcp", "panel-settings.json"));
}
function read() {
    const p = panelSettingsPath();
    if (!existsSync(p))
        return {};
    try {
        const parsed = JSON.parse(readFileSync(p, "utf-8"));
        return parsed && typeof parsed === "object" ? parsed : {};
    }
    catch (err) {
        logger.warn(`[panel-settings] could not parse ${p}: ${err instanceof Error ? err.message : String(err)}`);
        return {};
    }
}
function write(settings) {
    const p = panelSettingsPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(settings, null, 2));
}
/** Current NSFW consent state. Defaults to OFF when never set. */
export function getNsfwConsent() {
    return read().nsfwConsent ?? { allowed: false };
}
/**
 * Persist an NSFW consent decision. `allowed` true ONLY after a verified-adult
 * opt-in; false revokes. Stamps the decision time.
 */
export function setNsfwConsent(allowed) {
    const decidedAt = new Date().toISOString();
    const settings = read();
    settings.nsfwConsent = { allowed, decidedAt };
    write(settings);
    return settings.nsfwConsent;
}
/** Persisted agent backend/model preferences ({} when never set). */
export function getAgentSettings() {
    return read().agent ?? {};
}
/**
 * Merge a partial update into the persisted agent settings. `preferredModels`
 * replaces the whole list (the panel sends the full edited list); `ollama`
 * fields merge per-key so e.g. a model change doesn't clobber the base URL.
 */
export function setAgentSettings(patch) {
    const settings = read();
    const prev = settings.agent ?? {};
    const next = { ...prev };
    if (patch.preferredModels !== undefined) {
        next.preferredModels = [
            ...new Set(patch.preferredModels.map((m) => m.trim()).filter(Boolean)),
        ].slice(0, 50);
    }
    if (patch.ollama !== undefined) {
        next.ollama = { ...prev.ollama, ...patch.ollama };
    }
    settings.agent = next;
    write(settings);
    return next;
}
//# sourceMappingURL=panel-settings.js.map