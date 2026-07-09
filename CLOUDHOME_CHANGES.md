# CLOUDHOME_CHANGES

Audit trail of every cloudhome-specific change layered on top of upstream
[`artokun/comfyui-mcp`](https://github.com/artokun/comfyui-mcp).

This file is the single source of truth for what cloudhome added, why, and against
which upstream base. Every cloudhome addition MUST be recorded here as a CHANGE LOG
entry (not prose) — one entry per addition.

## Upstream base

- **Upstream repo:** `artokun/comfyui-mcp` (remote `upstream`)
- **Fork:** `rustybret/comfyui-mcp` (remote `origin`)
- **Upstream base SHA:** `fd159b53ff9e0c8068c449929f8037cc91dffb9d`
  (`upstream/main` tip at fork time — `feat(runpod): generalize boot auto-update ... (#157)`)
- **Package:** comfyui-mcp @ 0.27.0, MIT, `type: module`, engines node>=22

## Branch model

- **`main`** — pristine, fast-forward-only mirror of `upstream/main`. Never
  committed to directly; only advanced by fast-forward from upstream.
- **`fork/local`** — the cloudhome working branch. ALL cloudhome additions land
  here on top of `main`.

## Boundary rule

- All cloudhome-authored code lives under `src/cloudhome/`, isolated from
  upstream's `src/` tree.
- NO edits to upstream files are permitted **except** a single, minimal
  tool-registration hook in the tool registry (one insertion point) — which, when
  made, MUST be recorded below as a CHANGE LOG entry.
- Acceptance guard: `git diff main..fork/local --stat` must show only
  `src/cloudhome/*`, `CLOUDHOME_CHANGES.md`, and (later) the one registry-hook file.

## Changes

Each entry: **date** — **file(s)** — **symbol/function** — **rationale** —
**upstream base SHA at time of change**.

<!-- Append new CHANGE LOG entries below this line, newest last. -->

- **2026-07-09** — `src/tools/index.ts` (registry; **hook APPLIED** — see the `cloudhome_list_workers` entry below for the applied diff) — symbol `TOOL_GROUPS` (static array, `src/tools/index.ts:58-106`), consumed by `registerAllTools()` (`:108`) and `collectToolCatalog()` (`:121`); served over stdio via `createConfiguredServer()` in `src/index.ts:92-139`.
  **Mechanism (verified):** static array of `[category, registerFn]` tuples + self-registering tool modules — each `src/tools/*.ts` exports a synchronous `registerXxxTools(server): void` calling `server.tool(...)`, and `TOOL_GROUPS` lists them in load-bearing observable order. NOT a directory-scan and NOT plugin auto-discovery.
  **Proposed one-line hook** (to be applied by Tasks 5/6; cloudhome tools live under `src/cloudhome/tools/` behind a barrel `registerCloudhomeTools`):
  ```ts
  // import with the other tool-group imports at the top of src/tools/index.ts:
  import { registerCloudhomeTools } from "../cloudhome/tools/index.js";
  // appended as the LAST element of the TOOL_GROUPS array (after src/tools/index.ts:105):
  ["cloudhome", registerCloudhomeTools],
  ```
  **Rationale:** single insertion point (the one upstream edit the boundary rule permits); flows to BOTH full mode (`registerAllTools`) and compact mode (`collectToolCatalog`) because both iterate `TOOL_GROUPS`; appending last preserves the existing 113 tools' observable order; all cloudhome code stays under `src/cloudhome/`; matches upstream's own self-registration pattern with zero restructuring. Evidence: `.omo/evidence/comfyui-mcp/t1.2-registry-point.txt` (cloudhome repo). — **upstream base SHA `fd159b53ff9e0c8068c449929f8037cc91dffb9d`**

- **2026-07-09** — `src/cloudhome/tools/list-workers.ts` (new), `src/cloudhome/tools/index.ts` (new barrel), `src/tools/index.ts` (**registry hook APPLIED**) — symbols `registerCloudhomeListWorkersTool` + `registerCloudhomeTools`; tool name `cloudhome_list_workers`.
  **What:** a new MCP tool that lists the live status of every ComfyUI-Distributed worker in the Cloudhome cluster. Discovers the worker inventory at CALL TIME from the master orchestrator's `GET /distributed/config` (verified live on the WG NodePort `http://10.44.0.11:30188` — returns `{master, workers[], settings}` with each worker's `id/name/host/port/enabled`), then probes each worker DIRECTLY over the WireGuard mesh: `GET http://<host>:<port>/system_stats` for `reachable` + GPU name + ComfyUI version, and best-effort `GET /models/{checkpoints,loras,vae}` counts. Returns a structured JSON summary (`master_url`, `master_delegate_only`, `discovered_at`, `worker_count`, `reachable_count`, `workers[]`).
  **Discover-live (comfy-skills rule):** the worker list is NEVER hardcoded — it is re-read from `/distributed/config` on every call, and reachability is a live probe with a short timeout (default 5000ms), not a static `true`.
  **Applied hook (the ONLY upstream edit):** in `src/tools/index.ts` — one import `import { registerCloudhomeTools } from "../cloudhome/tools/index.js";` (after the `registerSelfUpdateTools` import) + one array element `["cloudhome", registerCloudhomeTools],` appended LAST in `TOOL_GROUPS` (after `["server", registerSelfUpdateTools],`). Nothing else in that file changed.
  **Error handling:** if the master is unreachable the tool returns a STRUCTURED error (`ConnectionError` → `errorToToolResult`, `isError: true`) naming the WireGuard/DNS cause — it does not throw. Matches upstream's `src/utils/errors.ts` `ComfyUIError`/`errorToToolResult` convention. Individual unreachable workers degrade gracefully (`reachable: false` + `error` message) rather than failing the whole call.
  **Rationale:** grounds worker discovery against the REAL live master config (not docs); gives an agent the pre-flight worker view needed to choose `enabled_worker_ids` for `cloudhome_distributed_generate` (Task 6). Task 6 will add `registerCloudhomeDistributedGenerateTool(server)` to the same barrel — no conflict. Evidence: `.omo/evidence/comfyui-mcp/t2.1-list-workers.json` (cloudhome repo). — **upstream base SHA `fd159b53ff9e0c8068c449929f8037cc91dffb9d`**
