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
  const dir = mkdtempSync(join(tmpdir(), "omp-web-voice-status-api-"));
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

const BASE = "http://localhost/api/voice/status";

function apiRequest(cookie) {
  const headers = { host: "localhost" };
  if (cookie) headers.cookie = cookie;
  return new Request(BASE, { method: "GET", headers });
}

test("unconfigured host: both modes false, booleans only", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const response = await route.GET(apiRequest());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { realtime: false, standard: false });
});

test("booleans reflect the runtime config: studio only, standard only, both", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // writeVoiceConfig replaces the whole file, so each step writes the full
  // runtime config the way the Settings PUT would have merged it.
  store.writeVoiceConfig({ studio: { url: "http://studio.local:8320", key: "svc-key" } });
  assert.deepEqual(await (await route.GET(apiRequest())).json(), { realtime: true, standard: false });

  store.writeVoiceConfig({
    studio: { url: "http://studio.local:8320", key: "svc-key" },
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", key: "virt-key" },
  });
  assert.deepEqual(await (await route.GET(apiRequest())).json(), { realtime: true, standard: true });

  // A partially configured studio (url without key) is not usable.
  store.writeVoiceConfig({
    studio: { url: "http://studio.local:8320", key: "" },
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", key: "virt-key" },
  });
  assert.deepEqual(await (await route.GET(apiRequest())).json(), { realtime: false, standard: true });

  // No URLs, models or keys ever leak through the status surface.
  const bodyText = JSON.stringify(await (await route.GET(apiRequest())).json());
  assert.ok(!bodyText.includes("studio.local"));
  assert.ok(!bodyText.includes("svc-key"));
  assert.ok(!bodyText.includes("dictate-polish"));
});

test("open to every authenticated user; 401 unauthenticated, 403 untrusted", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await seedUsers();
  const viewer = await loginAs("viewer");

  // A non-admin user may check availability (the composer does it on mount).
  const viewerResponse = await route.GET(apiRequest(viewer));
  assert.equal(viewerResponse.status, 200);
  assert.deepEqual(await viewerResponse.json(), { realtime: false, standard: false });

  const unauthenticated = await route.GET(apiRequest());
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).error.message, "Authentication required");

  const untrusted = await route.GET(
    new Request("http://intruder.example/api/voice/status", {
      headers: { host: "intruder.example", cookie: viewer },
    }),
  );
  assert.equal(untrusted.status, 403);
  assert.equal((await untrusted.json()).error.message, "Untrusted API request");
});
