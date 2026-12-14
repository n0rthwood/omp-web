// Issue #186 feature A: GET returns the authoritative layered snapshot for
// a cwd; PUT persists defaults at one layer guarded by the snapshot
// revision (409 on stale base, 400 on invalid values). The fleet gateway
// can only forward the route with an allow-list row, asserted here too.
// Individually runnable: bun test app/api/conversation-config/route.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

const ENV_KEYS = ["OMP_WEB_PASSWORD", "OMP_WEB_USERS_FILE", "OMP_WEB_SESSIONS_FILE"];
const savedEnv = {};
const base = mkdtempSync(join(tmpdir(), "omp186-convroute-"));
const cwd = join(base, "proj");
const agentDir = join(base, "agent");
mkdirSync(cwd, { recursive: true });
mkdirSync(agentDir, { recursive: true });

const { Settings } = await import("@oh-my-pi/pi-coding-agent");
const { GET, PUT } = await import("./route.ts");
const { allowFileRoot } = await import("@/lib/file-access");
const { isProxyablePath } = await import("@/lib/machines/proxy-allowlist");

const savedRuntime = globalThis.__ompRuntimePromise;

before(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  delete process.env.OMP_WEB_PASSWORD;
  process.env.OMP_WEB_USERS_FILE = join(base, "absent-users.yml");
  delete process.env.OMP_WEB_SESSIONS_FILE;
  globalThis.__ompWebUsersCache = undefined;
  const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
  globalThis.__ompRuntimePromise = Promise.resolve({
    agentDir,
    settings,
    authStorage: { credentials: { reload: async () => {} } },
    modelRegistry: {
      getAvailable: () => [],
      getError: () => undefined,
      refreshIfStale: async () => false,
    },
  });
  allowFileRoot(base);
});

after(() => {
  globalThis.__ompRuntimePromise = savedRuntime;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  globalThis.__ompWebUsersCache = undefined;
  globalThis.__ompAllowedRootsCache = undefined;
  rmSync(base, { recursive: true, force: true });
});

function getReq(query = "") {
  return new Request(`http://localhost/api/conversation-config${query}`, { headers: { host: "localhost" } });
}

function putReq(body) {
  return new Request("http://localhost/api/conversation-config", {
    method: "PUT",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function json(res) {
  return { status: res.status, body: await res.json() };
}

test("conversation-config is proxyable through the fleet allow-list", () => {
  assert.equal(isProxyablePath("GET", "/api/conversation-config"), true);
  assert.equal(isProxyablePath("PUT", "/api/conversation-config"), true);
  assert.equal(isProxyablePath("POST", "/api/conversation-config"), false);
});

test("GET without cwd is refused", async () => {
  const { status, body } = await json(await GET(getReq()));
  assert.equal(status, 400);
  assert.match(body.error, /cwd/);
});

test("GET returns the layered snapshot; PUT persists with conflict protection", async () => {
  const first = await json(await GET(getReq(`?cwd=${encodeURIComponent(cwd)}`)));
  assert.equal(first.status, 200);
  assert.equal(first.body.cwd, cwd);
  assert.equal(first.body.session, null);
  assert.equal(first.body.scopes.global.thinkingLevel, null);
  assert.equal(first.body.effective.planEnabled, true);
  const revision = first.body.revision;
  assert.match(revision, /^[a-f0-9]{64}$/);

  const saved = await json(await PUT(putReq({
    cwd,
    baseRevision: revision,
    scope: "global",
    defaults: { thinkingLevel: "low", planEnabled: false },
  })));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.scopes.global.thinkingLevel, "low");
  assert.equal(saved.body.scopes.global.planEnabled, false);
  assert.notEqual(saved.body.revision, revision);

  // The same base revision is now stale: refuse rather than overwrite.
  const stale = await json(await PUT(putReq({
    cwd,
    baseRevision: revision,
    scope: "global",
    defaults: { thinkingLevel: "high" },
  })));
  assert.equal(stale.status, 409);

  // `off` is not a valid persisted defaultThinkingLevel.
  const fresh = await json(await GET(getReq(`?cwd=${encodeURIComponent(cwd)}`)));
  const invalid = await json(await PUT(putReq({
    cwd,
    baseRevision: fresh.body.revision,
    scope: "global",
    defaults: { thinkingLevel: "off" },
  })));
  assert.equal(invalid.status, 400);
});
