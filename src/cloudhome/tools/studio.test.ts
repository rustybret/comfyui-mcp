import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCloudhomeStudioTool } from "./studio.js";

const SCHEME = "http";
const MASTER_BASE = `${SCHEME}://127.0.0.1:30188`;

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function createFakeServer() {
  const registered = new Map<string, { description: string; handler: ToolHandler }>();
  const server = {
    tool(name: string, description: string, _schema: unknown, handler: ToolHandler) {
      registered.set(name, { description, handler });
    },
  } as unknown as McpServer;
  return { server, registered };
}

function makeTempToolkitFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ucs-studio-mcp-"));
  mkdirSync(join(root, "apps"), { recursive: true });
  mkdirSync(join(root, "workflows", "01_Generative"), { recursive: true });

  const workflow = {
    "1": { class_type: "UCS_FilesSettings_Checkpoint", inputs: { ckpt_name: "default.safetensors" } },
    "2": { class_type: "UCS_PromptInput", inputs: { positive: "placeholder" } },
    "3": { class_type: "DistributedCollector", inputs: { images: ["2", 0] } },
  };
  writeFileSync(
    join(root, "workflows", "01_Generative", "UC_Art_Stage1_Concept.json"),
    JSON.stringify(workflow),
  );

  const manifest = {
    schema_version: 1,
    owner: "art3d-pipeline (UC Art)",
    apps: [
      {
        id: "concept-style-explorer",
        title: "Concept & Style Explorer",
        category: "UC Art",
        description: "Generate styled SDXL concept explorations.",
        workflow: "workflows/01_Generative/UC_Art_Stage1_Concept.json",
        exposed_inputs: [
          { node_id: "2", field: "positive", label: "Concept Prompt", type: "STRING" },
          { node_id: "1", field: "ckpt_name", label: "Checkpoint", type: "COMBO" },
        ],
        exposed_outputs: [{ node_id: "3", label: "Concept Sheet" }],
      },
    ],
  };
  writeFileSync(join(root, "apps", "uc_art_apps_manifest.json"), JSON.stringify(manifest));
  return root;
}

describe("cloudhome_studio action/verb-based MCP tool", () => {
  let toolkitRoot: string;

  beforeEach(() => {
    toolkitRoot = makeTempToolkitFixture();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(toolkitRoot, { recursive: true, force: true });
  });

  it("registers a single stable tool name regardless of workflow or app count", () => {
    const { server, registered } = createFakeServer();
    registerCloudhomeStudioTool(server);
    expect([...registered.keys()]).toEqual(["cloudhome_studio"]);
  });

  it("discover action lists live apps, synced workflows, and worker models dynamically", async () => {
    const { server, registered } = createFakeServer();
    registerCloudhomeStudioTool(server);
    const handler = registered.get("cloudhome_studio")!.handler;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/distributed/config")) {
          return new Response(
            JSON.stringify({
              workers: [
                { id: "vega", name: "altos-worker-02", host: "127.0.0.1", port: 8189, enabled: true },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/userdata?dir=workflows")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.endsWith("/userdata?dir=workflows&recurse=true")) {
          return new Response(
            JSON.stringify([
              "01_Generative/UC_Art_Stage1_Concept.json",
              "04_Production/UC_Art_New_Workflow.json",
            ]),
            { status: 200 },
          );
        }
        if (url.endsWith("/object_info/CheckpointLoaderSimple")) {
          return new Response(
            JSON.stringify({
              CheckpointLoaderSimple: {
                input: {
                  required: {
                    ckpt_name: [["sd_xl_base_1.0.safetensors", "dynamic_new.safetensors"], {}],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const res = await handler({
      action: "discover",
      master_url: MASTER_BASE,
      toolkit_dir: toolkitRoot,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(res.content[0].text);
    expect(data.apps.map((a: { id: string }) => a.id)).toEqual(["concept-style-explorer"]);
    expect(data.synced_workflows).toContain("04_Production/UC_Art_New_Workflow.json");
    expect(data.models.checkpoints).toContain("dynamic_new.safetensors");
  });

  it("inspect action enriches COMBO inputs with live worker model choices", async () => {
    const { server, registered } = createFakeServer();
    registerCloudhomeStudioTool(server);
    const handler = registered.get("cloudhome_studio")!.handler;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/distributed/config")) {
          return new Response(
            JSON.stringify({
              workers: [{ id: "vega", host: "127.0.0.1", port: 8189, enabled: true }],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/object_info/CheckpointLoaderSimple")) {
          return new Response(
            JSON.stringify({
              CheckpointLoaderSimple: {
                input: { required: { ckpt_name: [["live_ckpt_v2.safetensors"], {}] } },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const res = await handler({
      action: "inspect",
      target: "concept-style-explorer",
      master_url: MASTER_BASE,
      toolkit_dir: toolkitRoot,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(res.content[0].text);
    const ckptInput = data.exposed_inputs.find((i: { field: string }) => i.field === "ckpt_name");
    expect(ckptInput.live_choices).toEqual(["live_ckpt_v2.safetensors"]);
  });

  it("run action patches exposed inputs dynamically and dispatches via /distributed/queue", async () => {
    const { server, registered } = createFakeServer();
    registerCloudhomeStudioTool(server);
    const handler = registered.get("cloudhome_studio")!.handler;

    let capturedBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/distributed/config")) {
          return new Response(
            JSON.stringify({
              workers: [{ id: "vega", host: "127.0.0.1", port: 8189, enabled: true }],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/system_stats")) {
          return new Response(JSON.stringify({ system: { comfyui_version: "0.42.0" } }), {
            status: 200,
          });
        }
        if (url.endsWith("/distributed/queue") && init?.method === "POST") {
          capturedBody = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ prompt_id: "prompt-xyz-123", worker_count: 1 }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const res = await handler({
      action: "run",
      target: "concept-style-explorer",
      inputs: { positive: "stylized brass lantern", ckpt_name: "live_ckpt_v2.safetensors" },
      master_url: MASTER_BASE,
      toolkit_dir: toolkitRoot,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(res.content[0].text);
    expect(data.prompt_id).toBe("prompt-xyz-123");
    expect(data.dispatched_workers).toEqual(["vega"]);
    expect(capturedBody).not.toBeNull();
    const prompt = (
      capturedBody as unknown as { prompt: Record<string, { inputs: Record<string, unknown> }> }
    ).prompt;
    expect(prompt["2"].inputs.positive).toBe("stylized brass lantern");
    expect(prompt["1"].inputs.ckpt_name).toBe("live_ckpt_v2.safetensors");
  });

  it("status action reports live completion state and outputs for a prompt_id", async () => {
    const { server, registered } = createFakeServer();
    registerCloudhomeStudioTool(server);
    const handler = registered.get("cloudhome_studio")!.handler;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/history/prompt-xyz-123")) {
          return new Response(
            JSON.stringify({
              "prompt-xyz-123": {
                status: { completed: true, status_str: "success" },
                outputs: { "3": { images: [{ filename: "lantern_00001_.png" }] } },
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/queue")) {
          return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const res = await handler({
      action: "status",
      prompt_id: "prompt-xyz-123",
      master_url: MASTER_BASE,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(res.content[0].text);
    expect(data.state).toBe("completed");
    expect(data.outputs["3"].images[0].filename).toBe("lantern_00001_.png");
  });

  it("upload action uploads local image to master and fans out to reachable workers while skipping mac-peer by default", async () => {
    const { server, registered } = createFakeServer();
    registerCloudhomeStudioTool(server);
    const handler = registered.get("cloudhome_studio")!.handler;

    const imgPath = join(toolkitRoot, "sample_prop.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const uploadedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/distributed/config")) {
          return new Response(
            JSON.stringify({
              workers: [
                { id: "vega64-altos-worker-02", host: "127.0.0.1", port: 8189, enabled: true },
                { id: "mac-peer", host: "127.0.0.1", port: 7861, enabled: true },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/upload/image") && init?.method === "POST") {
          uploadedUrls.push(url);
          return new Response(
            JSON.stringify({ name: "sample_prop.png", subfolder: "uc_art", type: "input" }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const res = await handler({
      action: "upload",
      file_path: imgPath,
      subfolder: "uc_art",
      master_url: MASTER_BASE,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(res.content[0].text);
    expect(data.stored_name).toBe("uc_art/sample_prop.png");
    expect(data.master_uploaded).toBe(true);
    expect(data.worker_results).toEqual([
      { worker_id: "vega64-altos-worker-02", uploaded: true, stored_name: "uc_art/sample_prop.png" },
    ]);
    expect(uploadedUrls).toHaveLength(2);
    expect(uploadedUrls.some((u) => u.includes(":30188/upload/image"))).toBe(true);
    expect(uploadedUrls.some((u) => u.includes(":8189/upload/image"))).toBe(true);
    expect(uploadedUrls.some((u) => u.includes(":7861/upload/image"))).toBe(false);
  });

  it("upload action rejects missing local files with a validation error", async () => {
    const { server, registered } = createFakeServer();
    registerCloudhomeStudioTool(server);
    const handler = registered.get("cloudhome_studio")!.handler;

    const res = await handler({
      action: "upload",
      file_path: join(toolkitRoot, "does_not_exist.png"),
      master_url: MASTER_BASE,
    });
    expect(res.isError).toBe(true);
  });
});
