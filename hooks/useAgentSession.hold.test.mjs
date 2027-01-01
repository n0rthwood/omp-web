// #229 E3 / review round 2 (findings 2, 3) regression: the authoritative
// host snapshot reconciles the background-hold flag in BOTH directions —
// a quiet loop with waking outside work outstanding establishes it, and any
// other snapshot (resumed activity, compaction, termination, older hosts)
// clears it. Same predicate every reconciliation path (15s poll, prompt
// settle poll, stream-close grace, mid-turn attach) shares.
// Individually runnable: bun test hooks/useAgentSession.hold.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

// #229 review round 3 (finding 1): a get_state snapshot older than the
// newest hold-relevant activity the client already applied must never be
// applied by a polling path — resumption keeps the prompt run id, so the
// run-boundary guards miss it and a delayed snapshot would reset the
// transcript and reinstate the background label over the resumed run.
const { snapshotIsStale } = await import("./useAgentSession.ts");

test("snapshot older than applied activity is stale", () => {
  // Resumed agent_start/message_update applied at seq 120; the in-flight
  // snapshot was taken at 100 (pre-resume, still reports the hold).
  assert.equal(snapshotIsStale({ hostSeq: 100 }, 120), true);
  // The exact boundary: activity at the snapshot's own seq is included in
  // it — not stale.
  assert.equal(snapshotIsStale({ hostSeq: 120 }, 120), false);
  // Fresh snapshot taken after the activity.
  assert.equal(snapshotIsStale({ hostSeq: 130 }, 120), false);
});

test("unknown snapshot seq (older wrapper) is never stale", () => {
  assert.equal(snapshotIsStale({}, 120), false);
  assert.equal(snapshotIsStale({ hostSeq: undefined }, 120), false);
  assert.equal(snapshotIsStale({ hostSeq: null }, 120), false);
  assert.equal(snapshotIsStale({ hostSeq: "100" }, 120), false);
  assert.equal(snapshotIsStale({ hostSeq: NaN }, 120), false);
});

test("every hold-applying polling path guards on snapshotIsStale (round 3 finding 1)", async () => {
  // Same source-slice pattern as durable-install-race.test.mjs: the three
  // paths that flip the hold from a snapshot must drop stale snapshots
  // before touching hold/transcript state.
  const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
  const slice = (from, to) => {
    const start = source.indexOf(from);
    assert.ok(start >= 0, `anchor not found: ${from}`);
    const end = source.indexOf(to, start);
    assert.ok(end > start, `end anchor not found after ${from}: ${to}`);
    return source.slice(start, end);
  };
  const guard = /snapshotIsStale\(data, appliedActivitySeqRef\.current\)/;
  const reconcile = slice("const reconcileAgentState = useCallback", "const refreshContextUsage = useCallback");
  const settlePoll = slice("const waitForPromptSettlement = useCallback", "const waitForBashSettlement = useCallback");
  const grace = slice("const scheduleEventStreamClose = useCallback", "const finishPromptWithoutStream = useCallback");
  assert.match(reconcile, guard, "15s reconciliation must drop stale snapshots");
  assert.match(settlePoll, guard, "prompt settlement poll must drop stale snapshots");
  assert.match(grace, guard, "stream-close grace poll must drop stale snapshots");
  // The watermark is fed by the live event application choke point, and
  // reset per session mount (new seq domain per host).
  assert.match(source, /markAppliedActivitySeq\(event\);/);
  assert.match(slice("sessionIdRef.current = sid;", "// Session scope change"), /appliedActivitySeqRef\.current = 0;/);
});
