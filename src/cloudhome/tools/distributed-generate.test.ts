import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z, type ZodRawShape } from "zod";

import {
  hasDistributedCollector,
  registerCloudhomeDistributedGenerateTool,
  resolveMasterUrl,
} from "./distributed-generate.js";

// Every network path in this tool is a global `fetch` (master /distributed/config,
// per-worker /system_stats, POST /distributed/queue). Stubbing global fetch keeps
// the whole suite offline; the default mock throws on any URL we didn't script, so
// a real escape fails loudly instead of hitting the live cluster.

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}>;

interface Registered {
  handlers: Map<string, ToolHandler>;
  schemas: Map<string, ZodRawShape>;
}

function makeServer(): Registered {
  const handlers = new Map<string, ToolHandler>();
  const schemas = new Map<string, ZodRawShape>();
  const server = {
    tool: (name: string, _desc: string, schema: ZodRawShape, handler: ToolHandler) => {
      handlers.set(name, handler);
      schemas.set(name, schema);
    },
  };
  registerCloudhomeDistributedGenerateTool(server as never);
  return { handlers, schemas };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

const MASTER = "http://10.44.0.11:30188";

const CONFIG = {
  master: { host: "10.44.0.11" },
  workers: [
    { id: "vega64-altos-worker-02", name: "Vega 64", host: "10.44.0.12", port: 8189, enabled: true },
    { id: "mac-peer", name: "Mac peer", host: "10.44.0.10", port: 8189, enabled: true },
  ],
  settings: { master_delegate_only: true },
};

// A minimal Distributed-aware workflow: the presence of a DistributedCollector
// class_type is what the master keys off to fan out.
const DISTRIBUTED_WF = {
  "1": { class_type: "DistributedModelName", inputs: { text: "sdxl.safetensors" } },
  "2": { class_type: "DistributedSeed", inputs: { seed: 42 } },
  "3": { class_type: "KSampler", inputs: { seed: ["2", 0] } },
  "4": { class_type: "DistributedCollector", inputs: { images: ["3", 0], load_balance: true } },
};

const PLAIN_WF = {
  "1": { class_type: "KSampler", inputs: { seed: 1 } },
  "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
};

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  delete process.env.CLOUDHOME_COMFYUI_MASTER_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function parseResult(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

/** Wire the happy-path fetch script: config + both workers reachable + queue accepts. */
function scriptHappyPath(queueResponse: unknown = { prompt_id: "p-123", worker_count: 2 }): void {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
    if (u === "http://10.44.0.12:8189/system_stats") return jsonResponse({ ok: true });
    if (u === "http://10.44.0.10:8189/system_stats") return jsonResponse({ ok: true });
    if (u.endsWith("/distributed/queue") && init?.method === "POST") return jsonResponse(queueResponse);
    throw new Error(`unexpected fetch: ${u}`);
  });
}

describe("hasDistributedCollector", () => {
  it("returns true when any node is a DistributedCollector", () => {
    expect(hasDistributedCollector(DISTRIBUTED_WF)).toBe(true);
  });

  it("returns false for a plain workflow with no DistributedCollector", () => {
    expect(hasDistributedCollector(PLAIN_WF)).toBe(false);
  });

  it("is not fooled by null/non-object node values", () => {
    expect(
      hasDistributedCollector({ a: null as unknown as Record<string, unknown>, b: "x" as unknown as Record<string, unknown> }),
    ).toBe(false);
  });
});

describe("resolveMasterUrl", () => {
  it("defaults to the WireGuard NodePort and strips trailing slashes", () => {
    expect(resolveMasterUrl()).toBe(MASTER);
    expect(resolveMasterUrl("http://x.test:1/////")).toBe("http://x.test:1");
  });

  it("prefers the explicit override over the env var", () => {
    process.env.CLOUDHOME_COMFYUI_MASTER_URL = "http://env.test:2";
    expect(resolveMasterUrl("http://override.test:3")).toBe("http://override.test:3");
    expect(resolveMasterUrl()).toBe("http://env.test:2");
  });
});

describe("cloudhome_distributed_generate schema", () => {
  it("rejects an empty enabled_worker_ids via zod .min(1)", () => {
    const { schemas } = makeServer();
    const shape = schemas.get("cloudhome_distributed_generate")!;
    const parsed = z.object(shape).safeParse({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: [],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      // The failing path must be the enabled_worker_ids array, not something else.
      expect(parsed.error.issues.some((i) => i.path[0] === "enabled_worker_ids")).toBe(true);
    }
  });

  it("accepts a non-empty enabled_worker_ids", () => {
    const { schemas } = makeServer();
    const shape = schemas.get("cloudhome_distributed_generate")!;
    const parsed = z.object(shape).safeParse({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["vega64-altos-worker-02"],
    });
    expect(parsed.success).toBe(true);
  });
});

describe("cloudhome_distributed_generate handler", () => {
  it("registers under the cloudhome_distributed_generate name", () => {
    const { handlers } = makeServer();
    expect(handlers.has("cloudhome_distributed_generate")).toBe(true);
  });

  it("POSTs enabled_worker_ids at the TOP LEVEL alongside prompt + client_id to /distributed/queue", async () => {
    scriptHappyPath();
    const { handlers } = makeServer();

    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["vega64-altos-worker-02", "mac-peer"],
      client_id: "unit-test-client",
    });

    expect(res.isError).toBeFalsy();

    // Find the POST /distributed/queue call and assert on its serialized body.
    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).endsWith("/distributed/queue") && (init as RequestInit)?.method === "POST",
    );
    expect(postCall).toBeTruthy();
    const [postUrl, postInit] = postCall as [string, RequestInit];
    expect(postUrl).toBe(`${MASTER}/distributed/queue`);
    expect((postInit.headers as Record<string, string>)["Content-Type"]).toBe("application/json");

    const body = JSON.parse(postInit.body as string) as Record<string, unknown>;
    // enabled_worker_ids must sit at the top level, NOT nested inside the prompt.
    expect(body).toHaveProperty("enabled_worker_ids");
    expect(body.enabled_worker_ids).toEqual(["vega64-altos-worker-02", "mac-peer"]);
    expect(body).toHaveProperty("prompt");
    expect(body).toHaveProperty("client_id", "unit-test-client");
    expect(body.prompt).toEqual(DISTRIBUTED_WF);
    // The prompt itself must not have absorbed the worker-selection field.
    expect(body.prompt).not.toHaveProperty("enabled_worker_ids");

    const out = parseResult(res);
    expect(out.status).toBe("dispatched");
    expect(out.submitted_via).toBe("/distributed/queue");
    expect(out.prompt_id).toBe("p-123");
    expect(out.dispatched_worker_ids).toEqual(["vega64-altos-worker-02", "mac-peer"]);
  });

  it("drops an offline requested worker before submission (graceful degrade)", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
      if (u === "http://10.44.0.12:8189/system_stats") return jsonResponse({ ok: true });
      if (u === "http://10.44.0.10:8189/system_stats") throw new TypeError("connect ECONNREFUSED 10.44.0.10:8189");
      if (u.endsWith("/distributed/queue") && init?.method === "POST") {
        return jsonResponse({ prompt_id: "p-9", worker_count: 1 });
      }
      throw new Error(`unexpected fetch: ${u}`);
    });

    const { handlers } = makeServer();
    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["vega64-altos-worker-02", "mac-peer"],
    });

    expect(res.isError).toBeFalsy();
    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).endsWith("/distributed/queue") && (init as RequestInit)?.method === "POST",
    );
    const body = JSON.parse((postCall as [string, RequestInit])[1].body as string) as Record<string, unknown>;
    // Only the reachable worker made it into the submission.
    expect(body.enabled_worker_ids).toEqual(["vega64-altos-worker-02"]);

    const out = parseResult(res);
    expect(out.dispatched_worker_ids).toEqual(["vega64-altos-worker-02"]);
    expect(out.dropped_offline_worker_ids).toEqual(["mac-peer"]);
  });

  it("rejects a workflow missing a DistributedCollector with a structured ValidationError (no throw)", async () => {
    // config should never be reached — the guard fires before any network I/O.
    fetchMock.mockImplementation(async (url: string) => {
      throw new Error(`fetch should not run: ${String(url)}`);
    });

    const { handlers } = makeServer();
    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: PLAIN_WF,
      enabled_worker_ids: ["vega64-altos-worker-02"],
    });

    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text) as { error: string; message: string };
    expect(err.error).toBe("VALIDATION_ERROR");
    expect(err.message).toContain("DistributedCollector");
    // Guard fired before any fetch.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an empty enabled_worker_ids inside the handler too (defensive, no throw)", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      throw new Error(`fetch should not run: ${String(url)}`);
    });

    const { handlers } = makeServer();
    // The handler's own guard: even if zod were bypassed, an all-blank list is rejected.
    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["   ", ""],
    });

    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text) as { error: string; message: string };
    expect(err.error).toBe("VALIDATION_ERROR");
    expect(err.message).toContain("enabled_worker_ids");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a structured ConnectionError when the master is unreachable", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) throw new TypeError("fetch failed: ECONNREFUSED 10.44.0.11:30188");
      throw new Error(`unexpected fetch: ${u}`);
    });

    const { handlers } = makeServer();
    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["vega64-altos-worker-02"],
    });

    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text) as { error: string; message: string };
    expect(err.error).toBe("CONNECTION_ERROR");
    expect(err.message).toContain("/distributed/config");
    // No queue POST ever happened.
    const posted = fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === "POST");
    expect(posted).toBe(false);
  });

  it("returns a structured ConnectionError when ALL requested workers are offline", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
      if (u.endsWith("/system_stats")) throw new TypeError("connect ETIMEDOUT");
      throw new Error(`unexpected fetch: ${u}`);
    });

    const { handlers } = makeServer();
    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["vega64-altos-worker-02", "mac-peer"],
    });

    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text) as { error: string; message: string };
    expect(err.error).toBe("CONNECTION_ERROR");
    expect(err.message).toContain("reachable");
    // Never POSTed since no worker survived the precheck.
    const posted = fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === "POST");
    expect(posted).toBe(false);
  });

  it("surfaces a master HTTP rejection of /distributed/queue as a structured ValidationError", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
      if (u.endsWith("/system_stats")) return jsonResponse({ ok: true });
      if (u.endsWith("/distributed/queue") && init?.method === "POST") {
        return textResponse("bad prompt graph", 400);
      }
      throw new Error(`unexpected fetch: ${u}`);
    });

    const { handlers } = makeServer();
    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["vega64-altos-worker-02"],
      skip_worker_precheck: true,
    });

    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text) as { error: string; message: string };
    expect(err.error).toBe("VALIDATION_ERROR");
    expect(err.message).toContain("400");
  });

  it("honors skip_worker_precheck: submits requested ids without probing workers", async () => {
    const probed: string[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
      if (u.endsWith("/system_stats")) {
        probed.push(u);
        return jsonResponse({ ok: true });
      }
      if (u.endsWith("/distributed/queue") && init?.method === "POST") {
        return jsonResponse({ prompt_id: "p-skip", worker_count: 2 });
      }
      throw new Error(`unexpected fetch: ${u}`);
    });

    const { handlers } = makeServer();
    const res = await handlers.get("cloudhome_distributed_generate")!({
      workflow: DISTRIBUTED_WF,
      enabled_worker_ids: ["vega64-altos-worker-02", "mac-peer"],
      skip_worker_precheck: true,
    });

    expect(res.isError).toBeFalsy();
    // No /system_stats probes happened when precheck is skipped.
    expect(probed).toEqual([]);
    const out = parseResult(res);
    expect(out.dispatched_worker_ids).toEqual(["vega64-altos-worker-02", "mac-peer"]);
  });
});
