import assert from "node:assert/strict";
import test from "node:test";

const P = await import("../src/protocol.ts");

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

test("emptyVersions starts every counter at zero and bumpVersion increments only its key", () => {
	const v = P.emptyVersions();
	assert.deepEqual(Object.values(v), Array(11).fill(0));
	const v2 = P.bumpVersion(v, "goalVersion");
	assert.equal(v2.goalVersion, 1);
	assert.equal(v2.businessVersion, 0);
	assert.equal(v.goalVersion, 0, "pure: input untouched");
	assert.throws(() => P.bumpVersion(v, "inputSeq"), TypeError);
	assert.throws(() => P.bumpVersion(v, "inputWatermark"), TypeError);
	assert.throws(() => P.bumpVersion(v, "projectionVersion"), TypeError);
	for (const key of ["businessVersion", "requirementVersion", "evidenceVersion", "threadVersion", "controlVersion", "completionVersion", "goalDraftVersion"]) {
		assert.equal(P.bumpVersion(v, key)[key], 1, key);
	}
});

// ---------------------------------------------------------------------------
// Owner intent (BLOCKER 15)
// ---------------------------------------------------------------------------

test("isGoalStartIntent: affirmative markers only; negation and containment never authorize", () => {
	assert.equal(P.isGoalStartIntent("把这个作为 goal 启动 smart todo"), true);
	assert.equal(P.isGoalStartIntent("启动"), false, "bare start marker is not Smart TODO activation");
	assert.equal(P.isGoalStartIntent("启动服务器"), false);
	assert.equal(P.isGoalStartIntent("启动 smart todo"), true);
	assert.equal(P.isGoalStartIntent("请把以下作为 goal 启动: Ship it"), true);
	assert.equal(P.isGoalStartIntent("不要启动"), false);
	assert.equal(P.isGoalStartIntent("别启动 smart todo"), false);
	assert.equal(P.isGoalStartIntent("先不启动这个"), false);
	assert.equal(P.isGoalStartIntent("do not start smart todo"), false);
	assert.equal(P.isGoalStartIntent("don't start"), false);
	// Caller-chosen goal text contained in an unrelated message is not intent.
	assert.equal(P.isGoalStartIntent("Ship the Jetson port", "Ship the Jetson port"), false);
	assert.equal(P.isGoalStartIntent("今天天气怎么样", "天气"), false);
	assert.equal(P.isGoalStartIntent("启动吗？"), false);
});

test("isCancelIntent: negated cancellation is not a cancellation", () => {
	assert.equal(P.isCancelIntent("取消这个草案"), true);
	assert.equal(P.isCancelIntent("不要继续"), true);
	assert.equal(P.isCancelIntent("不要取消"), false);
	assert.equal(P.isCancelIntent("别 cancel"), false);
});

// ---------------------------------------------------------------------------
// goalVerification (acceptance 1, 2, 4)
// ---------------------------------------------------------------------------

const req = (id, version = 1) => ({ requirementId: id, kind: "deliverable", requirementVersion: version });
const ver = (id, status = "verified", extra = {}) => ({
	requirementId: id, requirementVersion: 1, kind: "deliverable", status,
	evidenceRefs: [{ id: `ev-${id}`, kind: "report", locator: `r/${id}` }],
	counterEvidenceRefs: [], verifiedBy: "judge", verifiedAt: "2026-12-30T00:00:00Z",
	validForGoalVersion: 1, validForEvidenceVersion: 1, ...extra,
});

test("goalVerification: satisfied only with non-empty ledger, all current verified, no unverified claims", () => {
	const ok = P.goalVerification({ requirements: [req("r1"), req("r2")], verifications: [ver("r1"), ver("r2")], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(ok.state, "satisfied");
	assert.deepEqual(ok.missing, []);
	assert.deepEqual(ok.unverifiedClaims, []);
	assert.equal(ok.coverage.due, 2);
	assert.equal(ok.coverage.checked, 2);
	const claim = P.goalVerification({ requirements: [req("r1")], verifications: [ver("r1")], goalVersion: 1, evidenceVersion: 1, unverifiedClaims: 1 });
	assert.equal(claim.state, "open");
	assert.equal(claim.unverifiedClaims.length, 1);
});

test("goalVerification: empty ledger is uninitialized, never satisfied", () => {
	const r = P.goalVerification({ requirements: [], verifications: [], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(r.state, "uninitialized");
	assert.equal(r.coverage.uncoveredReason, "no_open_items");
});

test("goalVerification: stale versions, unverified, failed, inconclusive and missing records block satisfaction", () => {
	const stale = P.goalVerification({ requirements: [req("r1")], verifications: [ver("r1", "verified", { validForEvidenceVersion: 2 })], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(stale.state, "open");
	assert.deepEqual(stale.missing, ["r1"]);
	const failed = P.goalVerification({ requirements: [req("r1")], verifications: [ver("r1", "failed", { note: "wrong variant" })], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(failed.state, "blocked");
	assert.equal(failed.failedTests[0].requirementId, "r1");
	const inconclusive = P.goalVerification({ requirements: [req("r1")], verifications: [ver("r1", "inconclusive")], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(inconclusive.state, "inconclusive");
	const unverified = P.goalVerification({ requirements: [req("r1")], verifications: [ver("r1", "unverified")], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(unverified.state, "open");
	assert.deepEqual(unverified.missing, ["r1"]);
	const absent = P.goalVerification({ requirements: [req("r1")], verifications: [], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(absent.state, "open");
	assert.deepEqual(absent.missing, ["r1"]);
});

test("goalVerification: waiver needs owner source; judge waiver does not waive", () => {
	const waiver = { sourceOwnerMessageId: "m-owner-1", action: "waive r1", scope: ["r1"], version: 1 };
	const ok = P.goalVerification({ requirements: [{ ...req("r1"), waiver }], verifications: [], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(ok.coverage.notApplicable, 1);
	assert.equal(ok.state, "open", "no due requirements remain checked, not satisfied by waiver alone with empty due set is still open");
	const judgeWaived = P.goalVerification({ requirements: [req("r1")], verifications: [ver("r1", "waived", { verifiedBy: "judge" })], goalVersion: 1, evidenceVersion: 1 });
	assert.deepEqual(judgeWaived.missing, ["r1"]);
	assert.notEqual(judgeWaived.state, "satisfied");
	const ownerWaived = P.goalVerification({ requirements: [req("r1")], verifications: [ver("r1", "waived", { verifiedBy: "owner", waiver })], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(ownerWaived.coverage.notApplicable, 1);
});

test("goalVerification: pagination beyond 24 must cover every due requirement", () => {
	const requirements = Array.from({ length: 25 }, (_, i) => req(`r${i + 1}`));
	const verifications = requirements.map((r) => ver(r.requirementId));
	const partial = P.goalVerification({
		requirements, verifications, goalVersion: 1, evidenceVersion: 1,
		checkedRequirementIds: requirements.slice(0, 24).map((r) => r.requirementId),
	});
	assert.equal(partial.state, "open");
	assert.equal(partial.coverage.uncovered, 1);
	assert.equal(partial.coverage.uncoveredReason, "cap_truncated");
	const full = P.goalVerification({ requirements, verifications, goalVersion: 1, evidenceVersion: 1, checkedRequirementIds: requirements.map((r) => r.requirementId) });
	assert.equal(full.state, "satisfied");
});

test("goalVerification: expired temporary deliverable reopens in active scope, records only when paused/forbidden", () => {
	const expired = ver("r1", "verified", { expiresAt: "2026-12-30T10:00:00Z", endpoint: "vnc://x", availability: "active" });
	const active = P.goalVerification({ requirements: [req("r1")], verifications: [expired], goalVersion: 1, evidenceVersion: 1, now: "2026-12-30T11:00:00Z" });
	assert.equal(active.state, "open");
	assert.deepEqual(active.missing, ["r1"]);
	const paused = P.goalVerification({ requirements: [req("r1")], verifications: [expired], goalVersion: 1, evidenceVersion: 1, now: "2026-12-30T11:00:00Z", expiredScope: "paused" });
	assert.notEqual(paused.state, "satisfied");
	assert.deepEqual(paused.missing, []);
	assert.ok(paused.evidence.includes("expired-recorded:r1"));
});

test("negativeResultSatisfies: test FAIL can satisfy, product FAIL cannot, method checks process, owner kinds need owner", () => {
	assert.equal(P.negativeResultSatisfies("test_conclusion", { result: "FAIL", methodValid: true }), true);
	assert.equal(P.negativeResultSatisfies("test_conclusion", { result: "FAIL" }), false);
	assert.equal(P.negativeResultSatisfies("product_property", { result: "FAIL", methodValid: true }), false);
	assert.equal(P.negativeResultSatisfies("method_compliance", { result: "FAIL", processVerified: true }), false);
	assert.equal(P.negativeResultSatisfies("method_compliance", { result: "PASS", processVerified: true }), true);
	assert.equal(P.negativeResultSatisfies("method_compliance", { result: "PASS" }), false);
	assert.equal(P.negativeResultSatisfies("authorization", { result: "FAIL", ownerConfirmed: true }), true);
	assert.equal(P.negativeResultSatisfies("subjective", { result: "PASS" }), false);
	assert.equal(P.negativeResultSatisfies("deliverable", { result: "PASS" }), true);
});

// ---------------------------------------------------------------------------
// Owner thread / authorization / confirmation (acceptance 0b, 6)
// ---------------------------------------------------------------------------

const decision = (over = {}) => ({
	id: "d1", intentKey: "requirement:r1::", question: "q", why: "w", options: ["a"],
	whoMustAct: "owner", resolutionType: "explicit_authorization", status: "waiting_owner", thread: [], seq: 1, ...over,
});

test("decision predicates distinguish waiting_owner, waiting_agent and resolved", () => {
	assert.equal(P.decisionOpen(decision()), true);
	assert.equal(P.decisionWaitingOwner(decision()), true);
	assert.equal(P.decisionOpen(decision({ status: "waiting_agent" })), true);
	assert.equal(P.decisionWaitingOwner(decision({ status: "waiting_agent" })), false);
	assert.equal(P.decisionResolved(decision({ status: "resolved" })), false, "resolved needs a resolution record");
	assert.equal(P.decisionResolved(decision({ status: "resolved", resolution: { by: "owner", text: "ok", reasoning: "r", seq: 2 } })), true);
	assert.equal(P.intentKeyFor({ requirementId: "r1", kind: "requirement" }), "requirement:r1::");
	assert.equal(P.intentKeyFor({ requirementId: "r1", kind: "requirement" }), P.intentKeyFor({ requirementId: "r1", kind: "requirement" }));
});

test("authorizationActive rejects judge source, revoked, expired and out-of-scope actions", () => {
	const auth = { id: "a1", ownerMessageId: "m1", inputEventId: "e1", action: "write-issue-only", target: "goal-1", scope: ["issue"], grantedAtSeq: 3, version: 1, status: "active" };
	assert.equal(P.authorizationActive([auth], "a1"), true);
	assert.equal(P.authorizationActive([auth], "a1", "write-issue-only"), true);
	assert.equal(P.authorizationActive([auth], "a1", "fix-code"), false);
	assert.equal(P.authorizationActive([{ ...auth, source: "judge" }], "a1"), false);
	assert.equal(P.authorizationActive([{ ...auth, status: "revoked", revokedBy: "m2" }], "a1"), false);
	assert.equal(P.authorizationActive([{ ...auth, status: "expired" }], "a1"), false);
	assert.equal(P.authorizationActive([{ ...auth, ownerMessageId: "" }], "a1"), false);
	assert.equal(P.authorizationActive([], "missing"), false);
});

const proposal = (over = {}) => ({
	proposalId: "p1", messageId: "msg1", sessionId: "s1", branchId: "b1", draftId: "d1", draftVersion: 2,
	proposalSeq: 5, deliveryState: "delivered", deliveredSeq: 10, text: "plan", ...over,
});
const confirmation = (over = {}) => ({
	confirmationId: "c1", eventId: "ev1", ownerMessageId: "m1", inputEventId: "in1",
	sessionId: "s1", branchId: "b1", draftId: "d1", draftVersion: 2, proposalId: "p1", proposalSeq: 5, deliveredSeq: 10, confirmedAt: "t", ...over,
});
const ownerEvent = (over = {}) => ({ seq: 11, sessionId: "s1", branchId: "b1", inputEventId: "in1", state: "applied", kind: "message", text: "确认，按这个计划开始", ...over });

test("ownerConfirmationValid: only delivered, post-delivery, applied, explicit, current confirmations pass", () => {
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent()), true);
	assert.equal(P.ownerConfirmationValid(proposal({ deliveryState: "pending" }), confirmation(), ownerEvent()), false);
	assert.equal(P.ownerConfirmationValid(proposal({ deliveryState: "failed" }), confirmation(), ownerEvent()), false);
	assert.equal(P.ownerConfirmationValid(proposal({ deliveryState: "indeterminate" }), confirmation(), ownerEvent()), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ seq: 10 })), false, "must be strictly after deliveredSeq");
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation({ draftVersion: 1 }), ownerEvent()), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation({ proposalId: "old" }), ownerEvent()), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation({ sessionId: "other" }), ownerEvent()), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ state: "queued" })), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ state: "withdrawn" })), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "好" })), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "继续" })), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "需要确认吗？" })), false, "an interrogative asks whether to confirm; it never confirms");
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "是否按这个计划开始？" })), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "Should I confirm the plan?" })), false);
	assert.equal(P.isExplicitConfirmation(ownerEvent({ text: "确认，按这个计划开始" })), true, "affirmative statement still confirms");
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "开始 smart todo" })), false);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ kind: "ui", uiOp: "goal_confirm", text: "" })), true, "authenticated UI confirm event is explicit");
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ kind: "ui", uiOp: "goal_cancel", text: "" })), false, "a UI cancel event never confirms");
});

test("ownerConfirmationValid rejects negated or ambiguous confirmations", () => {
	for (const text of ["不要确认", "not confirmed", "先不确认", "别确认了", "暂缓确认", "取消确认", "no, don't confirm", "I confirm not"]) {
		assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text })), false, text);
	}
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "确认，按这个计划开始" })), true);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ text: "I confirm the plan" })), true);
	assert.equal(P.isExplicitConfirmation({ seq: 11, sessionId: "s1", branchId: "b1", state: "applied", kind: "message", text: "不要确认" }), false);
	assert.equal(P.isExplicitConfirmation({ seq: 11, sessionId: "s1", branchId: "b1", state: "applied", kind: "message", text: "确认，按这个计划开始" }), true);
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation(), ownerEvent({ inputEventId: "other" })), false, "confirmation must bind the owner event input id");
	assert.equal(P.ownerConfirmationValid(proposal(), confirmation({ inputEventId: "" }), ownerEvent()), false);
});

// ---------------------------------------------------------------------------
// Control / input classification (acceptance 7)
// ---------------------------------------------------------------------------

test("CONTROL_PRIORITY orders off, pause, scope, plan mode, abort, summaryFailed, completed, auto, wake", () => {
	const names = P.CONTROL_PRIORITY.join(" ");
	assert.ok(names.indexOf("paused_by_owner") < names.indexOf("scope_uncertain"));
	assert.ok(names.indexOf("scope_uncertain") < names.indexOf("plan_mode"));
	assert.ok(names.indexOf("plan_mode") < names.indexOf("abort"));
	assert.ok(names.indexOf("abort") < names.indexOf("summaryFailed"));
	assert.ok(names.indexOf("summaryFailed") < names.indexOf("completed"));
	assert.ok(names.indexOf("completed") < names.indexOf("auto_continue"));
	assert.ok(names.indexOf("auto_continue") < names.indexOf("owner_wake"));
});

test("classifyInputControl: pause, resume, scope ambiguity and goal start", () => {
	assert.equal(P.classifyInputControl("停下来，你在干什么先给我说清楚").kind, "pause");
	assert.equal(P.classifyInputControl("pause").kind, "pause");
	assert.equal(P.classifyInputControl("继续").kind, "resume");
	assert.equal(P.classifyInputControl("resume").kind, "resume");
	assert.equal(P.classifyInputControl("写到 issue 里面修啊").kind, "scope_uncertain");
	assert.equal(P.classifyInputControl("put it in an issue and fix it").kind, "scope_uncertain");
	assert.equal(P.classifyInputControl("把这个文档作为 goal 启动 smart todo").kind, "goal");
	assert.equal(P.classifyInputControl("/smart-todo goal").kind, "goal");
	assert.equal(P.classifyInputControl("你自己看截图就行").kind, "none");
});

// ---------------------------------------------------------------------------
// Onboarding transitions (acceptance 0, 0b, 0c)
// ---------------------------------------------------------------------------

test("ONBOARDING_TRANSITIONS: review precedes propose, skip is explicit, cancel from anywhere, blocked returns", () => {
	assert.equal(P.canTransitionDraft("draft_grounding", "draft_clarifying"), true);
	assert.equal(P.canTransitionDraft("draft_grounding", "draft_planning"), true);
	assert.equal(P.canTransitionDraft("draft_planning", "draft_review"), true);
	assert.equal(P.canTransitionDraft("draft_planning", "draft_publishing"), true, "explicit skip");
	assert.equal(P.canTransitionDraft("draft_planning", "draft_proposed"), false, "no direct propose from planning");
	assert.equal(P.canTransitionDraft("draft_review", "draft_publishing"), true);
	assert.equal(P.canTransitionDraft("draft_review", "draft_planning"), true);
	assert.equal(P.canTransitionDraft("draft_review", "draft_blocked"), true);
	assert.equal(P.canTransitionDraft("draft_publishing", "draft_proposed"), true);
	assert.equal(P.canTransitionDraft("draft_proposed", "draft_confirmed"), true);
	assert.equal(P.canTransitionDraft("draft_proposed", "draft_grounding"), true, "revise");
	assert.equal(P.canTransitionDraft("draft_confirmed", "draft_planning"), false, "confirmed is transient");
	assert.equal(P.canTransitionDraft("draft_blocked", "draft_planning"), true);
	assert.equal(P.canTransitionDraft("draft_blocked", "draft_clarifying"), true);
	for (const from of P.ONBOARDING_PHASES) assert.equal(P.canTransitionDraft(from, "draft_cancelled"), true, `${from} -> cancelled`);
	assert.equal(P.canTransitionDraft("draft_cancelled", "draft_planning"), false);
	assert.ok(P.ONBOARDING_PHASES.has("draft_proposed"));
	assert.ok(!P.ONBOARDING_PHASES.has("draft_confirmed"));
	assert.ok(!P.ONBOARDING_PHASES.has("draft_cancelled"));
});

// ---------------------------------------------------------------------------
// Completion / summary state machine (acceptance 1, 3)
// ---------------------------------------------------------------------------

const emptyCompletion = () => ({ summaryState: "none", completionVersion: 1, attempts: 0, acknowledged: false, summaryFailed: false });

test("readyToSummarize requires clear work and satisfied verification", () => {
	assert.equal(P.readyToSummarize(true, { state: "satisfied" }), true);
	assert.equal(P.readyToSummarize({ clear: true }, { state: "satisfied" }), true);
	assert.equal(P.readyToSummarize(true, { state: "open" }), false);
	assert.equal(P.readyToSummarize(false, { state: "satisfied" }), false);
});

test("advanceSummaryState: happy path none -> requested -> waiting_ack -> acked, ack needs matching ids", () => {
	let c = P.advanceSummaryState(emptyCompletion(), { type: "ready", completionVersion: 1, completionId: "comp1" });
	assert.equal(c.summaryState, "requested");
	c = P.advanceSummaryState(c, { type: "host_accepted", attemptId: "att1", runId: "run1" });
	assert.equal(c.summaryState, "waiting_ack");
	const wrong = P.advanceSummaryState(c, { type: "ack", completionId: "comp1", attemptId: "other", runId: "run1", summaryMessageId: "m" });
	assert.equal(wrong.summaryState, "waiting_ack", "mismatched attemptId is not an ack");
	c = P.advanceSummaryState(c, { type: "ack", completionId: "comp1", attemptId: "att1", runId: "run1", summaryMessageId: "m1" });
	assert.equal(c.summaryState, "acked");
	assert.equal(c.acknowledged, true);
	assert.equal(c.summaryMessageId, "m1");
});

test("advanceSummaryState: host rejection and terminated attempts retry at most MAX_SUMMARY_ATTEMPTS then failed", () => {
	assert.equal(P.MAX_SUMMARY_ATTEMPTS, 2);
	let c = P.advanceSummaryState(emptyCompletion(), { type: "ready", completionId: "comp1" });
	c = P.advanceSummaryState(c, { type: "host_rejected" });
	assert.equal(c.summaryState, "requested");
	assert.equal(c.attempts, 1);
	c = P.advanceSummaryState(c, { type: "host_rejected" });
	assert.equal(c.summaryState, "failed");
	assert.equal(c.summaryFailed, true);
	const resent = P.advanceSummaryState(c, { type: "manual_resend" });
	assert.equal(resent.summaryState, "requested");
	assert.equal(resent.attempts, 0);
	assert.equal(resent.summaryFailed, false);

	let d = P.advanceSummaryState(emptyCompletion(), { type: "ready", completionId: "comp1" });
	d = P.advanceSummaryState(d, { type: "host_accepted", attemptId: "att1" });
	d = P.advanceSummaryState(d, { type: "attempt_terminated" });
	assert.equal(d.summaryState, "requested");
	d = P.advanceSummaryState(d, { type: "host_accepted", attemptId: "att2" });
	d = P.advanceSummaryState(d, { type: "attempt_terminated" });
	assert.equal(d.summaryState, "failed");
});

test("advanceSummaryState: invalidation clears ack back to none; failed never coexists with pending", () => {
	let c = P.advanceSummaryState(emptyCompletion(), { type: "ready", completionId: "comp1" });
	c = P.advanceSummaryState(c, { type: "host_accepted", attemptId: "att1" });
	c = P.advanceSummaryState(c, { type: "ack", completionId: "comp1", attemptId: "att1", summaryMessageId: "m1" });
	c = P.advanceSummaryState(c, { type: "completion_invalidated" });
	assert.equal(c.summaryState, "none");
	assert.equal(c.acknowledged, false);
	assert.equal(c.attempts, 0);
	// ready from waiting_ack is a no-op, not a second request
	let d = P.advanceSummaryState(emptyCompletion(), { type: "ready", completionId: "comp1" });
	d = P.advanceSummaryState(d, { type: "host_accepted", attemptId: "att1" });
	assert.equal(P.advanceSummaryState(d, { type: "ready", completionId: "comp2" }).summaryState, "waiting_ack");
});

// ---------------------------------------------------------------------------
// Budgets (acceptance 5)
// ---------------------------------------------------------------------------

const cycle = () => ({ cycleId: "owner_input:e1", startedBy: "owner_input", maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3, maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8, noProgress: 0, wakesSent: 0, judgeRetries: 0, judgeCalls: 0, rejudgeCalls: 0, autoActions: 0, actionsSent: [] });

test("DEFAULT_CYCLE_BUDGETS and cycleExhausted trip on wakes, no-progress and judge retries", () => {
	assert.deepEqual(P.DEFAULT_CYCLE_BUDGETS, { maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3, maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8 });
	assert.equal(P.cycleExhausted(cycle()), false);
	assert.equal(P.cycleExhausted({ ...cycle(), wakesSent: 8 }), true);
	assert.equal(P.cycleExhausted({ ...cycle(), noProgress: 3 }), true);
	assert.equal(P.cycleExhausted({ ...cycle(), judgeRetries: 2 }), true);
	assert.equal(P.cycleExhausted({ ...cycle(), rejudgeCalls: 4 }), true);
	assert.equal(P.cycleExhausted({ ...cycle(), rejudgeCalls: 3 }), false, "rejudge bound is maxRejudge, not maxJudgeRetries");
});

test("cycleExhausted bounds judge-only loops by maxJudgeCalls / maxRejudge / maxAutoActions", () => {
	// A pure judge→reconcile→judge loop sends no wakes, so maxAutoWakes
	// alone never trips; each judge counter must bind on its own.
	assert.equal(P.cycleExhausted({ ...cycle(), judgeCalls: 11 }), false);
	assert.equal(P.cycleExhausted({ ...cycle(), judgeCalls: 12 }), true);
	assert.equal(P.cycleExhausted({ ...cycle(), rejudgeCalls: 4 }), true);
	assert.equal(P.cycleExhausted({ ...cycle(), autoActions: 7 }), false);
	assert.equal(P.cycleExhausted({ ...cycle(), autoActions: 8 }), true);
	// Custom bounds carried by nextCycleOnEvent are honoured, not the defaults.
	const tight = P.nextCycleOnEvent(undefined, "owner_input", "e-tight");
	tight.maxJudgeCalls = 1; tight.maxRejudge = 1; tight.maxAutoActions = 1;
	assert.equal(P.cycleExhausted({ ...tight, judgeCalls: 1 }), true);
	assert.equal(P.cycleExhausted({ ...tight, rejudgeCalls: 1 }), true);
	assert.equal(P.cycleExhausted({ ...tight, autoActions: 1 }), true);
});

test("isRealProgress: only defined real changes count", () => {
	const base = { goalVersion: 1, inputWatermark: 3, appliedInputIds: ["e1"], requirementVerifications: { r1: "unverified" }, evidence: { ev1: "conclusion:A" }, nodeStatuses: { t1: "open" } };
	assert.equal(P.isRealProgress(base, { ...base, requirementVerifications: { r1: "verified" } }), true);
	assert.equal(P.isRealProgress(base, { ...base, goalVersion: 2 }), true);
	assert.equal(P.isRealProgress(base, { ...base, constraints: ["no fix"] }), true);
	assert.equal(P.isRealProgress(base, { ...base, inputWatermark: 4 }), true);
	assert.equal(P.isRealProgress(base, { ...base, appliedInputIds: ["e1", "e2"] }), true);
	assert.equal(P.isRealProgress(base, { ...base, evidence: { ev1: "conclusion:A", ev2: "conclusion:B" } }), true, "new evidence conclusion");
	assert.equal(P.isRealProgress(base, { ...base, nodeStatuses: { t1: "done" } }), true);
	assert.equal(P.isRealProgress(base, base), false);
	assert.equal(P.isRealProgress(base, { ...base, nodeStatuses: { t1: "open", t2: "open" } }), false, "synonym/new node is not progress");
	assert.equal(P.isRealProgress(base, { ...base, evidence: { ev1: "conclusion:A" } }), false, "same conclusion, different prose is not progress");
});

test("nextCycleOnEvent: only owner_input / goal_change start a cycle; reopen preserves budget", () => {
	const c = { ...cycle(), wakesSent: 7, noProgress: 2 };
	const reopened = P.nextCycleOnEvent(c, "reopen", "ev-reopen");
	assert.equal(reopened, c, "reopen does not reset budget");
	assert.equal(P.nextCycleOnEvent(c, "judge_result", "ev-j"), c);
	const fresh = P.nextCycleOnEvent(c, "owner_input", "ev-new");
	assert.notEqual(fresh, c);
	assert.equal(fresh.cycleId, "ev-new");
	assert.equal(fresh.wakesSent, 0);
	assert.equal(fresh.judgeCalls, 0);
	assert.deepEqual([fresh.maxJudgeCalls, fresh.maxRejudge, fresh.maxAutoActions], [12, 4, 8]);
	// A reopen carrying spent counters preserves them AND the custom bounds.
	const spent = { ...cycle(), judgeCalls: 12, rejudgeCalls: 4, autoActions: 8, maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8 };
	assert.equal(P.nextCycleOnEvent(spent, "reopen", "ev-reopen"), spent);
	assert.equal(P.cycleExhausted(spent), true);
	assert.equal(P.nextCycleOnEvent(c, "goal_change", "ev-g").startedBy, "goal_change");
});

// ---------------------------------------------------------------------------
// Judgement obligations (acceptance 4)
// ---------------------------------------------------------------------------

const stateView = () => ({
	sessionId: "s1", branchId: "b1", goalId: "g1", goalVersion: 2, businessVersion: 9,
	nodeVersion: 3, planVersion: 2, requirementVersion: 4, evidenceVersion: 5, threadVersion: 6,
	controlVersion: 1, completionVersion: 1, inputWatermark: 7, reports: { rep1: 2 },
});
const committed = (over = {}) => ({
	sessionId: "s1", branchId: "b1", goalId: "g1", goalVersion: 2, controlVersion: 1, inputWatermark: 7, ...over,
});
const obligation = (over = {}) => ({
	id: "ob1", kind: "acceptance", subjectId: "t1", reportId: "rep1", reportVersion: 2,
	judgementId: "j1", status: "pending", attempts: 0,
	dependencies: committed({ requirementVersion: 4, evidenceVersion: 5, threadVersion: 6, nodeVersion: 3 }), ...over,
});

test("obligationFresh: fresh when bound versions match, stale on bound drift, unaffected by unrelated businessVersion", () => {
	assert.equal(P.obligationFresh(obligation(), stateView()), true);
	assert.equal(P.obligationFresh(obligation(), { ...stateView(), businessVersion: 99 }), true, "A not invalidated by unrelated B");
	assert.equal(P.obligationFresh(obligation(), { ...stateView(), goalVersion: 3 }), false);
	assert.equal(P.obligationFresh(obligation(), { ...stateView(), reports: { rep1: 3 } }), false);
	assert.equal(P.obligationFresh(obligation(), { ...stateView(), inputWatermark: 8 }), false);
	assert.equal(P.obligationFresh(obligation({ dependencies: committed() }), stateView()), false, "acceptance must bind requirement/evidence/thread versions");
});

test("obligationFresh: draft dependencies use draft identity, not goal/task versions", () => {
	const draftOb = obligation({
		kind: "plan", subjectId: "draft1", reportId: undefined, reportVersion: undefined,
		dependencies: { kind: "draft", sessionId: "s1", branchId: "b1", draftId: "draft1", draftVersion: 3, controlVersion: 1, inputWatermark: 7 },
	});
	assert.equal(P.obligationFresh(draftOb, { ...stateView(), draftId: "draft1", draftVersion: 3 }), true);
	assert.equal(P.obligationFresh(draftOb, { ...stateView(), draftId: "draft1", draftVersion: 4 }), false);
});

test("mergeFinding: add/replace/revoke keyed by findingKey, partial and final share judgementId", () => {
	let f = {};
	f = P.mergeFinding(f, { judgementId: "j1", question: "gap?", subject: "r1", operation: "add", status: "provisional", value: "agent gap" });
	assert.equal(Object.keys(f).length, 1);
	f = P.mergeFinding(f, { judgementId: "j1", question: "gap?", subject: "r1", operation: "add", status: "provisional", value: "duplicate" });
	assert.equal(f[P.findingKey("gap?", "r1")].value, "agent gap", "add is idempotent");
	f = P.mergeFinding(f, { judgementId: "j1", question: "gap?", subject: "r1", operation: "replace", status: "final", value: "owner follow-up" });
	assert.equal(f[P.findingKey("gap?", "r1")].status, "final");
	f = P.mergeFinding(f, { judgementId: "j1", question: "gap?", subject: "r1", operation: "revoke", status: "final" });
	assert.equal(Object.keys(f).length, 0);
});

// ---------------------------------------------------------------------------
// executionAllowed (acceptance 0b, 7)
// ---------------------------------------------------------------------------

const allowedState = () => ({
	committedGoalId: "g1", initialized: true, confirmed: true,
	control: { mode: "active", setBy: "owner", inputId: "e1", seq: 1, reason: "", allowedActions: [], forbiddenActions: [] },
});

test("executionAllowed requires committed goal, matching target, active control and no active draft", () => {
	assert.equal(P.executionAllowed(allowedState()), true);
	assert.equal(P.executionAllowed(allowedState(), "g1"), true);
	assert.equal(P.executionAllowed(allowedState(), "other"), false);
	assert.equal(P.executionAllowed({ ...allowedState(), initialized: false }), false);
	assert.equal(P.executionAllowed({ ...allowedState(), confirmed: false }), false);
	assert.equal(P.executionAllowed({ ...allowedState(), control: { ...allowedState().control, mode: "paused_by_owner" } }), false);
	assert.equal(P.executionAllowed({ ...allowedState(), control: { ...allowedState().control, mode: "scope_uncertain" } }), false);
	assert.equal(P.executionAllowed({ ...allowedState(), disabled: true }), false);
	assert.equal(P.executionAllowed({ ...allowedState(), draftStatus: "draft_planning" }), false);
	assert.equal(P.executionAllowed({ ...allowedState(), draftStatus: "draft_cancelled" }), true);
	assert.equal(P.executionAllowed({ ...allowedState(), phase: "draft_proposed" }), false);
});

// ---------------------------------------------------------------------------
// TRANSITION_TABLE coverage
// ---------------------------------------------------------------------------

test("TRANSITION_TABLE covers onboarding, completion, control, blocked and quiescent transitions", () => {
	const rows = P.TRANSITION_TABLE;
	const has = (from, to) => rows.some((r) => r.from === from && r.to === to);
	assert.ok(rows.length >= 40);
	assert.ok(has("no_goal", "draft_grounding"));
	assert.ok(has("draft_review", "draft_publishing"));
	assert.ok(has("draft_proposed", "goal_confirmed"));
	assert.ok(has("draft_blocked", "draft_planning"));
	assert.ok(has("executing", "summary_pending"));
	assert.ok(has("summary_pending", "completed"));
	assert.ok(has("summary_pending", "summary_failed"));
	assert.ok(has("summary_failed", "summary_pending"));
	assert.ok(has("completed", "draft_grounding"), "new goal only via onboarding");
	assert.ok(has("any", "paused_by_owner"));
	assert.ok(has("paused_by_owner", "executing"));
	assert.ok(has("any", "scope_uncertain"));
	assert.ok(has("any", "quiescent"));
	assert.ok(has("blocked", "waiting_judge"));
	assert.ok(rows.every((r) => r.from && r.event && r.action && r.to));
});

test("goalVerification: waiver bound to a stale subject revision does not waive (review4 #13)", () => {
	const waiver = { sourceOwnerMessageId: "m-1", action: "waive", scope: ["r1"], version: 1, subjectRevision: 1 };
	const stale = P.goalVerification({ requirements: [{ ...req("r1"), subjectRevision: 2, waiver }], verifications: [], goalVersion: 1, evidenceVersion: 1 });
	assert.deepEqual(stale.missing, ["r1"], "changed subject makes the old waiver stale");
	const current = P.goalVerification({ requirements: [{ ...req("r1"), subjectRevision: 1, waiver }], verifications: [], goalVersion: 1, evidenceVersion: 1 });
	assert.equal(current.coverage.notApplicable, 1);
});
