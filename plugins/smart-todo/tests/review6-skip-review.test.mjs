// Review6 G3 independent verification (node:t7.2.61): onboarding skipReview
// intent — the skip-review blocker (Review6 BLOCKER 3 in code; G3 BLOCKER 4
// in the review numbering).
//
// Contract under test (plugins/smart-todo/src/onboarding.ts):
//  - `goal_propose` with `skipReview: true` requires MORE than owner
//    evidence: the cited owner event must carry an explicit skip-review
//    intent. Reusing the initial goal-start message (or any answer,
//    confirmation or unrelated applied event) must NOT authorize the skip.
//  - A text owner event is skip authority only when its text actually
//    requests skipping the review (isSkipReviewIntent), AND it carries a
//    full draftId+draftVersion binding matching the current draft: an
//    absent or partial binding rejects on every path (Seventh BLOCKER 2).
//  - A UI event is authority only for its own operation: only the
//    authenticated `goal_skip_review` op counts, bound to the exact current
//    draftId AND draftVersion. goal_start/goal_confirm/... UI events never
//    authorize a review skip, whatever their recorded text says.
//
// Individually runnable:
//   bun test plugins/smart-todo/tests/review6-skip-review.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

const P = await import("../src/onboarding.ts");

// ---------------------------------------------------------------------------
// Helpers (deterministic; every seq/at/id is explicit)
// ---------------------------------------------------------------------------

const AT = "2026-12-31T10:00:00Z";
const S1 = "s1";
const B1 = "b1";
const START_TEXT = "把这个文档作为 goal 启动 smart todo";
const FACT = { claim: "repo has plugins/smart-todo", source: "repo", locator: "plugins/smart-todo" };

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

/** A draft that reached draft_planning WITHOUT any review — the only state
 *  where skipReview is the sole path to goal_propose. */
function plannedDraft() {
	let r = P.goalStart(null, { goalText: "阅读这个文档并且实施这些修改", draftId: "gd-skip" }, ownerCtx(1, "in-1", START_TEXT));
	assert.ok(r.ok, r.error);
	r = P.goalGround(r.draft, { facts: [FACT], assumptions: ["文档章节即需求"], unresolved: [] }, agentCtx(2, "tool-2"));
	assert.ok(r.ok, r.error);
	r = P.goalPlan(r.draft, {
		vision: { original: "阅读文档并实施修改", successCriteria: ["文档要求的修改已实施"], constraints: ["不改 state.ts"] },
		phases: [{ title: "实施", purpose: "落地", acceptance: "验收通过" }],
		requirements: [
			{ text: "文档要求的修改已实施", kind: "deliverable" },
			{ text: "不改 state.ts", kind: "method_compliance" },
		],
	}, agentCtx(3, "tool-3"));
	assert.ok(r.ok, r.error);
	assert.equal(r.draft.status, "draft_planning");
	assert.equal(r.draft.review, undefined, "no review may exist on the skip path");
	return r.draft;
}

const proposeParams = (extra = {}) => ({
	proposalId: "p-skip",
	messageId: "m-skip",
	sessionId: S1,
	branchId: B1,
	proposalSeq: 9,
	skipReview: true,
	...extra,
});

// ---------------------------------------------------------------------------
// 1. The initial goal-start message must NOT authorize a review skip
// ---------------------------------------------------------------------------

test("skipReview: reusing the initial goal-start message is rejected", () => {
	const draft = plannedDraft();
	// The agent cites the ORIGINAL start message as owner evidence.
	const r = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", START_TEXT));
	assert.equal(r.ok, false, "the start message is not a skip instruction");
	assert.equal(r.blocked, true);
	assert.match(r.error, /跳过/);
	assert.equal(r.draft.status, "draft_planning");
	assert.equal(r.draft.proposal, undefined, "no proposal may be persisted");
	// The goal text itself and an answer-style message are equally inert.
	for (const text of ["阅读这个文档并且实施这些修改", "不包含 UI", "确认，按这个计划开始"]) {
		const again = P.goalPropose(draft, proposeParams(), ownerCtx(6, `in-6-${text.length}`, text));
		assert.equal(again.ok, false, `"${text}" must not authorize a review skip`);
		assert.equal(again.blocked, true);
		assert.equal(again.draft.proposal, undefined);
	}
});

test("skipReview: non-owner or non-applied evidence is rejected regardless of text", () => {
	const draft = plannedDraft();
	const skipText = "跳过审查，直接开始";
	// Agent origin: no owner evidence at all.
	const forged = P.goalPropose(draft, proposeParams(), agentCtx(5, "tool-5"));
	assert.equal(forged.ok, false);
	assert.equal(forged.blocked, true);
	// Owner origin but the cited event was never applied (queued/withdrawn).
	for (const state of ["queued", "withdrawn"]) {
		const stale = P.goalPropose(draft, proposeParams(), {
			seq: 5, eventId: "in-5", at: AT, origin: "owner",
			ownerEvent: { ...ownerEvent(5, skipText), state },
		});
		assert.equal(stale.ok, false, `state=${state} must not authorize`);
		assert.equal(stale.blocked, true);
	}
	// Owner origin with no ownerEvent object.
	const bare = P.goalPropose(draft, proposeParams(), { seq: 5, eventId: "in-5", at: AT, origin: "owner" });
	assert.equal(bare.ok, false);
	assert.equal(bare.blocked, true);
});

// ---------------------------------------------------------------------------
// 2. An explicit skip-review intent IS accepted and persists the proposal
// ---------------------------------------------------------------------------

test("skipReview: an explicit owner skip instruction is accepted; the proposal binds the current draft", () => {
	const accepted = [
		"跳过审查，直接开始",
		"略过评审",
		"不用 review 了",
		"绕过审查直接发送",
		"skip the review and start",
		"no review needed",
	];
	for (const text of accepted) {
		const draft = plannedDraft();
		// Seventh BLOCKER 2: the event carries the full current-draft
		// binding the host records when the owner instruction arrives.
		const r = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", text, { draftId: draft.draftId, draftVersion: draft.draftVersion }));
		assert.ok(r.ok, `"${text}" must authorize the skip: ${r.error}`);
		assert.equal(r.draft.status, "draft_publishing");
		assert.equal(r.draft.proposal.proposalId, "p-skip");
		assert.equal(r.draft.proposal.draftId, draft.draftId);
		assert.equal(r.draft.proposal.draftVersion, draft.draftVersion);
		assert.equal(r.draft.proposal.deliveryState, "pending");
	}
});

test("skipReview: text-event draft bindings must match the current draft", () => {
	const draft = plannedDraft();
	const skipText = "跳过审查";
	// A binding that names ANOTHER draft is stale authority.
	const otherDraft = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", skipText, { draftId: "gd-other" }));
	assert.equal(otherDraft.ok, false);
	assert.match(otherDraft.error, /其他草案/);
	assert.equal(otherDraft.draft.proposal, undefined);
	// A binding to an OLD draftVersion is stale authority.
	const oldVersion = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", skipText, { draftVersion: draft.draftVersion - 1 }));
	assert.equal(oldVersion.ok, false);
	assert.match(oldVersion.error, /旧版本/);
	assert.equal(oldVersion.draft.proposal, undefined);
	// Seventh BLOCKER 2: absence is a rejection, never a wildcard — an
	// unbound or partially bound text event pins nothing.
	const unbound = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", skipText));
	assert.equal(unbound.ok, false, "an unbound skip event must reject");
	assert.equal(unbound.blocked, true);
	assert.match(unbound.error, /绑定当前草案/);
	assert.equal(unbound.draft.proposal, undefined);
	const partialId = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", skipText, { draftId: draft.draftId }));
	assert.equal(partialId.ok, false, "a draftId-only binding must reject");
	assert.match(partialId.error, /绑定当前草案/);
	const partialVersion = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", skipText, { draftVersion: draft.draftVersion }));
	assert.equal(partialVersion.ok, false, "a draftVersion-only binding must reject");
	assert.match(partialVersion.error, /绑定当前草案/);
	// A binding that matches the current draft is accepted.
	const current = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", skipText, { draftId: draft.draftId, draftVersion: draft.draftVersion }));
	assert.ok(current.ok, current.error);
	assert.equal(current.draft.status, "draft_publishing");
});

// ---------------------------------------------------------------------------
// 3. UI events: only the authenticated goal_skip_review op, exactly bound
// ---------------------------------------------------------------------------

const uiEvent = (seq, uiOp, extra = {}) => ({
	seq,
	sessionId: S1,
	branchId: B1,
	inputEventId: `in-${seq}`,
	state: "applied",
	kind: "ui",
	uiOp,
	...extra,
});

test("skipReview: UI events authorize only goal_skip_review, bound to the exact current draft", () => {
	const draft = plannedDraft();
	const skipText = "跳过审查，直接开始";
	// goal_start UI event whose TEXT says skip: the op is the authority, not
	// the text — a start event never skips the review.
	const startUi = P.goalPropose(draft, proposeParams(), {
		seq: 5, eventId: "in-5", at: AT, origin: "owner",
		ownerEvent: uiEvent(5, "goal_start", { text: skipText, draftId: draft.draftId, draftVersion: draft.draftVersion }),
	});
	assert.equal(startUi.ok, false, "goal_start UI event must not authorize a review skip");
	assert.match(startUi.error, /goal_skip_review/);
	// goal_confirm UI event: same rule.
	const confirmUi = P.goalPropose(draft, proposeParams(), {
		seq: 5, eventId: "in-5", at: AT, origin: "owner",
		ownerEvent: uiEvent(5, "goal_confirm", { text: skipText, draftId: draft.draftId, draftVersion: draft.draftVersion }),
	});
	assert.equal(confirmUi.ok, false);
	assert.match(confirmUi.error, /goal_skip_review/);
	// The right op but a stale draftId.
	const staleId = P.goalPropose(draft, proposeParams(), {
		seq: 5, eventId: "in-5", at: AT, origin: "owner",
		ownerEvent: uiEvent(5, P.SKIP_REVIEW_UI_OP, { text: skipText, draftId: "gd-other", draftVersion: draft.draftVersion }),
	});
	assert.equal(staleId.ok, false);
	assert.match(staleId.error, /绑定当前草案/);
	// The right op but a stale draftVersion.
	const staleVersion = P.goalPropose(draft, proposeParams(), {
		seq: 5, eventId: "in-5", at: AT, origin: "owner",
		ownerEvent: uiEvent(5, P.SKIP_REVIEW_UI_OP, { text: skipText, draftId: draft.draftId, draftVersion: draft.draftVersion - 1 }),
	});
	assert.equal(staleVersion.ok, false);
	assert.match(staleVersion.error, /绑定当前草案/);
	// The right op but NO binding at all: a UI event must pin the exact draft.
	const unbound = P.goalPropose(draft, proposeParams(), {
		seq: 5, eventId: "in-5", at: AT, origin: "owner",
		ownerEvent: uiEvent(5, P.SKIP_REVIEW_UI_OP, { text: skipText }),
	});
	assert.equal(unbound.ok, false, "an unbound goal_skip_review UI event pins nothing");
	assert.equal(unbound.draft.proposal, undefined);
	// The right op, exactly bound: accepted.
	const exact = P.goalPropose(draft, proposeParams(), {
		seq: 5, eventId: "in-5", at: AT, origin: "owner",
		ownerEvent: uiEvent(5, P.SKIP_REVIEW_UI_OP, { draftId: draft.draftId, draftVersion: draft.draftVersion }),
	});
	assert.ok(exact.ok, exact.error);
	assert.equal(exact.draft.status, "draft_publishing");
	assert.equal(exact.draft.proposal.draftId, draft.draftId);
	assert.equal(exact.draft.proposal.draftVersion, draft.draftVersion);
});

// ---------------------------------------------------------------------------
// 4. Intent detection: negations and questions are not skip instructions
// ---------------------------------------------------------------------------

test("skipReview: negated or interrogative forms carry no skip intent", () => {
	const draft = plannedDraft();
	const rejected = [
		"不要跳过审查",          // negated skip
		"别跳过审查",            // negated skip
		"要不要跳过审查？",        // a question
		"是否跳过 review",        // a question form
		"跳过审查不用了",          // skip retracted
		"先不审查，等我看一下计划",  // hold, not skip
	];
	for (const text of rejected) {
		assert.equal(P.isSkipReviewIntent(text), false, `"${text}" is not a skip instruction`);
		const r = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", text));
		assert.equal(r.ok, false, `"${text}" must not authorize a review skip`);
		assert.equal(r.blocked, true);
		assert.equal(r.draft.proposal, undefined);
	}
	// Positive forms are intents (unit level). Eighth review BLOCKER 2:
	// generic start phrasing ("直接开始") is NOT a skip instruction — only
	// explicit waive/skip wording is.
	for (const text of ["跳过审查", "skip the review", "不用审核", "免审", "直接进入实施"]) {
		assert.equal(P.isSkipReviewIntent(text), true, `"${text}" is a skip instruction`);
	}
	assert.equal(P.isSkipReviewIntent("直接开始"), false, "a start request is not a review waiver");
	assert.equal(P.isSkipReviewIntent(""), false);
	assert.equal(P.isSkipReviewIntent(undefined), false);
});

// ---------------------------------------------------------------------------
// 5. Regression: the review gate still applies when skipReview is NOT used
// ---------------------------------------------------------------------------

test("skipReview: without skipReview the review gate is unchanged (planned draft cannot propose)", () => {
	const draft = plannedDraft();
	const noSkip = P.goalPropose(draft, { proposalId: "p-plain", messageId: "m-plain", sessionId: S1, branchId: B1, proposalSeq: 9 }, agentCtx(5, "tool-5"));
	assert.equal(noSkip.ok, false, "a plan without a passed review must not propose");
	assert.equal(noSkip.draft.proposal, undefined);
	// With a passed review of the current version, the agent path proposes as before.
	const reviewed = P.goalReview(draft, { verdict: "accept", reasoning: "草案完整" }, agentCtx(6, "judge-6"));
	assert.ok(reviewed.ok, reviewed.error);
	const proposed = P.goalPropose(reviewed.draft, { proposalId: "p-plain", messageId: "m-plain", sessionId: S1, branchId: B1, proposalSeq: 9 }, agentCtx(7, "tool-7"));
	assert.ok(proposed.ok, proposed.error);
	assert.equal(proposed.draft.status, "draft_publishing");
	assert.equal(proposed.draft.proposal.draftId, draft.draftId);
});