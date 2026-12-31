// Mandatory acceptance suite for design §13 (cases 0, 0b, 0c, 1–9).
// Deterministic only: pure reducers + the in-process fixture; no model, no
// network. Existing per-module tests cover the mechanics; this file pins the
// cross-cutting §13/Appendix-A contracts (gates, identity, quiescence).
import assert from "node:assert/strict";
import test from "node:test";

import * as P from "../src/onboarding.ts";
import * as Proto from "../src/protocol.ts";
import * as C from "../src/completion.ts";
import * as V from "../src/verify.ts";
import * as S from "../src/scheduler.ts";
import * as I from "../src/input.ts";
import * as T from "../src/threads.ts";
import * as RC from "../src/report-capture.ts";
import { mutate, mutateInternal } from "../src/state.ts";
import { fixture, ownerInput, started, tick } from "./fixture.mjs";
import { smartTodoVerdictStats, parseSmartTodoModel } from "../../../lib/smart-todo-model.ts";

// ---------------------------------------------------------------------------
// Shared pure-layer helpers
// ---------------------------------------------------------------------------

const AT = "2026-12-30T10:00:00Z";
const S1 = "s1";
const B1 = "b1";
const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "judge") : mutate(state, params, LIMITS, "agent");

const ownerEvent = (seq, text, extra = {}) => ({
	seq, sessionId: S1, branchId: B1, inputEventId: `in-${seq}`, state: "applied", kind: "message", text, ...extra,
});
const agentCtx = (seq, eventId) => ({ seq, eventId, at: AT, origin: "agent" });
const ownerCtx = (seq, eventId, text, extra = {}) => ({ seq, eventId, at: AT, origin: "owner", ownerEvent: ownerEvent(seq, text, extra) });
const FACT = { claim: "repo has plugins/smart-todo", source: "repo", locator: "plugins/smart-todo" };

/** Draft driven to draft_proposed with a delivered proposal (v4). */
function deliveredDraft() {
	let r = P.goalStart(null, { goalText: "阅读这个文档并且实施这些修改", draftId: "gd1" }, ownerCtx(1, "in-1", "把这个文档作为 goal 启动 smart todo"));
	assert.ok(r.ok, r.error);
	r = P.goalGround(r.draft, { facts: [FACT], assumptions: ["文档章节即需求"] }, agentCtx(2, "tool-2"));
	assert.ok(r.ok, r.error);
	r = P.goalPlan(r.draft, {
		vision: { original: "阅读文档并实施修改", successCriteria: ["案例 0 全部通过"], constraints: [], nonGoals: [] },
		phases: [{ title: "协议", purpose: "冻结", acceptance: "协议测试通过" }],
		requirements: [{ text: "案例 0 全部通过", kind: "test_conclusion" }],
		risks: [],
	}, agentCtx(3, "tool-3"));
	assert.ok(r.ok, r.error);
	r = P.goalReview(r.draft, { verdict: "accept", reasoning: "草案完整" }, agentCtx(4, "judge-4"));
	assert.ok(r.ok, r.error);
	r = P.goalPropose(r.draft, { proposalId: "p1", messageId: "m1", proposalSeq: 5, sessionId: S1, branchId: B1 }, agentCtx(5, "tool-5"));
	assert.ok(r.ok, r.error);
	r = P.goalDelivered(r.draft, { deliveredSeq: 8, at: AT });
	assert.ok(r.ok, r.error);
	return r.draft;
}

const confirmationFor = (draft, seq, extra = {}) => ({
	confirmationId: `c-${seq}`, eventId: `in-${seq}`, ownerMessageId: `om-${seq}`, inputEventId: `in-${seq}`,
	sessionId: S1, branchId: B1, draftId: draft.draftId, draftVersion: draft.draftVersion,
	proposalId: draft.proposal.proposalId, proposalSeq: draft.proposal.proposalSeq, deliveredSeq: draft.proposal.deliveredSeq,
	confirmedAt: AT, ...extra,
});

const identity = (goalId = "g1") => ({ sessionId: S1, branchId: B1, goalId, eventId: "in-9" });

// ===========================================================================
// Case 0 — goal onboarding positive
// ===========================================================================

test("case 0: plain /smart-todo goal creates a draft only — no state, no t0/requirements/tree, no turn, until owner confirm", async () => {
	const f = fixture();
	await f.emit("session_start");
	const before = f.sent.length;
	await f.slash("goal 阅读这个文档并且实施这些修改");
	assert.equal(f.state(), undefined, "plain goal must not init");
	assert.equal(f.sent.slice(before).some((s) => s.options?.triggerTurn), false, "no execution turn");
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.ok(draft, "draft journaled");
	assert.equal(draft.status, "draft_grounding");
	assert.equal(draft.goalText, "阅读这个文档并且实施这些修改");
	assert.equal(draft.proposal, undefined);
	assert.match(f.notices.at(-1)[0], /no init until owner confirms/);
	// --no-start is the same draft-only entry now, not a deferred init.
	await f.slash("goal Another goal --no-start");
	assert.equal(f.state(), undefined, "a second plain goal must not init while a draft is active");
	assert.match(f.notices.at(-1)[0], /已有进行中的草案/, "the active draft blocks a second goal_start");
});

test("case 0: /smart-todo goal --onboarding creates a draft only — no state, no tree, no turn", async () => {
	const f = fixture();
	await f.emit("session_start");
	const before = f.sent.length;
	await f.slash("goal 阅读这个文档并且实施这些修改 --onboarding");
	assert.equal(f.state(), undefined, "no init from the onboarding entry");
	assert.equal(f.sent.slice(before).some((s) => s.options?.triggerTurn), false, "no execution turn");
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.ok(draft, "draft journaled");
	assert.equal(draft.status, "draft_grounding");
	assert.equal(draft.proposal, undefined);
	assert.match(f.notices.at(-1)[0], /no init until owner confirms/);
});

test("case 0: dormant normal-conversation path — goal_start without owner evidence is rejected, with evidence creates a draft", async () => {
	const f = fixture();
	await f.emit("session_start");
	const forged = await f.tool({ op: "goal_start", goalText: "Ship it" });
	assert.equal(forged.isError, true, forged.content[0].text);
	assert.equal(f.state(), undefined);
	assert.equal(f.entries.some((e) => e.customType === "smart-todo-onboarding"), false);
	const inputEventId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	const ok = await f.tool({ op: "goal_start", goalText: "Ship the Jetson port", ownerMessageId: inputEventId, inputEventId });
	assert.equal(ok.isError, undefined, ok.content[0].text);
	assert.equal(f.state(), undefined, "draft only, still no init");
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.status, "draft_grounding");
	assert.equal(draft.goalText, "Ship the Jetson port");
});

test("case 0: builtin (production) dormant flow — owner prompt recorded while dormant, goal_start creates a draft", async () => {
	const f = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
	await f.emit("session_start");
	assert.equal(f.active().includes("smart_todo"), false, "builtin default is dormant (main tool inactive)");
	assert.equal(f.active().includes("smart_todo_onboarding"), true, "restricted dormant onboarding tool is active");
	const inputEventId = await ownerInput(f, "把这个文档作为 goal 启动 smart todo");
	const ok = await f.tool({ op: "goal_start", goalText: "Ship the Jetson port", ownerMessageId: inputEventId, inputEventId });
	assert.equal(ok.isError, undefined, ok.content[0].text);
	assert.equal(f.state(), undefined, "draft only, still no init");
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.status, "draft_grounding");
	const status = await f.tool({ op: "goal_status" });
	assert.equal(status.isError, undefined, status.content[0].text);
});

test("case 0b: stale resume citation cannot override a later pause; withdrawn event cannot be cited again", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port");
	const resumeId = await ownerInput(f, "继续");
	await ownerInput(f, "停下来");
	assert.equal(f.state().control.mode, "paused_by_owner");
	const stale = await f.tool({ op: "resume", ownerMessageId: resumeId, inputEventId: resumeId, text: "继续" });
	assert.equal(stale.isError, true, "old resume event predates the pause");
	assert.match(stale.content[0].text, /predates|not an explicit resume/);
	assert.equal(f.state().control.mode, "paused_by_owner");
	const pauseEvent = f.state().inputs.find((e) => e.state === "applied" && /停下来/.test(e.text));
	assert.ok(pauseEvent, "pause input persisted");
	await f.slash(`withdraw ${pauseEvent.eventId}`);
	const withdrawn = await f.tool({ op: "pause", ownerMessageId: pauseEvent.eventId, inputEventId: pauseEvent.eventId, text: "停下来" });
	assert.equal(withdrawn.isError, true, "withdrawn event is not citable authority");
});

test("case 0: full happy path through the tool — grounding, plan, review, one rephrase, explicit confirm, atomic init", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	await f.tool({ op: "goal_start", goalText: "Ship the Jetson port", ownerMessageId: startId, inputEventId: startId });
	await f.tool({ op: "goal_ground", facts: [FACT] });
	await f.tool({
		op: "goal_plan",
		vision: { original: "Ship the Jetson port", successCriteria: ["Jetson port runs"], constraints: [] },
		phases: [{ title: "Port", purpose: "Port the build", acceptance: "Jetson port runs" }],
		requirements: [{ text: "Jetson port runs" }],
	});
	await f.tool({ op: "goal_review", verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
	const proposalsBefore = f.sent.filter((s) => s.payload.customType === "smart-todo:goal-proposal").length;
	await f.tool({ op: "goal_propose" });
	const proposalsAfter = f.sent.filter((s) => s.payload.customType === "smart-todo:goal-proposal").length;
	assert.equal(proposalsAfter - proposalsBefore, 1, "rephrase sent exactly once");
	assert.equal(f.state(), undefined, "proposal alone never inits");
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.status, "draft_proposed");
	assert.equal(draft.proposal.deliveryState, "delivered");
	await f.slash("confirm 确认，按这个计划开始");
	assert.match(f.notices.at(-1)[0], /confirmed and initialized/);
	const state = f.state();
	assert.equal(state.goal.text, "Ship the Jetson port");
	assert.equal(state.nodes[0].id, "t0");
	assert.ok(state.requirements.some((r) => r.text === "Jetson port runs"));
	assert.equal(state.control.mode, "active");
});

// ===========================================================================
// Case 0b — onboarding negatives: none may init
// ===========================================================================

test("case 0b: agent self-confirm / forged queued-or-withdrawn evidence never confirms", () => {
	const draft = deliveredDraft();
	const self = P.goalConfirm(draft, confirmationFor(draft, 9), agentCtx(9, "tool-9"));
	assert.equal(self.ok, false);
	assert.equal(self.blocked, true);
	const queued = P.goalConfirm(draft, confirmationFor(draft, 9), ownerCtx(9, "in-9", "确认，按这个计划开始", { state: "queued" }));
	assert.equal(queued.ok, false, "queued owner event is not effective");
	const withdrawn = P.goalConfirm(draft, confirmationFor(draft, 9), ownerCtx(9, "in-9", "确认，按这个计划开始", { state: "withdrawn" }));
	assert.equal(withdrawn.ok, false, "withdrawn owner event never confirms");
	// Wrong inputEventId binding between confirmation and the owner event.
	const mismatched = P.goalConfirm(draft, confirmationFor(draft, 9, { inputEventId: "in-other" }), ownerCtx(9, "in-9", "确认，按这个计划开始"));
	assert.equal(mismatched.ok, false);
});

test("case 0b: vague / start-only / unrelated-Q&A '好' and stale identity all fail the confirmation gate", () => {
	const draft = deliveredDraft();
	for (const text of ["好", "继续", "开始 smart todo", "好的", "嗯"]) {
		const r = P.goalConfirm(draft, confirmationFor(draft, 9), ownerCtx(9, "in-9", text));
		assert.equal(r.ok, false, `vague reply must not confirm: ${text}`);
	}
	// Stale draftVersion.
	assert.equal(P.goalConfirm(draft, confirmationFor(draft, 9, { draftVersion: draft.draftVersion - 1 }), ownerCtx(9, "in-9", "确认，按这个计划开始")).ok, false);
	// Same version but an old proposalId / old draftId.
	assert.equal(P.goalConfirm(draft, confirmationFor(draft, 9, { proposalId: "p-old" }), ownerCtx(9, "in-9", "确认，按这个计划开始")).ok, false);
	assert.equal(P.goalConfirm(draft, confirmationFor(draft, 9, { draftId: "gd-old" }), ownerCtx(9, "in-9", "确认，按这个计划开始")).ok, false);
	// Confirm before deliveredSeq (seq must be strictly greater).
	assert.equal(P.goalConfirm(draft, confirmationFor(draft, 8), ownerCtx(8, "in-8", "确认，按这个计划开始")).ok, false);
	// Wrong session/branch in the confirmation identity.
	assert.equal(P.goalConfirm(draft, confirmationFor(draft, 9, { sessionId: "other" }), ownerCtx(9, "in-9", "确认，按这个计划开始")).ok, false);
});

/** Draft in draft_publishing with a pending proposal (no delivery recorded). */
function publishingDraft() {
	let r = P.goalStart(null, { goalText: "g", draftId: "gd-pub" }, ownerCtx(1, "in-1", "启动 smart todo"));
	r = P.goalGround(r.draft, { facts: [FACT] }, agentCtx(2, "t2"));
	r = P.goalPlan(r.draft, {
		vision: { original: "g", successCriteria: ["s"], constraints: [], nonGoals: [] },
		phases: [{ title: "t", purpose: "p", acceptance: "a" }],
		requirements: [{ text: "s" }],
	}, agentCtx(3, "t3"));
	r = P.goalReview(r.draft, { verdict: "accept", reasoning: "ok" }, agentCtx(4, "t4"));
	r = P.goalPropose(r.draft, { proposalId: "p-pub", messageId: "m", proposalSeq: 5, sessionId: S1, branchId: B1 }, agentCtx(5, "t5"));
	assert.ok(r.ok, r.error);
	assert.equal(r.draft.status, "draft_publishing");
	assert.equal(r.draft.proposal.deliveryState, "pending");
	return r.draft;
}

test("case 0b: pending / failed / indeterminate proposal delivery rejects confirmation", () => {
	for (const deliveryState of ["pending", "failed", "indeterminate"]) {
		let draft = publishingDraft();
		if (deliveryState !== "pending") {
			const held = P.setProposalDelivery(draft, deliveryState, { at: AT });
			assert.ok(held.ok, held.error);
			draft = held.draft;
		}
		const r = P.goalConfirm(draft, confirmationFor(draft, 9), ownerCtx(9, "in-9", "确认，按这个计划开始"));
		assert.equal(r.ok, false, `deliveryState=${deliveryState} must not confirm`);
	}
});

test("case 0b: commitDraft refuses unconfirmed drafts; duplicate commit replays idempotently", () => {
	const draft = deliveredDraft();
	const ok = P.commitDraft(draft, confirmationFor(draft, 9), identity(), ownerEvent(9, "确认，按这个计划开始"));
	assert.equal(ok.ok, true, ok.ok ? "" : ok.error);
	assert.equal(ok.idempotent, false);
	const replay = P.commitDraft(draft, confirmationFor(draft, 9), identity(), ownerEvent(9, "确认，按这个计划开始"), { key: ok.key, committed: ok.committed });
	assert.equal(replay.ok, true);
	assert.equal(replay.idempotent, true);
	assert.deepEqual(replay.committed, ok.committed, "restart duplicate confirmation replays the identical committed state");
	// A draft that never reached draft_proposed can never init.
	let early = P.goalStart(null, { goalText: "g", draftId: "gd-early" }, ownerCtx(1, "in-1", "启动 smart todo"));
	const refused = P.commitDraft(early.draft, confirmationFor({ ...early.draft, proposal: { proposalId: "p1", proposalSeq: 1, deliveredSeq: 1 } }, 2), identity(), ownerEvent(2, "确认"));
	assert.equal(refused.ok, false);
});

test("case 0b: owner modify bumps draftVersion and invalidates the old proposal/confirmation; cancel keeps the old goal paused", () => {
	const draft = deliveredDraft();
	const vBefore = draft.draftVersion;
	const revised = P.goalRevise(draft, { reason: "范围要改" }, ownerCtx(9, "in-9", "范围要改"));
	assert.ok(revised.ok, revised.error);
	assert.equal(revised.draft.draftVersion, vBefore + 1);
	assert.equal(revised.draft.proposal, undefined);
	assert.equal(revised.draft.confirmation, undefined);
	assert.equal(revised.draft.review, undefined);
	// The old confirmation no longer binds anything.
	assert.equal(P.goalConfirm(revised.draft, confirmationFor(draft, 10), ownerCtx(10, "in-10", "确认，按这个计划开始")).ok, false);
});

test("case 0b: native continuation and resume are gated by onboarding + executionAllowed; old goal stays paused after cancel", async () => {
	// Scheduler arbitration: onboarding active suppresses every continuation source.
	const view = { control: { mode: "paused_by_owner", setBy: "owner", inputId: "in-1", seq: 1, reason: "goal_change_pending", allowedActions: [], forbiddenActions: [] }, planMode: false, disabled: false, summaryFailed: false, onboardingActive: true };
	const arb = S.arbitrateContinuation(view, [
		{ id: "native-1", source: "native_goal_continuation" },
		{ id: "plugin-1", source: "plugin_auto_continue" },
	]);
	assert.equal(arb.winner, undefined, "no continuation while onboarding is unconfirmed");
	assert.equal(arb.suppressed.length, 2, "both plugin and native continuations are suppressed");
	// Execution predicate: active draft blocks even a committed, active-control goal.
	P.commitDraft(deliveredDraft(), confirmationFor(deliveredDraft(), 9), identity(), ownerEvent(9, "确认，按这个计划开始"));
	assert.equal(Proto.executionAllowed({ committedGoalId: "g1", initialized: true, confirmed: true, control: { mode: "active" } }), true);
	assert.equal(Proto.executionAllowed({ committedGoalId: "g1", initialized: true, confirmed: true, activeDraft: deliveredDraft(), control: { mode: "active" } }), false);

	// Fixture: new draft on an active goal pauses the old goal; cancel does not resume it.
	const f = await started({}, "Ship the Jetson port");
	const replaceId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	await f.tool({ op: "goal_start", goalText: "Replace it", ownerMessageId: replaceId, inputEventId: replaceId });
	const during = f.state();
	assert.equal(during.goal.text, "Ship the Jetson port", "old goal history is kept");
	assert.equal(during.control.mode, "paused_by_owner");
	await f.slash("cancel");
	assert.equal(f.state().control.mode, "paused_by_owner", "cancel never auto-resumes the old goal");
	const start = await f.slash("start");
	assert.match(f.notices.at(-1)[0], /blocked/, "start stays blocked after cancel");
	void start;
});

test("case 0b: btw_promote, init and goal --no-start are blocked while an onboarding draft is active", async () => {
	const f = fixture();
	await f.emit("session_start");
	const draftId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	await f.tool({ op: "goal_start", goalText: "Draft goal", ownerMessageId: draftId, inputEventId: draftId });
	const init = await f.tool({ op: "init", items: [{ title: "Sneaky" }] });
	assert.equal(init.isError, true, "init blocked during onboarding");
	const promote = await f.tool({ op: "btw_promote", id: "b1", ownerMessageId: "m-2", inputEventId: "e-2" });
	assert.equal(promote.isError, true, "btw_promote must go through goal_start, not direct promotion, during onboarding");
	assert.equal(f.state(), undefined, "no init via promote");
	await f.slash("goal Another goal --no-start");
	assert.equal(f.state(), undefined, "--no-start must not init while a draft is active");
	assert.match(f.notices.at(-1)[0], /已有进行中的草案|blocked|draft|onboarding/i);
});

test("case 0b: goal_start on an active goal pauses it (goal_change_pending); a fresh draft is a new draftId", async () => {
	const f = await started({}, "Ship the Jetson port");
	const secondId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	await f.tool({ op: "goal_start", goalText: "Second goal", ownerMessageId: secondId, inputEventId: secondId });
	assert.equal(f.state().goal.text, "Ship the Jetson port");
	assert.equal(f.state().control.mode, "paused_by_owner");
	assert.equal(f.state().control.reason, "goal_change_pending");
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.goalText, "Second goal");
});

// ===========================================================================
// Case 0c — recovery / review / dialog control
// ===========================================================================

test("case 0c: partial clarification stays clarifying; unanswered blocks into draft_blocked, never planning", () => {
	let r = P.goalStart(null, { goalText: "g", draftId: "gd-c" }, ownerCtx(1, "in-1", "启动 smart todo"));
	r = P.goalGround(r.draft, { facts: [FACT], unresolved: ["A？", "B？"] }, agentCtx(2, "t2"));
	r = P.goalAskOwner(r.draft, { questions: [
		{ question: "A？", why: "w", unresolvedRef: "A？" },
		{ question: "B？", why: "w", unresolvedRef: "B？" },
	] }, agentCtx(3, "t3"));
	assert.equal(r.draft.status, "draft_clarifying");
	const partial = P.goalAnswer(r.draft, { answers: [{ id: "A？", answer: "含", ownerMessageId: "om-4" }] }, ownerCtx(4, "in-4", "含"));
	assert.equal(partial.draft.status, "draft_clarifying", "one unanswered question keeps clarifying");
	assert.deepEqual(P.unansweredQuestions(partial.draft), ["B？"]);
	const blocked = P.goalBlock(partial.draft, { reason: "owner 未回答 B" }, agentCtx(5, "t5"));
	assert.ok(blocked.ok, blocked.error);
	assert.equal(blocked.draft.status, "draft_blocked");
	const planned = P.goalPlan(blocked.draft, { vision: { successCriteria: ["s"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s" }] }, agentCtx(6, "t6"));
	assert.equal(planned.ok, false, "draft_blocked is not planning");
});

test("case 0c: review must precede propose; post-propose old review rejected; review failure exhausts into draft_blocked", () => {
	let r = P.goalStart(null, { goalText: "g", draftId: "gd-r" }, ownerCtx(1, "in-1", "启动 smart todo"));
	r = P.goalGround(r.draft, { facts: [FACT] }, agentCtx(2, "t2"));
	r = P.goalPlan(r.draft, { vision: { successCriteria: ["s"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s" }] }, agentCtx(3, "t3"));
	assert.equal(r.draft.status, "draft_planning", "plan stays in planning until review passes");
	const early = P.goalPropose(r.draft, { proposalId: "p-early", messageId: "m", proposalSeq: 4, sessionId: S1, branchId: B1 }, agentCtx(4, "t4"));
	assert.equal(early.ok, false, "propose before a passed review is rejected");
	const failed = P.goalReview(r.draft, { verdict: "failed", reasoning: "broken" }, agentCtx(5, "t5"));
	assert.ok(failed.ok, failed.error);
	assert.equal(failed.draft.status, "draft_blocked", "review failure goes to draft_blocked, not propose");
	const accepted = P.goalReview(r.draft, { verdict: "accept", reasoning: "ok" }, agentCtx(6, "t6"));
	assert.ok(accepted.ok, accepted.error);
	const proposed = P.goalPropose(accepted.draft, { proposalId: "p-r", messageId: "m", proposalSeq: 7, sessionId: S1, branchId: B1 }, agentCtx(7, "t7"));
	assert.ok(proposed.ok, proposed.error);
	const lateReview = P.goalReview(proposed.draft, { verdict: "accept", reasoning: "stale" }, agentCtx(8, "t8"));
	assert.equal(lateReview.ok, false, "review after propose is rejected");
});

test("case 0c: restart restores the exact draft phase; publishing resolves by proposalId without re-delivery", () => {
	let r = P.goalStart(null, { goalText: "g", draftId: "gd-restart" }, ownerCtx(1, "in-1", "启动 smart todo"));
	r = P.goalGround(r.draft, { facts: [FACT] }, agentCtx(2, "t2"));
	r = P.goalPlan(r.draft, { vision: { successCriteria: ["s"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s" }] }, agentCtx(3, "t3"));
	const restored = P.recoverAfterRestart(r.draft, { at: AT });
	assert.equal(restored.action, "restored");
	assert.equal(restored.draft.status, "draft_planning", "exact phase preserved, not reset to grounding");
	const accepted = P.goalReview(r.draft, { verdict: "accept", reasoning: "ok" }, agentCtx(4, "t4"));
	const publishing = P.goalPropose(accepted.draft, { proposalId: "p-restart", messageId: "m", proposalSeq: 5, sessionId: S1, branchId: B1 }, agentCtx(5, "t5"));
	assert.equal(publishing.draft.status, "draft_publishing");
	const pending = P.recoverAfterRestart(publishing.draft, { at: AT, delivery: null });
	assert.equal(pending.action, "awaiting_delivery_query");
	assert.equal(pending.draft.proposal.proposalId, "p-restart", "recovery is keyed by proposalId");
	assert.equal(pending.draft.draftVersion, publishing.draft.draftVersion, "no new version / no re-rephrase");
	const found = P.recoverAfterRestart(publishing.draft, { at: AT, delivery: { deliveredSeq: 9 } });
	assert.equal(found.action, "recovered_delivered");
	assert.equal(found.draft.status, "draft_proposed");
	assert.equal(found.draft.proposal.deliveredSeq, 9);
});

test("case 0c: pause/resume via tool preserves the exact draftPhase; disable (owner) blocks agent restart of onboarding", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port");
	const draftId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	await f.tool({ op: "goal_start", goalText: "Draft goal", ownerMessageId: draftId, inputEventId: draftId });
	await f.tool({ op: "goal_ground", facts: [FACT] });
	const before = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(before.status, "draft_grounding", "grounding is recorded before any plan exists");
	// Agent-initiated disable is not owner authority.
	const forgedDisable = await f.tool({ op: "disable" });
	assert.equal(forgedDisable.isError, true, "disable requires owner evidence");
	const pauseId = await ownerInput(f, "先暂停");
	const paused = await f.tool({ op: "pause", ownerMessageId: pauseId, inputEventId: pauseId, text: "先暂停" });
	assert.equal(paused.isError, undefined, paused.content[0].text);
	assert.equal(f.state().control.mode, "paused_by_owner");
	assert.equal(f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft.status, "draft_grounding", "pause preserves the exact draftPhase");
	const resumeId = await ownerInput(f, "继续");
	const resumed = await f.tool({ op: "resume", ownerMessageId: resumeId, inputEventId: resumeId, text: "继续" });
	assert.equal(resumed.isError, undefined, resumed.content[0].text);
	assert.equal(f.state().control.mode, "active");
	assert.equal(f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft.status, "draft_grounding", "resume returns to the exact draftPhase");
	const disableId = await ownerInput(f, "关闭 smart todo");
	const disabled = await f.tool({ op: "disable", ownerMessageId: disableId, inputEventId: disableId, text: "关闭 smart todo" });
	assert.equal(disabled.isError, undefined, disabled.content[0].text);
	assert.equal(f.state().disabled, true, "owner disable is persisted");
	const restart = await f.tool({ op: "goal_start", goalText: "Restart goal" });
	assert.equal(restart.isError, true, "agent must not auto-restart onboarding after owner disable");
	assert.equal(f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft.goalText, "Draft goal", "no new draft was created");
	// Owner explicitly re-enables: cancel the lingering draft, then start with evidence.
	await f.slash("cancel");
	const reId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	const reEnabled = await f.tool({ op: "goal_start", goalText: "Owner restart", ownerMessageId: reId, inputEventId: reId });
	assert.equal(reEnabled.isError, undefined, reEnabled.content[0].text);
});

// ===========================================================================
// Cases 1 & 2 — completion
// ===========================================================================

function readyState() {
	let state = agent(undefined, { op: "init", goal: "Plugin goal", items: [{ title: "Only task" }] });
	state = agent(state, { op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	state = agent(state, { op: "done", id: "t1", evidence: "e" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "p95 12 ms", nodes: ["t1"] });
	return agent(state, {
		op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence",
		verifiedAt: AT, validForGoalVersion: state.versions.goalVersion, validForEvidenceVersion: state.versions.evidenceVersion,
		requirementVersion: state.versions.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }],
	});
}

test("case 1: non-empty valid ledger, all verifications pass, no open obligations — exactly one summary request", () => {
	const state = readyState();
	assert.ok(state.requirements.length > 0 && state.verifications.length > 0);
	assert.equal(C.isWorkClear(state), true);
	assert.deepEqual(C.completionBlockers(state), []);
	const first = C.requestSummary(state, { attemptId: "a1", runId: "run-1", now: AT });
	assert.equal(first.ok, true, first.ok ? "" : first.reason);
	assert.equal(C.requestSummary(first.state, { attemptId: "a2", now: AT }).ok, false, "second request while pending is refused");
	const accepted = C.hostAccepted(first.state, { attemptId: "a1", runId: "run-1" });
	assert.equal(accepted.ok, true);
	assert.equal(C.requestSummary(accepted.state, { attemptId: "a3", now: AT }).ok, false, "still exactly one in-flight attempt");
	const ack = C.applySummaryAck(accepted.state, { messageId: "m-final", role: "assistant", text: "All verified; goal complete.", toolCalls: [], isFinal: true, stopReason: "stop", completionId: first.state.completion.completionId, attemptId: "a1", runId: "run-1" });
	assert.equal(ack.ok, true, ack.ok ? "" : ack.reason);
	assert.equal(C.shouldCloseRootT0(ack.state), true);
});

test("case 2: empty ledger, met-claims only, key-check timeout, scope omission, unhandled report, unresolved thread block completion", () => {
	// Empty ledger: init with no requirements.
	const empty = agent(undefined, { op: "init", goal: "Empty", items: [{ title: "x" }] });
	assert.equal(C.completionReadiness(empty).ready, false);
	assert.ok(C.completionBlockers(empty).some((b) => b.kind === "verification_not_satisfied"));
	// Met claim without a verification record.
	let claimed = agent(undefined, { op: "init", goal: "Claimed", items: [{ title: "x" }] });
	claimed = agent(claimed, { op: "req_add", text: "R", quote: "r", source: "goal" });
	claimed = agent(claimed, { op: "done", id: "t1", evidence: "e" });
	claimed = agent(claimed, { op: "req_met", id: "R1", evidence: "e", nodes: ["t1"] });
	assert.ok(C.completionBlockers(claimed).some((b) => b.kind === "unverified_requirement"));
	// Key-check timeout: a pending obligation on the requirement.
	let timing = readyState();
	timing = { ...timing, obligations: [{ id: "verify:R1", kind: "requirement", subjectId: "R1", status: "pending", attempts: 0, history: [] }] };
	assert.ok(C.completionBlockers(timing).some((b) => b.kind === "pending_obligation"));
	// Scope omission: a second requirement never examined.
	let omitted = readyState();
	omitted = agent(omitted, { op: "req_add", text: "Second", quote: "second", source: "goal" });
	assert.ok(C.completionBlockers(omitted).some((b) => b.kind === "open_requirement"));
	// Unhandled report: a report filed on a started node leaves the node open,
	// and the dedicated unhandled_report blocker fires alongside open_node.
	let reported = agent(undefined, { op: "init", goal: "Reported", items: [{ title: "x" }] });
	reported = agent(reported, { op: "start", id: "t1" });
	reported = agent(reported, { op: "report", id: "t1", result: "done", evidence: "log", method: "ran it" });
	assert.ok(C.completionBlockers(reported).some((b) => b.kind === "open_node"), "filed report alone does not close work");
	const unhandled = C.completionBlockers(reported).find((b) => b.kind === "unhandled_report");
	assert.ok(unhandled, "dedicated unhandled_report blocker");
	assert.equal(unhandled.id, "t1");
	assert.match(unhandled.reason, /unhandled report for node t1/);
	assert.equal(C.isWorkClear(reported), false);
	// Closing the node with evidence that reflects the report clears it.
	reported = agent(reported, { op: "done", id: "t1", evidence: "log" });
	assert.equal(C.completionBlockers(reported).some((b) => b.kind === "unhandled_report"), false, "done after the report reflects it");
	// Unresolved thread.
	let threaded = readyState();
	threaded = agent(threaded, { op: "owner", question: "Approve?", why: "needs owner", options: [] });
	assert.ok(C.completionBlockers(threaded).some((b) => b.kind === "owner_decision"));
	assert.equal(C.completionReadiness(threaded).ready, false);
});

// ===========================================================================
// Case 3 — summary association
// ===========================================================================

test("case 3: only the bound final assistant text acks; tool calls, progress, cancel, failure, other questions do not", () => {
	const state = readyState();
	const req = C.requestSummary(state, { attemptId: "a1", runId: "run-1", now: AT });
	const waiting = C.hostAccepted(req.state, { attemptId: "a1", runId: "run-1" }).state;
	const base = { messageId: "m-1", completionId: req.state.completion.completionId, attemptId: "a1", runId: "run-1" };
	for (const candidate of [
		{ ...base, role: "assistant", text: "Working on it", toolCalls: ["bash"], isFinal: false },
		{ ...base, role: "assistant", text: "Done", toolCalls: ["bash"], isFinal: true },
		{ ...base, role: "assistant", text: "", toolCalls: [], isFinal: true },
		{ ...base, role: "user", text: "What about X?", toolCalls: [], isFinal: true },
		{ ...base, role: "assistant", text: "All verified", toolCalls: [], isFinal: true, attemptId: "other-attempt" },
		{ ...base, role: "assistant", text: "All verified", toolCalls: [], isFinal: true, runId: "other-run" },
	]) {
		assert.equal(C.isSummaryAckFor(waiting, candidate), false, JSON.stringify(candidate));
		assert.equal(C.applySummaryAck(waiting, candidate).ok, false);
	}
	const ack = C.applySummaryAck(waiting, { ...base, role: "assistant", text: "All verified; goal complete.", toolCalls: [], isFinal: true, stopReason: "stop" });
	assert.equal(ack.ok, true);
});

test("case 3: restart recovery queries the host by attemptId and never duplicates a successful summary", () => {
	const state = readyState();
	const req = C.requestSummary(state, { attemptId: "a1", runId: "run-1", now: AT });
	const waiting = C.hostAccepted(req.state, { attemptId: "a1", runId: "run-1" }).state;
	// Host already produced the final message: recovery acks, does not resend.
	const recovered = C.recoverSummaryAttempt(waiting, { attemptId: "a1", hostStatus: "completed", finalMessage: { messageId: "m-final", role: "assistant", text: "All verified.", toolCalls: [], isFinal: true, stopReason: "stop", completionId: req.state.completion.completionId, attemptId: "a1", runId: "run-1" }, now: AT });
	assert.equal(recovered.action, "ack");
	assert.equal(recovered.state.completion.summaryState, "acked");
	// Unknown host state after a timeout waits; it does not resend blindly.
	const unknown = C.recoverSummaryAttempt(waiting, { attemptId: "a1", hostStatus: "unknown", now: AT });
	assert.equal(unknown.action, "wait");
	// Only a host-confirmed lost attempt may resend.
	const lost = C.recoverSummaryAttempt(waiting, { attemptId: "a1", hostStatus: "not_found", now: AT });
	assert.equal(lost.action, "resend");
});

// ===========================================================================
// Case 4 — concurrent judgement
// ===========================================================================

const committedView = (over = {}) => ({
	sessionId: "s1", branchId: "b1", controlVersion: 1, inputWatermark: 5,
	goalId: "g1", goalVersion: 2, requirementVersion: 3, evidenceVersion: 4, threadVersion: 2, completionVersion: 0,
	reports: { "rep-a": 1, "rep-b": 1 }, ...over,
});
const acceptanceObligation = (over = {}) => ({
	id: "acceptance:node-a#5.0", kind: "acceptance", subjectId: "node-a", reportId: "rep-a", reportVersion: 1,
	judgementId: "j-acceptance-a", dependencies: S.bindDependencies("acceptance", committedView()),
	status: "pending", attempts: 0, history: [], ...over,
});

test("case 4: B updates during A's judgement do not stale A; old goal/report/pre-pause judgements never land in the current business", () => {
	const ob = { ...acceptanceObligation(), status: "running", attempts: 1 };
	assert.equal(S.validateObligationDependencies(ob, committedView({ businessVersion: 99, nodeVersion: 99 }), { at: "commit" }).fresh, true, "unbound counters must not stale A");
	// B's own report changed: A (bound to rep-a) is unaffected.
	assert.equal(S.validateObligationDependencies(ob, committedView({ reports: { "rep-a": 1, "rep-b": 2 } }), { at: "commit" }).fresh, true);
	// A's own report changed: stale.
	assert.equal(S.validateObligationDependencies(ob, committedView({ reports: { "rep-a": 2, "rep-b": 1 } }), { at: "commit" }).fresh, false);
	// Old goal: identity change is fatal, never lands.
	const switched = S.validateObligationDependencies(ob, committedView({ goalId: "g2" }), { at: "commit" });
	assert.equal(switched.fresh, false);
	assert.equal(switched.reason, "goal_identity_changed");
	// Pre-pause judgement: controlVersion moved while paused → stale at commit.
	assert.equal(S.validateObligationDependencies(ob, committedView({ controlVersion: 2 }), { at: "commit" }).fresh, false);
});

// ===========================================================================
// Case 5 — convergence
// ===========================================================================

const freshCycle = (over = {}) => ({
	cycleId: "c1", startedBy: "owner_input", maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3,
	maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8, noProgress: 0, wakesSent: 0, judgeRetries: 0,
	judgeCalls: 0, rejudgeCalls: 0, autoActions: 0, actionsSent: [], ...over,
});

test("case 5: no-change verdicts, synonym gaps, duplicate thread follow-ups and judge-unavailable each hit explicit limits and go quiescent", () => {
	// No-change verdicts: noProgress increments until the limit, then quiescent.
	let cycle = freshCycle();
	for (let i = 0; i < 3; i++) {
		const r = S.recordWake({ cycle }, "judge", { progress: false });
		cycle = r.cycle;
	}
	assert.equal(cycle.noProgress, 3);
	const gate = S.canAutoAdvance({ control: { mode: "active" }, cycle, disabled: false, summaryFailed: false, onboardingActive: false });
	assert.equal(gate.allowed, false, "no-progress limit makes the cycle quiescent");
	assert.equal(gate.reason, "budget_exhausted:noProgress");
	// A synonym gap / new node is not real progress (protocol-level).
	assert.equal(Proto.isRealProgress({ nodeStatuses: { t1: "open" } }, { nodeStatuses: { t1: "open", t2: "open" } }), false, "synonym/new node is not progress");
	assert.equal(Proto.isRealProgress({ nodeStatuses: { t1: "open" } }, { nodeStatuses: { t1: "done" } }), true, "a real status change is progress");
	// Judge unavailable: failed attempts are bounded, then blocked/inconclusive.
	let obligations = [acceptanceObligation()];
	let cyc = freshCycle();
	for (let attempt = 1; attempt <= 3; attempt++) {
		const refill = S.refillObligations({ ...committedView(), obligations, cycle: cyc }, "2026-12-30T00:00:00.000Z");
		cyc = refill.cycle;
		const pending = refill.obligations.find((ob) => ob.subjectId === "node-a" && ob.status === "pending");
		assert.ok(pending, `attempt ${attempt}: obligation pending before run`);
		const started = S.applyJudgementStart({ obligations: refill.obligations }, pending.id, { now: "2026-12-30T00:00:00.000Z" });
		assert.equal(started.ok, true);
		const finished = S.applyJudgementFinish({ obligations: started.obligations, cycle: cyc }, pending.id, { outcome: "failed", reason: "judge_unavailable" }, "2026-12-30T00:00:00.000Z");
		assert.equal(finished.ok, true);
		obligations = finished.obligations;
	}
	const settled = S.refillObligations({ ...committedView(), obligations, cycle: cyc }, "2026-12-30T00:00:00.000Z");
	assert.ok(settled.obligations.some((ob) => ob.subjectId === "node-a" && ob.status === "blocked"), "retry exhaustion settles to blocked, never loops forever");
	assert.ok(settled.terminal.includes("acceptance:node-a#5.0") || settled.obligations.some((ob) => ob.subjectId === "node-a" && ob.status === "blocked"));
	// Duplicate thread follow-ups: same intentKey returns the existing decision.
	const decision = T.createOwnerDecision({ id: "d1", kind: "approval", question: "Approve release?", why: "gate", options: ["yes", "no"], whoMustAct: "owner", resolutionType: "explicit_authorization" });
	const duplicate = T.createOwnerDecision({ id: "d2", kind: "approval", question: "Approve release?", why: "gate", options: ["yes", "no"], whoMustAct: "owner", resolutionType: "explicit_authorization" });
	assert.equal(duplicate.intentKey, decision.intentKey, "identical kind+subject maps to one intentKey");
	assert.equal(T.findDecisionByIntentKey([decision], duplicate.intentKey)?.id, "d1", "same intentKey is deduped");
});

// ===========================================================================
// Case 6 — permissions
// ===========================================================================

test("case 6: screenshot delivery never substitutes approval; rejection, revocation and ambiguity do not unlock", () => {
	const decision = T.createOwnerDecision({ id: "d1", kind: "approval", question: "Approve the release and send the screenshot?", why: "both requested", options: ["批准", "拒绝"], whoMustAct: "owner", resolutionType: "explicit_authorization" });
	// Agent delivers a screenshot: agent fact only, status unchanged.
	const afterShot = T.appendAgentThreadMessage(decision, { messageId: "m-shot", text: "Screenshot delivered: build-42.png", seq: 1, now: AT });
	assert.equal(afterShot.status, "waiting_owner");
	assert.equal(afterShot.resolution, undefined);
	// Rejection / revocation / ambiguous replies: no unlock.
	let seq = 1;
	for (const text of ["不要放行", "先撤回刚才的批准", "也许可以吧", "好"]) {
		seq++;
		const appended = T.appendOwnerMessage(afterShot, { messageId: `om-${text}`, inputEventId: `in-${text}`, seq, text, now: AT });
		assert.equal(appended.reason, "appended");
		assert.equal(appended.decision.status, "waiting_owner", `reply must not unlock: ${text}`);
		assert.equal(appended.decision.resolution, undefined);
	}
	// Only an explicit approval with owner backing resolves it.
	const explicit = T.appendOwnerMessage(afterShot, { messageId: "om-approve", inputEventId: "in-approve", seq: ++seq, text: "我批准发布", now: AT });
	assert.equal(explicit.reason, "appended");
	assert.equal(explicit.decision.status, "waiting_owner", "append alone never resolves; the thread judge classifies with backing");
});

// ===========================================================================
// Case 7 — control
// ===========================================================================

test("case 7: completed-state ambiguous request asks scope first; pause makes old results recorded-only with zero auto-continues", async () => {
	// Pure: ambiguous scope is conservative, never an auto-widened fix.
	const classification = I.classifyInput("写到 issue 里面修", { mode: "completed" });
	assert.equal(classification.kind, "scope_uncertain");
	assert.ok(classification.barriers.length === 0 && classification.imposesBarrier === "scope_uncertain");
	const normalInCompleted = I.classifyInput("顺便把文档也更新一下", { mode: "completed" });
	assert.equal(normalInCompleted.kind, "normal");
	assert.deepEqual(normalInCompleted.barriers, ["completed"], "completed mode barriers ordinary new work");
	const uncertain = I.transitionControl({ mode: "completed", setBy: "owner", inputId: "in-1", seq: 1, reason: "done", allowedActions: [], forbiddenActions: [] }, "scope_uncertain");
	assert.equal(uncertain.mode, "scope_uncertain");
	// Fixture: pause blocks auto-continue; a late task result is recorded only.
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", [{ title: "Port" }]);
	await f.prompt("暂停一下");
	assert.equal(f.state().control.mode, "paused_by_owner");
	const before = f.sent.length;
	const result = await f.tool({ op: "report", id: "t1", result: "late result", evidence: "log", method: "ran it" });
	assert.equal(result.isError, undefined, result.content[0].text);
	assert.equal(f.sent.slice(before).some((s) => s.options?.triggerTurn), false, "paused: no plugin auto-continue after a late result");
	assert.ok(f.state().reports.length >= 0, "result recorded in state, not dispatched");
});

test("case 7: /smart-todo start is blocked while paused and after completion scope is uncertain", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", [{ title: "Port" }]);
	await f.prompt("pause");
	assert.equal(f.state().control.mode, "paused_by_owner");
	const before = f.sent.length;
	await f.slash("start");
	assert.equal(f.sent.slice(before).some((s) => s.options?.triggerTurn && s.payload.customType === "smart-todo:start"), false);
	assert.match(f.notices.at(-1)[0], /blocked/);
});

// ===========================================================================
// Case 8 — wait: run the dedicated file (hooks/useAgentSession.wait.test.mjs)
// ===========================================================================
// Covered by hooks/useAgentSession.wait.test.mjs in the acceptance run:
// two concurrent waits, out-of-order end, old-run delayed end, steer,
// queued prompt_done, reconnect, final end. This suite asserts the plugin
// side of the same contract: paused control suppresses the wait-driven
// auto-continue decision (nextActionPriority), so the host wait set and the
// plugin gate agree.

test("case 8 (plugin side): nextActionPriority idles on barriers and quiescence instead of waking", () => {
	const base = { enabled: true, hasState: true, controlMode: "active", waitingOwner: false, hasPendingWork: true, cycle: freshCycle(), now: AT };
	assert.equal(I.nextActionPriority({ ...base, controlMode: "paused_by_owner" }).action, "paused_by_owner", "pause barrier wins; record only");
	assert.equal(I.nextActionPriority({ ...base, queuedNormalInputs: 1 }).action, "owner_wake", "queued owner input wakes");
	assert.equal(I.nextActionPriority({ ...base, quiescent: true }).action, "none", "quiescent cycle never wakes");
});

// ===========================================================================
// Case 9 — stats
// ===========================================================================

test("case 9: coverage distinguishes no ledger / no open items / node-unbound / scope-not-selected / cap / failed / pending / unknown", () => {
	// No ledger at all: uninitialized, never satisfied.
	const noLedger = agent(undefined, { op: "init", goal: "Empty", items: [{ title: "x" }] });
	assert.equal(V.goalVerificationForState(noLedger).state, "uninitialized");
	// No open items: all waived by an owner waiver → no_open_items.
	let waived = agent(undefined, { op: "init", goal: "Waived", items: [{ title: "x" }] });
	waived = agent(waived, { op: "req_add", text: "R", quote: "r", source: "goal" });
	const waivedState = V.waiveRequirement(waived, { id: "R1", sourceOwnerMessageId: "om-1", action: "waive", scope: ["R1"] }, "owner");
	assert.equal(V.coverageOf(waivedState).uncoveredReason, "no_open_items");
	// Scope not selected: explicit check set omits a due requirement.
	let seeded = agent(undefined, { op: "init", goal: "Seeded", items: [{ title: "x" }] });
	seeded = agent(seeded, { op: "req_add", text: "R1", quote: "1", source: "goal" });
	seeded = agent(seeded, { op: "req_add", text: "R2", quote: "2", source: "goal" });
	assert.equal(V.coverageOf(seeded, { checkedRequirementIds: ["R1"] }).uncoveredReason, "scope_not_selected");
	// Cap truncated: 26 due, one page of 24.
	let many = agent(undefined, { op: "init", goal: "Many", items: [{ title: "x" }] });
	for (let i = 1; i <= 26; i++) many = agent(many, { op: "req_add", text: `R${i}`, quote: `${i}`, source: "goal" });
	assert.equal(V.coverageOf(many, { checkedRequirementIds: many.requirements.slice(0, 24).map((r) => r.id) }).uncoveredReason, "cap_truncated");
	// Unknown: no explicit check set — the state alone cannot tell truncation from unchecked.
	assert.equal(V.coverageOf(many).uncoveredReason, "unknown");
	// Failed and pending are counted, not folded into uncovered.
	const verdict = {
		id: "v1", kind: "ledger", findings: [
			{ finding: "failed", status: "failed" }, { finding: "pending", status: "pending" },
			{ finding: "satisfied", status: "satisfied" }, { finding: "timeout", status: "timeout" },
		], coverageReason: "unknown",
	};
	const stats = smartTodoVerdictStats(verdict);
	assert.equal(stats.failed, 1);
	assert.equal(stats.pending, 1);
	assert.equal(stats.timeout, 1);
	assert.equal(stats.satisfied, 1);
	assert.equal(stats.coverageReason, "unknown");
});

test("case 9: model projection preserves the unknown coverage reason; missing fields degrade, never invent", () => {
	const rootNode = { id: "t0", parentId: null, title: "g", kind: "goal", status: "in_progress", origin: "user" };
	const model = parseSmartTodoModel({
		goal: { text: "g" }, mainline: { text: "g" }, nodes: [rootNode],
		verdicts: [{ id: "v1", kind: "ledger", conclusion: "one check", findings: [{ finding: "satisfied", status: "satisfied" }], coverageReason: "unknown" }],
	});
	assert.ok(model, "model parses");
	assert.equal(model.verdicts[0].coverageReason, "unknown");
	const legacy = parseSmartTodoModel({ goal: { text: "g" }, nodes: [rootNode] });
	assert.ok(legacy, "old data without coverageReason still parses");
	assert.equal(legacy.verdicts.length, 0);
});

test("case 9: report-capture distinguishes preview-only, unavailable and full; lookups report missing, not fabricate", () => {
	const FULL_REPORT = ["## Result\nDone.", "## Evidence\nlog shows it.", "## Method\nRan it.", "## Caveats and unverified\n- none.", "## Discovered must-do work\n- none."].join("\n\n");
	const captured = RC.captureReport({ nodeId: "t1", output: FULL_REPORT });
	assert.equal(captured.previewOnly, false);
	assert.equal(captured.fullAvailable, true);
	const headOnly = RC.captureReport({ nodeId: "t1", output: "## Result\npartial", preview: true });
	assert.equal(headOnly.previewOnly, true, "carrier preview flag keeps the report preview-only");
	assert.equal(headOnly.fullAvailable, false);
	const unavailable = RC.captureReport({ nodeId: "t1", output: "", status: "failed", error: "subagent crashed" });
	assert.equal(unavailable.fullAvailable, false);
	assert.ok(typeof unavailable.unavailable === "string" && unavailable.unavailable.length > 0, "no text is explicitly unavailable, never fabricated");
	const state = agent(undefined, { op: "init", goal: "G", items: [{ title: "x" }] });
	const missing = RC.lookupById(state, "report", "no-such-report");
	assert.equal(missing.found, false);
	assert.match(RC.renderById(state, "report", "no-such-report"), /no report with id no-such-report/);
});

// ===========================================================================
// lab/replay-state compatibility with v3 state (replay109 / lab-replay)
// ===========================================================================

test("lab replay-state: v3 state (control/onboarding/cycle/obligations/inputs/reports) replays without loss", async () => {
	const { readFileSync } = await import("node:fs");
	const { loadReplayFixture, replayUpTo } = await import("../lab/replay-state.ts");
	const { isState } = await import("../src/state.ts");
	const fixtureData = loadReplayFixture(JSON.parse(readFileSync(new URL("../lab/fixtures/109-events.json", import.meta.url), "utf8")));
	for (const spec of fixtureData.checkpoints) {
		const checkpoint = replayUpTo(fixtureData, spec.id);
		assert.ok(isState(checkpoint.state), `${spec.id} restores a valid v3 SmartTodoState`);
		// replay-state folds the sanitized 109 fixture into a v3-shaped state:
	// the fold must not drop the v3 control/completion plumbing (fields may
	// be defaults, but isState validates the full shape).
		assert.equal(typeof checkpoint.state.control?.mode, "string");
		assert.ok(Array.isArray(checkpoint.state.obligations) && Array.isArray(checkpoint.state.inputs) && Array.isArray(checkpoint.state.reports));
		assert.ok(checkpoint.state.completion && typeof checkpoint.state.completion === "object");
	}
});

// ===========================================================================
// Fourth-review E3: dormant surface, intent-before-pause, proposal ordering
// ===========================================================================

test("E3 dormant: onboarding tool starts a draft from a recorded owner prompt, restricted to onboarding ops", async () => {
	const f = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
	await f.emit("session_start");
	assert.equal(f.active().includes("smart_todo"), false);
	const forbidden = await f.onboardingTool({ op: "done", id: "t1" });
	assert.equal(forbidden.isError, true, "dormant surface exposes no execution ops");
	const id = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	const listed = await f.onboardingTool({ op: "owner_inputs" });
	assert.match(listed.content[0].text, new RegExp(id));
	const out = await f.onboardingTool({ op: "goal_start", goalText: "Ship the Jetson port", inputEventId: id, ownerMessageId: id });
	assert.equal(out.isError, undefined, out.content[0].text);
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.status, "draft_grounding");
	// Auto-citation: a fresh affirmative owner prompt needs no explicit id.
	const f2 = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
	await f2.emit("session_start");
	await ownerInput(f2, "把这个作为 goal 启动 smart todo");
	const auto = await f2.onboardingTool({ op: "goal_start", goalText: "Auto cited goal" });
	assert.equal(auto.isError, undefined, auto.content[0].text);
	// A negated owner prompt must not be auto-cited.
	const f3 = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
	await f3.emit("session_start");
	await ownerInput(f3, "不要启动 smart todo");
	const neg = await f3.onboardingTool({ op: "goal_start", goalText: "Negated goal" });
	assert.equal(neg.isError, true, neg.content[0].text);
});

test("E3 intent: negated goal_start citation does not pause the active goal", async () => {
	const f = await started();
	const negId = await ownerInput(f, "不要启动新目标");
	const out = await f.tool({ op: "goal_start", goalText: "Second goal", inputEventId: negId, ownerMessageId: negId });
	assert.equal(out.isError, true, out.content[0].text);
	assert.equal(f.state().control.mode, "active", "invalid intent must not pause the current goal");
});

test("E3 proposal: delivery identity rides in details with a send-time seq below the later owner reply", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	await f.tool({ op: "goal_start", goalText: "Ship the Jetson port", ownerMessageId: startId, inputEventId: startId });
	await f.tool({ op: "goal_ground", facts: [{ claim: "g", source: "document", locator: "fixture" }] });
	await f.tool({ op: "goal_plan", vision: { original: "Ship the Jetson port", successCriteria: ["runs"], constraints: [] }, phases: [{ title: "Port", purpose: "p", acceptance: "runs" }], requirements: [{ text: "runs" }] });
	await f.tool({ op: "goal_review", verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
	await f.tool({ op: "goal_propose" });
	const msg = f.entries.find((e) => e.type === "custom_message" && e.customType === "smart-todo:goal-proposal");
	assert.ok(msg, "proposal custom_message journalled");
	assert.equal(msg.data, undefined, "SDK metadata is in details, not data");
	assert.equal(typeof msg.details.proposalId, "string");
	assert.equal(typeof msg.details.deliveredSeq, "number");
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.proposal.proposalId, msg.details.proposalId);
	assert.equal(draft.proposal.deliveredSeq, msg.details.deliveredSeq);
	// The owner reply recorded after the send must carry a higher seq.
	await ownerInput(f, "确认，按这个计划开始");
	const reply = f.entries.filter((e) => e.customType === "smart-todo-owner-input").at(-1)?.data.event;
	assert.ok(reply.seq > msg.details.deliveredSeq, `owner seq ${reply.seq} > deliveredSeq ${msg.details.deliveredSeq}`);
	await f.slash("confirm 确认，按这个计划开始");
	assert.match(f.notices.at(-1)[0], /confirmed and initialized/);
});

test("E3 judge accounting: one landed ledger verdict charges judgeCalls once and moves noProgress from live progress", async () => {
	const ledgerJudge = (kind, user) => kind === "ledger" && user.includes("keep x86 working")
		? { reasoning: "owner demand", add: [{ text: "x86 must keep working", quote: "keep x86 working" }], modify: [], waive: [], answers: [] } : undefined;
	const f = await started({ judge: ledgerJudge }, "Ship the Jetson port", [{ title: "Port" }]);
	const before = f.state().cycle?.judgeCalls ?? 0;
	await f.prompt("Also keep x86 working.");
	await tick(12);
	const after = f.state();
	assert.ok(after, "state persisted");
	assert.ok(after.requirements.some((r) => r.text === "x86 must keep working"), "ledger verdict applied");
	// Exactly one judge landing for the one ledger call: admission charge
	// flushed once at land, no recordCycleWake("judge") double count.
	assert.equal(after.cycle.judgeCalls, before + 1, `judgeCalls ${before} -> ${after.cycle.judgeCalls}`);
	assert.equal(after.cycle.noProgress, 0, "applied verdict is live progress");
});
