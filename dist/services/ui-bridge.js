// UI bridge: a loopback WebSocket server the comfyui-mcp-panel pack connects
// to. The panel orchestrator calls `send(cmd)` and awaits the panel's
// rid-correlated reply — a background Claude agent drives the live ComfyUI
// graph over this bridge, with zero LLM API keys.
//
// MULTI-TAB: each ComfyUI browser tab holds its own connection, identified by
// a per-tab session id the panel sends in its `hello` frame (plus the open
// workflow's title, so the agent can tell tabs apart). Commands route by:
// explicit tab_id → the only connected tab → the tab the user most recently
// typed in → error listing connected tabs. Workflows are per-tab in ComfyUI,
// so there is no cross-tab state sync — just per-tab routing.
//
// Wire design ported from node-lab's mcp/bridge.ts (same author): every
// request is `{ rid, cmd, ...args }`; the panel replies `{ rid, ok, result }`
// or `{ rid, ok: false, error }`. Frames WITHOUT a rid are panel-initiated
// events (`hello`, `user_message`) and flow to `onPanelMessage`.
import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { logger } from "../utils/logger.js";
export const DEFAULT_BRIDGE_PORT = 9101;
export class UiBridge {
    /** Max EADDRINUSE retries before degrading to "panel unavailable". */
    static MAX_BIND_ATTEMPTS = 5;
    /** Backoff base; delays are 200, 400, 800, 1600, 3200ms (~6.2s total). */
    static BIND_RETRY_BASE_MS = 200;
    /** WebSocket keepalive: ping every 25s so a proxied connection (the cloudflared
     *  tunnel behind a secure wss:// bridge) is never idle long enough for Cloudflare
     *  to reap it (~100s idle timeout) during a long, quiet agent turn. Harmless on
     *  loopback. */
    static HEARTBEAT_MS = 25_000;
    /** Terminate a socket only after this many consecutive missed pongs (~50s of
     *  silence) — lenient enough that a briefly-backgrounded/throttled tab isn't
     *  falsely dropped, strict enough to reap a silently-dead tunnel connection. */
    static MAX_MISSED_PONGS = 2;
    wss = null;
    conns = new Map(); // tabId -> connection
    pending = new Map();
    portInUse = false;
    bindRetryTimer = null;
    heartbeatTimer = null;
    /** Consecutive missed pongs per socket — reset to 0 on each pong. */
    missedPongs = new WeakMap();
    port;
    /** When set, connections MUST present `?token=<token>` on the WS upgrade
     *  (constant-time compared). Used for the secure `wss://` bridge exposed over a
     *  cloudflared tunnel, where the endpoint is publicly reachable. null in the
     *  default loopback-only mode (no auth needed — not reachable off-box). */
    token;
    /** Bind host. Default loopback; a LAN/all-interfaces bind (0.0.0.0, a LAN IP)
     *  is allowed ONLY together with a token — panel #54: browsers on OTHER
     *  machines reaching a 24/7 server-side orchestrator. */
    host;
    /** Tab the user most recently typed in — the default command target. */
    lastActiveTabId = null;
    /** Resolves true once the port is bound, false if binding ultimately fails. */
    readyPromise = null;
    readyResolve = null;
    /** Called for panel-initiated frames (no rid): user messages, hellos. */
    onPanelMessage = null;
    constructor(port = DEFAULT_BRIDGE_PORT, token = null, host = "127.0.0.1") {
        this.port = port;
        this.token = token;
        this.host = host;
        if (!isLoopbackBindHost(host) && !token) {
            // The bridge drives the live canvas + agent; exposing it beyond loopback
            // without auth is never acceptable — refuse loudly at construction.
            throw new Error(`UiBridge: refusing to bind the panel bridge on non-loopback host "${host}" without a token. ` +
                `Set COMFYUI_MCP_BRIDGE_TOKEN (or let the orchestrator generate one).`);
        }
    }
    /** Constant-time token check for the WS upgrade. Always true when no token is
     *  configured (loopback mode). Length-mismatch short-circuits before the
     *  timing-safe compare (which requires equal-length buffers). */
    tokenOk(provided) {
        if (!this.token)
            return true;
        const a = Buffer.from(provided);
        const b = Buffer.from(this.token);
        return a.length === b.length && timingSafeEqual(a, b);
    }
    start() {
        this.portInUse = false;
        this.readyPromise = new Promise((resolve) => {
            this.readyResolve = resolve;
        });
        this.attemptListen(0);
    }
    /**
     * WebSocket keepalive. Every HEARTBEAT_MS, ping each live socket so a proxied
     * connection (cloudflared tunnel) never sits idle long enough for Cloudflare to
     * reap it during a long, quiet agent turn — the root cause of "intermittent
     * connection and drops" on the secure wss:// bridge. A socket that misses
     * MAX_MISSED_PONGS pings in a row is treated as dead and terminated so the panel
     * reconnects onto a clean socket. The timer is unref'd so it never keeps the
     * process alive on its own.
     */
    startHeartbeat() {
        if (this.heartbeatTimer)
            return;
        this.heartbeatTimer = setInterval(() => {
            const wss = this.wss;
            if (!wss)
                return;
            for (const sock of wss.clients) {
                const missed = this.missedPongs.get(sock) ?? 0;
                if (missed >= UiBridge.MAX_MISSED_PONGS) {
                    try {
                        sock.terminate();
                    }
                    catch {
                        // already gone
                    }
                    continue;
                }
                this.missedPongs.set(sock, missed + 1);
                try {
                    sock.ping();
                }
                catch {
                    // socket mid-close — the next tick's terminate/close handler cleans up
                }
            }
        }, UiBridge.HEARTBEAT_MS);
        this.heartbeatTimer.unref?.();
    }
    /**
     * Resolves true once the bridge port is bound, false if it ultimately can't
     * bind (port held by another process). Lets a caller that *must* own the port
     * — the panel orchestrator — fail loudly instead of running uselessly.
     */
    whenReady() {
        return this.readyPromise ?? Promise.resolve(this.wss !== null);
    }
    /**
     * Bind the loopback bridge port, retrying briefly on EADDRINUSE. A fast
     * `/mcp` reconnect can race the previous session's bridge before the OS has
     * released the port; rather than degrade immediately we back off and retry,
     * so the common restart case self-heals. Non-blocking — this never delays
     * MCP stdio startup, which is what matters for the client's init timeout.
     */
    attemptListen(attempt) {
        // Loopback by default — this drives the user's live editor. Two ways it can
        // be reachable off-box, BOTH token-gated on the WS upgrade:
        //   • secure mode: loopback bind fronted by a cloudflared wss:// tunnel
        //   • LAN mode (panel #54): a non-loopback bind host, for a 24/7 server-side
        //     orchestrator; the constructor enforces token-with-non-loopback.
        const wss = new WebSocketServer({
            port: this.port,
            host: this.host,
            verifyClient: this.token
                ? (info, cb) => {
                    let provided = "";
                    try {
                        provided =
                            new URL(info.req.url ?? "/", "http://127.0.0.1").searchParams.get("token") ?? "";
                    }
                    catch {
                        provided = "";
                    }
                    if (this.tokenOk(provided))
                        return cb(true);
                    logger.warn("[ui-bridge] rejected a bridge connection with a missing/invalid token");
                    cb(false, 401, "Unauthorized");
                }
                : undefined,
        });
        wss.on("listening", () => {
            this.portInUse = false;
            this.wss = wss;
            logger.info(`[ui-bridge] listening on ws://${this.host}:${this.port}${this.token ? " (token-gated)" : ""}`);
            this.startHeartbeat();
            this.readyResolve?.(true);
            this.readyResolve = null;
        });
        wss.on("error", (err) => {
            if (err.code === "EADDRINUSE") {
                // Discard this server; a fresh one is created per retry.
                try {
                    wss.close();
                }
                catch {
                    // Nothing bound to clean up.
                }
                if (attempt < UiBridge.MAX_BIND_ATTEMPTS) {
                    const delay = UiBridge.BIND_RETRY_BASE_MS * 2 ** attempt;
                    logger.warn(`[ui-bridge] port ${this.port} in use — a previous session may still be releasing it; retrying in ${delay}ms (attempt ${attempt + 1}/${UiBridge.MAX_BIND_ATTEMPTS})`);
                    this.bindRetryTimer = setTimeout(() => {
                        this.bindRetryTimer = null;
                        this.attemptListen(attempt + 1);
                    }, delay);
                    return;
                }
                this.portInUse = true;
                logger.warn(`[ui-bridge] port ${this.port} still in use after ${UiBridge.MAX_BIND_ATTEMPTS} attempts — another comfyui-mcp session likely owns the panel. This session's MCP tools still work, but panel_* commands are unavailable until that session exits.`);
                this.readyResolve?.(false);
                this.readyResolve = null;
            }
            else if (this.wss) {
                // We had successfully bound (listening) and the server errored AFTER
                // startup — the port/bridge is gone and can't recover in-process. Exit so
                // the panel pack respawns a CLEAN orchestrator instead of leaving a zombie
                // (process alive, bridge dead → panel can't reconnect). This was a root
                // cause of "the panel agent will no longer reconnect."
                logger.error(`[ui-bridge] fatal: server error after startup (${err.message}) — exiting so a fresh orchestrator can take over`);
                this.wss = null;
                process.exit(1);
            }
            else {
                logger.error(`[ui-bridge] server error: ${err.message}`);
                // Never reached "listening" — unblock any whenReady() waiter.
                this.readyResolve?.(false);
                this.readyResolve = null;
            }
        });
        wss.on("connection", (sock) => {
            // Keepalive bookkeeping for the SERVER-LEVEL heartbeat loop, which only
            // iterates real wss.clients (relay-mediated shim connections aren't real
            // sockets bound by this server, so they're intentionally excluded — see
            // relay-client.ts / the relay README for why that's believed low-risk).
            this.missedPongs.set(sock, 0);
            sock.on("pong", () => this.missedPongs.set(sock, 0));
            this.handleConnection(sock);
        });
    }
    /**
     * Attach a non-loopback panel connection — used by the relay client
     * (relay-client.ts) to feed a relay-multiplexed panel-tab connection into the
     * exact same hello/rid/tab-routing logic a direct loopback socket gets. From
     * here on the relay shim is indistinguishable from a real connection.
     */
    attachRelayConnection(sock) {
        this.handleConnection(sock);
    }
    handleConnection(sock) {
        // The connection is anonymous until its hello frame names a tab id.
        let tabId = null;
        sock.on("message", (buf) => {
            const raw = String(buf);
            let msg;
            try {
                msg = JSON.parse(raw);
            }
            catch {
                logger.warn("[ui-bridge] dropping malformed frame from panel");
                return;
            }
            // Hello: register (or refresh) this connection under its tab id.
            if (msg.type === "hello" && typeof msg.tab_id === "string") {
                tabId = msg.tab_id;
                const existing = this.conns.get(tabId);
                if (existing && existing.sock !== sock) {
                    // Same tab reconnected (reload) — supersede the stale socket.
                    try {
                        existing.sock.close();
                    }
                    catch {
                        // Already gone.
                    }
                }
                this.conns.set(tabId, {
                    sock,
                    tabId,
                    title: typeof msg.title === "string" && msg.title ? msg.title : "untitled",
                    connectedAt: existing?.connectedAt ?? new Date().toISOString(),
                });
                logger.info(`[ui-bridge] panel tab connected: ${tabId.slice(0, 8)} (“${this.conns.get(tabId)?.title}”) — ${this.conns.size} tab(s) total`);
                this.onPanelMessage?.(msg);
                return;
            }
            const rid = typeof msg.rid === "string" ? msg.rid : undefined;
            if (rid) {
                const p = this.pending.get(rid);
                if (!p)
                    return; // late reply for a timed-out command
                clearTimeout(p.timer);
                this.pending.delete(rid);
                if (msg.ok) {
                    p.resolve(msg.result);
                }
                else {
                    p.reject(new Error(String(msg.error ?? "panel reported an error")));
                }
                return;
            }
            // Lightweight title update — keep the tab's title fresh
            // WITHOUT re-greeting. The panel sends this on title mutations instead of
            // a full hello, so a graph build / run progress doesn't spam greetings.
            if (msg.type === "title" && tabId) {
                const conn = this.conns.get(tabId);
                if (conn && typeof msg.title === "string" && msg.title)
                    conn.title = msg.title;
                return;
            }
            // Panel-initiated event. Stamp the tab and track activity.
            if (typeof msg.type === "string") {
                if (tabId) {
                    msg.tab_id = tabId;
                    msg.title = this.conns.get(tabId)?.title;
                    if (msg.type === "user_message")
                        this.lastActiveTabId = tabId;
                }
                this.onPanelMessage?.(msg);
            }
        });
        sock.on("close", () => {
            if (tabId && this.conns.get(tabId)?.sock === sock) {
                this.conns.delete(tabId);
                if (this.lastActiveTabId === tabId)
                    this.lastActiveTabId = null;
                logger.info(`[ui-bridge] panel tab disconnected: ${tabId.slice(0, 8)} — ${this.conns.size} tab(s) remain`);
            }
            // Reject any in-flight commands that were bound to this socket.
            for (const [rid, p] of this.pending) {
                if (p.sock === sock) {
                    clearTimeout(p.timer);
                    p.reject(new Error("panel tab disconnected mid-command"));
                    this.pending.delete(rid);
                }
            }
        });
    }
    connected() {
        return this.conns.size > 0;
    }
    /** All currently connected tabs, most recent hello last. */
    tabs() {
        return Array.from(this.conns.values()).map((c) => ({
            tab_id: c.tabId,
            title: c.title,
            connected_at: c.connectedAt,
        }));
    }
    status() {
        if (this.portInUse) {
            return `port ${this.port} is held by another comfyui-mcp session — close that session (or whatever owns the port) and reconnect`;
        }
        if (this.conns.size === 0) {
            return "no panel connected — open ComfyUI with the comfyui-mcp-panel pack installed and check the Agent sidebar tab";
        }
        const lines = this.tabs().map((t) => `- tab ${t.tab_id.slice(0, 8)} “${t.title}”${t.tab_id === this.lastActiveTabId ? " (last active)" : ""}`);
        return `${this.conns.size} panel tab(s) connected:\n${lines.join("\n")}`;
    }
    /** Resolve which tab a command should go to. */
    resolveTarget(tabId) {
        if (tabId) {
            // Accept full ids or unambiguous prefixes (status shows 8-char ids).
            const exact = this.conns.get(tabId);
            if (exact)
                return exact;
            const prefixed = Array.from(this.conns.values()).filter((c) => c.tabId.startsWith(tabId));
            if (prefixed.length === 1)
                return prefixed[0];
            throw new Error(prefixed.length > 1
                ? `tab_id "${tabId}" is ambiguous — matches ${prefixed.length} tabs`
                : `no connected tab with id "${tabId}". Connected: ${this.tabs()
                    .map((t) => `${t.tab_id.slice(0, 8)} (“${t.title}”)`)
                    .join(", ") || "none"}`);
        }
        if (this.conns.size === 1) {
            return this.conns.values().next().value;
        }
        if (this.lastActiveTabId && this.conns.has(this.lastActiveTabId)) {
            return this.conns.get(this.lastActiveTabId);
        }
        if (this.conns.size === 0) {
            throw new Error(`Panel not reachable: ${this.status()}`);
        }
        throw new Error(`Multiple panel tabs are connected and none is "last active" — pass tab_id. ${this.status()}`);
    }
    send(cmd, opts = {}) {
        const timeoutMs = opts.timeoutMs ?? 6000;
        let conn;
        try {
            conn = this.resolveTarget(opts.tabId);
        }
        catch (err) {
            return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
        if (conn.sock.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error(`Panel tab ${conn.tabId.slice(0, 8)} is not open`));
        }
        const rid = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(rid);
                reject(new Error(`Panel tab ${conn.tabId.slice(0, 8)} did not reply to "${cmd.cmd}" within ${timeoutMs} ms — the ComfyUI tab may be backgrounded or frozen`));
            }, timeoutMs);
            const pending = { resolve, reject, timer, sock: conn.sock };
            this.pending.set(rid, pending);
            try {
                conn.sock.send(JSON.stringify({ rid, ...cmd }));
            }
            catch (err) {
                clearTimeout(timer);
                this.pending.delete(rid);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
    /** Push a fire-and-forget frame. Targeted when tabId given, else broadcast.
     *  Truly fire-and-forget: if the target tab has gone, this no-ops (returns 0)
     *  rather than throwing — a throw here becomes an unhandled rejection in the
     *  async push call sites and would crash the orchestrator. */
    push(frame, tabId) {
        let sent = 0;
        let targets;
        if (tabId) {
            try {
                targets = [this.resolveTarget(tabId)];
            }
            catch {
                return 0; // tab not connected — nothing to push to
            }
        }
        else {
            targets = Array.from(this.conns.values());
        }
        for (const conn of targets) {
            if (conn.sock.readyState !== WebSocket.OPEN)
                continue;
            try {
                conn.sock.send(JSON.stringify(frame));
                sent += 1;
            }
            catch {
                // Tab mid-disconnect — drop.
            }
        }
        return sent;
    }
    async stop() {
        if (this.bindRetryTimer) {
            clearTimeout(this.bindRetryTimer);
            this.bindRetryTimer = null;
        }
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        for (const [rid, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error("bridge stopped"));
            this.pending.delete(rid);
        }
        for (const conn of this.conns.values()) {
            try {
                conn.sock.close();
            }
            catch {
                // Already gone.
            }
        }
        this.conns.clear();
        await new Promise((resolve) => {
            if (!this.wss)
                return resolve();
            this.wss.close(() => resolve());
        });
        this.wss = null;
    }
}
/** Bind-host classification for the guard above. `0.0.0.0`/`::` are exposure
 *  (all interfaces), so they are NOT loopback for this purpose. */
export function isLoopbackBindHost(host) {
    const h = host.trim().toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
}
// Module-level singleton (the last bridge started in this process).
let bridgeInstance = null;
export function startUiBridge(port, token, host) {
    if (!bridgeInstance) {
        bridgeInstance = new UiBridge(port ??
            (Number(process.env.COMFYUI_MCP_BRIDGE_PORT) || DEFAULT_BRIDGE_PORT), token ?? null, host ?? "127.0.0.1");
        bridgeInstance.start();
    }
    return bridgeInstance;
}
export function getUiBridge() {
    return bridgeInstance;
}
//# sourceMappingURL=ui-bridge.js.map