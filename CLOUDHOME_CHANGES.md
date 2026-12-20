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

- **2026-07-09** — `src/cloudhome/tools/distributed-generate.ts` (new), `src/cloudhome/tools/index.ts` (barrel — added `registerCloudhomeDistributedGenerateTool(server)`; **no upstream file touched** — the `src/tools/index.ts` registry hook from the `cloudhome_list_workers` entry already pulls in the whole `src/cloudhome/tools` barrel) — symbol `registerCloudhomeDistributedGenerateTool`; tool name `cloudhome_distributed_generate`.
  **What:** a new MCP fan-out tool that dispatches an API-format ComfyUI workflow across Cloudhome's ComfyUI-Distributed workers by POSTing to the master orchestrator's `POST /distributed/queue` — NEVER the plain `/prompt` route (which 400s on the delegate-only, model-less Cloudhome master; the exact repeated failure mode). Accepts `workflow` (API format, node ID → {class_type, inputs}, same shape as upstream `enqueue_workflow`) + `enabled_worker_ids: string[]` (from `cloudhome_list_workers`) + optional `master_url` / `client_id` / `delegate_master` / `trace_execution_id` / `skip_worker_precheck` / `probe_timeout_ms`. Returns the master `prompt_id` (+ `prompt_ids[]`), `worker_count`, and an honest account of `requested`/`dispatched`/`dropped_offline`/`unknown` worker IDs.
  **Payload schema (grounded LIVE against the running master, not docs):** `POST <master>/distributed/queue` with `{ prompt, client_id, enabled_worker_ids }` (verified against `robertvoy/ComfyUI-Distributed` `api/queue_request.py::parse_queue_request_payload` + a real live probe on `http://10.44.0.11:30188` that returned `{"prompt_id":"a440e233-…","worker_count":1,"auto_prepare_supported":true,"node_errors":{}}`). The master detects a distributed run by the presence of a `DistributedCollector` node in the prompt and dispatches to workers that hold the models; `DistributedSeed` + `DistributedModelName` (wildcard checkpoint passthrough, output type `*`) complete the proven pattern. `enabled_worker_ids` is the ONLY reliable worker-selection mechanism (the UI panel's `gpu_config.json` toggle is a read-only subPath mount).
  **Guard (the repeated-failure guard-rail):** submission ALWAYS goes through `/distributed/queue`, never `/prompt`; `enabled_worker_ids` is validated non-empty (zod `.min(1)` + runtime trim/filter → `ValidationError`); and the workflow is rejected with a structured `ValidationError` if it has NO `DistributedCollector` node (which would make the master fall back to plain local queueing and fail on the model-less master).
  **Graceful degradation:** requested workers are reachability-probed (`GET http://<host>:<port>/system_stats`, short timeout) against the live `/distributed/config` inventory before submission; offline ones are dropped and the job still dispatches to the reachable workers, with the dropped/unknown IDs reported. If NONE are reachable it returns a structured `ConnectionError` (no silent hang). `skip_worker_precheck` bypasses the local filter (master still skips offline workers itself).
  **Error handling:** master unreachable / POST failure → `ConnectionError`; non-2xx or non-JSON response from the master, or an empty/invalid `enabled_worker_ids` / non-distributed workflow → `ValidationError`; all via `errorToToolResult` (`isError: true`, structured) — never a throw. Matches upstream `src/utils/errors.ts` convention (same as `cloudhome_list_workers`).
  **LIVE EXECUTION PROOF (worker-history level, not just a 200):** master job `a440e233-b11b-4707-9262-78d5df954395` fanned out to Vega worker `vega64-altos-worker-02`, which ran worker prompt `dc0b27c3-f7f3-4d04-b879-030ba803e94b` (`is_worker: true`, `worker_id: vega64-altos-worker-02`, status **success**) and returned the image collected back on the master as `cloudhome-t6-probe_00001_.png` via `DistributedCollector` — the delegate-only master has NO local models, so that image could ONLY have been rendered on Vega. Mac peer was down at test time (expected/host-managed), so the single-worker (Vega) fan-out path is what got proven end-to-end. Evidence: `.omo/evidence/comfyui-mcp/t2.2-distributed-dispatch.txt` (cloudhome repo). — **upstream base SHA `fd159b53ff9e0c8068c449929f8037cc91dffb9d`**

- **2026-07-09** — `dist/**` (built artifact, force-added over `.gitignore`), `.gitignore` UNCHANGED — **launch-mechanism decision for the cloudhome MCP skill's `mcp:` stdio block** (plan Task 8, "Lock the launch mechanism and pin a tag").
  **Decision: Option (b) — commit the built `dist/` and pin tag `cloudhome-v0.1.0`.** Winning launch command:
  ```
  COMFYUI_URL=http://10.44.0.12:8189 npx -y github:rustybret/comfyui-mcp#cloudhome-v0.1.0
  ```
  **Why (a) pure `npx github:` with NO committed dist was REJECTED:** npm/npx only auto-run the `prepare` lifecycle script after `npm install`/`npx github:owner/repo#ref`; it does NOT run `build`. Upstream `package.json` has **no `prepare` script** — only `postinstall` (`node scripts/postinstall.mjs`, which merely copies the `model-settings.user.jsonc` template; it does NOT compile TypeScript). `build` is `tsc`, not a lifecycle hook. The `bin` entry is `dist/index.js`, and upstream `.gitignore`s `dist/`. So a fresh `npx github:` clone with no committed dist would have **no `dist/index.js`** → the launch fails with a missing-file error. Adding a `prepare` script would edit upstream `package.json`, which the boundary rule forbids (only ONE upstream edit is permitted — the `src/tools/index.ts` registry hook, already spent). Therefore (a)-pure is not viable without violating the boundary.
  **Why (b) works reproducibly:** upstream's `package.json` `files` whitelist already includes `"dist"`, so once `dist/` is committed on `fork/local` and tagged, `npx -y github:rustybret/comfyui-mcp#cloudhome-v0.1.0` clones the tag, runs `npm install` (deps only — the committed `dist/index.js` is the prebuilt `bin`, no build step needed at install time), and launches. This is the same shape as the README's documented `npx -y comfyui-mcp@latest`, just pinned to our fork tag instead of the npm registry. Reproducible from a clean environment with ZERO manual build.
  **Why NOT (c) local abs path (`node /Volumes/Topper2TB/Git/comfyui-mcp/dist/index.js`):** it always works (Task 2 proved it) but is the least portable — it hard-codes one machine's checkout path and silently drifts if the checkout is rebuilt/moved. Kept only as the documented last-resort fallback. (b) wins on portability + reproducibility.
  **dist committed = exact `npm run build` (`tsc`) output** off `fork/local` @ `9e191bf` source (rebuilt fresh immediately before commit, exit 0). Includes the two cloudhome tools (`dist/cloudhome/tools/{list-workers,distributed-generate}.js`) so the pinned launch exposes all 115 tools. `.gitignore` is deliberately left unchanged; `dist/` is force-added (`git add -f`) so only this branch tracks the artifact and upstream-merge hygiene on `main` is preserved.
  **Proven:** clean-env probe from `/tmp` (no reuse of the dev checkout's `node_modules`) spawned the MCP via the pinned `npx github:` command over real stdio JSON-RPC (`@modelcontextprotocol/sdk` `StdioClientTransport`) and `get_system_stats` returned live Vega data (`cuda:0 AMD Radeon RX Vega : native`). Evidence: `.omo/evidence/comfyui-mcp/t3.1-pinned-launch.txt` (cloudhome repo). — **upstream base SHA `fd159b53ff9e0c8068c449929f8037cc91dffb9d`**

- **2026-12-17** — `dist/services/{mermaid-converter,skill-cache,workflow-sections}.js{,.map}`, `dist/tools/workflow-visualize.js{,.map}` — refreshed committed `dist/` build output from `npm run build` (`tsc`) on `fork/local` (`v0.27.0`) so prebuilt `npx github:` artifacts include `e7ad73c` (`workflow-visualize` skill-cache category lookups) while preserving the strict zero-fork boundary (no upstream `ComfyUI`/`ComfyUI_frontend` fork or PR backports; only `src/cloudhome/*`, `CLOUDHOME_CHANGES.md`, `dist/`, and the single `src/tools/index.ts` hook diverge from `main`). Verified via `npm run lint` (`tsc --noEmit`) and Vitest unit suite (94/98 files, 1041 tests passing; only local-socket-bind transport tests skipped under sandbox `EPERM`). — **upstream base SHA `fd159b53ff9e0c8068c449929f8037cc91dffb9d`**

- **2026-12-20** — `src/cloudhome/tools/studio.ts` (new), `src/cloudhome/tools/studio-catalog.ts` (new), `src/cloudhome/tools/studio-upload.ts` (new), `src/cloudhome/tools/studio.test.ts` (new), `src/cloudhome/tools/index.ts` (barrel — added `registerCloudhomeStudioTool(server)`), `dist/cloudhome/tools/{index,studio,studio-catalog,studio-upload}.js{,.map}` (rebuilt) — symbol `registerCloudhomeStudioTool`; tool name `cloudhome_studio`.
  **What:** single schema-stable, action/verb-based MCP tool (`action: "discover" | "inspect" | "upload" | "run" | "status"`) for UC Art / Ultra Creative Studio workflows, App Mode definitions (`apps/uc_art_apps_manifest.json`), distributed input image uploads, and live worker model catalogs. Designed so Gemini MCP connectors never require manual delete-and-reconnect when workflows, apps, or models change: all discovery (`GET /userdata?dir=workflows&recurse=true`) and `COMBO` model choices are resolved live at call time, `upload` posts local images via multipart `POST /upload/image` to the master and fans out to reachable distributed workers (skipping wake-on-demand `mac-peer` by default unless `include_mac_peer: true` or explicitly listed in `enabled_worker_ids`), and `run` dynamically patches exposed inputs and dispatches via `POST /distributed/queue`. Zero upstream files touched (reuses the single `src/tools/index.ts` hook). — **upstream base SHA `fd159b53ff9e0c8068c449929f8037cc91dffb9d`**
