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
  OMP_WEB_VOICE_API_KEY: process.env.OMP_WEB_VOICE_API_KEY,
  OMP_WEB_VOICE_TRANSCRIBE_URL: process.env.OMP_WEB_VOICE_TRANSCRIBE_URL,
  OMP_WEB_VOICE_MODEL: process.env.OMP_WEB_VOICE_MODEL,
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
  const dir = mkdtempSync(join(tmpdir(), "omp-web-voice-transcribe-api-"));
  process.env.OMP_WEB_USERS_FILE = join(dir, "users.yml");
  process.env.OMP_WEB_SESSIONS_FILE = join(dir, "sessions.json");
  process.env.OMP_WEB_MACHINES_FILE = join(dir, "machines.json");
  process.env.OMP_WEB_VOICE_CONFIG_FILE = join(dir, "voice.json");
  delete process.env.OMP_WEB_PASSWORD;
  delete process.env.OMP_WEB_VOICE_API_KEY;
  delete process.env.OMP_WEB_VOICE_TRANSCRIBE_URL;
  delete process.env.OMP_WEB_VOICE_MODEL;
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
const helpers = await jiti.import("../../../../lib/voice-transcribe.ts");
const store = await jiti.import("../../../../lib/voice-config-store.ts");

const {
  MAX_UPLOAD_BYTES,
  NO_STORE,
  UPSTREAM_TIMEOUT_MS,
  voiceError,
  uploadSizeGuard,
  upstreamErrorBody,
  extractTranscriptText,
} = helpers;

const BASE = "http://localhost/api/voice/transcribe";
const STANDARD_CONFIG = {
  url: "http://litellm.local:4010/v1/audio/transcriptions",
  model: "dictate-polish",
  key: "virt-key",
};

function apiRequest({ cookie, body } = {}) {
  const headers = { host: "localhost" };
  if (cookie) headers.cookie = cookie;
  return new Request(BASE, { method: "POST", headers, body });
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

test("route module exports the POST handler and force-dynamic", () => {
  assert.equal(typeof route.POST, "function");
  assert.equal(route.dynamic, "force-dynamic");
});

test("frozen constants and error shape", () => {
  assert.equal(MAX_UPLOAD_BYTES, 32 * 1024 * 1024);
  assert.equal(UPSTREAM_TIMEOUT_MS, 90_000);
  assert.deepEqual(NO_STORE, { "Cache-Control": "no-store" });
  assert.equal(NO_STORE["Cache-Control"], "no-store");
});

test("uploadSizeGuard passes sizes up to the cap and rejects beyond it", async () => {
  assert.equal(uploadSizeGuard(0), null);
  assert.equal(uploadSizeGuard(MAX_UPLOAD_BYTES), null);

  const tooBig = uploadSizeGuard(MAX_UPLOAD_BYTES + 1);
  assert.ok(tooBig instanceof Response);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.headers.get("cache-control"), "no-store");
  const parsed = await tooBig.json();
  assert.deepEqual(Object.keys(parsed.error), ["message"]);
  assert.match(parsed.error.message, /32 MB/);
});

test("uploadSizeGuard rejects non-finite sizes", () => {
  assert.ok(uploadSizeGuard(Number.NaN) === null);
});

test("voiceError uses the frozen {error:{message}} shape", async () => {
  const res = voiceError(503, "not configured");
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { error: { message: "not configured" } });
});

test("upstreamErrorBody maps timeouts to a 502-shaped timeout message", () => {
  const timeout = new Error("The operation timed out.");
  timeout.name = "TimeoutError";
  const aborted = new Error("This operation was aborted.");
  aborted.name = "AbortError";

  assert.match(upstreamErrorBody(timeout).error.message, /^Transcription upstream timed out\.$/);
  assert.match(upstreamErrorBody(aborted).error.message, /timed out/i);
});

test("upstreamErrorBody keeps the underlying message and honors the label", () => {
  assert.match(upstreamErrorBody(new Error("ECONNREFUSED")).error.message, /Transcription upstream request failed: ECONNREFUSED/);

  const generic = upstreamErrorBody("string failure");
  assert.equal(generic.error.message, "Transcription upstream request failed.");

  assert.equal(upstreamErrorBody(new Error("ECONNREFUSED"), "Voice Studio").error.message, "Voice Studio request failed: ECONNREFUSED");
  const timeout = new Error("timed out");
  timeout.name = "TimeoutError";
  assert.equal(upstreamErrorBody(timeout, "Voice Studio").error.message, "Voice Studio timed out.");
});

test("extractTranscriptText returns only the string text field", () => {
  assert.equal(extractTranscriptText({ text: "hello" }), "hello");
  assert.equal(extractTranscriptText({ text: "" }), "");
  assert.equal(extractTranscriptText({ text: "hi", language: "en" }), "hi");
});

test("extractTranscriptText yields empty string for missing or non-string text", () => {
  assert.equal(extractTranscriptText({}), "");
  assert.equal(extractTranscriptText({ text: 42 }), "");
  assert.equal(extractTranscriptText({ text: null }), "");
  assert.equal(extractTranscriptText(null), "");
  assert.equal(extractTranscriptText(undefined), "");
  assert.equal(extractTranscriptText("just a string"), "");
  assert.equal(extractTranscriptText([]), "");
});

test("503 when unconfigured — legacy OMP_WEB_VOICE_* env vars are ignored", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // The pre-#193 configuration channels exist and point somewhere plausible:
  // the route must still refuse — env is no longer a configuration source.
  process.env.OMP_WEB_VOICE_API_KEY = "legacy-key";
  process.env.OMP_WEB_VOICE_TRANSCRIBE_URL = "http://legacy.local:4010/v1/audio/transcriptions";
  process.env.OMP_WEB_VOICE_MODEL = "legacy-model";

  const response = await route.POST(apiRequest({ body: "not multipart" }));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(
    (await response.json()).error.message,
    /Voice transcription is not configured \(set the Voice backend in Settings → Voice\)\./,
  );
});

test("trust + auth gates before anything else", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await seedUsers();
  const viewer = await loginAs("viewer");

  store.writeVoiceConfig({ standard: STANDARD_CONFIG });

  const untrusted = await route.POST(
    new Request("http://intruder.example/api/voice/transcribe", {
      method: "POST",
      headers: { host: "intruder.example", cookie: viewer },
      body: "x",
    }),
  );
  assert.equal(untrusted.status, 403);
  assert.equal((await untrusted.json()).error.message, "Untrusted API request");

  const unauthenticated = await route.POST(apiRequest({ body: "x" }));
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).error.message, "Authentication required");
});

test("uses the runtime standard config: url, model and key from the store", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  store.writeVoiceConfig({ standard: STANDARD_CONFIG });
  const calls = mockUpstream(t, () => Response.json({ text: "你好世界" }));

  const form = new FormData();
  form.append("audio", new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }), "clip.webm");
  form.append("language", " Chinese ");
  const response = await route.POST(apiRequest({ body: form }));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { text: "你好世界" });

  assert.equal(calls.length, 1);
  const { input, init } = calls[0];
  assert.equal(input, STANDARD_CONFIG.url);
  assert.equal(init.headers.Authorization, "Bearer virt-key");
  // OpenAI-compatible upstream form: file + model (+ trimmed language).
  const upstreamForm = init.body;
  assert.equal(upstreamForm.get("model"), "dictate-polish");
  assert.equal(upstreamForm.get("language"), "Chinese");
  const file = upstreamForm.get("file");
  assert.ok(file instanceof Blob);
  assert.equal(file.name, "clip.webm");
  assert.equal(file.size, 4);

  // Hot read: update the model on disk, next call uses it without a restart.
  store.writeVoiceConfig({ standard: { ...STANDARD_CONFIG, model: "dictate-v2" } });
  await route.POST(apiRequest({ body: form }));
  assert.equal(calls[1].init.body.get("model"), "dictate-v2");
});

test("bad bodies: non-multipart, missing audio field, oversize audio", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  store.writeVoiceConfig({ standard: STANDARD_CONFIG });
  const calls = mockUpstream(t, () => Response.json({ text: "unused" }));

  const notMultipart = await route.POST(apiRequest({ body: "just text" }));
  assert.equal(notMultipart.status, 400);
  assert.match((await notMultipart.json()).error.message, /multipart\/form-data/);

  const noAudio = await route.POST(apiRequest({ body: new FormData() }));
  assert.equal(noAudio.status, 400);
  assert.match((await noAudio.json()).error.message, /`audio`/);

  const oversizeForm = new FormData();
  oversizeForm.append(
    "audio",
    new Blob([new Uint8Array(MAX_UPLOAD_BYTES + 1)], { type: "audio/webm" }),
    "huge.webm",
  );
  const oversize = await route.POST(apiRequest({ body: oversizeForm }));
  assert.equal(oversize.status, 413);
  assert.match((await oversize.json()).error.message, /32 MB/);

  assert.equal(calls.length, 0); // the upstream was never reached
});

test("upstream failures map onto 502: non-200 and network errors", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  store.writeVoiceConfig({ standard: STANDARD_CONFIG });

  mockUpstream(t, () => new Response("throttled", { status: 429 }));
  const form = new FormData();
  form.append("audio", new Blob([new Uint8Array([1])], { type: "audio/webm" }), "clip.webm");

  const httpError = await route.POST(apiRequest({ body: form }));
  assert.equal(httpError.status, 502);
  assert.deepEqual(await httpError.json(), {
    error: { message: "Transcription upstream returned HTTP 429." },
  });

  globalThis.fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  const networkError = await route.POST(apiRequest({ body: form }));
  assert.equal(networkError.status, 502);
  assert.match((await networkError.json()).error.message, /Transcription upstream request failed/);

  globalThis.fetch = async () => new Response("<html>not json</html>", { status: 200 });
  const nonJson = await route.POST(apiRequest({ body: form }));
  assert.equal(nonJson.status, 502);
  assert.deepEqual(await nonJson.json(), {
    error: { message: "Transcription upstream returned a non-JSON response." },
  });
});
