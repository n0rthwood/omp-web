import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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

/** Fresh temp stores for auth + the voice config file. */
function freshStores() {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-voice-config-api-"));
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

/** Log in like the login route would: real session cookie for a seeded user. */
async function loginAs(username) {
  const { sessions } = await loadLibs();
  const { raw } = sessions.createWebSession(username);
  return `${sessions.WEB_SESSION_COOKIE}=${raw}`;
}

const route = await jiti.import("./route.ts");
const policy = await jiti.import("../../../../lib/admin-api-policy.ts");

const BASE = "http://localhost/api/voice/config";

function apiRequest(path, { method = "GET", cookie, body } = {}) {
  const headers = { host: "localhost" };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

test("admin policy gates only the config surface; other voice routes stay user-accessible", () => {
  assert.equal(policy.isAdminOnlyLocalApiPath("GET", "/api/voice/config"), true);
  assert.equal(policy.isAdminOnlyLocalApiPath("PUT", "/api/voice/config"), true);
  for (const pathname of ["/api/voice/status", "/api/voice/polish", "/api/voice/transcribe"]) {
    for (const method of ["GET", "POST", "PUT"]) {
      assert.equal(policy.isAdminOnlyLocalApiPath(method, pathname), false, `${method} ${pathname}`);
    }
  }
  assert.equal(policy.isAdminOnlyRemoteApiPath("/api/voice/config"), true);
  assert.equal(policy.isAdminOnlyRemoteApiPath("/api/voice/status"), false);
});

test("auth-disabled host: the synthetic admin drives the config end to end", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // No users seeded, no password — auth disabled, synthetic admin applies.
  const empty = await route.GET(apiRequest(""));
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get("cache-control"), "no-store");
  assert.deepEqual(await empty.json(), {});

  const put = await route.PUT(
    apiRequest("", {
      method: "PUT",
      body: { studio: { url: "http://studio.local:8320", key: "svc-key" } },
    }),
  );
  assert.equal(put.status, 200);
  const masked = await put.json();
  assert.deepEqual(masked, { studio: { url: "http://studio.local:8320", hasKey: true } });

  const readBack = await route.GET(apiRequest(""));
  assert.deepEqual(await readBack.json(), masked);
});

test("auth-enabled host: admin only — 401 unauthenticated, 403 viewer, 403 untrusted", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await seedUsers();
  const admin = await loginAs("root");
  const viewer = await loginAs("viewer");

  const unauthenticated = await route.GET(apiRequest(""));
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).error.message, "Authentication required");

  const viewerGet = await route.GET(apiRequest("", { cookie: viewer }));
  assert.equal(viewerGet.status, 403);
  assert.equal((await viewerGet.json()).error.message, "Admin access required");

  const viewerPut = await route.PUT(apiRequest("", { method: "PUT", cookie: viewer, body: {} }));
  assert.equal(viewerPut.status, 403);

  const untrusted = await route.GET(
    new Request("http://intruder.example/api/voice/config", {
      headers: { host: "intruder.example", cookie: viewer },
    }),
  );
  assert.equal(untrusted.status, 403);
  assert.equal((await untrusted.json()).error.message, "Untrusted API request");

  const adminGet = await route.GET(apiRequest("", { cookie: admin }));
  assert.equal(adminGet.status, 200);
});

test("PUT stores the config at 0600; keys live on disk, never on the wire", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await seedUsers();
  const admin = await loginAs("root");

  const seed = await route.PUT(
    apiRequest("", {
      method: "PUT",
      cookie: admin,
      body: {
        studio: { url: "http://studio.local:8320", key: "svc-key" },
        standard: {
          url: "http://litellm.local/v1/audio/transcriptions",
          model: "dictate-polish",
          key: "virt-key",
        },
      },
    }),
  );
  assert.equal(seed.status, 200);
  const masked = await seed.json();
  assert.deepEqual(masked, {
    studio: { url: "http://studio.local:8320", hasKey: true },
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", hasKey: true },
  });

  const filePath = process.env.OMP_WEB_VOICE_CONFIG_FILE;
  assert.equal(statSync(filePath).mode & 0o777, 0o600);
  const onDisk = JSON.parse(readFileSync(filePath, "utf-8"));
  assert.equal(onDisk.studio.key, "svc-key");
  assert.equal(onDisk.standard.key, "virt-key");
  const maskedText = JSON.stringify(masked);
  assert.ok(!maskedText.includes("svc-key"));
  assert.ok(!maskedText.includes("virt-key"));

  // A url-only patch keeps the stored key (masked hasKey stays true); the
  // response is the FULL masked config, including untouched sections.
  const keep = await route.PUT(
    apiRequest("", {
      method: "PUT",
      cookie: admin,
      body: { studio: { url: "http://studio2.local:8320" } },
    }),
  );
  assert.deepEqual(await keep.json(), {
    studio: { url: "http://studio2.local:8320", hasKey: true },
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", hasKey: true },
  });
  assert.equal(JSON.parse(readFileSync(filePath, "utf-8")).studio.key, "svc-key");

  // clearKey drops the key from disk and flips the masked flag.
  const cleared = await route.PUT(
    apiRequest("", { method: "PUT", cookie: admin, body: { studio: { clearKey: true } } }),
  );
  assert.deepEqual(await cleared.json(), {
    studio: { url: "http://studio2.local:8320", hasKey: false },
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", hasKey: true },
  });
  assert.equal(JSON.parse(readFileSync(filePath, "utf-8")).studio.key, "");
});

test("PUT validates content type, body shape and urls", async (t) => {
  t.after(restoreEnv);
  const dir = freshStores();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await seedUsers();
  const admin = await loginAs("root");

  const notJson = new Request(BASE, {
    method: "PUT",
    headers: { host: "localhost", cookie: admin, "content-type": "text/plain" },
    body: "{}",
  });
  assert.equal((await route.PUT(notJson)).status, 415);

  const malformed = new Request(BASE, {
    method: "PUT",
    headers: { host: "localhost", cookie: admin, "content-type": "application/json" },
    body: "{oops",
  });
  assert.equal((await route.PUT(malformed)).status, 400);

  const notObject = await route.PUT(apiRequest("", { method: "PUT", cookie: admin, body: [1, 2] }));
  assert.equal(notObject.status, 400);
  assert.equal((await notObject.json()).error.message, "Voice config patch must be an object.");

  const badUrl = await route.PUT(
    apiRequest("", {
      method: "PUT",
      cookie: admin,
      body: { studio: { url: "ftp://studio.local:8320" } },
    }),
  );
  assert.equal(badUrl.status, 400);
  assert.match((await badUrl.json()).error.message, /must be a valid http:\/\/ or https:\/\/ URL/);

  // Nothing was persisted by the rejected patches.
  assert.deepEqual(await (await route.GET(apiRequest("", { cookie: admin }))).json(), {});
});
