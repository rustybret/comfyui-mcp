import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerCloudhomeListWorkersTool } from "./list-workers.js";

// The tool calls the global `fetch` directly (master /distributed/config, then
// per-worker /system_stats + /models/*). Stubbing global fetch is therefore the
// exact interception point — every network path in this tool is a `fetch` call,
// so a stubbed fetch guarantees the whole test is offline. Any real escape would
// hit the `throw` default below and fail loudly.

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}>;

function makeServer(): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();
  const server = {
    tool: (name: string, _desc: string, _schema: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
    },
  };
  registerCloudhomeListWorkersTool(server as never);
  return handlers;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const MASTER = "http://10.44.0.11:30188";

const CONFIG = {
  master: { host: "10.44.0.11" },
  workers: [
    {
      id: "vega64-altos-worker-02",
      name: "Vega 64",
      host: "10.44.0.12",
      port: 8189,
      enabled: true,
      type: "remote",
    },
  ],
  settings: { master_delegate_only: true },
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

/** Parse the single JSON text block a cloudhome tool returns. */
function parseResult(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

describe("cloudhome_list_workers", () => {
  it("registers under the cloudhome_list_workers name", () => {
    const handlers = makeServer();
    expect(handlers.has("cloudhome_list_workers")).toBe(true);
  });

  it("parses /distributed/config into a live worker list with a reachable probe", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
      if (u === "http://10.44.0.12:8189/system_stats") {
        return jsonResponse({
          system: { comfyui_version: "0.26.0" },
          devices: [{ name: "cuda:0 AMD Radeon RX Vega : native" }],
        });
      }
      throw new Error(`unexpected fetch: ${u}`);
    });

    const handlers = makeServer();
    const res = await handlers.get("cloudhome_list_workers")!({ include_models: false });

    expect(res.isError).toBeFalsy();
    // The config discovery must hit exactly the master /distributed/config route.
    expect(fetchMock).toHaveBeenCalledWith(
      `${MASTER}/distributed/config`,
      expect.objectContaining({ signal: expect.anything() }),
    );

    const out = parseResult(res);
    expect(out.master_url).toBe(MASTER);
    expect(out.master_delegate_only).toBe(true);
    expect(out.worker_count).toBe(1);
    expect(out.reachable_count).toBe(1);
    const workers = out.workers as Array<Record<string, unknown>>;
    expect(workers).toHaveLength(1);
    expect(workers[0].id).toBe("vega64-altos-worker-02");
    expect(workers[0].url).toBe("http://10.44.0.12:8189");
    expect(workers[0].reachable).toBe(true);
    expect(workers[0].gpu).toBe("cuda:0 AMD Radeon RX Vega : native");
    expect(workers[0].comfyui_version).toBe("0.26.0");
    // include_models:false → no model counts fetched, models stays null.
    expect(workers[0].models).toBeNull();
    expect(workers[0].error).toBeNull();
  });

  it("collects best-effort model counts when include_models is on (default)", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
      if (u === "http://10.44.0.12:8189/system_stats") {
        return jsonResponse({ system: { comfyui_version: "0.26.0" }, devices: [{ name: "Vega" }] });
      }
      if (u === "http://10.44.0.12:8189/models/checkpoints") return jsonResponse(new Array(20).fill("c"));
      if (u === "http://10.44.0.12:8189/models/loras") return jsonResponse(new Array(182).fill("l"));
      if (u === "http://10.44.0.12:8189/models/vae") return jsonResponse(new Array(5).fill("v"));
      throw new Error(`unexpected fetch: ${u}`);
    });

    const handlers = makeServer();
    const res = await handlers.get("cloudhome_list_workers")!({});

    expect(res.isError).toBeFalsy();
    const out = parseResult(res);
    const workers = out.workers as Array<Record<string, unknown>>;
    expect(workers[0].models).toEqual({ checkpoints: 20, loras: 182, vae: 5 });
  });

  it("returns a structured ConnectionError (not a throw) when the master is unreachable", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) {
        throw new TypeError("fetch failed: ECONNREFUSED 10.44.0.11:30188");
      }
      throw new Error(`unexpected fetch: ${u}`);
    });

    const handlers = makeServer();
    // Must resolve to a structured error result — NOT reject/throw.
    const res = await handlers.get("cloudhome_list_workers")!({ include_models: false });

    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text) as { error: string; message: string };
    expect(err.error).toBe("CONNECTION_ERROR");
    expect(err.message).toContain("/distributed/config");
    expect(err.message).toContain("ECONNREFUSED");
    // The queue/worker probes must never have run once config failed.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("degrades gracefully: an unreachable worker yields reachable:false + error, call still succeeds", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/distributed/config")) return jsonResponse(CONFIG);
      if (u === "http://10.44.0.12:8189/system_stats") {
        throw new TypeError("connect ETIMEDOUT 10.44.0.12:8189");
      }
      throw new Error(`unexpected fetch: ${u}`);
    });

    const handlers = makeServer();
    const res = await handlers.get("cloudhome_list_workers")!({ include_models: false });

    // Whole call succeeds even though the single worker was down.
    expect(res.isError).toBeFalsy();
    const out = parseResult(res);
    expect(out.worker_count).toBe(1);
    expect(out.reachable_count).toBe(0);
    const workers = out.workers as Array<Record<string, unknown>>;
    expect(workers[0].reachable).toBe(false);
    expect(workers[0].error).toContain("ETIMEDOUT");
    expect(workers[0].gpu).toBeNull();
  });

  it("respects the master_url override for the config route", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u === "http://example.test:9999/distributed/config") return jsonResponse({ workers: [] });
      throw new Error(`unexpected fetch: ${u}`);
    });

    const handlers = makeServer();
    const res = await handlers.get("cloudhome_list_workers")!({
      master_url: "http://example.test:9999/",
      include_models: false,
    });

    expect(res.isError).toBeFalsy();
    const out = parseResult(res);
    // Trailing slash stripped, override honored.
    expect(out.master_url).toBe("http://example.test:9999");
    expect(out.worker_count).toBe(0);
  });
});
