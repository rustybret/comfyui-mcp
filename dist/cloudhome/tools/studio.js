import { resolve } from "node:path";
import { z } from "zod";
import { ValidationError, errorToToolResult } from "../../utils/errors.js";
import { discoverStudioCatalog, getStudioPromptStatus, inspectStudioTarget, runStudioTarget, } from "./studio-catalog.js";
import { uploadStudioImage } from "./studio-upload.js";
const DEFAULT_SCHEME = "http";
const DEFAULT_MASTER_HOST = "10.44.0.11:30188";
const DEFAULT_TOOLKIT_DIR = "/Volumes/Topper2TB/Git/comfyui-toolkit";
function resolveMasterUrl(override) {
    const fallback = `${DEFAULT_SCHEME}://${DEFAULT_MASTER_HOST}`;
    return (override ?? process.env.CLOUDHOME_COMFYUI_MASTER_URL ?? fallback)
        .trim()
        .replace(/\/+$/, "");
}
function resolveToolkitDir(override) {
    return resolve(override ?? process.env.UCS_TOOLKIT_DIR ?? DEFAULT_TOOLKIT_DIR);
}
function jsonToolResult(payload) {
    return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    };
}
function assertNever(value) {
    throw new ValidationError(`Unhandled studio action: ${String(value)}`);
}
/**
 * Registers a single schema-stable, action/verb-based MCP tool (`cloudhome_studio`)
 * that dynamically adapts to new UC Art workflows, App Mode definitions, live
 * worker model catalogs, and distributed input image uploads without ever
 * requiring MCP tool-list re-registration.
 */
export function registerCloudhomeStudioTool(server) {
    server.tool("cloudhome_studio", "Action/verb-based control plane for UC Art / Ultra Creative Studio ComfyUI workflows, " +
        "App Mode entries, distributed input image uploads, and live worker models. Adapts " +
        "dynamically without changing the MCP tool schema.", {
        action: z
            .enum(["discover", "inspect", "run", "status", "upload"])
            .describe("Verb: discover catalog, inspect app, upload input image, run job, or check status."),
        target: z
            .string()
            .optional()
            .describe("App ID (from discover) or workflow relative path for inspect/run."),
        inputs: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional()
            .describe("Generic input overrides by exposed field name or '<node_id>.<field>' for run."),
        file_path: z
            .string()
            .optional()
            .describe("Absolute local path to an image file (.png/.jpg/.webp/etc.) for action='upload'."),
        filename: z
            .string()
            .optional()
            .describe("Optional remote filename override for action='upload'."),
        subfolder: z
            .string()
            .optional()
            .describe("Optional ComfyUI input/ subfolder (e.g. 'uc_art') for action='upload'."),
        overwrite: z
            .boolean()
            .optional()
            .default(true)
            .describe("Overwrite existing remote input image (default true) for action='upload'."),
        fanout_workers: z
            .boolean()
            .optional()
            .default(true)
            .describe("Mirror uploaded image to reachable distributed workers (default true)."),
        include_mac_peer: z
            .boolean()
            .optional()
            .default(false)
            .describe("Include wake-on-demand mac-peer during upload fan-out (default false)."),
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
            switch (args.action) {
                case "discover":
                    return jsonToolResult(await discoverStudioCatalog({ masterUrl, toolkitDir, timeoutMs }));
                case "inspect":
                    if (!args.target)
                        throw new ValidationError("target is required for action='inspect'");
                    return jsonToolResult(await inspectStudioTarget({ target: args.target, masterUrl, toolkitDir, timeoutMs }));
                case "upload":
                    if (!args.file_path)
                        throw new ValidationError("file_path is required for action='upload'");
                    return jsonToolResult(await uploadStudioImage({
                        masterUrl,
                        filePath: args.file_path,
                        filename: args.filename,
                        subfolder: args.subfolder,
                        overwrite: args.overwrite ?? true,
                        fanoutWorkers: args.fanout_workers ?? true,
                        includeMacPeer: args.include_mac_peer ?? false,
                        enabledWorkerIds: args.enabled_worker_ids,
                        timeoutMs,
                    }));
                case "run":
                    if (!args.target)
                        throw new ValidationError("target is required for action='run'");
                    return jsonToolResult(await runStudioTarget({
                        target: args.target,
                        inputs: args.inputs ?? {},
                        enabledWorkerIds: args.enabled_worker_ids,
                        masterUrl,
                        toolkitDir,
                        timeoutMs,
                    }));
                case "status":
                    if (!args.prompt_id)
                        throw new ValidationError("prompt_id is required for action='status'");
                    return jsonToolResult(await getStudioPromptStatus({ promptId: args.prompt_id, masterUrl, timeoutMs }));
                default:
                    return assertNever(args.action);
            }
        }
        catch (err) {
            return errorToToolResult(err);
        }
    });
}
//# sourceMappingURL=studio.js.map