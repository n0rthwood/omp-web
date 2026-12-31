// Seventh review BLOCKER 2 (node:t7.2.63): skip-review authority must bind
// to the CURRENT draft (draftId + draftVersion) on EVERY path — natural-
// language owner events included. An unbound or partially bound event
// rejects; a "跳过审查" recorded for draft A can never skip the review of a
// later draft B, and a skip for an old draftVersion never carries over to a
// revised plan.
//
// Individually runnable:
//   bun test plugins/smart-todo/tests/review7-skip-binding.test.mjs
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
function plannedDraft(draftId = "gd7a") {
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
	proposalId: "p7",
	messageId: "m7",
	sessionId: S1,
	branchId: B1,
	proposalSeq: 9,
	skipReview: true,
	...extra,
});

// ---------------------------------------------------------------------------
// 1. Absence rejects: an unbound natural-language skip event pins nothing
// ---------------------------------------------------------------------------

test("BLOCKER 2: an unbound natural-language skip event rejects", () => {
	const draft = plannedDraft();
	const r = P.goalPropose(draft, proposeParams(), ownerCtx(5, "in-5", "跳过审查，直接开始"));
	assert.equal(r.ok, false, "an unbound skip event must reject, not authorize");
	assert.equal(r.blocked, true);
	assert.match(r.error, /绑定当前草案/);
	assert.equal(r.draft.status, "draft_planning");
	assert.equal(r.draft.proposal, undefined, "no proposal may be persisted");
});

test("BLOCKER 2: a partial binding (draftId only / draftVersion only) rejects", () => {
	const draft = plannedDraft();
	const idOnly = P.goalPropose(draft, proposeParams({ proposalId: "p7-id" }), ownerCtx(5, "in-5", "跳过审查", { draftId: draft.draftId }));
	assert.equal(idOnly.ok, false);
	assert.equal(idOnly.blocked, true);
	assert.match(idOnly.error, /绑定当前草案/);
	const versionOnly = P.goalPropose(draft, proposeParams({ proposalId: "p7-v" }), ownerCtx(6, "in-6", "跳过审查", { draftVersion: draft.draftVersion }));
	assert.equal(versionOnly.ok, false);
	assert.equal(versionOnly.blocked, true);
	assert.match(versionOnly.error, /绑定当前草案/);
	// The fully bound control case still authorizes the skip.
	const bound = P.goalPropose(draft, proposeParams({ proposalId: "p7-ok" }), ownerCtx(7, "in-7", "跳过审查", { draftId: draft.draftId, draftVersion: draft.draftVersion }));
	assert.ok(bound.ok, bound.error);
	assert.equal(bound.draft.status, "draft_publishing");
});

// ---------------------------------------------------------------------------
// 2. Cross-draft: a skip recorded for draft A never skips draft B
// ---------------------------------------------------------------------------

test("BLOCKER 2: a skip recorded for draft A never skips the review of draft B", () => {
	// Draft A reaches planning. The host records the owner's natural-language
	// skip instruction AT RECORD TIME, bound to the draft that was current
	// then (A, its version) — this is the binding index.ts attaches.
	const a = plannedDraft("gd7A");
	const skipForA = ownerCtx(5, "in-5", "跳过审查，直接开始", { draftId: a.draftId, draftVersion: a.draftVersion });
	// A is cancelled and replaced by draft B (a fresh draft, no review).
	// Eighth review BLOCKER 3: a natural-language cancel must carry the
	// host-recorded binding of the draft it was captured for.
	const cancelled = P.goalCancel(a, {}, ownerCtx(6, "in-6", "取消这个草案", { draftId: a.draftId, draftVersion: a.draftVersion }));
	assert.ok(cancelled.ok, cancelled.error);
	assert.equal(cancelled.draft.status, "draft_cancelled");
	let b = P.goalStart(cancelled.draft, { goalText: "换一个目标继续", draftId: "gd7B" }, ownerCtx(7, "in-7", "换个目标继续"));
	assert.ok(b.ok, b.error);
	b = P.goalGround(b.draft, { facts: [FACT], assumptions: [], unresolved: [] }, agentCtx(8, "tool-8"));
	assert.ok(b.ok, b.error);
	b = P.goalPlan(b.draft, PLAN, agentCtx(9, "tool-9"));
	assert.ok(b.ok, b.error);
	assert.equal(b.draft.status, "draft_planning");
	assert.equal(b.draft.review, undefined);
	// Citing the skip event recorded for A against draft B rejects: the
	// event pins A's revision, not B's.
	const cite = P.goalPropose(b.draft, proposeParams(), skipForA);
	assert.equal(cite.ok, false, "a skip bound to draft A must never skip draft B's review");
	assert.equal(cite.blocked, true);
	assert.match(cite.error, /其他草案/);
	assert.equal(cite.draft.status, "draft_planning");
	assert.equal(cite.draft.proposal, undefined);
});

// ---------------------------------------------------------------------------
// 3. Same draft, revised: a skip for the old version never carries over
// ---------------------------------------------------------------------------

test("BLOCKER 2: a skip bound to an older version rejects after replanning", () => {
	const a = plannedDraft("gd7V");
	// Host-recorded skip while (gd7V, current version) was current:
	const skipForOldVersion = ownerCtx(5, "in-5", "跳过审查，直接开始", { draftId: a.draftId, draftVersion: a.draftVersion });
	// The plan is revised: the version bumps and the review stays cleared.
	const replanned = P.goalPlan(a, { ...PLAN, risks: ["范围蔓延"] }, agentCtx(6, "tool-6"));
	assert.ok(replanned.ok, replanned.error);
	assert.equal(replanned.draft.draftVersion, a.draftVersion + 1);
	// The old skip event is stale authority for the new revision.
	const cite = P.goalPropose(replanned.draft, proposeParams(), skipForOldVersion);
	assert.equal(cite.ok, false, "a skip for the old version must not carry to the revised plan");
	assert.equal(cite.blocked, true);
	assert.match(cite.error, /旧版本/);
	assert.equal(cite.draft.proposal, undefined);
});

// ---------------------------------------------------------------------------
// 4. The UI path keeps requiring the exact binding (unchanged)
// ---------------------------------------------------------------------------

test("BLOCKER 2: the skip-review UI path still requires the exact binding", () => {
	const draft = plannedDraft("gd7U");
	const unboundUi = P.goalPropose(draft, proposeParams(), {
		seq: 5, eventId: "in-5", at: AT, origin: "owner",
		ownerEvent: { seq: 5, sessionId: S1, branchId: B1, inputEventId: "in-5", state: "applied", kind: "ui", uiOp: P.SKIP_REVIEW_UI_OP },
	});
	assert.equal(unboundUi.ok, false, "an unbound goal_skip_review UI event pins nothing");
	assert.equal(unboundUi.blocked, true);
	assert.match(unboundUi.error, /绑定当前草案/);
	assert.equal(unboundUi.draft.proposal, undefined);
	// Exactly bound: accepted.
	const boundUi = P.goalPropose(draft, proposeParams({ proposalId: "p7-ui" }), {
		seq: 6, eventId: "in-6", at: AT, origin: "owner",
		ownerEvent: { seq: 6, sessionId: S1, branchId: B1, inputEventId: "in-6", state: "applied", kind: "ui", uiOp: P.SKIP_REVIEW_UI_OP, draftId: draft.draftId, draftVersion: draft.draftVersion },
	});
	assert.ok(boundUi.ok, boundUi.error);
	assert.equal(boundUi.draft.status, "draft_publishing");
});