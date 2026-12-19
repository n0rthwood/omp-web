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

const SAVED_ENV = {
  OMP_WEB_PASSWORD: process.env.OMP_WEB_PASSWORD,
  OMP_WEB_USERS_FILE: process.env.OMP_WEB_USERS_FILE,
  OMP_WEB_SESSIONS_FILE: process.env.OMP_WEB_SESSIONS_FILE,
  OMP_WEB_MACHINES_FILE: process.env.OMP_WEB_MACHINES_FILE,
  OMP_WEB_VOICE_CONFIG_FILE: process.env.OMP_WEB_VOICE_CONFIG_FILE,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.__ompWebUsersCache = undefined;
  globalThis.__ompWebSessions = undefined;
  globalThis.__ompWebMachinesCache = undefined;
}

function freshStores() {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-voice-polish-api-"));
  process.env.OMP_WEB_USERS_FILE = join(dir, "users.yml");
  process.env.OMP_WEB_SESSIONS_FILE = join(dir, "sessions.json");
  process.env.OMP_WEB_MACHINES_FILE = join(dir, "machines.json");
  process.env.OMP_WEB_VOICE_CONFIG_FILE = join(dir, "voice.json");
  delete process.env.OMP_WEB_PASSWORD;
  globalThis.__ompWebUsersCache = undefined;
  globalThis.__ompWebSessions = undefined;
  globalThis.__ompWebMachinesCache = undefined;
  return dir;
}

async function loadLibs() {
  const users = await jiti.import("../../../../lib/web-users.ts");
  const sessions = await jiti.import("../../../../lib/web-sessions.ts");
  return { users, sessions };
}

async function seedUsers() {
  const { users } = await loadLibs();
  users.writeWebUsersConfig({
    users: [
      {
        username: "root",
        role: "admin",
        passwordHash: users.hashWebPassword("root-pass-1"),
        projects: "*",
        machines: "*",
        tokens: [],
      },
      {
        username: "viewer",
        role: "user",
        passwordHash: users.hashWebPassword("viewer-pass-1"),
        projects: ["/tmp"],
        machines: [],
        tokens: [],
      },
    ],
    sessions: { secret: "", ttlDays: 30 },
  });
  return users;
}

async function loginAs(username) {
  const { sessions } = await loadLibs();
  const { raw } = sessions.createWebSession(username);
  return `${sessions.WEB_SESSION_COOKIE}=${raw}`;
}

const route = await jiti.import("./route.ts");
const store = await jiti.import("../../../../lib/voice-config-store.ts");

const BASE = "http://localhost/api/voice/polish";
const STUDIO_URL = "http://studio.local:8320";

function apiRequest({ method = "POST", cookie, body } = {}) {
  const headers = { host: "localhost" };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(BASE, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** Replace global fetch with a capturing mock; auto-restored after the test. */
function mockUpstream(t, handler) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return handler(input, init);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  return calls;
}

test("503 when Voice Studio is not configured — before the body is even read", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const response = await route.POST(apiRequest({ body: "{not json at all" }));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { error: { message: "Voice Studio is not configured." } });
});

test("trust + auth gates; open to every authenticated user", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await seedUsers();
  const viewer = await loginAs("viewer");

  store.writeVoiceConfig({ studio: { url: STUDIO_URL, key: "svc-key" } });
  mockUpstream(t, () => Response.json({ text: "ok", raw: "ok", polished: "ok" }));

  const unauthenticated = await route.POST(apiRequest({ body: { text: "hello" } }));
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).error.message, "Authentication required");

  const untrusted = await route.POST(
    new Request("http://intruder.example/api/voice/polish", {
      method: "POST",
      headers: { host: "intruder.example", cookie: viewer, "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }),
  );
  assert.equal(untrusted.status, 403);
  assert.equal((await untrusted.json()).error.message, "Untrusted API request");

  const viewerResponse = await route.POST(apiRequest({ cookie: viewer, body: { text: "hello" } }));
  assert.equal(viewerResponse.status, 200);
});

test("body validation: text required, non-empty, at most 20000 chars", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  store.writeVoiceConfig({ studio: { url: STUDIO_URL, key: "svc-key" } });

  for (const [label, body] of [
    ["missing text", {}],
    ["empty text", { text: "" }],
    ["whitespace text", { text: "   " }],
    ["non-string text", { text: 42 }],
    ["oversize text", { text: "汉".repeat(20001) }],
  ]) {
    const response = await route.POST(apiRequest({ body }));
    assert.equal(response.status, 400, label);
    const message = (await response.json()).error.message;
    assert.match(message, /`text`/, label);
  }

  const malformed = new Request(BASE, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: "{oops",
  });
  assert.equal((await route.POST(malformed)).status, 400);

  // Boundary: exactly 20000 chars is fine (mocked upstream below says 200).
  mockUpstream(t, () => Response.json({ text: "polished" }));
  const boundary = await route.POST(apiRequest({ body: { text: "汉".repeat(20000) } }));
  assert.equal(boundary.status, 200);
});

test("forwards {text, language} to the configured studio and passes the body through", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  store.writeVoiceConfig({ studio: { url: `${STUDIO_URL}/`, key: "svc-key" } });
  const calls = mockUpstream(t, () =>
    Response.json({ text: "完整句子。", raw: "完 整 句 子", polished: "完整句子。", timing: { ms: 5 } }),
  );

  const response = await route.POST(
    apiRequest({ body: { text: "完 整 句 子", language: " Chinese " } }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    text: "完整句子。",
    raw: "完 整 句 子",
    polished: "完整句子。",
    timing: { ms: 5 },
  });

  assert.equal(calls.length, 1);
  const { input, init } = calls[0];
  // Trailing slash stripped from the configured base; fixed upstream path.
  assert.equal(input, `${STUDIO_URL}/api/polish`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer svc-key");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), { text: "完 整 句 子", language: "Chinese" });

  // No language: the forwarded body carries only text.
  await route.POST(apiRequest({ body: { text: "hi" } }));
  assert.deepEqual(JSON.parse(calls[1].init.body), { text: "hi" });
});

test("upstream failures map onto 502: non-200, network error, non-JSON", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  store.writeVoiceConfig({ studio: { url: STUDIO_URL, key: "svc-key" } });

  const httpError = mockUpstream(t, () => new Response("boom", { status: 500 }));
  const httpErrorResponse = await route.POST(apiRequest({ body: { text: "hi" } }));
  assert.equal(httpErrorResponse.status, 502);
  assert.deepEqual(await httpErrorResponse.json(), { error: { message: "Voice Studio returned HTTP 500." } });
  assert.equal(httpError.length, 1);

  globalThis.fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  const networkResponse = await route.POST(apiRequest({ body: { text: "hi" } }));
  assert.equal(networkResponse.status, 502);
  assert.match((await networkResponse.json()).error.message, /Voice Studio request failed/);

  globalThis.fetch = async () => new Response("<html>not json</html>", { status: 200 });
  const nonJsonResponse = await route.POST(apiRequest({ body: { text: "hi" } }));
  assert.equal(nonJsonResponse.status, 502);
  assert.deepEqual(await nonJsonResponse.json(), {
    error: { message: "Voice Studio returned a non-JSON response." },
  });
});
