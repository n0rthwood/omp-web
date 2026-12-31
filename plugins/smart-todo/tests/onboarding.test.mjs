import assert from "node:assert/strict";
import test from "node:test";

const P = await import("../src/onboarding.ts");
const Proto = await import("../src/protocol.ts");

// ---------------------------------------------------------------------------
// Helpers (deterministic; every seq/at/id is explicit)
// ---------------------------------------------------------------------------

const AT = "2026-12-30T10:00:00Z";
const S1 = "s1";
const B1 = "b1";

const ownerEvent = (seq, text, extra = {}) => ({
	seq,
	sessionId: S1,
	branchId: B1,
	inputEventId: `in-${seq}`,
	state: "applied",
	kind: "message",
	text,
	...extra,
});

const agentCtx = (seq, eventId) => ({ seq, eventId, at: AT, origin: "agent" });
const ownerCtx = (seq, eventId, text, extra = {}) => ({ seq, eventId, at: AT, origin: "owner", ownerEvent: ownerEvent(seq, text, extra) });

const identity = (goalId = "") => ({ sessionId: S1, branchId: B1, goalId, eventId: "in-9" });

const FACT = { claim: "repo has plugins/smart-todo", source: "repo", locator: "plugins/smart-todo" };

/** Full positive flow up to draft_proposed with a delivered proposal (v4). */
function deliveredDraft() {
	let r = P.goalStart(null, { goalText: "阅读这个文档并且实施这些修改", draftId: "gd1" }, ownerCtx(1, "in-1", "把这个文档作为 goal 启动 smart todo"));
	assert.ok(r.ok, r.error);
	r = P.goalGround(r.draft, { facts: [FACT], assumptions: ["文档章节即需求"], unresolved: ["是否包含 UI 章节？"] }, agentCtx(2, "tool-2"));
	assert.ok(r.ok, r.error);
	r = P.goalAskOwner(r.draft, { questions: [{ question: "是否包含 UI 章节？", why: "改变范围", unresolvedRef: "是否包含 UI 章节？", options: ["包含", "不包含"] }] }, agentCtx(3, "tool-3"));
	assert.ok(r.ok, r.error);
	r = P.goalAnswer(r.draft, { answers: [{ id: "是否包含 UI 章节？", answer: "不包含 UI", ownerMessageId: "om-4" }] }, ownerCtx(4, "in-4", "不包含 UI"));
	assert.ok(r.ok, r.error);
	const criteria = ["案例 0 全部通过", "文档要求的修改已实施"];
	const constraints = ["不改 state.ts"];
	r = P.goalPlan(r.draft, {
		vision: { original: "阅读文档并实施修改", successCriteria: criteria, constraints, nonGoals: ["不做 UI"] },
		phases: [{ title: "协议", purpose: "冻结", acceptance: "协议测试通过" }, { title: "实施", purpose: "落地", acceptance: "验收通过" }],
		requirements: [
			{ text: "案例 0 全部通过（含子案例）", kind: "test_conclusion" },
			{ text: "文档要求的修改已实施并验证", kind: "deliverable" },
			{ text: "不改 state.ts", kind: "method_compliance" },
		],
		risks: ["范围蔓延"],
	}, agentCtx(5, "tool-5"));
	assert.ok(r.ok, r.error);
	r = P.goalReview(r.draft, { verdict: "accept", reasoning: "草案完整" }, agentCtx(6, "judge-6"));
	assert.ok(r.ok, r.error);
	r = P.goalPropose(r.draft, { proposalId: "p1", messageId: "m1", proposalSeq: 5, sessionId: S1, branchId: B1 }, agentCtx(7, "tool-7"));
	assert.ok(r.ok, r.error);
	r = P.goalDelivered(r.draft, { deliveredSeq: 8, at: AT });
	assert.ok(r.ok, r.error);
	return r.draft;
}

const confirmationFor = (draft, seq, inputEventId = `in-${seq}`) => ({
	confirmationId: `c-${seq}`,
	eventId: inputEventId,
	ownerMessageId: `om-${seq}`,
	inputEventId,
	sessionId: S1,
	branchId: B1,
	draftId: draft.draftId,
	draftVersion: draft.draftVersion,
	proposalId: draft.proposal.proposalId,
	proposalSeq: draft.proposal.proposalSeq,
	deliveredSeq: draft.proposal.deliveredSeq,
	confirmedAt: AT,
});

// ---------------------------------------------------------------------------
// Case 0 — positive onboarding (dormant bootstrap -> draft -> confirm -> init)
// ---------------------------------------------------------------------------

test("case 0: dormant gate allows only help/goal_start/goal_status and goal_start needs owner intent", () => {
	assert.deepEqual(P.dormantGate("help", { dormant: true }), { allowed: true });
	assert.deepEqual(P.dormantGate("goal_status", { dormant: true }), { allowed: true });
	assert.equal(P.dormantGate("goal_start", { dormant: true }).allowed, false);
	assert.equal(P.dormantGate("goal_start", { dormant: true, ownerRequested: true }).allowed, true);
	assert.equal(P.dormantGate("goal_plan", { dormant: true, ownerRequested: true }).allowed, false, "dormant: only the bootstrap ops");
	assert.equal(P.dormantGate("goal_start", { userDisabled: true }).allowed, false);
	assert.equal(P.dormantGate("goal_start", { userDisabled: true, ownerRequested: true }).allowed, true, "owner explicit re-enable");
	assert.equal(P.dormantGate("goal_answer", { userDisabled: true, ownerRequested: true }).allowed, false);
	assert.deepEqual(P.dormantGate("goal_plan", {}), { allowed: true });
});

test("case 0: goal_start creates a draft only — no proposal, no execution, grounding first", () => {
	const r = P.goalStart(null, { goalText: "阅读这个文档并且实施这些修改", draftId: "gd1" }, ownerCtx(1, "in-1", "把这个文档作为 goal 启动 smart todo"));
	assert.ok(r.ok, r.error);
	assert.equal(r.draft.status, "draft_grounding");
	assert.equal(r.draft.draftVersion, 1);
	assert.equal(r.draft.goalText, "阅读这个文档并且实施这些修改");
	assert.equal(r.draft.proposal, undefined);
	assert.deepEqual(r.draft.grounding.facts, []);
	assert.equal(P.nextOnboardingPhase(r.draft), "draft_grounding");
	assert.equal(P.onboardingBlocksExecution(r.draft), true);
	assert.equal(P.goalStatus(r.draft).grounded, false);
	// no owner intent -> blocked audit, no draft
	const forged = P.goalStart(null, { goalText: "x", draftId: "gd2" }, agentCtx(2, "tool-2"));
	assert.equal(forged.ok, false);
	assert.equal(forged.blocked, true);
	assert.equal(forged.draft, null);
	assert.equal(forged.audit[0].blocked, true);
});

test("case 0: grounding -> one consolidated clarifying round -> answer -> plan with coverage -> review -> propose -> delivered", () => {
	const draft = deliveredDraft();
	assert.equal(draft.status, "draft_proposed");
	assert.equal(draft.draftVersion, 4);
	assert.equal(draft.proposal.deliveryState, "delivered");
	assert.equal(draft.proposal.deliveredSeq, 8);
	assert.ok(P.isGrounded(draft));
	const status = P.goalStatus(draft);
	assert.equal(status.executionBlocked, true);
	assert.equal(status.proposal.deliveryState, "delivered");
	assert.equal(status.grounded, true);
	// ask_owner moves the unresolved item out (stable id = the unresolved ref)
	// and embeds the options; a second round is rejected.
	let r = P.goalStart(null, { goalText: "g", draftId: "gdX" }, ownerCtx(1, "in-1", "作为 goal 启动"));
	r = P.goalGround(r.draft, { facts: [FACT], unresolved: ["范围 A？", "范围 B？"] }, agentCtx(2, "t2"));
	r = P.goalAskOwner(r.draft, { questions: [
		{ question: "范围 A？", why: "w", unresolvedRef: "范围 A？" },
		{ question: "范围 B？", why: "w", unresolvedRef: "范围 B？" },
	] }, agentCtx(3, "t3"));
	assert.ok(r.ok, r.error);
	assert.deepEqual(r.draft.grounding.unresolved, []);
	assert.deepEqual(r.draft.ownerQuestions.map((q) => q.id), ["范围 A？", "范围 B？"]);
	const again = P.goalAskOwner(r.draft, { questions: [{ question: "再问一次", why: "w" }] }, agentCtx(4, "t4"));
	assert.equal(again.ok, false);
	assert.match(again.error, /最多一轮/);
	// partial answer stays clarifying and blocks goal_plan
	const partial = P.goalAnswer(r.draft, { answers: [{ id: "范围 A？", answer: "含", ownerMessageId: "om-5" }] }, ownerCtx(5, "in-5", "含"));
	assert.ok(partial.ok, partial.error);
	assert.equal(partial.draft.status, "draft_clarifying");
	const planBlocked = P.goalPlan(partial.draft, {
		vision: { successCriteria: ["s"] },
		phases: [{ title: "t", purpose: "p", acceptance: "a" }],
		requirements: [{ text: "s" }],
	}, agentCtx(6, "t6"));
	assert.equal(planBlocked.ok, false);
	assert.match(planBlocked.error, /未回答/);
	// answering everything moves to planning
	const full = P.goalAnswer(partial.draft, { answers: [{ id: "范围 B？", answer: "不含", ownerMessageId: "om-7" }] }, ownerCtx(7, "in-7", "不含"));
	assert.equal(full.draft.status, "draft_planning");
});

test("case 0: goal_plan enforces vision payload, requirement uniqueness and successCriteria+constraints coverage", () => {
	let r = P.goalStart(null, { goalText: "g", draftId: "gdP" }, ownerCtx(1, "in-1", "启动 smart todo"));
	r = P.goalGround(r.draft, { facts: [FACT] }, agentCtx(2, "t2"));
	assert.ok(r.ok, r.error);
	const base = { phases: [{ title: "t", purpose: "p", acceptance: "a" }], risks: [] };
	const noCriteria = P.goalPlan(r.draft, { vision: { successCriteria: [] }, ...base, requirements: [{ text: "x" }] }, agentCtx(3, "t3"));
	assert.equal(noCriteria.ok, false);
	assert.match(noCriteria.error, /successCriteria/);
	const uncovered = P.goalPlan(r.draft, { vision: { successCriteria: ["案例通过"], constraints: ["不改 store"] }, ...base, requirements: [{ text: "案例通过" }] }, agentCtx(3, "t3"));
	assert.equal(uncovered.ok, false);
	assert.match(uncovered.error, /不改 store/);
	const duplicate = P.goalPlan(r.draft, { vision: { successCriteria: ["s1"] }, ...base, requirements: [{ text: "s1" }, { text: "s1 " }] }, agentCtx(3, "t3"));
	assert.equal(duplicate.ok, false);
	assert.match(duplicate.error, /重复/);
	const phasesBad = P.goalPlan(r.draft, { vision: { successCriteria: ["s1"] }, phases: [{ title: "t" }], requirements: [{ text: "s1" }] }, agentCtx(3, "t3"));
	assert.equal(phasesBad.ok, false);
	assert.match(phasesBad.error, /phases/);
	// not grounded -> no plan
	const empty = P.goalStart(null, { goalText: "g2", draftId: "gdQ" }, ownerCtx(1, "in-1", "启动 smart todo"));
	const notGrounded = P.goalPlan(empty.draft, { vision: { successCriteria: ["s"] }, ...base, requirements: [{ text: "s" }] }, agentCtx(9, "t9"));
	assert.equal(notGrounded.ok, false);
	assert.match(notGrounded.error, /grounding/);
});

test("case 0: owner confirm passes the gate and commitDraft atomically inits goal/t0/requirements/control", () => {
	const draft = deliveredDraft();
	const confirmation = confirmationFor(draft, 9);
	const r = P.goalConfirm(draft, confirmation, ownerCtx(9, "in-9", "确认，按这个计划初始化"));
	assert.ok(r.ok, r.error);
	assert.equal(r.draft.status, "draft_proposed", "goal_confirmed is transient: never persisted as executable");
	assert.ok(r.draft.confirmation);
	const c = P.commitDraft(r.draft, confirmation, identity(), ownerEvent(9, "确认，按这个计划初始化"));
	assert.ok(c.ok, c.error);
	assert.equal(c.idempotent, false);
	const committed = c.committed;
	assert.equal(committed.goalId, "g-gd1");
	assert.equal(committed.root.id, "t0");
	assert.equal(committed.root.kind, "goal");
	assert.equal(committed.root.title, draft.goalText);
	assert.equal(committed.root.status, "in_progress");
	assert.equal(committed.mainline.text, draft.goalText);
	assert.equal(committed.mainline.seq, 9);
	assert.equal(committed.goal.source, "onboarding");
	assert.equal(committed.goal.proposalId, "p1");
	assert.equal(committed.requirements.length, draft.plan.requirements.length);
	assert.deepEqual(committed.requirements.map((q) => q.id), ["R1", "R2", "R3"]);
	assert.equal(committed.requirements[0].source.ref, "p1");
	assert.equal(committed.requirements[0].status, "open");
	assert.equal(committed.requirements[0].kind, "test_conclusion");
	assert.equal(committed.vision.successCriteria.length, 2);
	assert.deepEqual(committed.plan.phases.map((p) => p.title), ["协议", "实施"]);
	assert.equal(committed.control.mode, "active");
	assert.equal(committed.control.setBy, "owner");
	assert.equal(committed.control.inputId, "in-9");
	assert.equal(committed.onboarding.draft.status, "draft_confirmed");
	assert.equal(committed.versions.businessVersion, 1);
	assert.equal(committed.versions.goalVersion, 1);
	assert.equal(committed.versions.requirementVersion, 1);
	assert.equal(committed.versions.controlVersion, 1);
	assert.equal(committed.versions.goalDraftVersion, 4);
	// execution gate now true for the committed goal
	assert.equal(P.onboardingExecutionGate({ committed, draft: null, control: committed.control, targetGoalId: committed.goalId }), true);
	assert.equal(P.onboardingExecutionGate({ committed, draft: null, control: committed.control, targetGoalId: "other" }), false);
	assert.equal(P.onboardingExecutionGate({ committed: null, draft: null, control: committed.control }), false);
});

test("case 0: commitDraft is idempotent per (session,branch,goal,proposal,draftVersion)", () => {
	const draft = deliveredDraft();
	const confirmation = confirmationFor(draft, 9);
	const owner = ownerEvent(9, "确认，按这个计划初始化");
	const first = P.commitDraft(draft, confirmation, identity(), owner);
	assert.ok(first.ok, first.error);
	const replay = P.commitDraft(draft, confirmation, identity(), owner, { key: first.key, committed: first.committed });
	assert.ok(replay.ok, replay.error);
	assert.equal(replay.idempotent, true);
	assert.deepEqual(replay.committed, first.committed);
	assert.equal(P.commitKey(S1, B1, "g-gd1", "p1", 4), first.key);
	assert.notEqual(P.commitKey(S1, B1, "g-gd1", "p1", 5), first.key);
});

// ---------------------------------------------------------------------------
// Case 0b — negative onboarding (no init without real owner confirmation)
// ---------------------------------------------------------------------------

test("case 0b: agent self-confirm is rejected and audited blocked", () => {
	const draft = deliveredDraft();
	const confirmation = confirmationFor(draft, 9);
	const self = P.goalConfirm(draft, confirmation, { seq: 9, eventId: "tool-9", at: AT, origin: "agent", ownerEvent: ownerEvent(9, "确认") });
	assert.equal(self.ok, false);
	assert.equal(self.blocked, true);
	assert.match(self.error, /自我确认/);
	assert.equal(self.audit[0].blocked, true);
	assert.equal(self.draft.status, "draft_proposed", "no state change");
	assert.equal(self.draft.confirmation, undefined);
	const noEvent = P.goalConfirm(draft, confirmation, { seq: 9, eventId: "in-9", at: AT, origin: "owner" });
	assert.equal(noEvent.ok, false);
	assert.equal(noEvent.blocked, true);
});

test("case 0b: forged evidence — queued/withdrawn owner events never confirm", () => {
	const draft = deliveredDraft();
	const confirmation = confirmationFor(draft, 9);
	for (const state of ["queued", "withdrawn"]) {
		const r = P.goalConfirm(draft, confirmation, ownerCtx(9, "in-9", "确认", { state }));
		assert.equal(r.ok, false, state);
		assert.equal(r.blocked, true, state);
		assert.match(r.error, /未生效/);
	}
	const queuedCommit = P.commitDraft(draft, confirmation, identity(), ownerEvent(9, "确认", { state: "queued" }));
	assert.equal(queuedCommit.ok, false);
	assert.equal(queuedCommit.blocked, true);
});

test("case 0b: vague text, stale draftVersion, wrong proposal/draft, pre-delivery and pre-deliveredSeq confirms all fail", () => {
	const draft = deliveredDraft();
	for (const text of ["好", "ok", "继续", "开始 smart todo"]) {
		const r = P.goalConfirm(draft, confirmationFor(draft, 9), ownerCtx(9, "in-9", text));
		assert.equal(r.ok, false, text);
		assert.equal(r.blocked, true, text);
		assert.match(r.error, /确认校验失败/);
	}
	const stale = P.goalConfirm(draft, { ...confirmationFor(draft, 9), draftVersion: draft.draftVersion - 1 }, ownerCtx(9, "in-9", "确认这个计划"));
	assert.equal(stale.ok, false);
	assert.equal(stale.blocked, true);
	const wrongProposal = P.goalConfirm(draft, { ...confirmationFor(draft, 9), proposalId: "p0" }, ownerCtx(9, "in-9", "确认"));
	assert.equal(wrongProposal.ok, false);
	assert.match(wrongProposal.error, /proposalId/);
	const wrongDraft = P.goalConfirm(draft, { ...confirmationFor(draft, 9), draftId: "gd-old" }, ownerCtx(9, "in-9", "确认"));
	assert.equal(wrongDraft.ok, false);
	const wrongSession = P.goalConfirm(draft, { ...confirmationFor(draft, 9), sessionId: "s-other" }, ownerCtx(9, "in-9", "确认"));
	assert.equal(wrongSession.ok, false);
	const eventMismatch = P.goalConfirm(draft, { ...confirmationFor(draft, 9), inputEventId: "in-99" }, ownerCtx(9, "in-9", "确认"));
	assert.equal(eventMismatch.ok, false);
	// proposal not yet delivered (still publishing) -> no confirm at all
	P.goalPropose(draft, { proposalId: "p1", messageId: "m1", proposalSeq: 5, sessionId: S1, branchId: B1 }, agentCtx(7, "tool-7"));
	// draft here is already draft_proposed; rebuild a publishing draft instead:
	let d = deliveredDraft();
	// rewind to publishing by re-deriving: propose flow on a fresh draft
	d = P.goalStart(null, { goalText: "g", draftId: "gdB" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	d = P.goalGround(d, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	d = P.goalPlan(d, { vision: { successCriteria: ["s1"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s1" }] }, agentCtx(3, "t3")).draft;
	d = P.goalReview(d, { verdict: "accept" }, agentCtx(4, "j4")).draft;
	d = P.goalPropose(d, { proposalId: "p2", messageId: "m2", proposalSeq: 6, sessionId: S1, branchId: B1 }, agentCtx(5, "t5")).draft;
	assert.equal(d.status, "draft_publishing");
	const beforeDelivery = P.goalConfirm(d, confirmationFor(d, 9), ownerCtx(9, "in-9", "确认"));
	assert.equal(beforeDelivery.ok, false);
	assert.match(beforeDelivery.error, /只有 draft_proposed/);
	// delivered but owner event at or before deliveredSeq
	const dd = P.goalDelivered(d, { deliveredSeq: 8, at: AT });
	assert.ok(dd.ok);
	for (const seq of [8, 7]) {
		const early = P.goalConfirm(dd.draft, confirmationFor(dd.draft, 9), ownerCtx(seq, `in-${seq}`, "确认"));
		assert.equal(early.ok, false, `seq ${seq} <= deliveredSeq 8`);
		assert.equal(early.blocked, true);
	}
});

test("case 0b: commitDraft refuses to init anything that never passed the confirmation gate", () => {
	let d = deliveredDraft();
	// stale confirmation version -> ownerConfirmationValid fails inside the commit
	const staleCommit = P.commitDraft(d, { ...confirmationFor(d, 9), draftVersion: 1 }, identity(), ownerEvent(9, "确认"));
	assert.equal(staleCommit.ok, false);
	assert.equal(staleCommit.blocked, true);
	// a draft still in planning (no proposal, no review) can never init
	let p = P.goalStart(null, { goalText: "g", draftId: "gdC" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	p = P.goalGround(p, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	p = P.goalPlan(p, { vision: { successCriteria: ["s1"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s1" }] }, agentCtx(3, "t3")).draft;
	const fakeConfirmation = { confirmationId: "c-9", eventId: "in-9", ownerMessageId: "om-9", inputEventId: "in-9", sessionId: S1, branchId: B1, draftId: p.draftId, draftVersion: p.draftVersion, proposalId: "pX", proposalSeq: 1, deliveredSeq: 1, confirmedAt: AT };
	const earlyCommit = P.commitDraft(p, fakeConfirmation, identity(), ownerEvent(9, "确认"));
	assert.equal(earlyCommit.ok, false);
	assert.match(earlyCommit.error, /draft_proposed/);
	// identity mismatch
	const mismatch = P.commitDraft(d, confirmationFor(d, 9), { sessionId: "sX", branchId: B1, goalId: "", eventId: "in-9" }, ownerEvent(9, "确认"));
	assert.equal(mismatch.ok, false);
	assert.match(mismatch.error, /session\/branch/);
});

test("case 0b: applied but unrelated owner events do not authorize goal_start/cancel/revise (BLOCKER 15 intent binding)", () => {
	const started = P.goalStart(null, { goalText: "g", draftId: "gdIntent" }, ownerCtx(1, "in-1", "把这个作为 goal 启动 smart todo"));
	assert.ok(started.ok, started.error);
	const unrelatedStart = P.goalStart(null, { goalText: "other", draftId: "gdIntent2" }, ownerCtx(2, "in-2", "今天天气怎么样"));
	assert.equal(unrelatedStart.ok, false, "unrelated applied message is not goal-start authority");
	assert.equal(unrelatedStart.blocked, true);
	const unrelatedCancel = P.goalCancel(started.draft, {}, ownerCtx(3, "in-3", "今天天气怎么样"));
	assert.equal(unrelatedCancel.ok, false, "unrelated applied message is not cancel authority");
	const unrelatedRevise = P.goalRevise(started.draft, { reason: "改成完全不同的方向" }, ownerCtx(4, "in-4", "今天天气怎么样"));
	assert.equal(unrelatedRevise.ok, false, "agent-invented revision citing an unrelated message is rejected");
});

test("case 0b: owner-evidence ops reject agent fabrication (answer/revise/cancel)", () => {
	let d = P.goalStart(null, { goalText: "g", draftId: "gdD" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	const ask = P.goalAskOwner(P.goalGround(d, { facts: [FACT], unresolved: ["q?"] }, agentCtx(2, "t2")).draft, { questions: [{ question: "q?", why: "w", unresolvedRef: "q?" }] }, agentCtx(3, "t3"));
	const fabricated = P.goalAnswer(ask.draft, { answers: [{ id: "q?", answer: "自答", ownerMessageId: "om-fake" }] }, agentCtx(4, "t4"));
	assert.equal(fabricated.ok, false);
	assert.equal(fabricated.blocked, true);
	assert.match(fabricated.error, /真实 owner/);
	const revisedByAgent = P.goalRevise(ask.draft, { reason: "我自己想改" }, agentCtx(5, "t5"));
	assert.equal(revisedByAgent.ok, false);
	assert.equal(revisedByAgent.blocked, true);
	const cancelledByAgent = P.goalCancel(ask.draft, {}, agentCtx(6, "t6"));
	assert.equal(cancelledByAgent.ok, false);
	assert.equal(cancelledByAgent.blocked, true);
	// Owner-evidence ctx but invented clarification text: the answer must
	// be grounded in the recorded owner event's text.
	const invented = P.goalAnswer(ask.draft, { answers: [{ id: "q?", answer: "编造的答案", ownerMessageId: "om-invented" }] }, ownerCtx(7, "in-7", "真实回答：不包含"));
	assert.equal(invented.ok, false, "clarification text not in the recorded owner event is rejected");
});

test("goal_review accept is bound to the original draft/version and carries control/input dependencies", () => {
	let d = P.goalStart(null, { goalText: "g", draftId: "gdR" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	d = P.goalGround(d, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	d = P.goalPlan(d, {
		vision: { original: "g", successCriteria: ["s"], constraints: [] },
		phases: [{ title: "t", purpose: "p", acceptance: "a" }],
		requirements: [{ text: "s" }],
	}, agentCtx(3, "t3")).draft;
	const stale = P.goalReview(d, { verdict: "accept", reasoning: "sound", draftVersion: d.draftVersion + 1 }, agentCtx(4, "t4"));
	assert.equal(stale.ok, false, "review for another draftVersion is stale");
	const bound = P.goalReview(d, { verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "judge-verdict-1", controlVersion: 2, inputWatermark: 7 }, agentCtx(4, "t4"));
	assert.ok(bound.ok, bound.error);
	assert.equal(bound.draft.review.draftVersion, d.draftVersion);
	assert.equal(bound.draft.review.reviewedBy, "judge");
	assert.equal(bound.draft.review.controlVersion, 2);
	assert.equal(bound.draft.review.inputWatermark, 7);
	assert.equal(bound.draft.review.reviewEvidence, "judge-verdict-1");
});

// ---------------------------------------------------------------------------
// Case 0c — restart recovery, review discipline, disable
// ---------------------------------------------------------------------------

test("case 0c: restart restores the exact draft phase; publishing resolves by proposalId without double rephrase", () => {
	let d = P.goalStart(null, { goalText: "g", draftId: "gdR" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	d = P.goalGround(d, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	const restored = P.recoverAfterRestart(d, { at: AT });
	assert.equal(restored.ok, true);
	assert.equal(restored.action, "restored");
	assert.equal(restored.draft.status, "draft_grounding");
	assert.equal(restored.draft.draftVersion, d.draftVersion);
	// publishing without a delivery record: keep phase, allow idempotent resend
	d = P.goalPlan(d, { vision: { successCriteria: ["s1"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s1" }] }, agentCtx(3, "t3")).draft;
	d = P.goalReview(d, { verdict: "accept" }, agentCtx(4, "j4")).draft;
	d = P.goalPropose(d, { proposalId: "p3", messageId: "m3", proposalSeq: 7, sessionId: S1, branchId: B1 }, agentCtx(5, "t5")).draft;
	const crash = P.recoverAfterRestart(d, { at: AT, delivery: null });
	assert.equal(crash.action, "awaiting_delivery_query");
	assert.equal(crash.draft.status, "draft_publishing");
	const resend = P.goalPropose(crash.draft, { proposalId: "p3", messageId: "m3", proposalSeq: 7, sessionId: S1, branchId: B1 }, agentCtx(6, "t6"));
	assert.ok(resend.ok, resend.error);
	assert.equal(resend.draft.proposal.proposalId, "p3", "same proposalId, no duplicate rephrase");
	const resendOther = P.goalPropose(crash.draft, { proposalId: "p4", messageId: "m4", proposalSeq: 8, sessionId: S1, branchId: B1 }, agentCtx(6, "t6"));
	assert.equal(resendOther.ok, false);
	// restart finds the delivery on the authority timeline -> draft_proposed
	const found = P.recoverAfterRestart(crash.draft, { at: AT, delivery: { deliveredSeq: 9 } });
	assert.equal(found.action, "recovered_delivered");
	assert.equal(found.draft.status, "draft_proposed");
	assert.equal(found.draft.proposal.deliveredSeq, 9);
	// recovery never auto-confirms: confirm still needs the owner event
	const autoConfirmed = found.draft.confirmation;
	assert.equal(autoConfirmed, undefined);
	const lateConfirm = P.goalConfirm(found.draft, confirmationFor(found.draft, 12), ownerCtx(12, "in-12", "确认这个计划"));
	assert.ok(lateConfirm.ok, lateConfirm.error);
});

test("case 0c: review is required before propose; changes_requested cycles; failed exhausts into draft_blocked; stale review rejected", () => {
	let d = P.goalStart(null, { goalText: "g", draftId: "gdV" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	d = P.goalGround(d, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	const plan = { vision: { successCriteria: ["s1"], constraints: [] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s1" }] };
	d = P.goalPlan(d, plan, agentCtx(3, "t3")).draft;
	const noReview = P.goalPropose(d, { proposalId: "p", messageId: "m", proposalSeq: 4, sessionId: S1, branchId: B1 }, agentCtx(5, "t5"));
	assert.equal(noReview.ok, false);
	assert.match(noReview.error, /review/);
	// owner may explicitly skip
	const skipNoOwner = P.goalPropose(d, { proposalId: "p", messageId: "m", proposalSeq: 4, sessionId: S1, branchId: B1, skipReview: true }, agentCtx(5, "t5"));
	assert.equal(skipNoOwner.ok, false);
	assert.equal(skipNoOwner.blocked, true);
	const skip = P.goalPropose(d, { proposalId: "p5", messageId: "m5", proposalSeq: 4, sessionId: S1, branchId: B1, skipReview: true }, ownerCtx(5, "in-5", "不用 review，直接发", { draftId: "gdV", draftVersion: d.draftVersion }));
	assert.ok(skip.ok, skip.error);
	assert.equal(skip.draft.status, "draft_publishing");
	// changes_requested -> planning; the old verdict does not authorize propose
	let r = P.goalReview(d, { verdict: "changes_requested", reasoning: "缺风险" }, agentCtx(4, "j4"));
	assert.ok(r.ok);
	assert.equal(r.draft.status, "draft_planning");
	assert.equal(r.draft.review.status, "changes_requested");
	const proposeStale = P.goalPropose(r.draft, { proposalId: "p", messageId: "m", proposalSeq: 4, sessionId: S1, branchId: B1 }, agentCtx(5, "t5"));
	assert.equal(proposeStale.ok, false);
	// revision bumps the version and clears the stale review
	const replanned = P.goalPlan(r.draft, { ...plan, risks: ["r"] }, agentCtx(6, "t6"));
	assert.ok(replanned.ok, replanned.error);
	assert.equal(replanned.draft.draftVersion, d.draftVersion + 1);
	assert.equal(replanned.draft.review, undefined, "stale review cleared by plan change");
	const reReview = P.goalReview(replanned.draft, { verdict: "accept" }, agentCtx(7, "j7"));
	assert.ok(reReview.ok);
	const proposed = P.goalPropose(reReview.draft, { proposalId: "p6", messageId: "m6", proposalSeq: 8, sessionId: S1, branchId: B1 }, agentCtx(8, "t8"));
	assert.ok(proposed.ok, proposed.error);
	assert.equal(proposed.draft.proposal.draftVersion, replanned.draft.draftVersion);
	// review after proposal is rejected (cannot modify a published draft)
	const late = P.goalReview(proposed.draft, { verdict: "changes_requested" }, agentCtx(9, "j9"));
	assert.equal(late.ok, false);
	assert.equal(late.blocked, true);
	// failed review -> draft_blocked; owner answer resumes into planning
	let f = P.goalStart(null, { goalText: "g2", draftId: "gdF" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	f = P.goalGround(f, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	f = P.goalPlan(f, plan, agentCtx(3, "t3")).draft;
	f = P.goalReview(f, { verdict: "failed", reasoning: "judge unavailable" }, agentCtx(4, "j4")).draft;
	assert.equal(f.status, "draft_blocked");
	assert.equal(P.nextOnboardingPhase(f), "draft_blocked");
	const resumed = P.goalAnswer(f, { answers: [] }, ownerCtx(5, "in-5", "重试"));
	assert.equal(resumed.ok, false, "empty answers rejected");
	// blocked -> clarifying via goal_ask_owner, then answer back to planning
	const askFromBlocked = P.goalAskOwner(f, { questions: [{ question: "需要哪个顺序？", why: "w" }] }, agentCtx(5, "t5"));
	assert.ok(askFromBlocked.ok, askFromBlocked.error);
	assert.equal(askFromBlocked.draft.status, "draft_clarifying");
	const answered = P.goalAnswer(askFromBlocked.draft, { answers: [{ id: "q1", answer: "先协议", ownerMessageId: "om-6" }] }, ownerCtx(6, "in-6", "先协议"));
	assert.equal(answered.draft.status, "draft_planning");
});

test("case 0c-skip: skipReview requires an explicit skip-review intent bound to the current draft (Review6 BLOCKER 3)", () => {
	const plan = { vision: { successCriteria: ["s1"], constraints: [] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s1" }] };
	let d = P.goalStart(null, { goalText: "g", draftId: "gdS" }, ownerCtx(1, "in-1", "把这个文档作为 goal 启动 smart todo")).draft;
	d = P.goalGround(d, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	d = P.goalPlan(d, plan, agentCtx(3, "t3")).draft;
	const args = { proposalId: "pS", messageId: "mS", proposalSeq: 4, sessionId: S1, branchId: B1, skipReview: true };

	// Reusing the original goal-start message as skip authority is rejected:
	// it is an applied owner event, but it requests a start, not a skip.
	const reused = P.goalPropose(d, args, ownerCtx(1, "in-1", "把这个文档作为 goal 启动 smart todo"));
	assert.equal(reused.ok, false);
	assert.equal(reused.blocked, true);
	assert.equal(reused.draft.status, "draft_planning", "rejected op leaves the draft untouched");

	// Reusing an earlier answer/confirmation message is rejected too.
	const reusedAnswer = P.goalPropose(d, args, ownerCtx(2, "in-2", "不包含 UI"));
	assert.equal(reusedAnswer.ok, false);
	assert.equal(reusedAnswer.blocked, true);

	// An agent-origin call can never skip, however the text reads.
	const agentSkip = P.goalPropose(d, args, agentCtx(4, "t4"));
	assert.equal(agentSkip.ok, false);
	assert.equal(agentSkip.blocked, true);

	// An explicit skip-review instruction is accepted (message events) —
	// but only when the event carries the full current-draft binding
	// (Seventh BLOCKER 2: the host records that binding when the owner
	// event is captured).
	for (const text of ["不用审查，直接开始", "跳过计划审查", "skip the plan review", "直接进入实施"]) {
		const r = P.goalPropose(d, { ...args, proposalId: `pS-${text.length}` }, ownerCtx(5, `in-5-${text.length}`, text, { draftId: d.draftId, draftVersion: d.draftVersion }));
		assert.ok(r.ok, `${text}: ${r.error}`);
		assert.equal(r.draft.status, "draft_publishing");
	}

	// Negated skip words and questions are not skip authority.
	for (const text of ["不要跳过审查", "先不跳过，等 review 过了再说", "要跳过审查吗？", "确认这个计划"]) {
		const r = P.goalPropose(d, args, ownerCtx(6, `in-6-${text.length}`, text));
		assert.equal(r.ok, false, text);
		assert.equal(r.blocked, true, text);
	}

	// A UI event authorizes only its own operation: goal_start (or any other
	// op) never skips the review, even with skip-like recorded text.
	const uiWrongOp = P.goalPropose(d, args, ownerCtx(7, "in-7", "跳过审查直接开始", { kind: "ui", uiOp: "goal_start", draftId: "gdS", draftVersion: d.draftVersion }));
	assert.equal(uiWrongOp.ok, false);
	assert.equal(uiWrongOp.blocked, true);
	const uiConfirmOp = P.goalPropose(d, args, ownerCtx(8, "in-8", undefined, { kind: "ui", uiOp: "goal_confirm", draftId: "gdS", draftVersion: d.draftVersion }));
	assert.equal(uiConfirmOp.ok, false);
	assert.equal(uiConfirmOp.blocked, true);

	// The skip-review UI op must bind to the CURRENT draftId/draftVersion.
	const uiStaleDraft = P.goalPropose(d, args, ownerCtx(9, "in-9", undefined, { kind: "ui", uiOp: P.SKIP_REVIEW_UI_OP, draftId: "gdOther", draftVersion: d.draftVersion }));
	assert.equal(uiStaleDraft.ok, false);
	assert.equal(uiStaleDraft.blocked, true);
	const uiStaleVersion = P.goalPropose(d, args, ownerCtx(10, "in-10", undefined, { kind: "ui", uiOp: P.SKIP_REVIEW_UI_OP, draftId: "gdS", draftVersion: d.draftVersion + 1 }));
	assert.equal(uiStaleVersion.ok, false);
	assert.equal(uiStaleVersion.blocked, true);
	const uiNoBinding = P.goalPropose(d, args, ownerCtx(11, "in-11", undefined, { kind: "ui", uiOp: P.SKIP_REVIEW_UI_OP }));
	assert.equal(uiNoBinding.ok, false, "UI skip events must carry the draft binding");

	// Correct op + correct binding is accepted.
	const uiOk = P.goalPropose(d, { ...args, proposalId: "pS-ui" }, ownerCtx(12, "in-12", undefined, { kind: "ui", uiOp: P.SKIP_REVIEW_UI_OP, draftId: "gdS", draftVersion: d.draftVersion }));
	assert.ok(uiOk.ok, uiOk.error);
	assert.equal(uiOk.draft.status, "draft_publishing");

	// Message events carrying a stale draftId/draftVersion binding are stale.
	const msgStaleVersion = P.goalPropose(d, args, ownerCtx(13, "in-13", "不用审查，直接开始", { draftId: "gdS", draftVersion: d.draftVersion - 1 }));
	assert.equal(msgStaleVersion.ok, false);
	assert.equal(msgStaleVersion.blocked, true);
	const msgStaleDraft = P.goalPropose(d, args, ownerCtx(14, "in-14", "不用审查，直接开始", { draftId: "gdOther", draftVersion: d.draftVersion }));
	assert.equal(msgStaleDraft.ok, false);
	assert.equal(msgStaleDraft.blocked, true);
	// Current binding is accepted.
	const msgBound = P.goalPropose(d, { ...args, proposalId: "pS-bound" }, ownerCtx(15, "in-15", "不用审查，直接开始", { draftId: "gdS", draftVersion: d.draftVersion }));
	assert.ok(msgBound.ok, msgBound.error);

	// Seventh BLOCKER 2: an UNBOUND natural-language skip event pins
	// nothing — absence rejects instead of authorizing the skip.
	const msgUnbound = P.goalPropose(d, { ...args, proposalId: "pS-unbound" }, ownerCtx(16, "in-16", "跳过审查，直接开始"));
	assert.equal(msgUnbound.ok, false, "an unbound skip event must reject");
	assert.equal(msgUnbound.blocked, true);
	assert.match(msgUnbound.error, /绑定当前草案/);
	// A partial binding (only one of the two fields) is equally inert.
	const msgPartialId = P.goalPropose(d, { ...args, proposalId: "pS-partial" }, ownerCtx(17, "in-17", "跳过审查", { draftId: "gdS" }));
	assert.equal(msgPartialId.ok, false);
	assert.equal(msgPartialId.blocked, true);
	assert.match(msgPartialId.error, /绑定当前草案/);
	const msgPartialVersion = P.goalPropose(d, { ...args, proposalId: "pS-partial-v" }, ownerCtx(18, "in-18", "跳过审查", { draftVersion: d.draftVersion }));
	assert.equal(msgPartialVersion.ok, false);
	assert.equal(msgPartialVersion.blocked, true);
	assert.match(msgPartialVersion.error, /绑定当前草案/);
});

test("case 0c-skip: isSkipReviewIntent unit — markers need affirmative, non-question skip wording", () => {
	for (const text of ["跳过计划审查", "跳过 review", "不用审查", "无需评审", "直接进入实施", "免审", "开始实施", "skip the plan review", "Skip Review", "waive the review", "without the independent review", "no review needed", "不用 review，直接发"]) {
		assert.equal(P.isSkipReviewIntent(text), true, text);
	}
	// Eighth review BLOCKER 2: generic start/send/execute phrasing — including
	// "直接开始审查" (a request to BEGIN the review) — is never skip authority.
	for (const text of ["", "把这个文档作为 goal 启动 smart todo", "确认这个计划", "不包含 UI", "不要跳过审查", "别跳过审查", "先不跳过，等 review 过了再说", "要跳过审查吗？", "要不要跳过审查", "跳过审查了吗", "do not skip the review", "not skip review", "启动 smart todo", "直接开始", "直接开始审查", "直接发送", "马上执行", "立即发送", "马上审查"]) {
		assert.equal(P.isSkipReviewIntent(text), false, text);
	}
});

test("case 0c: unanswered clarifying questions block into draft_blocked, not planning; cancel works from any phase", () => {
	let d = P.goalStart(null, { goalText: "g", draftId: "gdG" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	d = P.goalGround(d, { facts: [FACT], unresolved: ["q?"] }, agentCtx(2, "t2")).draft;
	d = P.goalAskOwner(d, { questions: [{ question: "q?", why: "w", unresolvedRef: "q?" }] }, agentCtx(3, "t3")).draft;
	const timedOut = P.goalBlock(d, { reason: "owner 未回答超时" }, agentCtx(4, "t4"));
	assert.ok(timedOut.ok, timedOut.error);
	assert.equal(timedOut.draft.status, "draft_blocked");
	assert.equal(timedOut.draft.ownerQuestions[0].answer, undefined, "no assumed answer");
	// Eighth review BLOCKER 3: a natural-language cancel must cite the
	// host-recorded draft binding of the draft it was captured for.
	const cancel = P.goalCancel(timedOut.draft, {}, ownerCtx(5, "in-5", "取消这个草案", { draftId: timedOut.draft.draftId, draftVersion: timedOut.draft.draftVersion }));
	assert.ok(cancel.ok, cancel.error);
	assert.equal(cancel.draft.status, "draft_cancelled");
	assert.equal(P.nextOnboardingPhase(cancel.draft), "no_goal");
	assert.equal(P.onboardingBlocksExecution(cancel.draft), false);
	const reCancel = P.goalCancel(cancel.draft, {}, ownerCtx(6, "in-6", "取消"));
	assert.ok(reCancel.ok, "idempotent");
	// a committed draft (draft_confirmed history) cannot be cancelled as a draft
	const dConf = deliveredDraft();
	const cConf = P.commitDraft(dConf, confirmationFor(dConf, 9), identity(), ownerEvent(9, "确认，按这个计划初始化"));
	assert.ok(cConf.ok, cConf.error);
	const cancelConfirmed = P.goalCancel(cConf.committed.onboarding.draft, {}, ownerCtx(5, "in-5", "取消"));
	assert.equal(cancelConfirmed.ok, false);
});

test("case 0c: delivery state machine — pending/failed/indeterminate transitions, delivered terminal", () => {
	// rebuild a pending publishing draft
	let p = P.goalStart(null, { goalText: "g", draftId: "gdH" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	p = P.goalGround(p, { facts: [FACT] }, agentCtx(2, "t2")).draft;
	p = P.goalPlan(p, { vision: { successCriteria: ["s1"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s1" }] }, agentCtx(3, "t3")).draft;
	p = P.goalReview(p, { verdict: "accept" }, agentCtx(4, "j4")).draft;
	p = P.goalPropose(p, { proposalId: "p7", messageId: "m7", proposalSeq: 5, sessionId: S1, branchId: B1 }, agentCtx(5, "t5")).draft;
	const failed = P.setProposalDelivery(p, "failed", { at: AT });
	assert.ok(failed.ok, failed.error);
	assert.equal(failed.draft.status, "draft_publishing");
	const retry = P.setProposalDelivery(failed.draft, "pending", { at: AT });
	assert.ok(retry.ok, retry.error);
	const indeterminate = P.setProposalDelivery(retry.draft, "indeterminate", { at: AT });
	assert.ok(indeterminate.ok, indeterminate.error);
	const badSeq = P.setProposalDelivery(indeterminate.draft, "delivered", { deliveredSeq: 4, at: AT });
	assert.equal(badSeq.ok, false, "deliveredSeq < proposalSeq");
	const recovered = P.setProposalDelivery(indeterminate.draft, "delivered", { deliveredSeq: 6, at: AT });
	assert.ok(recovered.ok, recovered.error);
	assert.equal(recovered.draft.status, "draft_proposed");
	const terminal = P.setProposalDelivery(recovered.draft, "failed", { at: AT });
	assert.equal(terminal.ok, false, "delivered is terminal");
});

// ---------------------------------------------------------------------------
// Case 4 — rephrase once + owner modification loop
// ---------------------------------------------------------------------------

test("case 4: rephrase once; owner modification bumps draftVersion, invalidates proposal/confirmation, loops back", () => {
	const d = deliveredDraft();
	const once = P.goalPropose(d, { proposalId: "p1", messageId: "m1", proposalSeq: 5, sessionId: S1, branchId: B1 }, agentCtx(7, "tool-7"));
	assert.equal(once.ok, false);
	assert.match(once.error, /只发一次/);
	// owner asks for a change after seeing the proposal
	const revised = P.goalRevise(d, { reason: "把 UI 章节加回来" }, ownerCtx(10, "in-10", "把 UI 章节加回来"));
	assert.ok(revised.ok, revised.error);
	assert.equal(revised.draft.status, "draft_grounding");
	assert.equal(revised.draft.draftVersion, d.draftVersion + 1);
	assert.equal(revised.draft.proposal, undefined, "old proposal invalidated");
	assert.equal(revised.draft.confirmation, undefined);
	assert.equal(revised.draft.review, undefined, "old review invalidated");
	// the old confirmation can never commit the revised draft
	const oldConfirm = P.commitDraft(revised.draft, confirmationFor(d, 9), identity(), ownerEvent(9, "确认"));
	assert.equal(oldConfirm.ok, false);
	assert.equal(oldConfirm.blocked, true);
	// redo the loop; the rephrase happens exactly once for the new version
	let r = P.goalGround(revised.draft, { facts: [FACT] }, agentCtx(11, "t11"));
	assert.ok(r.ok, r.error);
	r = P.goalPlan(r.draft, {
		vision: { successCriteria: ["案例 0 全部通过", "UI 章节已加回"], constraints: [], nonGoals: [] },
		phases: [{ title: "t", purpose: "p", acceptance: "a" }],
		requirements: [{ text: "案例 0 全部通过" }, { text: "UI 章节已加回" }],
		risks: [],
	}, agentCtx(12, "t12"));
	assert.ok(r.ok, r.error);
	assert.equal(r.draft.draftVersion, revised.draft.draftVersion + 2, "ground + plan each bump the content version");
	r = P.goalReview(r.draft, { verdict: "accept" }, agentCtx(13, "j13"));
	r = P.goalPropose(r.draft, { proposalId: "p9", messageId: "m9", proposalSeq: 14, sessionId: S1, branchId: B1 }, agentCtx(14, "t14"));
	assert.ok(r.ok, r.error);
	assert.equal(r.draft.proposal.draftVersion, 7);
	assert.match(r.draft.proposal.text, /我的理解/);
	assert.match(r.draft.proposal.text, /成功标准/);
	assert.match(r.draft.proposal.text, /计划/);
	r = P.goalDelivered(r.draft, { deliveredSeq: 15, at: AT });
	r = P.goalConfirm(r.draft, confirmationFor(r.draft, 16), ownerCtx(16, "in-16", "确认，按新计划初始化"));
	assert.ok(r.ok, r.error);
	const commit = P.commitDraft(r.draft, confirmationFor(r.draft, 16), identity(), ownerEvent(16, "确认，按新计划初始化"));
	assert.ok(commit.ok, commit.error);
	assert.equal(commit.committed.requirements.map((q) => q.text).join("|"), "案例 0 全部通过|UI 章节已加回");
});

// ---------------------------------------------------------------------------
// Cases 5/6 — goal change while a goal is active: pause + commit boundary
// ---------------------------------------------------------------------------

test("case 5/6: goal change while active pauses the old goal and execution stays gated until the new commit", () => {
	const draft = deliveredDraft();
	const confirmation = confirmationFor(draft, 9);
	const first = P.commitDraft(draft, confirmation, identity("g-old"), ownerEvent(9, "确认"));
	assert.ok(first.ok, first.error);
	const oldControl = first.committed.control;
	assert.equal(P.onboardingExecutionGate({ committed: first.committed, draft: null, control: oldControl, targetGoalId: "g-old" }), true);
	// owner starts a new goal on the active branch: new draft, old goal paused
	const start = P.goalStart(null, { goalText: "新的目标", draftId: "gd2", baseGoalId: "g-old" }, ownerCtx(20, "in-20", "换个目标，做新的这个"));
	assert.ok(start.ok, start.error);
	assert.equal(start.draft.baseGoalId, "g-old");
	const paused = P.goalChangeControl(oldControl, start.draft, ownerCtx(20, "in-20", "换个目标"));
	assert.equal(paused.mode, "paused_by_owner");
	assert.ok(paused.forbiddenActions.includes("execute"));
	// active draft forbids execution of the old committed goal
	assert.equal(P.onboardingExecutionGate({ committed: first.committed, draft: start.draft, control: paused, targetGoalId: "g-old" }), false);
	assert.equal(Proto.executionAllowed({ committedGoalId: "g-old", initialized: true, confirmed: true, activeDraft: start.draft, control: paused }), false);
	// owner cancels the new draft: no init, old goal stays paused (no auto-resume)
	const cancelled = P.goalCancel(start.draft, {}, ownerCtx(21, "in-21", "算了，取消", { draftId: start.draft.draftId, draftVersion: start.draft.draftVersion }));
	assert.ok(cancelled.ok, cancelled.error);
	assert.equal(cancelled.draft.status, "draft_cancelled");
	assert.equal(P.onboardingExecutionGate({ committed: first.committed, draft: cancelled.draft, control: paused, targetGoalId: "g-old" }), false, "paused old goal is never auto-resumed");
	// explicit owner resume restores the gate
	const resumed = { ...paused, mode: "active", reason: "owner 明确恢复旧 goal", inputId: "in-22", seq: 22 };
	assert.equal(P.onboardingExecutionGate({ committed: first.committed, draft: cancelled.draft, control: resumed, targetGoalId: "g-old" }), true);
});

test("case 5/6: the new goal reaches execution only across the confirmation/commit boundary", () => {
	const draft = deliveredDraft();
	const first = P.commitDraft(draft, confirmationFor(draft, 9), identity("g-old"), ownerEvent(9, "确认"));
	// new draft confirmed -> commit with a new key replaces the old goal
	let d2 = P.goalStart(null, { goalText: "新目标 B", draftId: "gd3", baseGoalId: "g-old" }, ownerCtx(30, "in-30", "换个目标 B，启动")).draft;
	d2 = P.goalGround(d2, { facts: [FACT] }, agentCtx(31, "t31")).draft;
	d2 = P.goalPlan(d2, { vision: { successCriteria: ["b1"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "b1" }] }, agentCtx(32, "t32")).draft;
	d2 = P.goalReview(d2, { verdict: "accept" }, agentCtx(33, "j33")).draft;
	d2 = P.goalPropose(d2, { proposalId: "p10", messageId: "m10", proposalSeq: 34, sessionId: S1, branchId: B1 }, agentCtx(34, "t34")).draft;
	d2 = P.goalDelivered(d2, { deliveredSeq: 35, at: AT }).draft;
	const confirm2 = confirmationFor(d2, 36);
	const beforeCommit = P.goalConfirm(d2, confirm2, ownerCtx(36, "in-36", "确认新目标"));
	assert.ok(beforeCommit.ok, beforeCommit.error);
	// until commitDraft, the old goal is still the committed one and the active
	// draft blocks everything
	const second = P.commitDraft(beforeCommit.draft, confirm2, identity("g-new"), ownerEvent(36, "确认新目标"), { key: first.key, committed: first.committed });
	assert.ok(second.ok, second.error);
	assert.equal(second.idempotent, false);
	assert.equal(second.committed.goalId, "g-new");
	assert.notEqual(second.key, first.key);
	assert.equal(P.onboardingExecutionGate({ committed: second.committed, draft: null, control: second.committed.control, targetGoalId: "g-new" }), true);
	assert.equal(P.onboardingExecutionGate({ committed: second.committed, draft: null, control: second.committed.control, targetGoalId: "g-old" }), false, "old goal no longer the committed target");
	// replaying the new commit is idempotent
	const replay = P.commitDraft(beforeCommit.draft, confirm2, identity("g-new"), ownerEvent(36, "确认新目标"), { key: second.key, committed: second.committed });
	assert.ok(replay.ok && replay.idempotent);
	assert.deepEqual(replay.committed, second.committed);
});

// ---------------------------------------------------------------------------
// Misc guards
// ---------------------------------------------------------------------------

test("transition guards: ops outside their phase are refused without state change", () => {
	let d = P.goalStart(null, { goalText: "g", draftId: "gdI" }, ownerCtx(1, "in-1", "启动 smart todo")).draft;
	const planEarly = P.goalPlan(d, { vision: { successCriteria: ["s"] }, phases: [{ title: "t", purpose: "p", acceptance: "a" }], requirements: [{ text: "s" }] }, agentCtx(2, "t2"));
	assert.equal(planEarly.ok, false);
	assert.match(planEarly.error, /grounding/);
	const groundAfterPropose = P.goalGround(deliveredDraft(), { facts: [FACT] }, agentCtx(3, "t3"));
	assert.equal(groundAfterPropose.ok, false);
	assert.match(groundAfterPropose.error, /draft_grounding/);
	const doubleStart = P.goalStart(deliveredDraft(), { goalText: "x", draftId: "gdJ" }, ownerCtx(4, "in-4", "启动 smart todo 再来一个"));
	assert.equal(doubleStart.ok, false);
	assert.match(doubleStart.error, /进行中的草案/);
	const badFact = P.goalGround(d, { facts: [{ claim: "c", source: "gossip", locator: "l" }] }, agentCtx(2, "t2"));
	assert.equal(badFact.ok, false);
});

test("t7.2.28.2: goal_plan enqueues a plan judge; accept arrives as reviewer=judge with reviewEvidence", async () => {
	const { fixture, tick, ownerInput } = await import("./fixture.mjs");
	const f = fixture({
		judge: (kind) => (kind === "plan" ? { reasoning: "structure is sound", verdict: "accept" } : undefined),
	});
	await f.emit("session_start");
	const inputEventId = await ownerInput(f, "把以下作为 goal 启动 smart todo: Ship the Jetson port");
	const start = await f.tool({ op: "goal_start", goalText: "Ship the Jetson port", ownerMessageId: inputEventId, inputEventId });
	assert.equal(start.isError, undefined, start.content[0].text);
	await f.tool({ op: "goal_ground", facts: [{ claim: "Jetson present", source: "document", locator: "fixture" }] });
	const planned = await f.tool({
		op: "goal_plan",
		vision: { original: "Ship the Jetson port", successCriteria: ["runs"], constraints: [] },
		phases: [{ title: "Port", purpose: "Port it", acceptance: "runs" }],
		requirements: [{ text: "runs", quote: "Ship the Jetson port" }],
	});
	assert.equal(planned.isError, undefined, planned.content[0].text);
	await tick(12);
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.review?.status, "passed", "plan judge accepted the draft");
	assert.equal(draft.review?.reviewedBy, "judge");
	assert.ok(draft.review?.reviewEvidence?.startsWith("judge-plan:"), `reviewEvidence is judge-issued: ${draft.review?.reviewEvidence}`);
	// Agent-asserted accept without independent evidence is rejected.
	const f2 = fixture({ judge: (kind) => (kind === "plan" ? { reasoning: "sound", verdict: "accept" } : undefined) });
	await f2.emit("session_start");
	const id2 = await ownerInput(f2, "把以下作为 goal 启动 smart todo: Other goal");
	await f2.tool({ op: "goal_start", goalText: "Other goal", ownerMessageId: id2, inputEventId: id2 });
	await f2.tool({ op: "goal_ground", facts: [{ claim: "x", source: "document", locator: "fixture" }] });
	await f2.tool({
		op: "goal_plan",
		vision: { original: "Other goal", successCriteria: ["done"], constraints: [] },
		phases: [{ title: "Do", purpose: "Do it", acceptance: "done" }],
		requirements: [{ text: "done", quote: "Other goal" }],
	});
	const self = await f2.tool({ op: "goal_review", verdict: "accept", reasoning: "I think it is fine" });
	assert.equal(self.isError, true, "agent-asserted accept is rejected");
	assert.match(self.content[0].text, /reviewer=judge/);
});

test("GOAL_ONBOARDING_RULES covers the frozen A.7 talking points", () => {
	for (const needle of ["goal_start", "goal_ask_owner", "goal_propose", "goal_confirm", "init", "自我确认", "executionAllowed", "goal_revise", "goal_cancel", "不自动恢复", "delivered", "draftVersion", "dormant", "一轮"]) {
		assert.ok(P.GOAL_ONBOARDING_RULES.includes(needle), needle);
	}
});
