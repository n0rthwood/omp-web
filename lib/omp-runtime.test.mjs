// Issue #204: session host cold start must not await online provider model
// discovery. An unreachable provider endpoint (openai-codex → chatgpt.com)
// waits out the SDK's 15s discovery timeout, which exceeded the web tier's
// host-connect budget and failed /api/agent/new + the SSE event stream.
// Individually runnable: bun test lib/omp-runtime.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

const { primeModelCatalog } = await import("./omp-runtime.ts");

test("primeModelCatalog loads the offline catalog and refreshes online in the background", async () => {
  const calls = [];
  const registry = {
    refresh: (strategy) => {
      calls.push(["await", strategy]);
      if (strategy !== "offline") return new Promise(() => {});
      return Promise.resolve();
    },
    refreshInBackground: (strategy) => {
      calls.push(["background", strategy]);
    },
  };

  await primeModelCatalog(registry);

  assert.deepEqual(calls, [
    ["await", "offline"],
    ["background", "online-if-uncached"],
  ]);
});
