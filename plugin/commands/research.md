---
description: Discover and rank ComfyUI custom node packs for a stated problem
argument-hint: Problem description (e.g. "better face detail" or "pose control")
---

# /comfy-research — Research ComfyUI Custom Node Packs

The user wants to discover, evaluate, and rank ComfyUI custom node packs that solve a specific image/video generation problem.

## Instructions

1. **Parse the argument.** The problem statement is: $ARGUMENTS
   - If empty, ask the user what capability or problem they want to solve.

2. **Delegate to `comfy-researcher`.** Launch the `comfy-researcher` agent (`plugin/agents/researcher.md`) with the user's problem statement:
   - Translate the problem into 2–4 concise ComfyUI Registry search queries (`mcp__comfyui__search_custom_nodes`).
   - Shortlist 3–6 candidate packs and inspect details (`mcp__comfyui__get_node_pack_details`).
   - For the strongest candidates, call `mcp__comfyui__generate_node_skill` (which uses the read-through skill cache under `~/.comfyui-mcp/skill-cache` unless `refresh: true` is needed).

3. **Report a ranked recommendation.** For each pack include:
   - Why it fits (or caveats/limitations)
   - Install command (`install_custom_node` with registry ID)
   - Short workflow integration note and prerequisite models

## Example

User: `/comfy-research "better face detail"`

Steps:
- Run `comfy-researcher` against registry queries for face detailing/inpainting
- Return a ranked list of packs with cached skill summaries and install commands
