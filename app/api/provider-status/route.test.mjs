// Guards POST /api/provider-status (issue #191): the same host/origin guard
// as GET, no body required, invalidates the SDK cache for the snapshot's
// providers and returns the freshly collected snapshot (scheduled poll
// untouched). The runtime is stubbed at the same boundary
// lib/provider-status.test.mjs uses (globalThis.__ompRuntimePromise), so no
// real credentials or upstream probes are touched.
// Individually runnable: bun test app/api/provider-status/route.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import test from "node:test";

// Hermetic agent dir BEFORE any SDK import (see lib/provider-status.test.mjs).
const { setAgentDir } = await import("@oh-my-pi/pi-utils/dirs");
const dir = mkdtempSync(join(tmpdir(), "omp191-provider-status-route-"));
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
setAgentDir(join(dir, "agent"));
const savedDisable = process.env.OMP_WEB_PROVIDER_POLL_DISABLE;
process.env.OMP_WEB_PROVIDER_POLL_DISABLE = "1";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");

test.after(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else setAgentDir(savedAgentDir);
  if (savedDisable === undefined) delete process.env.OMP_WEB_PROVIDER_POLL_DISABLE;
  else process.env.OMP_WEB_PROVIDER_POLL_DISABLE = savedDisable;
  delete globalThis.__ompRuntimePromise;
  delete globalThis.__ompProviderStatusPoller;
  rmSync(dir, { recursive: true, force: true });
});

const post = (host = "localhost") =>
  POST(new Request("http://localhost/api/provider-status", { method: "POST", headers: { host } }));

/** Stub runtime + seeded snapshot; returns the invalidate spy's call list. */
function stubRuntime() {
  const invalidated = [];
  globalThis.__ompRuntimePromise = Promise.resolve({
    authStorage: {
      credentials: {
        reload: async () => {},
        list: () => [],
        all: () => ({}),
      },
      keys: { source: () => undefined },
      usage: {
        reports: async () => [],
        providerFor: () => undefined,
        invalidate: async (provider) => { invalidated.push(provider); },
      },
    },
    modelRegistry: {
      getProviderBaseUrl: () => undefined,
      getAvailable: () => [],
    },
  });
  globalThis.__ompProviderStatusPoller = {
    snapshot: {
      fetchedAt: 1000,
      nextPollAt: 9999,
      providers: [
        { id: "zhipu-coding-plan", displayName: "zhipu-coding-plan", kind: "presence", status: "ok", windows: [], keyCount: 1 },
      ],
    },
    timer: undefined,
    cycle: null,
    started: false,
  };
  return invalidated;
}

test("POST with no body refreshes and returns the fresh snapshot, poll schedule preserved", async () => {
  const invalidated = stubRuntime();
  const res = await post();
  assert.equal(res.status, 200);
  const snapshot = await res.json();
  assert.ok(snapshot.fetchedAt > 1000, "fetchedAt restamped by the refresh cycle");
  assert.equal(snapshot.nextPollAt, 9999, "scheduled poll untouched");
  assert.ok(Array.isArray(snapshot.providers));
  assert.deepEqual(invalidated, ["zhipu-coding-plan"], "cached usage invalidated for the snapshot's providers");
});

test("POST from an untrusted host is refused with 403 and never refreshes", async () => {
  const invalidated = stubRuntime();
  const res = await post("evil.example.com");
  assert.equal(res.status, 403);
  assert.deepEqual(invalidated, []);
});
