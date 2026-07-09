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

- _(none yet — boundary established; additions to be recorded by later tasks)_
