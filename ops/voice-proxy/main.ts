/**
 * omp-web realtime voice proxy daemon (issue #193).
 *
 * A plain Bun WebSocket relay between the browser (same-origin
 * `/api/voice/realtime-ws`) and the runtime-configured Voice Studio service
 * (`/ws/realtime`). Next.js route handlers cannot upgrade connections, so
 * the edge routes this one path to :5011 instead of the web server.
 *
 * Every connection is re-checked, in order:
 *  1. path     — anything but the proxy path is a 404.
 *  2. Origin   — browsers always send Origin on websocket handshakes; a
 *                missing Origin is rejected, and a present one must match
 *                the Host header (case-insensitive) → 403.
 *  3. session  — the request Cookie header (never Origin) is forwarded to
 *                the web server's own GET /api/auth/web-me; a sessionless
 *                user on an auth-enabled host is a 401.
 *  4. config   — the runtime Voice config (lib/voice-config-store.ts) is
 *                re-read per connection, so Settings changes apply without
 *                a restart; missing studio config is a 503.
 *  5. upgrade  — only genuine websocket handshakes are upgraded.
 *
 * The upstream connection carries `Authorization: Bearer <service key>`
 * (verified empirically: Bun's client WebSocket sends custom headers via
 * the options argument). Browser frames arriving before the upstream is
 * open are buffered (bounded) and flushed on open; close/error propagate
 * both directions, with a {"status":"error"} frame + close 1011 when the
 * upstream connection itself fails.
 *
 * Only own-service bootstrap uses env vars (host/port/web base); the
 * feature config lives in the runtime JSON file. Supervised by
 * release/systemd/omp-voice-proxy.service. `import.meta.main` guards the
 * startup so tests can import the helpers without binding a port.
 */
import type { Server, ServerWebSocket } from "bun";
import { getVoiceStudioConfig, type VoiceStudioConfig } from "../../lib/voice-config-store";

export const PROXY_PATH = "/api/voice/realtime-ws";

/** Guard against unbounded buffering while the upstream connection opens. */
export const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;

/** Close code for proxy-side failures (Voice Studio unreachable etc.). */
const PROXY_FAILURE_CLOSE_CODE = 1011;

export interface VoiceProxyOptions {
  host: string;
  port: number;
  /** Base URL of the local omp-web server used for the session check. */
  webBase: string;
}

interface UpstreamLink {
  socket: Bun.WebSocket;
  ready: boolean;
  /** Browser frames waiting for the upstream open, in arrival order. */
  buffer: (string | Uint8Array)[];
  bufferedBytes: number;
}

/**
 * Bun's client WebSocket accepts custom headers via the options argument
 * (runtime-verified against a local mock server); the service key travels
 * as `Authorization: Bearer`. With lib.dom loaded the global WebSocket
 * constructor is DOM-typed, so construct through Bun.WebSocket's shape.
 */
const BunWebSocket: new (
  url: string,
  options?: { headers?: Record<string, string> },
) => Bun.WebSocket = globalThis.WebSocket as unknown as typeof BunWebSocket;

interface ProxySocketData {
  studio: VoiceStudioConfig;
  link: UpstreamLink | null;
  /** Latched once the browser side is done; suppresses duplicate closes. */
  closed: boolean;
}

/** JSON error for rejected handshakes — same shape as the web error routes. */
export function jsonError(status: number, message: string): Response {
  return Response.json({ error: { message } }, { status });
}

/**
 * Origin gate: browsers always send Origin on a websocket handshake, so a
 * missing header means "not a browser" and is rejected. A present Origin
 * must have the same host as the request's Host header (case-insensitive).
 * Returns the rejection reason, or null when the origin is allowed.
 */
export function originCheckFailure(origin: string | null, host: string | null): string | null {
  if (!origin) return "Missing Origin header";
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return "Invalid Origin header";
  }
  if (!host || originHost.toLowerCase() !== host.toLowerCase()) {
    return "Cross-origin WebSocket rejected";
  }
  return null;
}

/** True only for genuine websocket upgrade handshakes. */
export function isWebSocketUpgrade(request: Request): boolean {
  const upgrade = request.headers.get("upgrade");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") return false;
  const connection = request.headers.get("connection") ?? "";
  return connection
    .toLowerCase()
    .split(",")
    .map((part) => part.trim())
    .includes("upgrade");
}

/**
 * Map a Voice Studio http(s) base URL onto its websocket endpoint, keeping
 * any path prefix and stripping trailing slashes. Non-http(s) bases are
 * invalid (the Settings PUT already enforces this; the daemon re-checks).
 */
export function toUpstreamWsUrl(studioUrl: string): string | null {
  const trimmed = studioUrl.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("http://")) {
    return `ws://${trimmed.slice("http://".length)}/ws/realtime`;
  }
  if (trimmed.startsWith("https://")) {
    return `wss://${trimmed.slice("https://".length)}/ws/realtime`;
  }
  return null;
}

export type WebSessionDecision = "allow" | "deny" | "unreachable";

/** Pure part of the session gate: a web-me payload becomes a decision. */
export function sessionDecisionFromWebMe(payload: unknown): WebSessionDecision {
  if (!payload || typeof payload !== "object") return "deny";
  const fields = payload as { user?: unknown; authRequired?: unknown };
  // Auth-disabled hosts answer authRequired:false (synthetic admin); on
  // auth-enabled hosts only a real user unlocks the relay. Junk denies.
  if (fields.authRequired === false) return "allow";
  if (fields.user) return "allow";
  return "deny";
}

/**
 * Forward the request Cookie header (never Origin) to the web server's own
 * GET /api/auth/web-me and decide from {user, authRequired}. A failed probe
 * (web server down, non-JSON) is "unreachable", never "allow".
 */
export async function checkWebSession(
  webBase: string,
  cookie: string | null,
): Promise<WebSessionDecision> {
  try {
    const response = await fetch(`${webBase.replace(/\/$/, "")}/api/auth/web-me`, {
      headers: cookie ? { cookie } : {},
    });
    if (!response.ok) return "unreachable";
    return sessionDecisionFromWebMe(await response.json());
  } catch {
    return "unreachable";
  }
}

/**
 * Report an upstream/proxy failure to the browser in the Voice Studio
 * status-frame shape, then close with 1011 (contract §3).
 */
function proxyFailure(ws: ServerWebSocket<ProxySocketData>, message: string): void {
  if (ws.data.closed) return;
  ws.data.closed = true;
  try {
    ws.send(JSON.stringify({ status: "error", error: message }));
  } catch {
    // socket already gone — the close below is best-effort too
  }
  try {
    ws.close(PROXY_FAILURE_CLOSE_CODE, message);
  } catch {
    // socket already gone
  }
}

function forwardUpstreamToBrowser(ws: ServerWebSocket<ProxySocketData>, data: unknown): void {
  try {
    if (typeof data === "string") {
      ws.send(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      ws.send(new Uint8Array(data));
      return;
    }
    if (data instanceof Uint8Array) {
      ws.send(data);
      return;
    }
    if (data instanceof Blob) {
      // binaryType "arraybuffer" makes this unreachable; kept as a safe
      // fallback so a frame is never silently dropped.
      void data.arrayBuffer().then((buffer) => {
        if (!ws.data.closed) ws.send(new Uint8Array(buffer));
      });
      return;
    }
    proxyFailure(ws, "Voice Studio sent an unsupported frame type");
  } catch {
    proxyFailure(ws, "Voice Studio connection failed");
  }
}

function handleOpen(ws: ServerWebSocket<ProxySocketData>): void {
  const data = ws.data;
  const upstreamUrl = toUpstreamWsUrl(data.studio.url);
  if (!upstreamUrl) {
    proxyFailure(ws, "Invalid Voice Studio URL");
    return;
  }

  let upstream: Bun.WebSocket;
  try {
    upstream = new BunWebSocket(upstreamUrl, {
      headers: { Authorization: `Bearer ${data.studio.key}` },
    });
  } catch (error) {
    proxyFailure(
      ws,
      `Cannot connect to Voice Studio: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    return;
  }

  const link: UpstreamLink = { socket: upstream, ready: false, buffer: [], bufferedBytes: 0 };
  data.link = link;
  upstream.binaryType = "arraybuffer";

  upstream.onopen = () => {
    link.ready = true;
    const pending = link.buffer;
    link.buffer = [];
    link.bufferedBytes = 0;
    for (const frame of pending) {
      try {
        link.socket.send(frame);
      } catch {
        proxyFailure(ws, "Voice Studio connection failed");
        return;
      }
    }
  };

  upstream.onmessage = (event: unknown) => {
    if (data.closed) return;
    // bun-types+lib.dom resolves Bun's onmessage event to a constructor
    // type without .data; at runtime it is the browser-shaped MessageEvent.
    forwardUpstreamToBrowser(ws, (event as MessageEvent).data);
  };

  upstream.onclose = (event) => {
    if (data.closed) return;
    data.closed = true;
    // Propagate the upstream close code/reason to the browser.
    try {
      ws.close(event.code, event.reason);
    } catch {
      ws.close(event.code);
    }
  };

  upstream.onerror = () => {
    proxyFailure(ws, "Voice Studio connection failed");
  };
}

function handleBrowserMessage(
  ws: ServerWebSocket<ProxySocketData>,
  message: string | Uint8Array,
): void {
  const data = ws.data;
  if (data.closed) return;
  const link = data.link;
  if (!link) return; // upstream creation failed; proxyFailure already closed us

  if (link.ready) {
    try {
      link.socket.send(message);
    } catch {
      proxyFailure(ws, "Voice Studio connection failed");
    }
    return;
  }

  // String length is a coarse UTF-16 count; control frames are tiny JSON,
  // so binary PCM (byteLength, exact) dominates the cap anyway.
  const bytes = typeof message === "string" ? message.length : message.byteLength;
  if (link.bufferedBytes + bytes > MAX_BUFFERED_BYTES) {
    proxyFailure(ws, "Voice Studio connection buffered too much data before it opened");
    return;
  }
  link.buffer.push(message);
  link.bufferedBytes += bytes;
}

function handleBrowserClose(
  ws: ServerWebSocket<ProxySocketData>,
  code: number,
  reason: string,
): void {
  const data = ws.data;
  if (data.closed) return;
  data.closed = true;
  const link = data.link;
  if (!link) return;
  // Propagate the browser close to the upstream (EOS flows as frames before
  // this, so the studio transcript lifecycle stays complete).
  try {
    link.socket.close(code, reason);
  } catch {
    try {
      link.socket.close();
    } catch {
      // already gone
    }
  }
}

async function handleHandshake(
  request: Request,
  server: Server<ProxySocketData>,
  webBase: string,
): Promise<Response | undefined> {
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return jsonError(404, "Not found");
  }
  if (pathname !== PROXY_PATH) return jsonError(404, "Not found");

  const originFailure = originCheckFailure(
    request.headers.get("origin"),
    request.headers.get("host"),
  );
  if (originFailure) return jsonError(403, originFailure);

  const session = await checkWebSession(webBase, request.headers.get("cookie"));
  if (session === "unreachable") return jsonError(502, "Session check failed");
  if (session === "deny") return jsonError(401, "Authentication required");

  // Hot config read per connection: Settings changes apply without a restart.
  const studio = getVoiceStudioConfig();
  if (!studio) {
    return jsonError(503, "Voice Studio is not configured (set the Voice backend in Settings → Voice).");
  }

  if (!isWebSocketUpgrade(request)) return jsonError(404, "Not found");
  if (server.upgrade(request, { data: { studio, link: null, closed: false } })) return undefined;
  return jsonError(500, "WebSocket upgrade failed");
}

export function startVoiceProxy(options: VoiceProxyOptions): Server<ProxySocketData> {
  return Bun.serve<ProxySocketData>({
    hostname: options.host,
    port: options.port,
    async fetch(request, server) {
      return handleHandshake(request, server, options.webBase);
    },
    websocket: {
      open: handleOpen,
      message: handleBrowserMessage,
      close: handleBrowserClose,
    },
  });
}

if (import.meta.main) {
  const host = process.env.OMP_VOICE_PROXY_HOST ?? "0.0.0.0";
  const port = Number(process.env.OMP_VOICE_PROXY_PORT ?? 5011);
  const webBase = process.env.OMP_VOICE_WEB_BASE ?? "http://127.0.0.1:5010";
  const server = startVoiceProxy({ host, port, webBase });
  console.log(`voice-proxy: listening on ${server.hostname}:${server.port} (web base ${webBase})`);
}
