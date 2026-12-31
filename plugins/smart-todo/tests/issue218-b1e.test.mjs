// Wave B1e regression tests — Smart TODO v2 #218 (goal-instance identity
// isolation, voided-judgement handling, dispatch generation stamps) + #220-4.
//
// Designs and harness facts follow the wave-1 handoff (validated by the
// wave-1 agent against the pre-fix HEAD). Fail-before evidence per item:
//   B1e-i   the old goal's child delivery WAS captured into the new t1.1
//           (`t1.1.report` set): a replacement that keeps the goal TEXT
//           mints a NEW goal id (plugin confirm mints a fresh id), which
//           the goalKey-text isolation gate cannot see — no isolation,
//           the old binding survives onto the new goal's same-named node.
//   B1e-ii  no voided-judgement journal entry, and the OLD GOAL REQUIREMENT
//           leaked into the new state's requirements: the stale settle ran
//           preserveStaleJudgement, which re-armed and redispatched the
//           replaced goal's ledger judgement against the NEW state.
//   B1e-iii the voided-generation task result WAS stored on the new t1.1:
//           the event.input reconstruction path (boundNodes) matches the
//           OLD assignment's markers against the CURRENT nodes and ignores
//           the jobs map, so it binds a replaced generation's result onto
//           same-named nodes of the new goal.
import assert from "node:assert/strict";
import test from "node:test";
import { confirmDraft, ownerInput, started, tick } from "./fixture.mjs";

const TREE = [
  { ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
  { ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const EN_REPORT = `Work log that precedes the report.

## Result
The detector runs on the Jetson at 9.8 fps.

## Evidence
\`bench.py --device jetson\` on build 4f2a, three runs.

## Method
Timed the full pipeline end to end on the target board.

## Caveats and unverified
- Only tested for 60 s
`;

const LEDGER_ADD = { reasoning: "The owner added a requirement.", add: [{ text: "Deployment docs must cover the measured fps.", quote: "deployment docs cover the measured fps" }], modify: [], waive: [], answers: [] };

/** Replace the goal through the real onboarding path: goal_start on an
 *  active goal pauses it and mints a draft with a host-unique id, the
 *  owner confirm commits the new goal tree (same node ids re-minted). */
async function replaceGoal(f, goalText, items) {
  const inputEventId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${goalText}`);
  const start = await f.tool({ op: "goal_start", goalText, ownerMessageId: inputEventId, inputEventId });
  assert.equal(start.isError, undefined, `goal_start: ${start.content?.[0]?.text}`);
  await confirmDraft(f, goalText, items);
  await tick(12);
}

// ---------------------------------------------------------------------------
// B1e-i (#218-10/11): goal-identity isolation. A replacement mints a NEW
// goal id even when the goal text is unchanged — the identity gate must
// isolate exactly like the text gate, and the epoch advance must void
// every generation captured before it.
// ---------------------------------------------------------------------------

test("B1e-i (#218-10): a same-text goal replacement still isolates — the old goal's late child delivery is not captured into the new goal's t1.1", async () => {
  const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", TREE);
  // A background child bound to t1.1 under the FIRST goal.
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c-old", input: { context: "c", tasks: [
    { name: "Ada", agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" },
  ] } });
  await f.emit("tool_result", {
    toolName: "task", toolCallId: "c-old", input: call.input, isError: false, content: [],
    details: { results: [], progress: [{ index: 0, id: "Ada" }], async: { state: "running", jobId: "Ada", jobIds: ["Ada"], type: "task" } },
  });
  assert.deepEqual(f.entries.filter(e => e.customType === "smart-todo-dispatch").at(-1).data.jobs, { Ada: "t1.1" },
    "precondition: the child is bound under the first goal");
  const oldGoalId = f.state().goalId;
  // Replace the goal with the SAME text: the goalKey-text gate cannot see
  // this replacement, but the confirm mints a NEW goal id — identity
  // isolation must still fire (old t1.1 is not new t1.1).
  await replaceGoal(f, "Ship the Jetson port", TREE);
  assert.notEqual(f.state().goalId, oldGoalId, "precondition: the replacement minted a new goal id");
  assert.equal(f.state().nodes.find(n => n.id === "t1.1").report, undefined,
    "precondition: the new t1.1 has no report");
  // The old goal's child delivers late.
  const delivery = `<system-notice>\nBackground job Ada has completed.\n<task-result id="Ada" agent="task" status="completed" duration="9s">\n<output>\n${EN_REPORT}\n</output>\n</task-result>\n</system-notice>`;
  await f.emit("message_end", { message: { role: "custom", customType: "async-result", content: delivery, details: { jobs: [{ jobId: "Ada", type: "task" }] } } });
  const node = f.state().nodes.find(n => n.id === "t1.1");
  assert.equal(node.report, undefined,
    `the old goal's child delivery must not be captured into the new t1.1 (got ${JSON.stringify(node.report?.result ?? null)})`);
});

// ---------------------------------------------------------------------------
// B1e-ii (#218-10/11): voided-judgement handling. A judgement whose goal
// was replaced settles against a state that is no longer its own: the
// old record is terminalized, the void is journalled (audit-only), and
// NOTHING is re-armed or redispatched into the new state.
// ---------------------------------------------------------------------------

test("B1e-ii (#218-10): a replaced goal voids the in-flight ledger judgement — journalled void, no old requirement leaks into the new state", async () => {
  let ledgerCalls = 0;
  const f = await started({ judge: (kind, user, call) => {
    if (kind === "ledger") {
      ledgerCalls++;
      // The first ledger judgement is held until the isolation cancels
      // the queue (wave-1 harness fact: resolve on abort, else the job
      // never returns and settle never fires).
      return ledgerCalls === 1
        ? new Promise((resolve) => call.signal.addEventListener("abort", () => resolve(undefined)))
        : LEDGER_ADD;
    }
    return undefined;
  } }, "Ship the Jetson port", TREE);
  await tick();
  // An unannounced human message dispatches the fire-and-forget ledger
  // judgement (wave-1 harness fact), persisted at dispatch (#218-6).
  const msg = { role: "user", content: "Also make sure the deployment docs cover the measured fps." };
  f.entries.push({ type: "message", message: msg });
  await f.emit("message_end", { message: msg });
  await tick(12);
  assert.ok((f.state().obligations ?? []).some(o => o.kind === "ledger" && o.status === "pending"),
    "precondition: the first ledger judgment is durably persisted at dispatch");
  // Replace the goal: the isolation cancels the queue mid-judgement.
  await replaceGoal(f, "Ship the ARM port", TREE);
  await tick(24);
  // The stale settle voids: the old record is terminalized, the void is
  // journalled, and nothing is redispatched into the new state. Pre-fix
  // the settle ran preserveStaleJudgement, which re-armed and
  // redispatched the replaced goal's ledger judgement against the NEW
  // state — its requirement leaked into the new goal's requirements.
  const voids = f.entries.filter(e => e.customType === "smart-todo-voided-judgement");
  assert.ok(voids.some(e => e.data.kind === "ledger"),
    `the voided ledger judgement must be journalled (got ${JSON.stringify(voids.map(e => e.data))})`);
  assert.ok(!f.state().requirements.some(r => r.text.includes("Deployment docs")),
    `the old goal's requirement must not leak into the new state (got ${JSON.stringify(f.state().requirements.map(r => r.text))})`);
  // The voided judgement's own ledger prompt runs exactly ONCE (the held
  // first call): a redispatch into the new goal would answer the same
  // subject again. (The goal_start prompt's own blocking ledger judgement
  // is separate, lands on the OLD state before the confirm wipes it, and
  // does not mention the owner requirement.)
  assert.equal(f.calls.filter(c => c.kind === "ledger" && c.user.includes("deployment docs")).length, 1,
    "the voided judgement is never redispatched into the new goal");
});

// ---------------------------------------------------------------------------
// B1e-iii (#220-4 / #218-11): dispatch-generation stamps. The
// event.input reconstruction path (boundNodes) matches the OLD
// assignment's markers against CURRENT nodes and ignores the jobs
// map, so a replaced generation's task result would be stored onto
// the new goal's same-named nodes — unless the toolCallId generation
// stamp voids it (and the void is journalled).
// ---------------------------------------------------------------------------

test("B1e-iii (#220-4): a voided-generation task result is not stored on the new goal's same-named node, and the void is journalled", async () => {
  const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", TREE);
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c-old", input: { agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" } });
  assert.match(call.input.task, /node:t1\.1/, "precondition: the dispatch is bound to t1.1");
  // Replace the goal (different text: the text gate isolates here even
  // pre-fix — the hole is the reconstruction path, which ignores jobs).
  await replaceGoal(f, "Ship the ARM port", TREE);
  assert.equal(f.state().nodes.find(n => n.id === "t1.1").report, undefined,
    "precondition: the new t1.1 has no report");
  // The old call's result arrives late: boundNodes matches the OLD
  // assignment's markers (the rewritten brief) against the NEW nodes.
  const result = await f.emit("tool_result", {
    toolName: "task", toolCallId: "c-old", input: call.input, isError: false, content: [],
    details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: EN_REPORT }] },
  });
  assert.equal(f.state().nodes.find(n => n.id === "t1.1").report, undefined,
    `a voided-generation task result must not be stored on the new t1.1 (got ${JSON.stringify(f.state().nodes.find(n => n.id === "t1.1").report?.result ?? null)})`);
  const voids = f.entries.filter(e => e.customType === "smart-todo-voided-dispatch");
  assert.ok(voids.some(e => e.data.toolCallId === "c-old"),
    `the voided dispatch must be journalled (got ${JSON.stringify(voids.map(e => e.data))})`);
  assert.equal(result, undefined, "the voided result carries no additionalContext");
});