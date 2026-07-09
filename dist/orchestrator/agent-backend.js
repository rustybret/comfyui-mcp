// Agent backend port — the provider-neutral seam that lets the panel orchestrator
// run on different agent providers (Claude Agent SDK today, OpenAI Codex next) via
// dependency injection. See docs/design/agent-backend-injection.md.
//
// PanelAgent keeps the orchestration (queue, turn-gate, bridge push, rewind-anchor
// tracking, self-restart) and delegates the provider-specific bits — opening a
// session, normalizing the provider's message stream to canonical AgentEvents,
// interrupt, model enumeration, session resume/fork — to an injected AgentBackend.
/** Capability descriptor for the Claude Agent SDK backend. */
export const CLAUDE_CAPABILITIES = {
    persistentChannel: true,
    streamingDeltas: true,
    interruptMidTurn: true,
    forkAtAnchor: true,
    inProcessMcp: true,
    modelEnumeration: true,
    slashCommands: true,
    hooks: true,
    vision: true, // resolves image refs to inline base64 blocks (shapeTurn)
};
/** Capability descriptor for the Codex app-server backend (Phase 2). */
export const CODEX_CAPABILITIES = {
    persistentChannel: true, // thread + turn/start (resume by threadId)
    streamingDeltas: true,
    interruptMidTurn: true, // turn/interrupt
    forkAtAnchor: false, // thread/resume is whole-thread only (for now)
    inProcessMcp: false, // config-declared MCP servers only
    modelEnumeration: true, // config/read
    slashCommands: false,
    hooks: false,
    vision: true, // gpt-5.5 sees images; delivered as `localImage` turn input items
};
/** Capability descriptor for the Gemini CLI ACP backend (Agent Client Protocol).
 *  Mirrors the Codex posture: a persistent session over a JSON-RPC-over-stdio
 *  client, streaming deltas + tool calls, interrupt via `session/cancel`, and
 *  config-declared MCP servers (no in-process SDK MCP). forkAtAnchor is false —
 *  ACP `session/load` is whole-session only, with no per-turn rewind anchor. */
export const GEMINI_CAPABILITIES = {
    persistentChannel: true, // session/new + repeated session/prompt
    streamingDeltas: true, // session/update agent_message_chunk / agent_thought_chunk
    interruptMidTurn: true, // session/cancel
    forkAtAnchor: false, // session/load is whole-session only (no anchor fork)
    inProcessMcp: false, // ACP session/new declares config MCP servers only
    modelEnumeration: true, // static catalog (gemini-2.5-pro / -flash) — ACP exposes no catalog
    slashCommands: false,
    hooks: false,
    vision: true, // gemini-2.5 sees images; delivered as inline base64 image ContentBlocks
};
/** Capability descriptor for the Ollama local-LLM backend (issue #97's panel
 *  phase). Ollama is a stateless HTTP daemon, so the backend owns the whole
 *  agentic loop itself (stream /api/chat, dispatch tool calls, repeat) and
 *  keeps the conversation history in-memory — persistentChannel is true from
 *  the panel's perspective, but forkAtAnchor is out. Vision is false for now:
 *  most small tool-calling models are text-only, and a mixed field (gemma4 has
 *  vision, qwen3 doesn't) would fail unpredictably mid-conversation. */
export const OLLAMA_CAPABILITIES = {
    persistentChannel: true, // in-memory history + repeated /api/chat
    streamingDeltas: true, // NDJSON chunk stream
    interruptMidTurn: true, // AbortController on the in-flight fetch
    forkAtAnchor: false,
    inProcessMcp: false, // MCP clients internally; the model sees the 6-tool router
    modelEnumeration: true, // GET /api/tags (locally pulled models)
    slashCommands: false,
    hooks: false,
    vision: false,
};
//# sourceMappingURL=agent-backend.js.map