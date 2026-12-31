// Eighth review BLOCKERs 2 & 3 (node:t7.2.66), onboarding.ts:
//
// BLOCKER 2: a request to START the work/review ("直接开始审查", "直接发送",
// "马上执行") is not a request to WAIVE the review. Only explicit
// waive/skip wording (跳过/略过/绕过/不用/无需/免 + review word, 免审,
// 开始/进入实施/开发, skip/without/no/waive review) is skip authority. The
// binding requirements (applied owner event + full draftId/draftVersion)
// are unchanged.
//
// BLOCKER 3: a natural-language cancel is authority only for the draft it
// was recorded against. The host records draftId/draftVersion at record
// time, so a "取消" message captured for draft A can never be re-cited to
// cancel a later draft B; absent/partial/other-draft/stale-version
// bindings reject. UI event binding is unchanged.
//
// Individually runnable:
//   bun test plugins/smart-todo/tests/review8-onboarding-blockers.test.mjs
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
const PLAN = {
	vision: { original: "阅读文档并实施修改", successCriteria: ["文档要求的修改已实施"], constraints: [] },
	phases: [{ title: "实施", purpose: "落地", acceptance: "验收通过" }],
	requirements: [{ text: "文档要求的修改已实施", kind: "deliverable" }],
};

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

/** A planned draft with no review — skipReview is the only path forward. */
function plannedDraft(draftId = "gd8a") {
	let r = P.goalStart(null, { goalText: "阅读这个文档并且实施这些修改", draftId }, ownerCtx(1, "in-1", START_TEXT));
	assert.ok(r.ok, r.error);
	r = P.goalGround(r.draft, { facts: [FACT], assumptions: [], unresolved: [] }, agentCtx(2, "tool-2"));
	assert.ok(r.ok, r.error);
	r = P.goalPlan(r.draft, PLAN, agentCtx(3, "tool-3"));
	assert.ok(r.ok, r.error);
	assert.equal(r.draft.status, "draft_planning");
	assert.equal(r.draft.review, undefined, "no review may exist on the skip path");
	return r.draft;
}

const proposeParams = (extra = {}) => ({
	proposalId: "p8",
	messageId: "m8",
	sessionId: S1,
	branchId: B1,
	proposalSeq: 9,
	skipReview: true,
	...extra,
});

// ---------------------------------------------------------------------------
// BLOCKER 2: "start" phrasing is not "skip review" phrasing
// ---------------------------------------------------------------------------

test("BLOCKER 2: a planning draft + the owner message '直接开始审查' does NOT authorize skipReview", () => {
	const d = plannedDraft("gd8-start");
	// The exact counterexample: the owner asks to BEGIN the review. Even
	// with the full host-recorded binding, the text carries no skip intent.
	const r = P.goalPropose(d, proposeParams(), ownerCtx(5, "in-5", "直接开始审查", { draftId: d.draftId, draftVersion: d.draftVersion }));
	assert.equal(r.ok, false, "'直接开始审查' is a request to start the review, not to waive it");
	assert.equal(r.blocked, true);
	assert.match(r.error, /跳过意图|明确跳过/);
	assert.equal(r.draft.status, "draft_planning", "the draft is untouched");
	assert.equal(r.draft.proposal, undefined, "no proposal may be persisted");
});

test("BLOCKER 2: generic start/send/execute phrasing is never skip authority, bound or not", () => {
	const d = plannedDraft("gd8-generic");
	for (const text of ["直接开始", "直接开始审查", "直接发送", "马上执行", "立即发送", "马上审查", "开始吧", "发吧"]) {
		assert.equal(P.isSkipReviewIntent(text), false, `"${text}" must not read as a review waiver`);
		const r = P.goalPropose(d, proposeParams({ proposalId: `p8-${text.length}` }), ownerCtx(5, `in-5-${text.length}`, text, { draftId: d.draftId, draftVersion: d.draftVersion }));
		assert.equal(r.ok, false, `"${text}" must not authorize the skip even fully bound: ${r.error}`);
		assert.equal(r.blocked, true);
		assert.equal(r.draft.proposal, undefined);
	}
});

test("BLOCKER 2: explicit waive/skip wording still authorizes (binding requirements unchanged)", () => {
	const d = plannedDraft("gd8-waive");
	for (const text of ["跳过审查", "免审", "不用审查", "无需评审", "直接进入实施", "开始实施", "skip the review", "no review needed", "waive the review"]) {
		assert.equal(P.isSkipReviewIntent(text), true, `"${text}" is a skip instruction`);
		const r = P.goalPropose(d, proposeParams({ proposalId: `p8w-${text.length}` }), ownerCtx(5, `in-5w-${text.length}`, text, { draftId: d.draftId, draftVersion: d.draftVersion }));
		assert.ok(r.ok, `"${text}" must authorize the skip: ${r.error}`);
		assert.equal(r.draft.status, "draft_publishing");
	}
	// The binding gate is unchanged: the same wording WITHOUT the full
	// host-recorded binding still rejects.
	const unbound = P.goalPropose(d, proposeParams({ proposalId: "p8u" }), ownerCtx(6, "in-6", "跳过审查"));
	assert.equal(unbound.ok, false, "an unbound skip event must still reject");
	assert.equal(unbound.blocked, true);
	assert.match(unbound.error, /绑定当前草案/);
});

// ---------------------------------------------------------------------------
// BLOCKER 3: natural-language cancel is bound to the draft it was recorded for
// ---------------------------------------------------------------------------

test("BLOCKER 3: a draft-A cancel message re-cited against draft B is rejected", () => {
	// Draft A reaches planning. The host records the owner's natural-language
	// cancel AT RECORD TIME, bound to the draft that was current then (A).
	const a = plannedDraft("gd8A");
	const cancelForA = ownerCtx(5, "in-5", "取消这个草案", { draftId: a.draftId, draftVersion: a.draftVersion });
	const cancelled = P.goalCancel(a, {}, cancelForA);
	assert.ok(cancelled.ok, cancelled.error);
	assert.equal(cancelled.draft.status, "draft_cancelled");
	// A replacement draft B opens and reaches planning.
	let b = P.goalStart(cancelled.draft, { goalText: "换一个目标继续", draftId: "gd8B" }, ownerCtx(6, "in-6", "换个目标继续"));
	assert.ok(b.ok, b.error);
	b = P.goalGround(b.draft, { facts: [FACT], assumptions: [], unresolved: [] }, agentCtx(7, "tool-7"));
	assert.ok(b.ok, b.error);
	b = P.goalPlan(b.draft, PLAN, agentCtx(8, "tool-8"));
	assert.ok(b.ok, b.error);
	// Citing A's cancel event against B rejects: the event pins A's
	// revision, not B's.
	const cite = P.goalCancel(b.draft, {}, cancelForA);
	assert.equal(cite.ok, false, "a cancel bound to draft A must never cancel draft B");
	assert.equal(cite.blocked, true);
	assert.match(cite.error, /其他草案/);
	assert.equal(cite.draft.status, "draft_planning", "draft B is untouched");
});

test("BLOCKER 3: an absent or partial cancel binding rejects; the full binding authorizes", () => {
	const d = plannedDraft("gd8-bind");
	// Absent binding: the pre-Eighth-review shape (owner evidence + cancel
	// intent only) no longer cancels.
	const unbound = P.goalCancel(d, {}, ownerCtx(5, "in-5", "取消这个草案"));
	assert.equal(unbound.ok, false, "an unbound natural-language cancel must reject");
	assert.equal(unbound.blocked, true);
	assert.match(unbound.error, /绑定当前草案/);
	assert.equal(unbound.draft.status, "draft_planning");
	// Partial binding (draftId only / draftVersion only) is equally inert.
	const idOnly = P.goalCancel(d, {}, ownerCtx(6, "in-6", "取消", { draftId: d.draftId }));
	assert.equal(idOnly.ok, false);
	assert.equal(idOnly.blocked, true);
	assert.match(idOnly.error, /绑定当前草案/);
	const versionOnly = P.goalCancel(d, {}, ownerCtx(7, "in-7", "取消", { draftVersion: d.draftVersion }));
	assert.equal(versionOnly.ok, false);
	assert.equal(versionOnly.blocked, true);
	assert.match(versionOnly.error, /绑定当前草案/);
	// A stale version of the SAME draft rejects too.
	const staleVersion = P.goalCancel(d, {}, ownerCtx(8, "in-8", "取消", { draftId: d.draftId, draftVersion: d.draftVersion - 1 }));
	assert.equal(staleVersion.ok, false);
	assert.equal(staleVersion.blocked, true);
	assert.match(staleVersion.error, /旧版本/);
	// The fully bound control case cancels.
	const bound = P.goalCancel(d, {}, ownerCtx(9, "in-9", "取消", { draftId: d.draftId, draftVersion: d.draftVersion }));
	assert.ok(bound.ok, bound.error);
	assert.equal(bound.draft.status, "draft_cancelled");
});

test("BLOCKER 3: a cancel for the pre-revise version never carries over; the UI binding is unchanged", () => {
	const a = plannedDraft("gd8V");
	// Host-recorded cancel while (a, current version) was current.
	const cancelForOldVersion = ownerCtx(5, "in-5", "取消这个草案", { draftId: a.draftId, draftVersion: a.draftVersion });
	// The plan is revised: the version bumps.
	const replanned = P.goalPlan(a, { ...PLAN, risks: ["范围蔓延"] }, agentCtx(6, "tool-6"));
	assert.ok(replanned.ok, replanned.error);
	assert.equal(replanned.draft.draftVersion, a.draftVersion + 1);
	// The old cancel event is stale authority for the new revision.
	const cite = P.goalCancel(replanned.draft, {}, cancelForOldVersion);
	assert.equal(cite.ok, false, "a cancel for the old version must not carry to the revised draft");
	assert.equal(cite.blocked, true);
	assert.match(cite.error, /旧版本/);
	// UI events keep their own op/draft binding check (unchanged): a
	// goal_cancel UI event bound to another draft is still rejected.
	const uiOther = P.goalCancel(replanned.draft, {}, {
		seq: 7, eventId: "in-7", at: AT, origin: "owner",
		ownerEvent: { seq: 7, sessionId: S1, branchId: B1, inputEventId: "in-7", state: "applied", kind: "ui", uiOp: "goal_cancel", draftId: "gdOther", draftVersion: replanned.draft.draftVersion },
	});
	assert.equal(uiOther.ok, false, "a wrong-draft UI cancel event must still reject");
	assert.equal(uiOther.blocked, true);
	// A correctly bound UI cancel still works.
	const uiOk = P.goalCancel(replanned.draft, {}, {
		seq: 8, eventId: "in-8", at: AT, origin: "owner",
		ownerEvent: { seq: 8, sessionId: S1, branchId: B1, inputEventId: "in-8", state: "applied", kind: "ui", uiOp: "goal_cancel", draftId: replanned.draft.draftId, draftVersion: replanned.draft.draftVersion },
	});
	assert.ok(uiOk.ok, uiOk.error);
	assert.equal(uiOk.draft.status, "draft_cancelled");
});