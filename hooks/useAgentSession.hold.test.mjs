// #229 E3 / review round 2 (findings 2, 3) regression: the authoritative
// host snapshot reconciles the background-hold flag in BOTH directions —
// a quiet loop with waking outside work outstanding establishes it, and any
// other snapshot (resumed activity, compaction, termination, older hosts)
// clears it. Same predicate every reconciliation path (15s poll, prompt
// settle poll, stream-close grace, mid-turn attach) shares.
// Individually runnable: bun test hooks/useAgentSession.hold.test.mjs
import assert from "node:assert/strict";
import { test } from "bun:test";

const { backgroundHoldSignal } = await import("./useAgentSession.ts");

const HOLD_STATE = { hasPendingAsyncWork: true, isSettled: false };

test("quiet loop with pending outside work establishes the hold", () => {
  assert.equal(backgroundHoldSignal({ running: true }, { ...HOLD_STATE }), "hold");
  // Tool/loop activity never reports a hold: the quiet-loop gate is part of
  // the predicate, so the flag CANNOT be established under busy states.
  assert.equal(backgroundHoldSignal({ running: true }, { ...HOLD_STATE, isStreaming: true }), "clear");
  assert.equal(backgroundHoldSignal({ running: true }, { ...HOLD_STATE, isPromptRunning: true }), "clear");
  assert.equal(backgroundHoldSignal({ running: true }, { ...HOLD_STATE, isCompacting: true }), "clear");
});

test("resumed activity or termination clears a stale hold (findings 2, 3)", () => {
  // Reconnect missed the resuming agent_start: the snapshot now reports
  // streaming while the old hold flag is still set — reconciliation must
  // clear it, not leave the background label up through tool execution.
  assert.equal(backgroundHoldSignal({ running: true }, { isStreaming: true }), "clear");
  // Outside work done, session settled: no hold, run ends.
  assert.equal(backgroundHoldSignal({ running: true }, { hasPendingAsyncWork: true, isSettled: true }), "clear");
  // Nothing pending at all.
  assert.equal(backgroundHoldSignal({ running: true }, {}), "clear");
  // The run itself ended.
  assert.equal(backgroundHoldSignal({ running: false }, { ...HOLD_STATE }), "clear");
  // Wrapper gone / no state in the response.
  assert.equal(backgroundHoldSignal({ running: true }, undefined), "clear");
  assert.equal(backgroundHoldSignal({ running: true }, null), "clear");
});

test("older hosts (fields absent) never report a hold", () => {
  assert.equal(backgroundHoldSignal({ running: true }, { isStreaming: false }), "clear");
  assert.equal(backgroundHoldSignal({ running: true }, { hasPendingAsyncWork: true }), "clear"); // isSettled absent
  assert.equal(backgroundHoldSignal({ running: true }, { isSettled: false }), "clear"); // hasPendingAsyncWork absent
});
