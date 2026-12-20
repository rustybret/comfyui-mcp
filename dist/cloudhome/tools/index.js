import { registerCloudhomeListWorkersTool } from "./list-workers.js";
import { registerCloudhomeDistributedGenerateTool } from "./distributed-generate.js";
import { registerCloudhomeStudioTool } from "./studio.js";
/**
 * Barrel registrar for all Cloudhome-specific ComfyUI-Distributed tools. Wired
 * into the upstream registry via a single TOOL_GROUPS entry in src/tools/index.ts
 * (["cloudhome", registerCloudhomeTools]) — the one permitted upstream hook.
 */
export function registerCloudhomeTools(server) {
    registerCloudhomeListWorkersTool(server);
    registerCloudhomeDistributedGenerateTool(server);
    registerCloudhomeStudioTool(server);
}
//# sourceMappingURL=index.js.map