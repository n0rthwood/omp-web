import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

const store = await jiti.import("../../lib/voice-config-store.ts");
const proxy = await jiti.import("./main.ts");

const SAVED_ENV = {
  OMP_WEB_VOICE_CONFIG_FILE: process.env.OMP_WEB_VOICE_CONFIG_FILE,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function freshConfigFile() {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-voice-proxy-"));
  const path = join(dir, "omp-web-voice.json");
  process.env.OMP_WEB_VOICE_CONFIG_FILE = path;
  return { dir, path };
}

function cleanupServer(server) {
  try {
    server.stop(true);
  } catch {
    // already gone
  }
}

function waitFor(predicate, timeoutMs = 5000, label = "condition") {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      let ready = false;
      try {
        ready = predicate();
      } catch {
        ready = false;
      }
      if (ready) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`waitFor timeout: ${label}`));
      }
    }, 20);
  });
}

test("jsonError uses the frozen {error:{message}} shape", async () => {
  const response = proxy.jsonError(403, "nope");
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: { message: "nope" } });
});

test("originCheckFailure: browsers always send Origin and it must match Host", () => {
  assert.equal(proxy.originCheckFailure("http://localhost:5011", "localhost:5011"), null);
  // Case-insensitive host comparison.
  assert.equal(proxy.originCheckFailure("http://LOCALHOST:5011", "localhost:5011"), null);
  assert.equal(proxy.originCheckFailure("http://localhost:5011", null), "Cross-origin WebSocket rejected");
  assert.equal(proxy.originCheckFailure("http://evil.example:5011", "localhost:5011"), "Cross-origin WebSocket rejected");
  assert.equal(proxy.originCheckFailure("http://localhost:5011", "localhost:9999"), "Cross-origin WebSocket rejected");
  assert.equal(proxy.originCheckFailure(null, "localhost:5011"), "Missing Origin header");
  assert.equal(proxy.originCheckFailure("not-a-url", "localhost:5011"), "Invalid Origin header");
});

test("isWebSocketUpgrade accepts only genuine websocket handshakes", () => {
  const upgrade = (upgradeHeader, connectionHeader) =>
    new Request("http://localhost/ws", {
      headers: {
        ...(upgradeHeader !== undefined ? { upgrade: upgradeHeader } : {}),
        ...(connectionHeader !== undefined ? { connection: connectionHeader } : {}),
      },
    });

  assert.equal(proxy.isWebSocketUpgrade(upgrade("websocket", "Upgrade")), true);
  assert.equal(proxy.isWebSocketUpgrade(upgrade("WebSocket", "keep-alive, Upgrade")), true);
  assert.equal(proxy.isWebSocketUpgrade(upgrade("websocket", "keep-alive")), false);
  assert.equal(proxy.isWebSocketUpgrade(upgrade("websocket")), false);
  assert.equal(proxy.isWebSocketUpgrade(upgrade(undefined, "Upgrade")), false);
  assert.equal(proxy.isWebSocketUpgrade(upgrade("h2c", "Upgrade")), false);
});

test("toUpstreamWsUrl maps the studio http(s) base onto /ws/realtime", () => {
  assert.equal(proxy.toUpstreamWsUrl("http://127.0.0.1:8320"), "ws://127.0.0.1:8320/ws/realtime");
  assert.equal(proxy.toUpstreamWsUrl("http://127.0.0.1:8320/"), "ws://127.0.0.1:8320/ws/realtime");
  assert.equal(proxy.toUpstreamWsUrl("https://164.example.cn/voice"), "wss://164.example.cn/voice/ws/realtime");
  assert.equal(proxy.toUpstreamWsUrl("https://164.example.cn/voice/"), "wss://164.example.cn/voice/ws/realtime");
  assert.equal(proxy.toUpstreamWsUrl("  http://studio.local:8320  "), "ws://studio.local:8320/ws/realtime");
  assert.equal(proxy.toUpstreamWsUrl("ftp://studio.local:8320"), null);
  assert.equal(proxy.toUpstreamWsUrl(""), null);
  assert.equal(proxy.toUpstreamWsUrl("studio.local:8320"), null);
});

test("sessionDecisionFromWebMe: authRequired:false or a real user allow, junk denies", () => {
  assert.equal(proxy.sessionDecisionFromWebMe({ user: { username: "t" }, authRequired: true }), "allow");
  assert.equal(proxy.sessionDecisionFromWebMe({ user: null, authRequired: false }), "allow");
  assert.equal(proxy.sessionDecisionFromWebMe({ user: null, authRequired: true }), "deny");
  assert.equal(proxy.sessionDecisionFromWebMe({ user: null }), "deny");
  assert.equal(proxy.sessionDecisionFromWebMe({}), "deny");
  assert.equal(proxy.sessionDecisionFromWebMe(null), "deny");
  assert.equal(proxy.sessionDecisionFromWebMe("garbage"), "deny");
});

/** Mock of the web server's GET /api/auth/web-me, cookie-gated. */
function startMockWebMe({ validCookie }) {
  const probes = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (pathname !== "/api/auth/web-me") return new Response("not found", { status: 404 });
      const cookie = req.headers.get("cookie") ?? "";
      const authed = cookie.includes(validCookie);
      probes.push({ cookie });
      return Response.json({ user: authed ? { username: "tester", role: "admin" } : null, authRequired: true });
    },
  });
  return { server, probes, url: `http://127.0.0.1:${server.port}` };
}

/** Mock of the Voice Studio /ws/realtime endpoint; captures the relayed traffic. */
function startMockStudio() {
  const seen = { authorization: null, messages: [] };
  const server = Bun.serve({
    port: 0,
    async fetch(req, serverRef) {
      if (new URL(req.url).pathname !== "/ws/realtime") {
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      if (serverRef.upgrade(req, { data: { authorization: req.headers.get("authorization") } })) return;
      return Response.json({ error: { message: "not ws" } }, { status: 404 });
    },
    websocket: {
      open(ws) {
        seen.authorization = ws.data.authorization;
        ws.send(JSON.stringify({ status: "connected" }));
      },
      message(ws, message) {
        if (typeof message === "string") {
          seen.messages.push({ text: message });
          if (message === "EOS") {
            ws.send(JSON.stringify({ status: "done" }));
            ws.close(1000, "finished");
          }
          return;
        }
        seen.messages.push({ bytes: message.byteLength });
        ws.send(message); // echo binary back through the relay
      },
      close() {},
    },
  });
  return { server, seen, url: `http://127.0.0.1:${server.port}` };
}

/** A browser-like websocket client: explicit Origin + session cookie. */
function proxySocket(proxyPort, path = proxy.PROXY_PATH) {
  const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}${path}`, {
    headers: {
      Origin: `http://127.0.0.1:${proxyPort}`,
      Cookie: "voice_session=cookie-abc",
    },
  });
  ws.binaryType = "arraybuffer";
  const received = [];
  const closeEvent = { current: null };
  ws.onmessage = (event) => {
    received.push(typeof event.data === "string" ? { text: JSON.parse(event.data) } : { bytes: event.data.byteLength });
  };
  ws.onclose = (event) => {
    closeEvent.current = { code: event.code, reason: event.reason };
  };
  const opened = new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("client websocket failed"));
  });
  return { ws, received, closeEvent, opened };
}

test("handshake guards: path, origin, session, config and non-upgrade requests", async (t) => {
  t.after(restoreEnv);
  const { dir } = freshConfigFile();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const webMe = startMockWebMe({ validCookie: "voice_session=cookie-abc" });
  t.after(() => cleanupServer(webMe.server));
  const studio = startMockStudio();
  t.after(() => cleanupServer(studio.server));

  store.writeVoiceConfig({ studio: { url: studio.url, key: "svc-key-123" } });

  const proxyServer = proxy.startVoiceProxy({
    host: "127.0.0.1",
    port: 0,
    webBase: webMe.url,
  });
  t.after(() => cleanupServer(proxyServer));
  const base = `http://127.0.0.1:${proxyServer.port}`;
  const probe = (pathname, { origin, cookie } = {}) => {
    const headers = {};
    if (origin) headers.origin = origin;
    if (cookie !== undefined) headers.cookie = cookie;
    return fetch(`${base}${pathname}`, { headers });
  };
  const validCookie = "voice_session=cookie-abc";

  // 1. Path gate: anything else is a 404 before any other check.
  const wrongPath = await probe("/api/voice/other-ws", { origin: base });
  assert.equal(wrongPath.status, 404);
  assert.deepEqual(await wrongPath.json(), { error: { message: "Not found" } });

  // 2. Origin gate: browsers send Origin; it must match the Host.
  const noOrigin = await probe(proxy.PROXY_PATH);
  assert.equal(noOrigin.status, 403);
  assert.match((await noOrigin.json()).error.message, /Missing Origin/);
  const evilOrigin = await probe(proxy.PROXY_PATH, { origin: "http://evil.example:1", cookie: validCookie });
  assert.equal(evilOrigin.status, 403);
  assert.match((await evilOrigin.json()).error.message, /Cross-origin/);

  // 3. Session gate: auth-enabled host without a valid session cookie.
  const noCookie = await probe(proxy.PROXY_PATH, { origin: base });
  assert.equal(noCookie.status, 401);
  assert.match((await noCookie.json()).error.message, /Authentication required/);

  // 4. Config gate: valid session but no studio config on disk (hot read).
  store.writeVoiceConfig({});
  const noConfig = await probe(proxy.PROXY_PATH, { origin: base, cookie: validCookie });
  assert.equal(noConfig.status, 503);
  assert.match((await noConfig.json()).error.message, /Voice Studio is not configured/);

  // 5. Non-upgrade requests that pass every guard are still 404.
  store.writeVoiceConfig({ studio: { url: studio.url, key: "svc-key-123" } });
  const notWs = await probe(proxy.PROXY_PATH, { origin: base, cookie: validCookie });
  assert.equal(notWs.status, 404);

  // 6. A dead web-me upstream is a 502, never a silent allow.
  const deadProxy = proxy.startVoiceProxy({
    host: "127.0.0.1",
    port: 0,
    webBase: "http://127.0.0.1:1",
  });
  t.after(() => cleanupServer(deadProxy));
  const deadProbe = await fetch(`http://127.0.0.1:${deadProxy.port}${proxy.PROXY_PATH}`, {
    headers: { origin: `http://127.0.0.1:${deadProxy.port}`, cookie: validCookie },
  });
  assert.equal(deadProbe.status, 502);
  assert.match((await deadProbe.json()).error.message, /Session check failed/);
});

test("realtime relay: browser session reaches the studio upstream both ways", async (t) => {
  t.after(restoreEnv);
  const { dir } = freshConfigFile();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const webMe = startMockWebMe({ validCookie: "voice_session=cookie-abc" });
  t.after(() => cleanupServer(webMe.server));
  const studio = startMockStudio();
  t.after(() => cleanupServer(studio.server));

  store.writeVoiceConfig({ studio: { url: studio.url, key: "svc-key-123" } });

  const proxyServer = proxy.startVoiceProxy({
    host: "127.0.0.1",
    port: 0,
    webBase: webMe.url,
  });
  t.after(() => cleanupServer(proxyServer));

  // The cookie gate sees the forwarded cookie and nothing else.
  assert.equal(webMe.probes.length, 0);

  const client = proxySocket(proxyServer.port);
  const allDone = (async () => {
    await client.opened;
    // Sent immediately on open: the proxy must buffer until the upstream
    // socket is open, then flush in order (language frame first).
    client.ws.send(JSON.stringify({ language: "Chinese", system_prompt: "" }));
    client.ws.send(new Uint8Array(5120));
    client.ws.send("EOS");
    await waitFor(() => client.closeEvent.current !== null, 5000, "browser close");
  })();

  await allDone;

  // The upstream received the service key via the Bun client WS headers
  // (Authorization: Bearer) — the core §3 contract.
  assert.equal(studio.seen.authorization, "Bearer svc-key-123");

  // Browser → studio: the buffered frames arrived in order.
  const texts = studio.seen.messages.filter((m) => "text" in m).map((m) => m.text);
  assert.deepEqual(texts, [
    JSON.stringify({ language: "Chinese", system_prompt: "" }),
    "EOS",
  ]);
  assert.deepEqual(
    studio.seen.messages.filter((m) => "bytes" in m),
    [{ bytes: 5120 }],
  );

  // Studio → browser: status frames and the binary echo pass through.
  assert.ok(client.received.some((m) => m.text?.status === "connected"), "connected frame relayed");
  assert.ok(client.received.some((m) => m.text?.status === "done"), "done frame relayed");
  assert.ok(client.received.some((m) => m.bytes === 5120), "binary echo relayed");

  // Upstream close propagates to the browser with code and reason.
  assert.equal(client.closeEvent.current.code, 1000);
  assert.equal(client.closeEvent.current.reason, "finished");
});

test("upstream failure: browser gets a status error frame, then close 1011", async (t) => {
  t.after(restoreEnv);
  const { dir } = freshConfigFile();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const webMe = startMockWebMe({ validCookie: "voice_session=cookie-abc" });
  t.after(() => cleanupServer(webMe.server));

  // Config points at a port nothing listens on; the config gate passes,
  // the upstream connect fails.
  store.writeVoiceConfig({ studio: { url: "http://127.0.0.1:1", key: "svc-key-123" } });

  const proxyServer = proxy.startVoiceProxy({ host: "127.0.0.1", port: 0, webBase: webMe.url });
  t.after(() => cleanupServer(proxyServer));

  const client = proxySocket(proxyServer.port);
  await client.opened;
  client.ws.send(JSON.stringify({ language: "Chinese", system_prompt: "" }));

  await waitFor(() => client.closeEvent.current !== null, 5000, "failure close");
  assert.ok(
    client.received.some((m) => m.text?.status === "error" && typeof m.text.error === "string"),
    "error status frame relayed to the browser",
  );
  assert.equal(client.closeEvent.current.code, 1011);
});
