// Wave B1 regression tests — Smart TODO v2 #218.
//
// This wave-1 slice lands B1a (#218-2). Fail-before evidence was captured
// for every B1 item during development (B1b–B1e tests failed against the
// base commit for their exact defects); the B1b–B1e tests are carried in
// the wave-2 handoff notes rather than shipped red. Harness patterns
// follow dispatch.test.mjs / live.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { started, tick } from "./fixture.mjs";
import { completionBlockers } from "../src/completion.ts";

const EN_REPORT = `Work log that precedes the report.

## Result
The detector runs on the Jetson at 9.8 fps.

## Evidence
\`bench.py --device jetson\` on build 4f2a, three runs.

## Method
Timed the full pipeline end to end on the target board.

## Caveats and unverified
- Only tested for 60 s
- The optimisation branch is not merged

## Discovered must-do work
- Calibrate the second camera
1. Update the deployment script
`;

const TREE = [
  { ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
  { ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const NOT_REQUIRED_TRIAGE = user => ({ reasoning: "None is needed.", candidates: [...user.matchAll(/^(t1(?:\.\d+)+): /gm)].map(m => ({ id: m[1], verdict: "not_required", reasoning: "Not needed for the goal." })) });

/** Deliver a report on t1.1 through the real task tool_result path. */
async function deliverReport(f, toolCallId, output = EN_REPORT) {
  const call = await f.emit("tool_call", { toolName: "task", toolCallId, input: { agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" } });
  await f.emit("tool_result", { toolName: "task", toolCallId, input: call.input, isError: false, content: [], details: { results: [{ index: 0, id: "Ada", exitCode: 0, output }] } });
}

// ---------------------------------------------------------------------------
// B1a (#218-2): a superseded report must not strand the triage obligation.
// ---------------------------------------------------------------------------

test("B1a (#218-2): a triage record persisted for superseded report A migrates to report B and settles done", async () => {
  const heldTriage = Promise.withResolvers();
  let triageCalls = 0;
  const f = await started({ judge: (kind, user) => {
    if (kind === "triage") {
      triageCalls++;
      if (triageCalls === 1) return heldTriage.promise;
      return NOT_REQUIRED_TRIAGE(user);
    }
    if (kind === "acceptance") return { achieved: false, method_ok: true, reasoning: "still open", quotes: [], gaps: [] };
    return undefined;
  } }, "Ship the Jetson port", TREE);
  await tick();
  await deliverReport(f, "c1");
  await tick(12);
  // Report A is in flight (triage #1 held). Commit report B on the same
  // node: the in-flight triage is superseded (its fresh() binding stales).
  await f.tool({ op: "report", id: "t1.1", result: "A second measurement run.", evidence: "bench log 2", method: "timed the pipeline again" });
  await tick();
  // Release triage A: stale (report superseded) -> the durable record is
  // persisted and the judgement requeued from the NEWEST report identity.
  heldTriage.resolve({ reasoning: "late", candidates: [] });
  await tick(36);
  const obs = f.state().obligations ?? [];
  const triageRecs = obs.filter(o => o.kind === "triage");
  assert.ok(triageRecs.length >= 1, "a triage record exists");
  assert.equal(triageRecs.some(o => o.status === "pending" || o.status === "running"), false,
    `no live triage record may survive a supersede (got ${JSON.stringify(triageRecs.map(o => [o.id, o.status, o.reportId]))})`);
  assert.ok(triageRecs.some(o => o.status === "done"), "the migrated triage record settles done via the success path");
  const pending = completionBlockers(f.state()).filter(b => b.kind === "pending_obligation");
  assert.deepEqual(pending, [], "no pending_obligation completion blocker survives");
});