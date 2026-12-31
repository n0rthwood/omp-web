// §10 wait timers: the active-wait set is keyed by toolCallId + owning
// run, cleared only by a wait's own ended frame or confirmed run
// termination, and restorable from host get_state. No browser needed:
// the pure helpers in useAgentSession.ts carry the whole contract.
// Individually runnable: bun test hooks/useAgentSession.wait.test.mjs
import assert from "node:assert/strict";
import { test } from "bun:test";

const {
  addActiveWait,
  removeActiveWait,
  restoreActiveWaits,
  sanitizeActiveWaits,
  clearActiveWaits,
  applyAgentSettledToWaits,
  applyAgentEndToWaits,
  applyPromptDoneToWaits,
} = await import("./useAgentSession.ts");

test("two concurrent waits coexist; ending one leaves the other", () => {
  let waits = [];
  waits = addActiveWait(waits, { toolCallId: "w1", startedAt: 1_000, runId: 1 });
  waits = addActiveWait(waits, { toolCallId: "w2", startedAt: 2_000, runId: 1 });
  assert.deepEqual(waits.map((w) => w.toolCallId), ["w1", "w2"]);
  waits = removeActiveWait(waits, { toolCallId: "w1", runId: 1 });
  assert.deepEqual(waits, [{ toolCallId: "w2", startedAt: 2_000, runId: 1 }]);
  waits = removeActiveWait(waits, { toolCallId: "w2", runId: 1 });
  assert.deepEqual(waits, []);
});

test("out-of-order ends remove only their own wait", () => {
  let waits = [
    { toolCallId: "w1", startedAt: 1_000, runId: 1 },
    { toolCallId: "w2", startedAt: 2_000, runId: 1 },
    { toolCallId: "w3", startedAt: 3_000, runId: 1 },
  ];
  waits = removeActiveWait(waits, { toolCallId: "w2", runId: 1 });
  assert.deepEqual(waits.map((w) => w.toolCallId), ["w1", "w3"]);
  waits = removeActiveWait(waits, { toolCallId: "w3", runId: 1 });
  assert.deepEqual(waits.map((w) => w.toolCallId), ["w1"]);
  // An end for an unknown id is a no-op (same reference).
  assert.equal(removeActiveWait(waits, { toolCallId: "ghost", runId: 1 }), waits);
});

test("snapshot dedupes by (toolCallId, runId), not toolCallId alone (SHOULD-FIX 25)", () => {
  const waits = sanitizeActiveWaits([
    { toolCallId: "t1", startedAt: 1_000, runId: 1 },
    { toolCallId: "t1", startedAt: 9_000, runId: 2 },
    { toolCallId: "t1", startedAt: 9_000, runId: 2 },
  ]);
  assert.deepEqual(waits, [
    { toolCallId: "t1", startedAt: 1_000, runId: 1 },
    { toolCallId: "t1", startedAt: 9_000, runId: 2 },
  ]);
});

test("a delayed end from an old run does not clear a new run's wait", () => {
  let waits = [{ toolCallId: "old", startedAt: 1_000, runId: 1 }];
  // New run starts its own wait before the old run's end arrives.
  waits = addActiveWait(waits, { toolCallId: "new", startedAt: 5_000, runId: 2 });
  waits = removeActiveWait(waits, { toolCallId: "old", runId: 1 });
  assert.deepEqual(waits, [{ toolCallId: "new", startedAt: 5_000, runId: 2 }]);

  // Same toolCallId reused across runs: the stale end (runId 1) must not
  // clear the new run's entry (runId 2), and the new end clears it.
  let reused = [{ toolCallId: "t1", startedAt: 1_000, runId: 1 }];
  reused = addActiveWait(reused, { toolCallId: "t1", startedAt: 9_000, runId: 2 });
  assert.deepEqual(reused, [{ toolCallId: "t1", startedAt: 9_000, runId: 2 }]);
  assert.equal(removeActiveWait(reused, { toolCallId: "t1", runId: 1 }), reused);
  assert.deepEqual(removeActiveWait(reused, { toolCallId: "t1", runId: 2 }), []);
});

test("duplicate waiting frames do not reset the elapsed timer", () => {
  let waits = addActiveWait([], { toolCallId: "w1", startedAt: 1_000, runId: 1 });
  const again = addActiveWait(waits, { toolCallId: "w1", startedAt: 4_500, runId: 1 });
  assert.equal(again, waits);
  assert.equal(again[0].startedAt, 1_000);
});

test("legacy ended frames without a runId fall back to toolCallId", () => {
  const waits = [{ toolCallId: "w1", startedAt: 1_000 }, { toolCallId: "w2", startedAt: 2_000, runId: 1 }];
  assert.deepEqual(removeActiveWait(waits, { toolCallId: "w1" }), [{ toolCallId: "w2", startedAt: 2_000, runId: 1 }]);
});

test("consecutive waits: a new wait after an end carries its own start", () => {
  let waits = addActiveWait([], { toolCallId: "w1", startedAt: 1_000, runId: 1 });
  waits = removeActiveWait(waits, { toolCallId: "w1", runId: 1 });
  assert.deepEqual(waits, []);
  waits = addActiveWait(waits, { toolCallId: "w2", startedAt: 8_000, runId: 1 });
  assert.deepEqual(waits, [{ toolCallId: "w2", startedAt: 8_000, runId: 1 }]);
});

test("intermediate agent_end (willContinue and final) never clears a wait", () => {
  const waits = [{ toolCallId: "w1", startedAt: 1_000, runId: 1 }];
  assert.equal(applyAgentEndToWaits(waits, { willContinue: true }), waits);
  assert.equal(applyAgentEndToWaits(waits, { willContinue: false }), waits);
  assert.equal(applyAgentEndToWaits(waits, {}), waits);
});

test("queued steer/follow-up/slash prompt_done never clears a wait", () => {
  const waits = [{ toolCallId: "w1", startedAt: 1_000, runId: 1 }];
  assert.equal(applyPromptDoneToWaits(waits, { streamingBehavior: "steer", promptId: "p1" }), waits);
  assert.equal(applyPromptDoneToWaits(waits, { streamingBehavior: "followUp", promptId: "p2" }), waits);
  assert.equal(applyPromptDoneToWaits(waits, { streamingBehavior: "slash", promptId: "p3" }), waits);
  // A steer interrupting a wait confirms via the wait's own ended frame.
  assert.deepEqual(removeActiveWait(waits, { toolCallId: "w1", runId: 1 }), []);
});

test("main prompt_done never clears all waits", () => {
  const waits = [
    { toolCallId: "w1", startedAt: 1_000, runId: 1 },
    { toolCallId: "w2", startedAt: 2_000, runId: 1 },
  ];
  assert.equal(applyPromptDoneToWaits(waits, { promptId: "main" }), waits);
});

test("final agent_settled clears all waits; clearActiveWaits is idempotent", () => {
  const waits = [
    { toolCallId: "w1", startedAt: 1_000, runId: 1 },
    { toolCallId: "w2", startedAt: 2_000, runId: 2 },
  ];
  assert.deepEqual(applyAgentSettledToWaits(waits), []);
  assert.equal(clearActiveWaits([]).length, 0);
  // Abort confirmation goes through the same settled path.
  assert.deepEqual(applyAgentSettledToWaits(waits), clearActiveWaits(waits));
});

test("reconnect restore adopts the host set without resetting startedAt", () => {
  const current = [{ toolCallId: "w1", startedAt: 1_000, runId: 1 }];
  // Host snapshot carries the same wait (host stamp, later in its own
  // clock) plus a second wait that began while disconnected.
  const restored = restoreActiveWaits(current, [
    { toolCallId: "w1", startedAt: 1_250, runId: 1 },
    { toolCallId: "w2", startedAt: 3_000, runId: 1 },
  ]);
  assert.deepEqual(restored, [
    { toolCallId: "w1", startedAt: 1_000, runId: 1 },
    { toolCallId: "w2", startedAt: 3_000, runId: 1 },
  ]);
  // An explicit empty host set is authoritative: waits that ended while
  // disconnected do not come back.
  assert.deepEqual(restoreActiveWaits(current, []), []);
  // A non-array snapshot (older host) keeps the local set untouched.
  assert.equal(restoreActiveWaits(current, undefined), current);
  assert.equal(restoreActiveWaits(current, null), current);
});

test("restore drops malformed snapshot entries and de-duplicates by id", () => {
  const restored = sanitizeActiveWaits([
    { toolCallId: "ok", startedAt: 500, runId: 2 },
    { toolCallId: "", startedAt: 500 },
    { toolCallId: "bad-start", startedAt: Number.NaN },
    { toolCallId: "bad-start2", startedAt: -1 },
    { toolCallId: "string-start", startedAt: "500" },
    { toolCallId: "ok", startedAt: 999 },
    null,
    "nope",
  ]);
  assert.deepEqual(restored, [{ toolCallId: "ok", startedAt: 500, runId: 2 }]);
  assert.deepEqual(sanitizeActiveWaits(undefined), []);
  assert.deepEqual(sanitizeActiveWaits("[]"), []);
});
