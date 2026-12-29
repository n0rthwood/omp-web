import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { SmartTodoPreview, parseSmartTodoState, isSmartTodoToolName } = await jiti.import("./SmartTodoPreview.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");
const { zhCNLocale } = await jiti.import("../lib/i18n/messages/zh-CN.ts");

function node(overrides = {}) {
  return {
    id: "t1",
    parentId: "t0",
    title: "Compatibility migration",
    kind: "subgoal",
    status: "in_progress",
    origin: "agent",
    createdSeq: 1,
    updatedSeq: 1,
    ...overrides,
  };
}

function state(overrides = {}) {
  return {
    version: 1,
    goal: { source: "plugin", text: "Migrate joysort2026 from x86 to arm64/Jetson", requestExcerpt: "Please migrate joysort2026 from x86 to arm64/Jetson." },
    goalHistory: [],
    nodes: [
      { id: "t0", parentId: null, title: "Migrate joysort2026 from x86 to arm64/Jetson", kind: "goal", status: "in_progress", origin: "user", createdSeq: 0, updatedSeq: 0 },
      node(),
      node({ id: "t1.1", parentId: "t1", title: "Benchmark baseline", kind: "task", status: "completed" }),
      node({ id: "t1.2", parentId: "t1", title: "Remaining package tests", kind: "task", status: "pending" }),
      node({ id: "t2", parentId: "t0", title: "Performance target", kind: "subgoal", status: "in_progress", origin: "reviewer" }),
      node({ id: "t2.1", parentId: "t2", title: "Optimize Jetson inference", kind: "task", status: "pending" }),
      node({ id: "t2.2", parentId: "t2", title: "Profile kernel launch overhead", kind: "task", status: "pending" }),
    ],
    focus: "t1.2",
    proposals: [{ id: "p1", op: "done", nodeId: "t1.1", evidence: "3.1 tok/s measured", seq: 4 }],
    rollingSummary: "",
    seq: 5,
    lastReviewSeq: 0,
    revision: 14,
    pendingContext: false,
    spend: { reviews: 0, inputTokens: 0, outputTokens: 0 },
    lastProgress: "stalled",
    ...overrides,
  };
}

function render(parsed) {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(SmartTodoPreview, { state: parsed })),
  );
}

test("parses the exact state shape directly in details and builds a tree", () => {
  const parsed = parseSmartTodoState(state());
  assert.ok(parsed);
  assert.equal(parsed.totalNodes, 7);
  assert.equal(parsed.renderedNodes, 7);
  assert.equal(parsed.truncatedNodes, 0);
  assert.equal(parsed.focus, "t1.2");
  assert.equal(parsed.revision, 14);
  assert.equal(parsed.goalText, "Migrate joysort2026 from x86 to arm64/Jetson");
  assert.equal(parsed.requestExcerpt, "Please migrate joysort2026 from x86 to arm64/Jetson.");
  assert.equal(parsed.lastProgress, "stalled");
  assert.equal(parsed.roots.length, 1);
  assert.equal(parsed.roots[0].id, "t0");
  assert.deepEqual(parsed.roots[0].children.map((child) => child.id), ["t1", "t2"]);
  assert.deepEqual(parsed.roots[0].children[0].children.map((child) => child.id), ["t1.1", "t1.2"]);
  assert.equal(parsed.proposals[0].id, "p1");
});

test("pins lastProgress to the enum and drops the progress fallback", () => {
  assert.equal(parseSmartTodoState(state({ lastProgress: undefined, progress: "on_track" })).lastProgress, undefined);
  assert.equal(parseSmartTodoState(state({ lastProgress: "free text" })).lastProgress, undefined);
  assert.equal(parseSmartTodoState(state({ lastProgress: "done" })).lastProgress, "done");
});

test("drops proposals without an id", () => {
  const parsed = parseSmartTodoState(state({ proposals: [{ op: "done", nodeId: "t1.1" }] }));
  assert.equal(parsed.proposals.length, 0);
});

test("renders the focus branch expanded and other subtrees as counts", () => {
  const html = render(parseSmartTodoState(state()));
  // Focus path t0 -> t1 -> t1.2 renders fully, including t1.1.
  assert.match(html, /data-smart-todo-node-id="t1\.2"/);
  assert.match(html, /data-smart-todo-node-id="t1\.1"/);
  assert.match(html, /Compatibility migration/);
  assert.match(html, /Benchmark baseline/);
  // Off-focus sibling t2 renders as one collapsed row; its children do not.
  assert.match(html, /data-smart-todo-node-id="t2"[^>]*data-smart-todo-collapsed="true"/);
  assert.doesNotMatch(html, /data-smart-todo-node-id="t2\.1"/);
  assert.doesNotMatch(html, /data-smart-todo-node-id="t2\.2"/);
  assert.match(html, /1\/6/); // done/total over non-root nodes only (root t0 excluded)
  // Reviewer origin and proposal id are visible; requestExcerpt is shown.
  assert.match(html, /reviewer/);
  assert.doesNotMatch(html, /smartTodo\./);
  assert.match(html, /p1/);
  assert.match(html, /Please migrate joysort2026 from x86 to arm64\/Jetson\./);
});

test("header counts terminal non-root nodes like the plugin status (root excluded)", () => {
  const html = render(parseSmartTodoState(state({
    focus: null,
    nodes: [
      { id: "t0", parentId: null, title: "Goal", kind: "goal", status: "in_progress", origin: "user", createdSeq: 0, updatedSeq: 0 },
      node({ id: "t1", status: "completed" }),
      node({ id: "t2", status: "dropped" }),
      node({ id: "t3", status: "pending" }),
      node({ id: "t4", status: "in_progress" }),
    ],
  })));
  assert.match(html, /2\/4/); // completed + dropped, over the 4 non-root nodes
  assert.doesNotMatch(html, /2\/5/);
});

test("new maps without an explicit focus show both branches rather than just the root", () => {
  const html = render(parseSmartTodoState(state({ focus: null })));
  assert.match(html, /Remaining package tests/);
  assert.match(html, /Optimize Jetson inference/);
});

test("rejects malformed details instead of rendering", () => {
  assert.equal(parseSmartTodoState(null), null);
  assert.equal(parseSmartTodoState("smart_todo"), null);
  assert.equal(parseSmartTodoState({ version: 2, nodes: [] }), null);
  assert.equal(parseSmartTodoState({ version: 1, nodes: "nope" }), null);
  assert.equal(parseSmartTodoState({ version: 1, nodes: [] }), null);
  assert.equal(parseSmartTodoState({ version: 1, nodes: [{ id: "t1" }] }), null);
  // Nested snapshot (state under `state`) is not the contract shape.
  assert.equal(parseSmartTodoState({ version: 1, state: state() }), null);
});

test("drops malformed nodes but keeps valid siblings", () => {
  const parsed = parseSmartTodoState(state({
    nodes: [
      node({ id: "t1", status: "no-such-status" }),
      node({ id: "t1.2", parentId: "missing-parent", title: "Orphan promoted" }),
    ],
  }));
  assert.ok(parsed);
  assert.equal(parsed.totalNodes, 1);
  assert.equal(parsed.roots[0].id, "t1.2");
});

test("caps rendered nodes at 96 (the v2 plugin default)", () => {
  const nodes = [
    { id: "t0", parentId: null, title: "Root", kind: "goal", status: "pending", origin: "user", createdSeq: 0, updatedSeq: 0 },
  ];
  for (let i = 1; i <= 120; i += 1) nodes.push(node({ id: `t${i}`, title: `Task ${i}` }));
  const parsed = parseSmartTodoState(state({ nodes }));
  assert.ok(parsed);
  assert.equal(parsed.totalNodes, 121);
  assert.equal(parsed.renderedNodes, 96);
  assert.equal(parsed.truncatedNodes, 25);
});

test("escapes untrusted node text instead of executing it", () => {
  const parsed = parseSmartTodoState(state({
    nodes: [node({ id: "t1", title: "<script>alert(1)</script> **bold**", rationale: "<img src=x onerror=alert(2)>" })],
  }));
  const html = render(parsed);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<strong>/);
});

test("surfaces flag and proposals as plain text", () => {
  const parsed = parseSmartTodoState(state({
    flag: { kind: "drift", note: "Drifting from the goal" },
  }));
  const html = render(parsed);
  assert.match(html, /Drifting from the goal/);
  assert.match(html, /3\.1 tok\/s measured/);
});

test("isSmartTodoToolName matches top-level and namespaced ids only", () => {
  assert.equal(isSmartTodoToolName("smart_todo"), true);
  assert.equal(isSmartTodoToolName("plugin.smart_todo"), true);
  assert.equal(isSmartTodoToolName("todo"), false);
  assert.equal(isSmartTodoToolName("smart_todo_extra"), false);
  assert.equal(isSmartTodoToolName(""), false);
});

// ---- #209: version 2 state ------------------------------------------------

const LONG_REASONING = "The benchmark measured the unoptimized build on a different kernel than the purpose requires. ".repeat(4).trim();

function v2(overrides = {}) {
  const base = { createdSeq: 1, updatedSeq: 1 };
  return {
    version: 2,
    goal: { source: "native", nativeGoalId: "g1", text: "Find a way to run joysort2026 on Jetson", requestExcerpt: "Find a way to switch to Jetson." },
    goalHistory: [],
    nodes: [
      { ...base, id: "t0", parentId: null, title: "Find a way to run joysort2026 on Jetson", kind: "goal", status: "in_progress", origin: "user" },
      { ...base, id: "t1", parentId: "t0", title: "Throughput on Jetson", kind: "subgoal", status: "in_progress", origin: "agent", purpose: "Reach usable speed on arm64", acceptance: "At least 9 tok/s over 10 minutes", serves: ["R1", "R2"] },
      { ...base, id: "t1.1", parentId: "t1", title: "Benchmark baseline", kind: "task", status: "completed", origin: "agent", evidence: "3.1 tok/s measured", verdictId: "v2",
        report: { result: "Baseline is 4.7x slower", evidence: "bench.log", method: "60 s run", caveats: ["only 60 s"], discoveries: [] } },
      { ...base, id: "t1.2", parentId: "t1", title: "Merge the TensorRT optimization", kind: "task", status: "pending", origin: "agent" },
      { ...base, id: "t2", parentId: "t0", title: "Result parity", kind: "subgoal", status: "pending", origin: "agent", purpose: "Same sorting decisions as x86" },
      { ...base, id: "t2.1", parentId: "t2", title: "Stability evidence is only 60 s", kind: "task", status: "candidate", origin: "report", purpose: "Caveat from the t1.1 report", sourceNodeId: "t1.1" },
      { ...base, id: "t2.2", parentId: "t2", title: "Compare outputs on the golden set", kind: "task", status: "proposed", origin: "judge", purpose: "Speed without parity is not a migration", verdictId: "v3", ownerCheck: true },
      { ...base, id: "t3", parentId: "t0", title: "Pick the carrier board", kind: "task", status: "blocked", origin: "agent", rationale: "Waiting for the owner" },
      { ...base, id: "t4", parentId: "t0", title: "Port the legacy camera driver", kind: "task", status: "dropped", origin: "judge", rationale: "Not required for the goal" },
    ],
    focus: "t1.2",
    requirements: [
      { id: "R1", text: "Jetson must reach usable throughput", quote: "find a way to switch, not a reason to stay", source: { kind: "owner_message", seq: 1 }, origin: "judge", status: "open" },
      { id: "R2", text: "Benchmarks use the optimized build", quote: "measure the optimized build", source: { kind: "owner_message", seq: 2 }, origin: "owner", status: "met", evidence: "bench-opt.log", nodes: ["t1.1"] },
      { id: "R3", text: "Keep x86 CI green", quote: "do not break x86", source: { kind: "goal", seq: 0 }, origin: "agent", status: "waived" },
      { id: "R4", text: "Picture quality is acceptable to the owner", quote: "I want to look at the pictures myself", source: { kind: "owner_message", seq: 3 }, origin: "judge", status: "open", ownerCheck: true },
    ],
    verdicts: [
      { id: "v2", kind: "acceptance", subject: "t1.1", conclusion: "Achieved: baseline measured", reasoning: "Short reasoning.", quotes: [], seq: 5, model: "anthropic/claude-older" },
      { id: "v3", kind: "stop", subject: "t0", conclusion: "Continue: R1 is unmet and needs no owner input", reasoning: LONG_REASONING, quotes: ["4.7x slower"], seq: 9, model: "openai/gpt-judge" },
    ],
    decisions: [
      { id: "d1", question: "Accept 8 tok/s if parity holds?", why: "Relaxing R1 is a value trade-off", options: ["Accept 8 tok/s", "Keep the 9 tok/s bar"], recommendation: "Keep the bar until TensorRT is merged", nodeId: "t3", status: "open", seq: 8 },
      { id: "d0", question: "Which Jetson model?", why: "Only the owner knows", options: ["Orin"], status: "answered", answer: "Orin NX", seq: 2 },
    ],
    seq: 9,
    revision: 21,
    pendingContext: false,
    spend: { calls: 7, inputTokens: 48200, outputTokens: 3150 },
    ...overrides,
  };
}

test("parses a v2 state: ledger, newest verdict, open decisions, spend", () => {
  const parsed = parseSmartTodoState(v2());
  assert.ok(parsed);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.totalNodes, 9);
  // Open requirements sort first; met + waived count as settled.
  assert.deepEqual(parsed.requirements.map((r) => r.id), ["R1", "R4", "R2", "R3"]);
  assert.equal(parsed.totalRequirements, 4);
  assert.equal(parsed.metRequirements, 2);
  assert.equal(parsed.requirements[1].ownerCheck, true);
  // Newest verdict is the highest seq, not the first entry.
  assert.equal(parsed.verdict.id, "v3");
  assert.equal(parsed.verdict.kind, "stop");
  assert.equal(parsed.verdict.model, "openai/gpt-judge");
  // Answered decisions are not something the human must act on.
  assert.deepEqual(parsed.decisions.map((d) => d.id), ["d1"]);
  assert.deepEqual(parsed.spend, { calls: 7, inputTokens: 48200, outputTokens: 3150 });
  const t1 = parsed.roots[0].children[0];
  assert.equal(t1.purpose, "Reach usable speed on arm64");
  assert.deepEqual(t1.serves, ["R1", "R2"]);
  assert.equal(t1.children[0].reportResult, "Baseline is 4.7x slower");
});

test("renders the requirements ledger with status, quote and evidence", () => {
  const html = render(parseSmartTodoState(v2()));
  assert.match(html, /Requirements 2\/4/);
  for (const [id, status] of [["R1", "open"], ["R2", "met"], ["R3", "waived"], ["R4", "open"]]) {
    assert.match(html, new RegExp(`data-smart-todo-requirement-id="${id}" data-smart-todo-requirement-status="${status}"`));
  }
  assert.match(html, /Jetson must reach usable throughput/);
  // Quote and evidence sit inside the row's disclosure.
  assert.match(html, /<details data-smart-todo-requirement-id="R2"[\s\S]*?Your words: measure the optimized build[\s\S]*?Evidence: bench-opt\.log[\s\S]*?<\/details>/);
  // ownerCheck is marked on the requirement that needs a human judgement.
  assert.match(html, /data-smart-todo-requirement-id="R4"[\s\S]*?data-smart-todo-owner-check="true"/);
  assert.doesNotMatch(html, /smartTodo\./);
});

test("all seven statuses are distinguishable; candidate and proposed show their purpose", () => {
  const html = render(parseSmartTodoState(v2()));
  const marker = (id) => new RegExp(`data-smart-todo-node-id="${id.replace(".", "\\.")}"[^>]*>\\s*<span[^>]*>([^<]+)<`).exec(html)?.[1];
  const markers = ["t1.2", "t1", "t3", "t1.1", "t4", "t2.1", "t2.2"].map(marker);
  assert.equal(markers.includes(undefined), false, `every status row rendered: ${markers}`);
  assert.equal(new Set(markers).size, 7, `seven distinct status marks: ${markers}`);
  for (const [id, status] of [["t1\\.2", "pending"], ["t1", "in_progress"], ["t3", "blocked"], ["t1\\.1", "completed"], ["t4", "dropped"], ["t2\\.1", "candidate"], ["t2\\.2", "proposed"]]) {
    assert.match(html, new RegExp(`data-smart-todo-node-id="${id}" data-smart-todo-status="${status}"`));
  }
  // Focus is t1.2, yet the undecided nodes under t2 stay visible with a badge and purpose.
  assert.match(html, />candidate<\/span>/);
  assert.match(html, />proposed<\/span>/);
  assert.match(html, /Purpose: Caveat from the t1\.1 report/);
  assert.match(html, /Purpose: Speed without parity is not a migration/);
  // ownerCheck on a node is marked.
  assert.match(html, /data-smart-todo-node-id="t2\.2"[\s\S]*?data-smart-todo-owner-check="true"/);
  // Expanded-path details: purpose, acceptance, served requirements, report.
  assert.match(html, /Purpose: Reach usable speed on arm64/);
  assert.match(html, /Acceptance: At least 9 tok\/s over 10 minutes/);
  assert.match(html, /Serves: R1, R2/);
  // A row off the expanded path keeps its details behind a disclosure.
  assert.match(html, /data-smart-todo-node-id="t1\.1"[\s\S]*?<details><summary[^>]*>details<\/summary>[\s\S]*?Evidence: 3\.1 tok\/s measured[\s\S]*?Report: Baseline is 4\.7x slower[\s\S]*?<\/details>/);
  assert.match(html, /Why: Not required for the goal/);
  assert.match(html, /judge/);
  assert.match(html, /2\/8/); // completed + dropped over the 8 non-root nodes
});

test("renders the newest verdict with collapsible reasoning and the model", () => {
  const html = render(parseSmartTodoState(v2()));
  assert.match(html, /data-smart-todo-verdict="stop"/);
  assert.match(html, /Judge verdict/);
  assert.match(html, /stop check/);
  assert.match(html, /Continue: R1 is unmet and needs no owner input/);
  assert.match(html, /model: openai\/gpt-judge/);
  assert.match(html, /<details[^>]*><summary[^>]*>Reasoning<\/summary>[\s\S]*?different kernel than the purpose requires/);
  assert.doesNotMatch(html, /Achieved: baseline measured/); // older verdict is not shown

  // Short reasoning renders inline, without a disclosure.
  const short = render(parseSmartTodoState(v2({ verdicts: [{ id: "v1", kind: "triage", conclusion: "Required", reasoning: "Parity is part of R1.", quotes: [], seq: 1 }] })));
  assert.match(short, /Reasoning: Parity is part of R1\./);
  assert.doesNotMatch(short, /<summary[^>]*>Reasoning<\/summary>/);
});

test("open owner decisions render first, with question, why, options and recommendation", () => {
  const html = render(parseSmartTodoState(v2()));
  assert.match(html, /data-smart-todo-decisions="1"/);
  assert.match(html, /Needs your decision \(1\)/);
  assert.match(html, /Accept 8 tok\/s if parity holds\?/);
  assert.match(html, /Why you: Relaxing R1 is a value trade-off/);
  assert.match(html, /<li>Accept 8 tok\/s<\/li><li>Keep the 9 tok\/s bar<\/li>/);
  assert.match(html, /Recommended: <\/span>Keep the bar until TensorRT is merged/);
  assert.doesNotMatch(html, /Which Jetson model\?/);
  // Most prominent: ahead of the goal line, the ledger and the tree.
  const at = html.indexOf("data-smart-todo-decisions");
  assert.ok(at < html.indexOf("data-smart-todo-requirements"));
  assert.ok(at < html.indexOf('role="tree"'));
  assert.ok(at < html.indexOf("Goal: "));
  // No block at all when nothing is open.
  assert.doesNotMatch(render(parseSmartTodoState(v2({ decisions: [] }))), /data-smart-todo-decisions/);
});

test("renders the judge spend line, and omits it when nothing was spent", () => {
  assert.match(render(parseSmartTodoState(v2())), /judge: 7 calls · 48k in \/ 3\.1k out tokens/);
  assert.doesNotMatch(render(parseSmartTodoState(v2({ spend: { calls: 0, inputTokens: 0, outputTokens: 0 } }))), /data-smart-todo-spend/);
});

test("tolerates missing, extra and malformed v2 fields", () => {
  const sparse = parseSmartTodoState({ version: 2, nodes: v2().nodes });
  assert.ok(sparse);
  assert.equal(sparse.totalRequirements, 0);
  assert.equal(sparse.verdict, undefined);
  assert.deepEqual(sparse.decisions, []);
  assert.doesNotThrow(() => render(sparse));

  const messy = parseSmartTodoState(v2({
    futureField: { nested: [1, 2, 3] },
    requirements: [null, "R9", { id: "R1" }, { id: "R2", text: "Kept", status: "someday", quote: 42 }, { id: 7, text: "bad id" }],
    verdicts: [{ kind: "vibes", conclusion: "x" }, { kind: "stop" }, { kind: "ledger", conclusion: "Two requirements added", reasoning: 5, seq: "late" }],
    decisions: "none",
    spend: { calls: "many", inputTokens: -4, outputTokens: Number.NaN },
    nodes: [...v2().nodes, { id: "t9", parentId: "t0", title: "Future status", kind: "task", status: "paused", origin: "agent" },
      { id: "t8", parentId: "t0", title: "Odd extras", kind: "task", status: "pending", origin: "agent", serves: "R1", purpose: 3, report: "text", ownerCheck: "yes" }],
  }));
  assert.ok(messy);
  assert.deepEqual(messy.requirements.map((r) => [r.id, r.status, r.quote]), [["R2", "open", undefined]]);
  assert.equal(messy.verdict.conclusion, "Two requirements added");
  assert.deepEqual(messy.decisions, []);
  assert.equal(messy.spend, undefined);
  const html = render(messy);
  assert.doesNotMatch(html, /Future status/);
  assert.match(html, /Odd extras/);
  assert.doesNotMatch(html, /smartTodo\./);
});

test("escapes untrusted v2 text in the ledger, verdict and decisions", () => {
  const html = render(parseSmartTodoState(v2({
    requirements: [{ id: "R1", text: "<script>alert(1)</script>", quote: "<img src=x onerror=alert(2)>", status: "open" }],
    verdicts: [{ id: "v1", kind: "stop", conclusion: "<b>bold</b>", reasoning: "**md** <i>x</i>", seq: 1 }],
    decisions: [{ id: "d1", question: "<iframe>", why: "w", options: ["<svg onload=1>"], status: "open", seq: 1 }],
  })));
  for (const tag of [/<script>/, /<img src=x/, /<b>bold/, /<i>x/, /<iframe>/, /<svg/, /<strong>/]) assert.doesNotMatch(html, tag);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("a v1 payload from an older journal still renders (tree, flag, proposals)", () => {
  const parsed = parseSmartTodoState(state({ flag: { kind: "blocker", note: "Waiting on hardware" }, spend: { reviews: 3, inputTokens: 1200, outputTokens: 90 } }));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.totalRequirements, 0);
  assert.deepEqual(parsed.decisions, []);
  const html = render(parsed);
  assert.match(html, /Compatibility migration/);
  assert.match(html, /Waiting on hardware/);
  assert.match(html, /p1/);
  assert.match(html, /reviewer/);
  assert.match(html, /judge: 3 calls/);
  assert.doesNotMatch(html, /data-smart-todo-requirements|data-smart-todo-verdict|data-smart-todo-decisions/);
  assert.doesNotMatch(html, /smartTodo\./);
});

test("review#7: the compact snapshot the plugin attaches as details parses and renders like the full state", async () => {
  const { mutate, applyReport, applyVerdict, uiProjection, isState } = await jiti.import("../plugins/smart-todo/src/state.ts");
  const limits = { maxNodes: 64, maxDepth: 5 };
  let full = mutate(undefined, { op: "init", goal: "Make the detector run on the Jetson", items: [
    { title: "Port the pipeline", kind: "subgoal", purpose: "The detector must run on the board", ownerCheck: true },
    { title: "Benchmark on the board", purpose: "Know whether it is fast enough", acceptance: "fps measured on the board" },
  ] }, limits, "agent", "Please make it run on the Jetson.");
  full = mutate(full, { op: "req_add", text: "Runs on the Jetson", quote: "run on the Jetson", source: { kind: "goal" } }, limits, "agent");
  full = mutate(full, { op: "start", id: "t2" }, limits, "agent");
  full = applyReport(full, "t2", { result: "9.8 fps on the board", evidence: "bench.log", method: "timed", caveats: ["Only tested for 60 s"], discoveries: [] }, limits).state;
  full = applyVerdict(full, "stop", { verdict: "owner", reasoning: "Only the owner can pick.", gaps: [], decisions: [{ question: "Buy the Orin module?", why: "cost", options: ["yes", "no"] }] }, { model: "stub/judge" }, limits).state;
  full = mutate(full, { op: "focus", id: "t2" }, limits, "agent");
  full = { ...full, spend: { calls: 3, inputTokens: 1200, outputTokens: 90 } };
  assert.equal(isState(full), true);
  const compact = uiProjection(full);
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
  assert.equal(compact.goalHistory, undefined);
  const fromFull = parseSmartTodoState(full);
  const fromCompact = parseSmartTodoState(compact);
  assert.ok(fromCompact);
  // Everything the card shows is the same from either payload, bar the harvested candidate's redundant purpose text.
  const strip = (preview) => JSON.parse(JSON.stringify(preview, (key, value) => (key === "purpose" ? undefined : value)));
  assert.deepEqual(strip(fromCompact), strip(fromFull));
  const html = render(fromCompact);
  for (const text of ["Make the detector run on the Jetson", "Runs on the Jetson", "Benchmark on the board", "Only tested for 60 s", "Buy the Orin module?", "Only the owner can pick.", "9.8 fps on the board"]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /data-smart-todo-node-id="t2"/);
});

test("both locales define every Smart TODO key the preview uses", () => {
  const en = Object.keys(enLocale.messages).filter((key) => key.startsWith("smartTodo.")).sort();
  const zh = Object.keys(zhCNLocale.messages).filter((key) => key.startsWith("smartTodo.")).sort();
  assert.deepEqual(zh, en);
  const required = [
    ...["candidate", "proposed", "pending", "in_progress", "blocked", "completed", "dropped"].map((s) => `smartTodo.status.${s}`),
    ...["user", "agent", "reviewer", "judge", "report"].map((o) => `smartTodo.origin.${o}`),
    ...["open", "met", "waived"].map((s) => `smartTodo.reqStatus.${s}`),
    ...["ledger", "triage", "acceptance", "stop"].map((k) => `smartTodo.verdictKind.${k}`),
    "smartTodo.purpose", "smartTodo.acceptance", "smartTodo.serves", "smartTodo.report", "smartTodo.ownerCheck",
    "smartTodo.requirements", "smartTodo.quote", "smartTodo.moreRequirements", "smartTodo.verdict", "smartTodo.reasoning",
    "smartTodo.model", "smartTodo.decisions", "smartTodo.decisionWhy", "smartTodo.decisionOptions",
    "smartTodo.decisionRecommendation", "smartTodo.spend", "smartTodo.details",
  ];
  for (const key of required) {
    for (const [name, locale] of [["en", enLocale], ["zh-CN", zhCNLocale]]) {
      assert.equal(typeof locale.messages[key], "string", `${name} is missing ${key}`);
      assert.ok(locale.messages[key].length > 0);
    }
  }
  for (const locale of [enLocale, zhCNLocale]) assert.equal(typeof locale.messages["injection.source.smart-todo-resume"], "string");
});
