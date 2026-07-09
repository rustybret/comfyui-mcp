# src/cloudhome/

This directory contains **all cloudhome-authored code** layered on top of the
upstream `artokun/comfyui-mcp` fork.

## Purpose

Everything cloudhome adds lives here — isolated from upstream's `src/` tree — so a
reviewer can diff ours-vs-upstream cleanly by directory:

```
git diff main..fork/local --stat
```

Upstream source files (anything under `src/` outside this `src/cloudhome/`
subdirectory) are **never edited** except for a single, documented
tool-registration hook in the tool registry. Every such change is recorded in
`CLOUDHOME_CHANGES.md` at the repo root.

## Branch model

- `main` — pristine, fast-forward-only mirror of `upstream/main`. Never committed to.
- `fork/local` — the cloudhome working branch. All additions land here.

See `CLOUDHOME_CHANGES.md` for the full audit trail.
