import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCloudhomeListWorkersTool } from "./list-workers.js";

/**
 * Barrel registrar for all Cloudhome-specific ComfyUI-Distributed tools. Wired
 * into the upstream registry via a single TOOL_GROUPS entry in src/tools/index.ts
 * (["cloudhome", registerCloudhomeTools]) — the one permitted upstream hook.
 * Task 6 appends registerCloudhomeDistributedGenerateTool(server) below.
 */
export function registerCloudhomeTools(server: McpServer): void {
  registerCloudhomeListWorkersTool(server);
}
