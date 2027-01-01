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

// #229 review round 4 (P2): the activity watermark never advances on
// snapshot application, so with SSE interrupted two overlapping polling
// requests can resolve out of order and the older one wins — a newer
// snapshot at seq 120 establishes the hold, then a delayed busy snapshot
// at seq 100 sails past the (unchanged) activity watermark and clears it.
// acceptHoldSnapshot adds snapshot-vs-snapshot ordering on the newest
// APPLIED snapshot seq, with the same staleness rule.
const { acceptHoldSnapshot } = await import("./useAgentSession.ts");

test("out-of-order snapshot cannot undo a hold a newer applied snapshot set", () => {
  // Round A applies the quiet-loop hold snapshot at seq 120.
  const a = acceptHoldSnapshot({ hostSeq: 120 }, 0, 0);
  assert.equal(a.stale, false);
  assert.equal(a.seq, 120);
  // Round B (issued before A, resolved after it) reports busy at seq 100.
  // Activity watermark unchanged (SSE down), so only snapshot ordering can
  // drop it — appliedActivitySeq=0 would let the clear through pre-fix.
  const b = acceptHoldSnapshot({ hostSeq: 100 }, 0, a.seq);
  assert.equal(b.stale, true);
  assert.equal(b.seq, 120, "a dropped snapshot must not move the watermark");
});

test("acceptHoldSnapshot keeps the round-3 activity rule and boundary semantics", () => {
  // Activity-ordered staleness still wins and returns the watermark intact.
  const stale = acceptHoldSnapshot({ hostSeq: 130 }, 140, 0);
  assert.equal(stale.stale, true);
  assert.equal(stale.seq, 0);
  // Equal to the applied snapshot seq: same instant, idempotent re-apply
  // allowed (mirrors activity's ≤ boundary).
  assert.deepEqual(acceptHoldSnapshot({ hostSeq: 120 }, 0, 120), { stale: false, seq: 120 });
  // Fresh snapshot advances the watermark.
  assert.deepEqual(acceptHoldSnapshot({ hostSeq: 130 }, 0, 120), { stale: false, seq: 130 });
  // Host respawn: the resync boundary re-anchors both watermarks, so a
  // low-seq fresh-host snapshot is accepted after the reset (0 anchor).
  assert.deepEqual(acceptHoldSnapshot({ hostSeq: 5 }, 0, 0), { stale: false, seq: 5 });
});

test("unknown snapshot seq is applied and leaves the watermark untouched", () => {
  // Older wrapper without hostSeq: cannot be ordered — applied, no advance.
  assert.deepEqual(acceptHoldSnapshot({}, 0, 120), { stale: false, seq: 120 });
  assert.deepEqual(acceptHoldSnapshot({ hostSeq: "100" }, 0, 120), { stale: false, seq: 120 });
  assert.deepEqual(acceptHoldSnapshot({ hostSeq: NaN }, 0, 120), { stale: false, seq: 120 });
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
  // #229 review round 4 (P2): the guard now folds the activity rule and the
  // snapshot-vs-snapshot rule into acceptHoldSnapshot.
  const guard = /acceptHoldSnapshot\(data, appliedActivitySeqRef\.current, appliedSnapshotSeqRef\.current\)/;
  const reconcile = slice("const reconcileAgentState = useCallback", "const refreshContextUsage = useCallback");
  const settlePoll = slice("const waitForPromptSettlement = useCallback", "const waitForBashSettlement = useCallback");
  const grace = slice("const scheduleEventStreamClose = useCallback", "const finishPromptWithoutStream = useCallback");
  assert.match(reconcile, guard, "15s reconciliation must drop stale snapshots");
  assert.match(settlePoll, guard, "prompt settlement poll must drop stale snapshots");
  assert.match(grace, guard, "stream-close grace poll must drop stale snapshots");
  // Each accepted snapshot advances the snapshot watermark in every path.
  const advance = /appliedSnapshotSeqRef\.current = snap\.seq;/;
  assert.match(reconcile, advance, "15s reconciliation must track applied snapshots");
  assert.match(settlePoll, advance, "prompt settlement poll must track applied snapshots");
  assert.match(grace, advance, "stream-close grace poll must track applied snapshots");
  // The watermark is fed by the live event application choke point, and
  // reset per session mount (new seq domain per host); the snapshot
  // watermark resets at the same boundaries.
  assert.match(source, /markAppliedActivitySeq\(event\);/);
  const mount = slice("sessionIdRef.current = sid;", "// Session scope change");
  assert.match(mount, /appliedActivitySeqRef\.current = 0;/);
  assert.match(mount, /appliedSnapshotSeqRef\.current = 0;/);
  // Resync re-anchors both watermarks to the fresh history boundary.
  const resync = slice("Commit + release exactly once per attempt", "if (!attempt.released)");
  assert.match(resync, /appliedActivitySeqRef\.current = connection\.historyBoundary\.seq;/);
  assert.match(resync, /appliedSnapshotSeqRef\.current = connection\.historyBoundary\.seq;/);
});

// #229 review round 5 (P2): the watermarks are per-host; a resync (or a
// session mount) that RE-ANCHORS them to a replacement host invalidates any
// get_state still in flight against the OLD host — its hostSeq belongs to a
// dead seq domain (the host ring restarts at zero) and storing it would
// reject every genuine snapshot from the new host until it caught up or
// another resync occurred. A resync generation counter is captured BEFORE
// each polling request; a response that lands after the counter changed is
// dropped regardless of hostSeq.
test("every hold-applying polling path drops a response crossing a generation change", async () => {
  const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
  const slice = (from, to) => {
    const start = source.indexOf(from);
    assert.ok(start >= 0, `anchor not found: ${from}`);
    const end = source.indexOf(to, start);
    assert.ok(end > start, `end anchor not found after ${from}: ${to}`);
    return source.slice(start, end);
  };
  // The generation advances at the EXACT boundaries that re-anchor the
  // watermarks: the resync history-boundary commit and the session mount.
  const mount = slice("sessionIdRef.current = sid;", "// Session scope change");
  assert.match(mount, /resyncGenerationRef\.current \+= 1;/,
    "session mount must advance the resync generation");
  assert.match(mount, /appliedSnapshotSeqRef\.current = 0;/,
    "session mount still re-anchors the watermarks (co-located with the bump)");
  // The resync commit slice now spans past the bump to the release latch.
  const resync = slice("Commit + release exactly once per attempt", "attempt.released = true;");
  assert.match(resync, /appliedActivitySeqRef\.current = connection\.historyBoundary\.seq;[\s\S]*resyncGenerationRef\.current \+= 1;/,
    "generation must advance at the same commit as the watermark re-anchor");
  // Each of the three polling paths captures the generation BEFORE its fetch
  // and drops the response when it no longer matches.
  const capture = /const anchorGeneration = resyncGenerationRef\.current;/;
  const mismatch = /anchorGeneration !== resyncGenerationRef\.current/;
  const reconcile = slice("const reconcileAgentState = useCallback", "const refreshContextUsage = useCallback");
  const settlePoll = slice("const waitForPromptSettlement = useCallback", "const waitForBashSettlement = useCallback");
  const grace = slice("const scheduleEventStreamClose = useCallback", "const finishPromptWithoutStream = useCallback");
  const paths = [["15s reconciliation", reconcile], ["prompt settlement poll", settlePoll], ["stream-close grace poll", grace]];
  for (const [name, body] of paths) {
    assert.match(body, capture, `${name} must capture the generation before fetching`);
    assert.match(body, mismatch, `${name} must drop a response crossing a generation change`);
    // The capture happens before the fetch it guards.
    assert.ok(body.indexOf("anchorGeneration") < body.indexOf("await fetch"),
      `${name} must capture the generation before issuing the request`);
  }
});
