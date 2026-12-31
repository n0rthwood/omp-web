// Wave B1 regression tests — Smart TODO v2 #218 (wave 2: B1b/B1c/B1d).
//
// Designs and harness facts follow the wave-1 handoff (validated by
// red-run tests against the base commit). Fail-before evidence is
// captured per item at the pre-fix HEAD before the matching fix lands.
// Harness patterns follow issue218-wave1.test.mjs / dispatch.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, started, tick } from "./fixture.mjs";
import { completionBlockers } from "../src/completion.ts";

const TREE = [
  { ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
  { ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const REPORT_A = { result: "The detector runs on the Jetson at 9.8 fps.", evidence: "bench.py --device jetson on build 4f2a.", method: "Timed the full pipeline end to end on the target board." };
const REPORT_B = { result: "A second measurement run confirms 9.8 fps.", evidence: "bench log 2, three runs.", method: "Timed the pipeline again on the board." };

const ACCEPTANCE_OPEN = { achieved: false, method_ok: true, reasoning: "still open", quotes: [], gaps: [] };
const isTerminalStatus = (s) => s === "stale" || s === "failed" || s === "timeout";

/** Restart simulation: a fresh process restores this journal (wave-1
 *  handoff: store mirror not needed). */
async function restart(f, options = {}) {
  const b = fixture({ sessionId: f.session, ...options });
  b.entries.push(...f.entries);
  await b.emit("session_start");
  await tick(24);
  return b;
}

// ---------------------------------------------------------------------------
// B1b (#218-4 / #219-1 index side): a pending record whose subject node
// closed before a dispatch must be terminal AT DISPATCH with an explicit
// reason — never an undispatchable pending that blocks completion.
// ---------------------------------------------------------------------------

test("B1b (#218-4): a pending acceptance record whose subject node closed is terminal at dispatch (subject_closed), not stranded pending", async () => {
  // Acceptance judgement #1 is held open; the redispatched one never
  // answers, so the retry record stays pending in the journal.
  const heldFirst = Promise.withResolvers();
  const heldRest = new Promise(() => {});
  let accCalls = 0;
  const f = await started({ judge: (kind) => {
    if (kind === "acceptance") return ++accCalls === 1 ? heldFirst.promise : heldRest;
    return undefined;
  } }, "Ship the Jetson port", TREE);
  await tick();
  // Report A on t1.1: the acceptance judgement runs and is held.
  await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
  await tick(6);
  // Report B supersedes A: the held judgement is stale at release...
  await f.tool({ op: "report", id: "t1.1", ...REPORT_B });
  await tick(6);
  // ...so settle(stale) persists the durable retry record for acceptance:t1.1.
  heldFirst.resolve(ACCEPTANCE_OPEN);
  await tick(12);
  const recsA = (f.state().obligations ?? []).filter((o) => o.kind === "acceptance");
  assert.ok(recsA.some((o) => o.status === "pending"),
    `a pending acceptance retry record exists before the close (got ${JSON.stringify(recsA.map((o) => [o.id, o.status]))})`);
  // Close the subject node: a leaf, and these reports carry no
  // caveats/discoveries, so no candidate blocks the done.
  const done = await f.tool({ op: "done", id: "t1.1", evidence: "fps measured on the board" });
  assert.equal(done.isError, undefined, "done on the subject node must succeed");
  await tick(6);
  // Restart: a fresh process restores the journal. The pending record's
  // subject is now closed — the recovery dispatch must terminalise it
  // with an explicit reason instead of leaving an undispatchable pending
  // (a closed node is never rejudged; the record would block completion
  // forever).
  const b = await restart(f);
  const rec = (b.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
  assert.ok(rec, "the acceptance record survives the restart");
  assert.ok(isTerminalStatus(rec.status) && rec.terminalReason === "subject_closed",
    `the closed-subject record must be terminal at dispatch (got ${rec.status}/${rec.terminalReason})`);
  const pending = completionBlockers(b.state()).filter((x) => x.kind === "pending_obligation");
  assert.deepEqual(pending, [], "no pending_obligation completion blocker survives the closed-subject dispatch");
});