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

test("caps rendered nodes at 64", () => {
  const nodes = [
    { id: "t0", parentId: null, title: "Root", kind: "goal", status: "pending", origin: "user", createdSeq: 0, updatedSeq: 0 },
  ];
  for (let i = 1; i <= 80; i += 1) nodes.push(node({ id: `t${i}`, title: `Task ${i}` }));
  const parsed = parseSmartTodoState(state({ nodes }));
  assert.ok(parsed);
  assert.equal(parsed.totalNodes, 81);
  assert.equal(parsed.renderedNodes, 64);
  assert.equal(parsed.truncatedNodes, 17);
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
