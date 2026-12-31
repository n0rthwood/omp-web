import assert from "node:assert/strict";
import test from "node:test";
import { started, tick } from "./fixture.mjs";
import { buildBrief, findMarker, htmlToText, isIncomplete, parseEnvelopes, parseReport, REPORT_HEADINGS, taskItems } from "../src/dispatch.ts";
import { judgeQueue } from "../src/judge-queue.ts";
import { createSmartTodo, settingsFor } from "./fixture.mjs";

test("registered tool schema: add kind accepts task/subgoal, view uses lookupKind (SHOULD-FIX 23)", async () => {
  let registered;
  const pi = {
    on() {}, registerTool(t) { if (t.name === "smart_todo") registered = t; }, registerCommand() {},
    getActiveTools: () => [], setActiveTools: async () => {},
    appendEntry() {}, sendMessage() {}, events: { on: () => () => {} },
  };
  createSmartTodo({ deps: { loadSettings: async () => settingsFor({ user: {} }) } })(pi);
  const props = registered.parameters.properties;
  const kindValues = new Set((props.kind.anyOf ?? []).flatMap((branch) => branch.enum ?? []));
  for (const value of ["subgoal", "task", "requirement", "node", "report", "verdict", "thread", "history", "deliverable", "stop", "plan"]) {
    assert.ok(kindValues.has(value), `registered kind schema accepts ${value}`);
  }
  assert.deepEqual(props.lookupKind.enum, ["requirement", "node", "report", "verdict", "thread", "history"]);
  const allows = (value) => (props.kind.anyOf ?? []).some((branch) => branch.enum?.includes(value));
  assert.equal(allows("task"), true);
  assert.equal(allows("subgoal"), true);
  assert.equal(allows("nonsense"), false);
});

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

const ZH_REPORT = `## 结果
Jetson 上可以运行。

## 证据
三次运行日志。

## 方法
在目标板上端到端计时。

## 注意事项/未验证
- 只测试了 60 秒

## 发现
- 需要校准第二个相机
`;

test("report parsing: English headings, bullets and numbered items", () => {
  const report = parseReport(EN_REPORT);
  assert.equal(report.result, "The detector runs on the Jetson at 9.8 fps.");
  assert.match(report.evidence, /bench\.py/);
  assert.match(report.method, /end to end/);
  assert.deepEqual(report.caveats, ["Only tested for 60 s", "The optimisation branch is not merged"]);
  assert.deepEqual(report.discoveries, ["Calibrate the second camera", "Update the deployment script"]);
  assert.deepEqual(report.missing, []);
});

test("report parsing: Chinese headings, case-insensitive and bold/colon variants", () => {
  const zh = parseReport(ZH_REPORT);
  assert.equal(zh.result, "Jetson 上可以运行。");
  assert.equal(zh.evidence, "三次运行日志。");
  assert.deepEqual(zh.caveats, ["只测试了 60 秒"]);
  assert.deepEqual(zh.discoveries, ["需要校准第二个相机"]);
  assert.deepEqual(zh.missing, []);
  const loose = parseReport("## RESULT\nok\n**Evidence:** log line 4\nMethod: ran it\n### caveats and unverified\nnone\n## Discovered Must-Do Work\n- 无\n");
  assert.equal(loose.result, "ok");
  assert.equal(loose.evidence, "log line 4");
  assert.equal(loose.method, "ran it");
  assert.deepEqual(loose.caveats, []);
  assert.deepEqual(loose.discoveries, []);
  assert.deepEqual(loose.missing, []);
});

test("report parsing: missing sections are named, free prose becomes the result, never throws", () => {
  const partial = parseReport("## Result\nDone.\n\n## Caveats and unverified\n- not run on ARM\n");
  assert.equal(partial.result, "Done.");
  assert.deepEqual(partial.caveats, ["not run on ARM"]);
  assert.deepEqual(partial.missing, ["Evidence", "Method", "Discovered must-do work"]);
  const prose = parseReport("I looked at it and it seems fine.");
  assert.equal(prose.result, "I looked at it and it seems fine.");
  assert.equal(prose.missing.length, 5);
  assert.deepEqual(parseReport(undefined).missing.length, 5);
  // A heading inside a code fence does not open a section.
  assert.equal(parseReport("## Result\n```\n## Evidence\n```\nstill result").evidence, "");
});

test("isIncomplete: a carrier preview is always incomplete, even with a complete closed summary block", () => {
  const complete = parseReport(EN_REPORT);
  assert.deepEqual(complete.missing, []);
  assert.equal(isIncomplete(complete, EN_REPORT, true), true, "carrier preview flag wins over a closed five-section head");
  assert.equal(isIncomplete(complete, EN_REPORT, false), false, "whole delivery without a carrier flag is complete");
  const partial = parseReport("## Result\nDone.");
  assert.equal(isIncomplete(partial, "x".repeat(3000), false), true, "preview-sized text missing sections is head-only");
  assert.equal(isIncomplete(partial, "## Result\nDone.", false), false, "short text without a carrier flag is not a cut preview");
});

test("task envelopes and ask forms are reduced to their text", () => {
  const text = `<task-result id="Ada" agent="task" status="completed" duration="3s">\n<output>\n## Result\nok\n</output>\n</task-result>\n<task-result id="Bo" agent="task" status="failed (exit 1)" duration="1s">\n<preview full-output="agent://Bo">\nhead only\n</preview>\n</task-result>`;
  assert.deepEqual(parseEnvelopes(text), [
    { id: "Ada", status: "completed", output: "## Result\nok" },
    { id: "Bo", status: "failed (exit 1)", output: "head only", preview: true, fullOutput: "agent://Bo" },
  ]);
  assert.equal(htmlToText('<form><p>Ship on <b>x86</b> or Jetson?</p><label><input type="radio" name="a" value="x86">x86</label></form>'), "Ship on x86 or Jetson?\nx86");
  assert.equal(findMarker("Port the detector (node:t1.2)."), "t1.2");
  assert.equal(findMarker("node: t3"), "t3");
  assert.equal(findMarker("no marker, just node.js"), undefined);
});

test("the REAL task input shapes: single spawn and batch items, in call order", () => {
  assert.deepEqual(taskItems({ agent: "task", task: "do it", solutionSpace: "x" }), [{ index: 0, task: "do it", agent: "task" }]);
  assert.deepEqual(taskItems({ context: "c", tasks: [{ name: "Ada", agent: "task", task: "a", solutionSpace: "" }, { agent: "task", task: "b", solutionSpace: "" }] }),
    [{ index: 0, task: "a", name: "Ada", agent: "task" }, { index: 1, task: "b", agent: "task" }]);
  assert.deepEqual(taskItems("nonsense"), []);
});

const TREE = [
  { ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
  { ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

test("bound dispatch rewrites the real single-spawn input with the brief and the required headings", async () => {
  const f = await started({}, "Ship the Jetson port", TREE);
  await f.tool({ op: "req_add", text: "Must run on the Jetson", quote: "it has to run on the Jetson", source: { kind: "owner_message" } });
  const input = { name: "Ada", agent: "task", task: "Benchmark the detector. node:t1.1", solutionSpace: "use bench.py", isolated: false };
  const out = await f.emit("tool_call", { toolName: "task", toolCallId: "c1", input });
  assert.equal(out.block, undefined);
  assert.deepEqual(Object.keys(out.input), Object.keys(input), "no key is added or lost");
  assert.equal(out.input.solutionSpace, "use bench.py");
  assert.ok(out.input.task.startsWith("Benchmark the detector. node:t1.1\n"));
  for (const heading of REPORT_HEADINGS) assert.ok(out.input.task.includes(`\n${heading}\n`), heading);
  assert.match(out.input.task, /\[Smart TODO brief — node:t1\.1\]/);
  assert.match(out.input.task, /Goal: "Ship the Jetson port"/);
  assert.match(out.input.task, /t1 "Port the detector" — purpose: "Find a way to run on the Jetson"/);
  // Phase tasks carry titles only (onboarding plan shape), so the child's
  // old acceptance text is not on the brief; the node line itself is.
  assert.match(out.input.task, /t1\.1 "Benchmark on the Jetson"/);
  assert.match(out.input.task, /R2 "Must run on the Jetson" — owner said: "it has to run on the Jetson"/);
  assert.equal(input.task, "Benchmark the detector. node:t1.1", "the event input is not mutated");
  assert.equal(f.state().nodes.find(n => n.id === "t1.1").status, "in_progress", "a bound pending node is started");
  assert.equal(f.calls.filter(c => ["triage", "acceptance", "stop", "scope", "requirement", "audit", "owner_need"].includes(c.kind)).length, 0, "a tool_call handler never calls a model");
});

test("an unbound dispatch auto-registers under the focus; batch items are bound one by one", async () => {
  const f = await started({}, "Ship the Jetson port", TREE);
  await f.tool({ op: "focus", id: "t1" });
  const input = { context: "shared background", tasks: [
    { name: "Ada", agent: "task", task: "node:t1.1 run the benchmark", solutionSpace: "" },
    { agent: "task", task: "Check the camera driver on ARM\nDetails follow.", solutionSpace: "" },
    { agent: "task", task: "node:t9 a node that does not exist", solutionSpace: "" },
  ] };
  const out = await f.emit("tool_call", { toolName: "task", toolCallId: "c2", input });
  assert.equal(out.input.context, "shared background");
  assert.match(out.input.tasks[0].task, /Smart TODO brief — node:t1\.1\]/);
  assert.match(out.input.tasks[1].task, /Smart TODO brief — node:t1\.2\]/);
  assert.match(out.input.tasks[2].task, /Smart TODO brief — node:t1\.3\]/);
  const nodes = f.state().nodes;
  const auto = nodes.find(n => n.id === "t1.2");
  assert.equal(auto.title, "Check the camera driver on ARM");
  assert.equal(auto.status, "in_progress");
  assert.equal(auto.parentId, "t1");
  assert.equal(nodes.find(n => n.id === "t1.3").title, "node:t9 a node that does not exist");
});

test("a task result is parsed, stored, harvested into candidates and announced as additionalContext", async () => {
  const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", TREE);
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c3", input: { agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" } });
  const result = await f.emit("tool_result", {
    toolName: "task", toolCallId: "c3", input: call.input, isError: false, content: [{ type: "text", text: "ignored when details exist" }],
    details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: EN_REPORT }] },
  });
  const state = f.state();
  const node = state.nodes.find(n => n.id === "t1.1");
  assert.equal(node.report.result, "The detector runs on the Jetson at 9.8 fps.");
  assert.equal(node.report.ref, "c3");
  assert.equal(node.report.agentId, "Ada");
  const candidates = state.nodes.filter(n => n.status === "candidate");
  assert.deepEqual(candidates.map(n => n.title), ["Only tested for 60 s", "The optimisation branch is not merged", "Calibrate the second camera", "Update the deployment script"]);
  assert.ok(candidates.every(n => n.parentId === "t1.1" && n.origin === "report" && n.sourceNodeId === "t1.1"));
  assert.match(result.additionalContext, /Report from Ada stored on t1\.1/);
  for (const c of candidates) assert.ok(result.additionalContext.includes(`${c.id} "`), c.id);
  assert.match(result.additionalContext, /do not close it because the task finished/);
  assert.equal(f.calls.length, 0, "judge off: deterministic behaviour only");
});

test("a report without the required sections is stored and the gap is named; the content envelope is the fallback", async () => {
  const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", TREE);
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c4", input: { agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" } });
  const envelope = `<task-result id="Ada" agent="task" status="completed" duration="2s">\n<output>\n## Result\nIt works.\n</output>\n</task-result>`;
  const result = await f.emit("tool_result", { toolName: "task", toolCallId: "c4", input: call.input, isError: false, content: [{ type: "text", text: envelope }], details: undefined });
  assert.equal(f.state().nodes.find(n => n.id === "t1.1").report.result, "It works.");
  assert.match(result.additionalContext, /missing sections: Evidence, Method, Caveats and unverified, Discovered must-do work/);
});

function judgeFor(script) {
  return (kind, user) => script[kind]?.(user);
}

const TRIAGE_AND_ACCEPT = {
  triage: user => {
    const ids = [...user.matchAll(/^(t1(?:\.\d+)+): /gm)].map(m => m[1]);
    return {
      reasoning: "The stability claim carries the requirement; the script is housekeeping.",
      candidates: [
        { id: ids[0], verdict: "required", reasoning: "A 60 s run does not prove stability.", purpose: "Prove the port is stable over a long run", acceptance: "Runs for an hour without a crash" },
        { id: ids[1], verdict: "not_required", reasoning: "Merging is tracked elsewhere." },
        { id: ids[2], verdict: "owner", reasoning: "Buying a calibration rig is a cost decision." },
        { id: ids[3], verdict: "not_required", reasoning: "Outside the goal." },
      ],
    };
  },
  acceptance: () => ({
    achieved: false, method_ok: false, reasoning: "Speed was measured but result parity with x86 was not compared.", quotes: [],
    gaps: [{ title: "Compare detections with the x86 build", kind: "task", purpose: "Speed alone does not show the port is correct", acceptance: "Same detections on the reference clip" }],
  }),
};

async function reported(script, settings = {}) {
  const f = await started({ judge: judgeFor(script), settings }, "Ship the Jetson port", TREE);
  await tick();
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c5", input: { agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" } });
  const deliver = () => f.emit("tool_result", {
    toolName: "task", toolCallId: "c5", input: call.input, isError: false, content: [],
    details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: EN_REPORT }] },
  });
  return { f, deliver };
}

test("triage and acceptance verdicts are applied per item and delivered as ONE aside while the run is active", async () => {
  const { f, deliver } = await reported(TRIAGE_AND_ACCEPT);
  f.setIdle(false);
  await f.emit("agent_start");
  await f.emit("turn_start");
  const before = f.sent.length;
  const result = await deliver();
  assert.match(result.additionalContext, /The judge is checking whether the PURPOSE of t1\.1 is achieved and which candidates are required/);
  await tick(12);
  const state = f.state();
  const byTitle = title => state.nodes.find(n => n.title === title);
  assert.equal(byTitle("Only tested for 60 s").status, "proposed");
  assert.equal(byTitle("Only tested for 60 s").purpose, "Prove the port is stable over a long run");
  assert.equal(byTitle("The optimisation branch is not merged").status, "dropped");
  assert.equal(byTitle("The optimisation branch is not merged").rationale, "Merging is tracked elsewhere.");
  assert.equal(byTitle("Calibrate the second camera").status, "blocked");
  assert.equal(state.decisions.length, 1);
  assert.equal(state.decisions[0].nodeId, byTitle("Calibrate the second camera").id);
  assert.equal(byTitle("Compare detections with the x86 build").status, "proposed");
  assert.equal(state.nodes.find(n => n.id === "t1.1").status, "in_progress", "not achieved: the node stays open");
  assert.deepEqual(state.verdicts.slice(-2).map(v => v.kind), ["triage", "acceptance"]);
  assert.equal(state.spend.calls >= 2, true);
  assert.equal(f.sent.length, before, "a provider callback never sends an aside by itself");
  await f.emit("tool_call", { toolName: "read", toolCallId: "r1", input: {} });
  await f.emit("tool_call", { toolName: "read", toolCallId: "r2", input: {} });
  const asides = f.sent.slice(before);
  assert.equal(asides.length, 1);
  assert.equal(asides[0].options.deliverAs, "aside");
  const card = asides[0].payload.content;
  assert.match(card, /Judge verdict v\d+ — triage on t1\.1/);
  assert.match(card, /Conclusion: "1 required, 2 not required, 1 for the owner"/);
  assert.match(card, /The stability claim carries the requirement/);
  assert.match(card, /Judge verdict v\d+ — acceptance on t1\.1/);
  assert.match(card, /result parity with x86 was not compared/);
  assert.match(card, /Changed: .*required → proposed/);
  assert.match(card, /accept or reject .* with decide/);
  assert.match(card, /t1\.1 stays open/);
});

test("with the session idle a verdict card is display-only (excludeFromContext) and never an aside", async () => {
  const { f, deliver } = await reported(TRIAGE_AND_ACCEPT);
  const before = f.sent.length;
  await deliver();
  await tick(12);
  const cards = f.sent.slice(before);
  assert.ok(cards.length >= 1);
  for (const card of cards) {
    assert.equal(card.payload.excludeFromContext, true);
    assert.equal(card.options, undefined);
    assert.equal(card.payload.customType, "smart-todo:reminder");
  }
  assert.equal(f.state().pendingContext, true, "the next prompt carries the change");
});

test("an achieved acceptance closes the node by the judge, without auto-meeting its requirements", async () => {
  const { f, deliver } = await reported({
    triage: user => ({ reasoning: "None is needed.", candidates: [...user.matchAll(/^(t1(?:\.\d+)+): /gm)].map(m => ({ id: m[1], verdict: "not_required", reasoning: "Not needed for the goal." })) }),
    acceptance: () => ({ achieved: true, method_ok: true, reasoning: "Measured on the target board as the purpose asks.", quotes: [], gaps: [] }),
  });
  await f.tool({ op: "req_add", text: "Must run on the Jetson", quote: "run on the Jetson", source: { kind: "owner_message" } });
  await deliver();
  await tick(12);
  const state = f.state();
  const node = state.nodes.find(n => n.id === "t1.1");
  // Triage dropped every harvested candidate, so R4 auto-closes t1.1
  // (and its parent t1) before the acceptance verdict lands; the
  // acceptance verdict is then a no-op refusal, not a second close.
  assert.equal(node.status, "completed");
  assert.match(node.evidence, /all children closed:/);
  assert.equal(state.requirements[0].status, "open");
  assert.equal(state.nodes.find(n => n.id === "t1").status, "completed", "the parent auto-closes with its last child");
});

test("a stale verdict is discarded but its tokens are charged; a clear cancels the judge in flight", async () => {
  const held = [];
  const { f, deliver } = await reported({
    triage: () => { const p = Promise.withResolvers(); held.push(p); return p.promise; },
    acceptance: () => ({ achieved: true, method_ok: true, reasoning: "ok", quotes: [], gaps: [] }),
  });
  await deliver();
  await tick();
  assert.equal(held.length, 1, "one job at a time: acceptance waits behind triage");
  assert.equal(f.calls.filter(c => c.kind === "acceptance").length, 0);
  // The main model decides every candidate itself while the judge is still thinking.
  const candidates = f.state().nodes.filter(n => n.status === "candidate").map(n => n.id);
  await f.tool({ op: "decide", decisions: candidates.map(id => ({ id, accept: false, reason: "handled" })) });
  const callsBefore = f.state().spend.calls;
  held[0].resolve({ reasoning: "late", candidates: candidates.map(id => ({ id, verdict: "required", reasoning: "needed", purpose: "p" })) });
  await tick(12);
  const state = f.state();
  assert.ok(candidates.every(id => state.nodes.find(n => n.id === id).status === "dropped"), "the stale verdict changed nothing");
  assert.equal(state.verdicts.some(v => v.kind === "triage"), false);
  // The charge lands as an ACCOUNT entry (same revision), so read the
  // reload-visible spend, not the last state entry's snapshot.
  assert.equal(f.spend().calls > callsBefore, true, "but its usage is on the account");
  assert.equal(f.spend().inputTokens >= 100, true);

  // Second half: a clear aborts the running call and drops the waiting one.
  const again = [];
  const g = await reported({
    triage: () => { const p = Promise.withResolvers(); again.push(p); return p.promise; },
    acceptance: () => ({ achieved: true, method_ok: true, reasoning: "ok", quotes: [], gaps: [] }),
  });
  await g.deliver();
  await tick();
  const call = g.f.calls.find(c => c.kind === "triage");
  assert.equal(call.signal.aborted, false);
  g.f.entries.push({ type: "reset_boundary" });
  await g.f.emit("session_clear");
  assert.equal(call.signal.aborted, true);
  again[0].resolve({ reasoning: "late", candidates: [] });
  await tick(12);
  assert.equal(g.f.calls.filter(c => c.kind === "acceptance").length, 0, "the waiting job never ran");
  assert.equal(g.f.entries.filter(e => e.customType === "smart-todo-state").at(-1).data.nodes.length > 1, true);
});

test("the judge queue runs one job at a time, FIFO, with a timeout per job, and never applies after cancel", async () => {
  const timers = new Map();
  let id = 0;
  const asks = [], charged = [], applied = [];
  const queue = judgeQueue({
    ask: (kind, _materials, signal) => { const p = Promise.withResolvers(); asks.push({ kind, signal, ...p }); return p.promise; },
    charge: spend => charged.push(spend),
    setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    clearTimer: key => timers.delete(key),
  });
  const job = (kind, fresh = () => true) => ({ kind, timeoutMs: 5000, materials: () => ({ goal: "g", docs: [] }), fresh, apply: r => applied.push([kind, r.error ?? "ok"]) });
  const spend = { calls: 1, inputTokens: 7, outputTokens: 3 };
  const first = queue.enqueue(job("triage"));
  const second = queue.enqueue(job("acceptance", () => false));
  const third = queue.enqueue(job("ledger"));
  const skipped = queue.enqueue({ ...job("stop"), materials: () => undefined });
  await tick();
  assert.equal(asks.length, 1);
  assert.equal(queue.size(), 4);
  assert.deepEqual([...timers.values()].map(t => t.ms), [5000]);
  [...timers.values()][0].fn();
  assert.equal(asks[0].signal.aborted, true, "the job's own controller is aborted by its own timeout");
  // The timeout settles the job and releases the slot at once — without
  // waiting for the provider to settle on the abort.
  const timedOut = await first;
  assert.equal(timedOut.status, "timeout");
  assert.equal(timedOut.result.error, "judge timed out");
  await tick();
  assert.equal(asks.length, 2, "the next job starts without resolving the timed-out provider");
  asks[0].resolve({ dropped: [], error: "aborted", spend, ms: 1 });
  assert.equal((await first).status, "timeout", "a late provider result is ignored after timeout");
  asks[1].resolve({ dropped: [], output: {}, spend, ms: 1 });
  assert.equal((await second).status, "stale");
  await tick();
  assert.equal(asks.length, 3);
  queue.cancel();
  assert.equal(asks[2].signal.aborted, true);
  asks[2].resolve({ dropped: [], output: {}, spend, ms: 1 });
  assert.equal((await third).status, "cancelled");
  assert.equal((await skipped).status, "cancelled");
  await queue.drained();
  assert.deepEqual(applied, [], "timed-out, stale and cancelled results are never applied");
  assert.deepEqual(charged, [spend, spend], "stale and cancelled results are charged, never applied");
  assert.equal(timers.size, 0);
});

test("a background spawn is bound by agent id and its later async-result is stored on the node", async () => {
  const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", TREE);
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c6", input: { context: "c", tasks: [
    { name: "Ada", agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" },
    { name: "Bo", agent: "task", task: "Look at the camera driver", solutionSpace: "" },
  ] } });
  const result = await f.emit("tool_result", {
    toolName: "task", toolCallId: "c6", input: call.input, isError: false, content: [],
    details: { results: [], progress: [{ index: 0, id: "Ada" }, { index: 1, id: "Bo" }], async: { state: "running", jobId: "Ada", jobIds: ["Ada", "Bo"], type: "task" } },
  });
  assert.match(result.additionalContext, /Background work is bound to t1\.1, t2/);
  assert.deepEqual(f.entries.filter(e => e.customType === "smart-todo-dispatch").at(-1).data.jobs, { Ada: "t1.1", Bo: "t2" });
  assert.equal(f.state().nodes.find(n => n.id === "t1.1").report, undefined);
  // The binding survives a reload: it is rebuilt from the branch.
  await f.emit("session_start");
  f.setIdle(false);
  await f.emit("agent_start");
  await f.emit("turn_start");
  const before = f.sent.length;
  const delivery = `<system-notice>\nBackground job Ada has completed.\n<task-result id="Ada" agent="task" status="completed" duration="9s">\n<output>\n${EN_REPORT}\n</output>\n</task-result>\n</system-notice>`;
  await f.emit("message_end", { message: { role: "custom", customType: "async-result", content: delivery, details: { jobs: [{ jobId: "Ada", type: "task" }] } } });
  const state = f.state();
  assert.equal(state.nodes.find(n => n.id === "t1.1").report.agentId, "Ada");
  assert.equal(state.nodes.filter(n => n.status === "candidate").length, 4);
  assert.deepEqual(f.entries.filter(e => e.customType === "smart-todo-dispatch").at(-1).data.jobs, { Bo: "t2" });
  await f.emit("tool_call", { toolName: "read", toolCallId: "r", input: {} });
  assert.equal(f.sent.length, before + 1);
  assert.equal(f.sent.at(-1).options.deliverAs, "aside");
  assert.match(f.sent.at(-1).payload.content, /Report from Ada stored on t1\.1/);
});

test("ask is never blocked: the question is filed, the dialog's answer closes it, and the ledger judge reads the answer", async () => {
  const f = await started({
    judge: judgeFor({
      ledger: user => (user.includes("Owner's answer")
        ? { reasoning: "The owner sharpened the target.", add: [{ text: "Keep x86 as the fallback", quote: "keep x86 as a fallback" }], modify: [], waive: [], answers: [] }
        : { reasoning: "Nothing explicit yet.", add: [], modify: [], waive: [], answers: [] }),
    }),
  }, "Ship the Jetson port", TREE);
  await tick();
  const html = "<form><p>Ship on the Jetson only, or keep x86?</p><input name=\"choice\"></form>";
  const call = await f.emit("tool_call", { toolName: "ask", toolCallId: "a1", input: { html } });
  assert.equal(call, undefined, "never blocked, never rewritten");
  let state = f.state();
  assert.equal(state.decisions.length, 1);
  assert.equal(state.decisions[0].question, "Ship on the Jetson only, or keep x86?");
  assert.equal(state.decisions[0].status, "waiting_owner");
  await f.emit("tool_result", { toolName: "ask", toolCallId: "a1", input: { html }, isError: false, details: { answers: [] },
    content: [{ type: "text", text: "choice: Jetson first, but keep x86 as a fallback" }] });
  await tick(12);
  state = f.state();
  // Ask answers are append-only first: the dialog answer is recorded on
  // the thread and deferred to the thread judge — it never resolves the
  // decision directly (a refusal/explanation must not unlock work).
  assert.equal(state.decisions[0].status, "waiting_agent");
  assert.equal(state.decisions[0].answer, "choice: Jetson first, but keep x86 as a fallback");
  assert.equal(state.decisions[0].resolution, undefined);
  const ownerEntry = [...state.decisions[0].thread].reverse().find((m) => m.role === "owner");
  assert.equal(ownerEntry?.text, "choice: Jetson first, but keep x86 as a fallback");
  assert.ok(ownerEntry?.inputEventId, "ask answer carries a recorded owner input id");
  assert.deepEqual(state.requirements.map(r => [r.text, r.quote, r.origin]), [["Ship the Jetson port", "Ship the Jetson port", "owner"], ["Keep x86 as the fallback", "keep x86 as a fallback", "judge"]], "seeded plan requirement first, then the ledger judge's addition");
  const asked = f.calls.find(c => c.kind === "ledger" && c.user.includes("Owner's answer"));
  assert.match(asked.user, /Question the agent asked the owner/);
  // "Chat about this" is not an answer: the decision stays open.
  await f.emit("tool_call", { toolName: "ask", toolCallId: "a2", input: { html: "<form><p>Which camera?</p></form>" } });
  await f.emit("tool_result", { toolName: "ask", toolCallId: "a2", input: {}, isError: false, details: { chatRedirect: true }, content: [{ type: "text", text: "let us discuss" }] });
  await tick(12);
  assert.equal(f.state().decisions.find(d => d.question === "Which camera?").status, "waiting_owner");
});

test("the brief is rendered from state only and stays bounded", async () => {
  const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship <b>the</b> port", [{ title: "A \"quoted\" title", purpose: "p".repeat(300) }]);
  const brief = buildBrief(f.state(), "t1");
  assert.match(brief, /Goal: "Ship &lt;b&gt;the&lt;\/b&gt; port"/);
  assert.match(brief, /t1 "A \\"quoted\\" title"/);
  assert.ok(brief.length <= 6000);
  assert.equal(buildBrief(f.state(), "t404"), "");
});
