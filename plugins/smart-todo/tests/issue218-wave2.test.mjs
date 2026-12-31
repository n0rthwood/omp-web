// Wave B1 regression tests — Smart TODO v2 #218 (wave 2: B1b/B1c/B1d).
//
// Designs and harness facts follow the wave-1 handoff (validated by
// red-run tests against the base commit). Fail-before evidence is
// captured per item at the pre-fix HEAD before the matching fix lands.
// Harness patterns follow issue218-wave1.test.mjs / dispatch.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { confirmDraft, fixture, ownerInput, started, tick } from "./fixture.mjs";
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

// ---------------------------------------------------------------------------
// B1c (#218-5 / #219-2 index side): the persisted acceptance-dispatch
// marker lifecycle — minted at dispatch, ended at settlement, at queue
// cancellation without settlement, at goal replacement, and at rebuild.
// ---------------------------------------------------------------------------

test("B1c (#218-5): an in-flight acceptance judgement carries exactly one live dispatch marker, cleared when it settles", async () => {
  const held = Promise.withResolvers();
  const f = await started({ judge: (kind) => kind === "acceptance" ? held.promise : undefined }, "Ship the Jetson port", TREE);
  await tick();
  assert.deepEqual(f.state().acceptanceRuns ?? [], [], "precondition: no marker before any acceptance dispatch");
  await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
  await tick(12);
  const runs = f.state().acceptanceRuns ?? [];
  assert.equal(runs.length, 1, `exactly one live acceptance marker while the judgement runs (got ${JSON.stringify(runs)})`);
  assert.equal(runs[0].nodeId, "t1.1");
  assert.match(runs[0].runId, /^acc-t1\.1-/);
  held.resolve(ACCEPTANCE_OPEN);
  await tick(12);
  assert.deepEqual(f.state().acceptanceRuns ?? [], [], "the marker is ended when the judgement settles");
});

test("B1c (#218-5): only the RUNNING dispatch carries a marker; a cancelled queue clears it at settlement", async () => {
  // A waiting judgement is deliberately not fenced (its result stales
  // and the settle paths retire it); the running one is, and its marker
  // must be cleared when the queue cancels the run (settle on abort).
  const f = await started({ judge: (kind, user, call) => kind === "acceptance"
    ? new Promise((resolve) => call.signal.addEventListener("abort", () => resolve(undefined)))
    : undefined }, "Ship the Jetson port", TREE);
  await tick();
  await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
  await tick(12);
  await f.tool({ op: "report", id: "t1.1", ...REPORT_B });
  await tick(12);
  const before = (f.state().acceptanceRuns ?? []).map((r) => r.runId);
  assert.equal(before.length, 1, `only the running dispatch carries a marker — a waiting judgement is not fenced (got ${JSON.stringify(before)})`);
  f.emit("tool_result", { toolName: "rewind", isError: false });
  await tick(24);
  const after = f.state().acceptanceRuns ?? [];
  assert.deepEqual(after.filter((r) => before.includes(r.runId)), [], "the cancelled dispatch's marker is cleared at settlement");
});

test("B1c (#218-5): a rebuild ends the markers left by the dead process before re-dispatching", async () => {
  const held = Promise.withResolvers();
  const f = await started({ judge: (kind) => kind === "acceptance" ? held.promise : undefined }, "Ship the Jetson port", TREE);
  await tick();
  await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
  await tick(12);
  const stale = f.state().acceptanceRuns ?? [];
  assert.equal(stale.length, 1, `the in-flight dispatch carries its marker (got ${JSON.stringify(stale)})`);
  // Restart: the marker was minted by a dispatch that died with the
  // process — the rebuild must end it (the auto-close guard must not be
  // fenced by a dead run) before any recovery re-dispatch.
  const b = await restart(f);
  assert.deepEqual(b.state().acceptanceRuns ?? [], [], "the dead process's markers are ended by the rebuild");
});

test("B1c (#218-5): a goal replacement ends every marker — the new goal re-mints the node ids", async () => {
  const f = await started({ judge: (kind, user, call) => kind === "acceptance"
    ? new Promise((resolve) => call.signal.addEventListener("abort", () => resolve(undefined)))
    : undefined }, "Ship the Jetson port", TREE);
  await tick();
  await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
  await tick(12);
  assert.equal((f.state().acceptanceRuns ?? []).length, 1, "the in-flight dispatch carries its marker");
  // Replace the goal: the confirm path isolates the dispatch epoch.
  const inputEventId = await ownerInput(f, "把以下作为 goal 启动 smart todo: Ship the ARM port");
  const start = await f.tool({ op: "goal_start", goalText: "Ship the ARM port", ownerMessageId: inputEventId, inputEventId });
  assert.equal(start.isError, undefined, "goal_start on an active goal is accepted (it pauses the old goal)");
  await confirmDraft(f, "Ship the ARM port");
  await tick(12);
  assert.deepEqual(f.state().acceptanceRuns ?? [], [], "the goal replacement ends every marker");
});