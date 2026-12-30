import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
import { fullState } from "../lib/smart-todo-fixture.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { SmartTodoPanel, answerSmartTodoDecision, smartTodoExpectedThreadSeq, OnboardingDraftView, buildSmartTodoStateSignal, smartTodoDecisionSignature } = await jiti.import("./SmartTodoPanel.tsx");
const { SmartTodoNote, SmartTodoToolNote } = await jiti.import("./SmartTodoInline.tsx");
const { parseSmartTodoModel, detectSmartTodoLanguage, smartTodoVerdictStats, smartTodoInlineState } = await jiti.import("../lib/smart-todo-model.ts");
const { submitSmartTodoAnswer, newSmartTodoInputEventId, AgentCommandError } = await jiti.import("../lib/agent-client.ts");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

function render(element) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, element));
}
const panel = (state, props = {}) => render(React.createElement(SmartTodoPanel, {
  model: parseSmartTodoModel(state), onPrefill() {}, sessionId: "s1", ...props,
}));
function threadState() {
  const state = fullState();
  state.decisions = [
    { id: "d1", question: "Which floor?", why: "Owner knows the line rate.", status: "waiting_owner", seq: 30, thread: [
      { seq: 1, role: "judge", text: "Needs an owner decision." },
      { seq: 2, role: "owner", text: "What floor do you recommend?" },
    ] },
    { id: "d2", question: "Ship without SDK?", status: "waiting_agent", seq: 25, whoMustAct: "agent", resolutionType: "objective_evidence", thread: [
      { seq: 1, role: "judge", text: "Checking the licence path." },
      { seq: 2, role: "agent", text: "Verifying the fallback build now." },
    ] },
    { id: "d3", question: "Keep x86?", status: "resolved", seq: 20, resolution: { by: "owner", text: "Keep it.", reasoning: "Owner confirmed.", seq: 3 }, thread: [
      { seq: 1, role: "judge", text: "Asked." },
      { seq: 2, role: "owner", text: "Keep it." },
    ] },
  ];
  return state;
}

test("threads: waiting_owner gets a form; waiting_agent/resolved are read-only threads", () => {
  const html = panel(threadState());
  assert.match(html, /data-smart-todo-decisions="1"/, "only waiting_owner counts as needs-you");
  assert.match(html, /data-smart-todo-answer-form="d1"/);
  assert.doesNotMatch(html, /data-smart-todo-answer-form="d2"/, "waiting_agent never gets an answer box");
  assert.doesNotMatch(html, /data-smart-todo-answer-form="d3"/, "resolved never gets an answer box");
  assert.match(html, /data-smart-todo-decision-id="d2" data-smart-todo-decision-state="waiting_agent"[\s\S]*?Waiting on the agent/);
  assert.match(html, /data-smart-todo-decision-id="d3" data-smart-todo-decision-state="resolved"[\s\S]*?Resolved/);
  assert.match(html, /data-smart-todo-thread="d2" data-smart-todo-thread-seq="2"/);
  assert.match(html, /data-smart-todo-thread-role="agent"[\s\S]*?Verifying the fallback build now\./);
  assert.match(html, /data-smart-todo-resolution="d3"[\s\S]*?Keep it\./);
  assert.match(html, /data-smart-todo-decision-authorization="d2"[\s\S]*?Objective evidence/);
});

test("ledger tab: waiting_agent is pending-agent, never answered history; draft-only panel renders the draft", () => {
  const html = panel(threadState(), { initialTab: "ledger" });
  assert.match(html, /data-smart-todo-waiting-agent="d2"/, "waiting_agent gets its own pending section");
  assert.doesNotMatch(html, /data-smart-todo-answered="d2"/, "waiting_agent must not appear under answered decisions");
  assert.match(html, /data-smart-todo-answered="d3"/, "resolved is answered history");
  assert.match(html, /data-smart-todo-waiting-agent="d2"[\s\S]*?data-smart-todo-thread="d2"/, "pending-agent row shows the thread");

  const draft = {
    draftId: "gd-7", draftVersion: 3, goalText: "Arm64 migration", status: "draft_proposed",
    grounding: { facts: [], assumptions: [], unresolved: [] },
    vision: { original: "Arm64 migration", successCriteria: ["Runs"], constraints: [], nonGoals: [] },
    plan: { phases: [], requirements: [], risks: [] }, ownerQuestions: [],
    proposal: { proposalId: "p7", deliveryState: "delivered", deliveredSeq: 4, draftVersion: 3, text: "proposal" },
  };
  const draftHtml = render(React.createElement(I18nProvider, null, React.createElement(SmartTodoPanel, {
    model: parseSmartTodoModel({ version: 3, onboarding: draft }), onPrefill() {}, sessionId: "s1",
  })));
  assert.match(draftHtml, /data-smart-todo-onboarding="true" data-smart-todo-draft-status="draft_proposed" data-smart-todo-draft-version="3"/, "draft-only model renders the onboarding section");
  assert.match(draftHtml, /Arm64 migration/);
});

test("expectedThreadSeq comes from the decision thread (last seq, 0 when empty)", () => {
  const model = parseSmartTodoModel(threadState());
  const byId = new Map(model.decisions.map((d) => [d.id, d]));
  assert.equal(smartTodoExpectedThreadSeq(byId.get("d1")), 2);
  const empty = parseSmartTodoModel({ ...fullState(), decisions: [{ id: "dx", question: "Q?", status: "waiting_owner" }] });
  assert.equal(smartTodoExpectedThreadSeq(empty.decisions[0]), 0);
  assert.equal(detectSmartTodoLanguage("把这个文档作为 goal"), "zh-CN");
  assert.equal(detectSmartTodoLanguage("Migrate the sorter"), "en");
});

async function withFetch(handler, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return handler(url, init); };
  try { await fn(calls); } finally { globalThis.fetch = original; }
}
const okJson = (data) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

test("answer identity: inputEventId generated, stable on retry, expectedThreadSeq sent", async () => {
  await withFetch(async () => okJson({ decisionId: "d1", handled: true }), async (calls) => {
    const id = newSmartTodoInputEventId();
    await submitSmartTodoAnswer("s1", "d1", "Keep 30", { inputEventId: id, expectedThreadSeq: 2 });
    await submitSmartTodoAnswer("s1", "d1", "Keep 30", { inputEventId: id, expectedThreadSeq: 2 });
    assert.equal(JSON.parse(calls[0].init.body).inputEventId, id);
    assert.equal(JSON.parse(calls[1].init.body).inputEventId, id, "retry reuses the same inputEventId");
    assert.equal(JSON.parse(calls[0].init.body).expectedThreadSeq, 2);
    await submitSmartTodoAnswer("s1", "d1", "Keep 30");
    const generated = JSON.parse(calls[2].init.body).inputEventId;
    assert.equal(typeof generated, "string");
    assert.ok(generated.length > 0, "generated when the caller supplies none");
    assert.notEqual(generated, id);
  });
  await withFetch(async () => okJson({ decisionId: "d1", handled: true, duplicate: true, threadMessageId: "d1:3", threadMessageSeq: 3 }), async () => {
    const result = await submitSmartTodoAnswer("s1", "d1", "Keep 30", { inputEventId: "dup-1", expectedThreadSeq: 2 });
    assert.equal(result.duplicate, true, "duplicate idempotent success is reported, not thrown");
    assert.equal(result.threadMessageId, "d1:3");
  });
});

test("answer identity: 409 and 400 surface as AgentCommandError with status", async () => {
  await withFetch(async () => ({ ok: false, status: 409, json: async () => ({ error: "Stale expectedThreadSeq" }) }), async () => {
    await assert.rejects(() => submitSmartTodoAnswer("s1", "d1", "x", { inputEventId: "i1", expectedThreadSeq: 1 }),
      (error) => error instanceof AgentCommandError && error.status === 409 && /Stale/.test(error.message));
  });
  await withFetch(async () => ({ ok: false, status: 400, json: async () => ({ error: "answer must be a non-empty string" }) }), async () => {
    await assert.rejects(() => answerSmartTodoDecision("s1", "d1", "x", { inputEventId: "i2" }),
      (error) => error instanceof AgentCommandError && error.status === 400);
  });
});

test("verdict stats: structured counts, audit gaps, coverage reason, unknown walltime", () => {
  const state = fullState();
  state.verdicts = [{
    id: "v1", kind: "ledger", subject: "t1", seq: 9, conclusion: "mixed",
    findings: [
      { question: "R1", subject: "R1", type: "requirement", status: "satisfied" },
      { question: "R2", subject: "R2", type: "requirement", status: "not_satisfied" },
      { question: "R3", subject: "R3", type: "requirement", status: "cannot_tell" },
      { question: "R4", subject: "R4", type: "requirement", status: "owner" },
      { question: "R5", subject: "R5", type: "requirement", status: "not_in_scope" },
      { question: "M1", subject: "M1", type: "audit", applicability: "applies", finding: "gap" },
      { question: "M2", subject: "M2", type: "audit", applicability: "not_applicable", finding: "none" },
    ],
  }];
  const model = parseSmartTodoModel(state);
  const stats = smartTodoVerdictStats(model.verdicts[0]);
  assert.deepEqual([stats.checked, stats.satisfied, stats.notSatisfied, stats.cannotTell, stats.owner, stats.notInScope, stats.auditTotal, stats.auditGaps], [5, 1, 1, 1, 1, 1, 2, 1]);
  const html = panel(state, { initialTab: "judge" });
  assert.match(html, /data-smart-todo-verdict-stats="true"/);
  assert.match(html, /data-smart-todo-stat="satisfied">✓ 1</);
  assert.match(html, /data-smart-todo-stat="audit_gaps">audit gaps 1\/2/);
  assert.match(html, /data-smart-todo-audit-applicability="applies"/);
  assert.match(html, /data-smart-todo-audit-applicability="not_applicable"/);
  assert.match(html, /data-smart-todo-walltime-unknown="true"[\s\S]*?⏱ unknown/, "missing walltime is unknown, never 0");

  const zero = fullState();
  zero.verdicts = [{ id: "vz", kind: "ledger", subject: "t1", seq: 9, conclusion: "no checks", coverageReason: "cap_truncated", findings: [] }];
  const zeroHtml = panel(zero, { initialTab: "judge" });
  assert.match(zeroHtml, /data-smart-todo-coverage-reason="cap_truncated"[\s\S]*?check cap truncated the coverage/);
  assert.doesNotMatch(zeroHtml, /all OK|All OK/);
});

test("onboarding draft view: phase, vision, questions, proposal delivery gates confirm", () => {
  const draft = {
    draftId: "draft-1", draftVersion: 2, goalText: "把分选机迁移到 arm64", status: "draft_proposed",
    vision: { original: "Arm64 sorter", successCriteria: ["Runs on Jetson"], constraints: ["No x86 break"], nonGoals: ["Rewrite UI"] },
    grounding: { facts: [], assumptions: ["Jetson available"], unresolved: [] },
    plan: { phases: [{ title: "Build", purpose: "Cross-compile", acceptance: "Smoke passes", tasks: ["t1"] }], requirements: [], risks: [] },
    ownerQuestions: [{ id: "q1", question: "Which board?", why: "Changes the target.", answer: "Orin" }],
    proposal: { proposalId: "p1", deliveryState: "delivered", deliveredSeq: 4, draftVersion: 2, text: "My understanding: migrate…" },
  };
  const model = parseSmartTodoModel({ ...fullState(), onboarding: draft });
  const html = render(React.createElement(I18nProvider, null, React.createElement(OnboardingDraftView, { model, onPrefill() {} })));
  assert.match(html, /data-smart-todo-onboarding="true" data-smart-todo-draft-status="draft_proposed" data-smart-todo-draft-version="2"/);
  assert.match(html, /Awaiting your confirmation/);
  assert.match(html, /data-smart-todo-draft-proposal="p1" data-smart-todo-proposal-delivery="delivered"/);
  assert.match(html, /data-smart-todo-draft-confirm="true"(?![^>]*\bdisabled\b)/, "confirm enabled once delivered");
  assert.match(html, /data-smart-todo-draft-cancel="true"/);
  assert.match(html, /data-smart-todo-draft-question="q1"[\s\S]*?Orin/);
  const pending = parseSmartTodoModel({ ...fullState(), onboarding: { ...draft, proposal: { proposalId: "p2", deliveryState: "pending" } } });
  const pendingHtml = render(React.createElement(I18nProvider, null, React.createElement(OnboardingDraftView, { model: pending, onPrefill() {} })));
  assert.match(pendingHtml, /data-smart-todo-draft-confirm="true" disabled/, "confirm disabled before delivery");
});

test("control banner, owner language, authorizations, dependsOn and verification", () => {
  const state = fullState();
  state.control = { mode: "paused_by_owner", setBy: "owner", inputId: "in1", seq: 41, reason: "Stop and explain first.", allowedActions: [], forbiddenActions: ["dispatch"] };
  state.goal = { ...state.goal, text: "把分选机迁移到 arm64" };
  state.nodes.find((n) => n.id === "t1.2").dependsOn = ["t1.1"];
  state.verifications = [{ requirementId: "R2", requirementVersion: 1, kind: "deliverable", status: "failed", evidenceRefs: [], counterEvidenceRefs: [], verifiedBy: "judge", verifiedAt: "2026-12-30", validForGoalVersion: 1, validForEvidenceVersion: 1 }];
  state.authorizations = [{ id: "auth1", ownerMessageId: "m1", inputEventId: "e1", action: "Only write an issue", target: "t3", scope: ["issue"], grantedAtSeq: 40, version: 1, status: "active" }];
  const html = panel(state);
  assert.match(html, /data-smart-todo-owner-language="zh-CN"/);
  assert.match(html, /data-smart-todo-control="paused_by_owner"[\s\S]*?Paused by you[\s\S]*?Stop and explain first\./);
  assert.match(html, /data-smart-todo-depends-on="t1\.1"/);
  assert.match(html, /data-smart-todo-authorization="auth1"[\s\S]*?Only write an issue/);
  assert.match(html, /data-smart-todo-decision-threads="true"/);
});

test("stale scaffold root title falls back to the goal text", () => {
  const state = fullState();
  state.nodes[0].title = "# Target";
  const model = parseSmartTodoModel(state);
  assert.equal(model.roots[0].title, "Migrate the sorter to arm64");
});

test("closed leaves fold into a structured closed group under the parent", () => {
  const state = fullState();
  for (let i = 1; i <= 4; i++) state.nodes.push({ id: `t1.c${i}`, parentId: "t1", title: `Closed ${i}`, kind: "task", status: i % 2 ? "completed" : "dropped" });
  const html = panel(state);
  assert.match(html, /data-smart-todo-closed-group="5"/, "closed run (t1.1 + 4 new) folds into one group row");
  assert.match(html, /5 closed · 3 done, 2 dropped/);
});

test("inline notes surface control state and pending owner threads", () => {
  const html = render(React.createElement(SmartTodoNote, {
    customType: "smart-todo:reminder", body: "[Smart TODO] Update", controlMode: "scope_uncertain", pendingOwnerDecisions: 2,
  }));
  assert.match(html, /data-smart-todo-inline-control="scope_uncertain"[\s\S]*?Scope unclear/);
  assert.match(html, /data-smart-todo-inline-pending-owner="2"/);
  const toolHtml = render(React.createElement(SmartTodoToolNote, { input: { op: "goal_start", id: "draft-1" }, resultText: "[Smart TODO] Draft created", controlMode: "completed" }));
  assert.match(toolHtml, /data-smart-todo-inline-control="completed"/);
});

test("inline state derives from the authoritative model, absent safely without one", () => {
  assert.deepEqual(smartTodoInlineState(null), {});
  assert.deepEqual(smartTodoInlineState(undefined), {});
  const state = fullState();
  // fixture d1 is status "open" (legacy waiting_owner) -> one pending owner decision.
  assert.deepEqual(smartTodoInlineState(parseSmartTodoModel(state)), { pendingOwnerDecisions: 1 });
  state.control = { mode: "paused_by_owner", setBy: "owner", inputId: "in1", seq: 41, reason: "Stop.", allowedActions: [], forbiddenActions: [] };
  const derived = smartTodoInlineState(parseSmartTodoModel(state));
  assert.deepEqual(derived, { controlMode: "paused_by_owner", pendingOwnerDecisions: 1 });
  const html = render(React.createElement(SmartTodoNote, { customType: "smart-todo:reminder", body: "[Smart TODO] Update", ...derived }));
  assert.match(html, /data-smart-todo-inline-control="paused_by_owner"/);
  assert.match(html, /data-smart-todo-inline-pending-owner="1"/);
  const bare = render(React.createElement(SmartTodoNote, { customType: "smart-todo:reminder", body: "[Smart TODO] Update" }));
  assert.doesNotMatch(bare, /data-smart-todo-inline-(control|pending-owner)/);
  assert.match(bare, /Smart TODO/);
});

test("conflict host wiring: epoch bump changes the refetch signal; decision signature moves only on new state", () => {
  const base = { widgetText: "w", statusText: "s", newestIndex: 3, epoch: "0:0" };
  assert.equal(buildSmartTodoStateSignal(base), buildSmartTodoStateSignal({ ...base }));
  assert.notEqual(buildSmartTodoStateSignal(base), buildSmartTodoStateSignal({ ...base, epoch: "0:1" }), "onConflict bump must change the useSmartTodoState signal");
  assert.notEqual(buildSmartTodoStateSignal(base), buildSmartTodoStateSignal({ ...base, newestIndex: 4 }));
  const decision = { status: "waiting_owner", seq: 30, thread: [{ seq: 29 }] };
  assert.equal(smartTodoDecisionSignature(decision), smartTodoDecisionSignature({ ...decision, thread: [{ seq: 29 }] }), "unchanged refetch keeps the conflict");
  assert.notEqual(smartTodoDecisionSignature(decision), smartTodoDecisionSignature({ ...decision, thread: [{ seq: 29 }, { seq: 31 }] }), "new thread tail clears the conflict");
  assert.notEqual(smartTodoDecisionSignature(decision), smartTodoDecisionSignature({ ...decision, status: "waiting_agent" }));
  const html = panel(fullState(), { onConflict() {} });
  assert.match(html, /data-smart-todo-answer-form="d1"/, "panel accepts onConflict and still renders the answer form");
});
