import assert from "node:assert/strict";
import test from "node:test";
import {
	applySummaryAck,
	attemptTerminated,
	buildNativeGoalCompletion,
	completionBlockers,
	completionReadiness,
	hostAccepted,
	hostRejected,
	invalidateCompletion,
	isSummaryAckFor,
	isWorkClear,
	manualResend,
	recoverSummaryAttempt,
	requestSummary,
	shouldCloseRootT0,
	shouldCompleteNativeGoal,
	summaryAttemptTimedOut,
	unhandledReports,
} from "../src/completion.ts";
import { MAX_SUMMARY_ATTEMPTS } from "../src/protocol.ts";
import { applyReport, applyVerdict, mutate, mutateInternal, syncGoal } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "judge") : mutate(state, params, LIMITS, "agent");
const user = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "user") : mutate(state, params, LIMITS, "user");
const snapshot = (state) => JSON.stringify(state);

function verifiedParams(state, requirementId = "R1") {
	return {
		requirementId, kind: "deliverable", status: "verified", verifiedBy: "evidence",
		verifiedAt: "2026-12-30T00:00:00Z",
		validForGoalVersion: state.versions.goalVersion,
		validForEvidenceVersion: state.versions.evidenceVersion,
		requirementVersion: state.versions.requirementVersion,
		evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }],
	};
}

/** Plugin-mode state whose ledger is verified and whose work is clear. */
function readyState() {
	let state = agent(undefined, { op: "init", goal: "Plugin goal", items: [{ title: "Only task" }] });
	state = agent(state, { op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	state = agent(state, { op: "done", id: "t1", evidence: "e" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "p95 12 ms", nodes: ["t1"] });
	return agent(state, { op: "verification", ...verifiedParams(state) });
}

/** Native-goal mode (goal.source === "native") driven to the same point. */
function nativeReadyState() {
	let state = syncGoal(undefined, { id: "goal-native-1", objective: "Ship the port", status: "active" });
	state = applyVerdict(state, "ledger", { add: [{ text: "Port runs", quote: "ship it" }], reasoning: "r" }, { source: { kind: "goal" } }, LIMITS).state;
	state = agent(state, { op: "init", items: [{ title: "Do the port" }] });
	state = agent(state, { op: "done", id: "t1", evidence: "built" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "it runs", nodes: ["t1"] });
	return agent(state, { op: "verification", ...verifiedParams(state) });
}

/** Drive a ready state through request -> hostAccepted -> (host ack candidate). */
function toWaitingAck(state, { attemptId = "a1", runId = "run-1", via } = {}) {
	const request = requestSummary(state, { attemptId, runId, now: "2026-12-30T10:00:00Z", ...(via ? { via } : {}) });
	assert.equal(request.ok, true, `requestSummary refused: ${request.ok ? "" : request.reason}`);
	const accepted = hostAccepted(request.state, { attemptId, runId });
	assert.equal(accepted.ok, true, `hostAccepted refused: ${accepted.ok ? "" : accepted.reason}`);
	return { request, accepted: accepted.state };
}

const finalText = (over = {}) => ({
	messageId: "m-final-1", role: "assistant", text: "All verified; no open risks. Goal complete.",
	toolCalls: [], isFinal: true, stopReason: "stop", ...over,
});

// ---------------------------------------------------------------------------
// Acceptance case 1: normal complete -> summary -> ack -> t0 close
// ---------------------------------------------------------------------------

test("case 1: request once, host binds the attempt, the final text acks, t0 may close", () => {
	const state = readyState();
	assert.equal(isWorkClear(state), true);
	const readiness = completionReadiness(state);
	assert.equal(readiness.ready, true);
	assert.deepEqual(readiness.blockers, []);
	assert.equal(shouldCloseRootT0(state), false, "unacked completion keeps t0 open");

	const request = requestSummary(state, { attemptId: "a1", runId: "run-1", inputWatermark: 7, now: "2026-12-30T10:00:00Z" });
	assert.equal(request.ok, true);
	assert.equal(request.state.completion.summaryState, "requested");
	assert.equal(request.state.completion.completionVersion, state.versions.completionVersion + 1);
	assert.equal(request.state.completion.completionId, `completion-${state.versions.completionVersion + 1}`);
	assert.equal(request.state.completion.attemptId, "a1", "outgoing attempt is persisted before sending");
	assert.equal(request.state.completion.requestedAt, "2026-12-30T10:00:00Z");
	assert.equal(request.delivery, "smart-todo:complete");
	assert.equal(request.attemptId, "a1");
	assert.equal(request.runId, "run-1");

	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	assert.equal(accepted.ok, true);
	assert.equal(accepted.state.completion.summaryState, "waiting_ack");
	assert.equal(accepted.state.completion.attemptId, "a1");
	assert.equal(accepted.state.completion.runId, "run-1");

	const ack = applySummaryAck(accepted.state, finalText({ runId: "run-1", completionId: accepted.state.completion.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true, ack.reason);
	assert.equal(ack.state.completion.summaryState, "acked");
	assert.equal(ack.state.completion.acknowledged, true);
	assert.equal(ack.state.completion.summaryFailed, false, "ack clears the failed exclusivity");
	assert.equal(ack.state.completion.summaryMessageId, "m-final-1");
	assert.equal(shouldCloseRootT0(ack.state), true);

	const again = requestSummary(ack.state);
	assert.equal(again.ok, false);
	assert.match(again.reason, /already acknowledged/);
	assert.equal(ack.state.control.mode, state.control.mode, "control transition belongs to the reducer, not this module");
});

test("case 1: exactly one summary request per completion; second request is refused in every pending state", () => {
	const state = readyState();
	const request = requestSummary(state, {});
	assert.equal(request.ok, true);
	const twice = requestSummary(request.state);
	assert.equal(twice.ok, false);
	assert.match(twice.reason, /already requested/);
	assert.equal(snapshot(twice.state), snapshot(request.state));
	const accepted = hostAccepted(request.state, { attemptId: "a1" });
	assert.equal(accepted.ok, true);
	const third = requestSummary(accepted.state);
	assert.equal(third.ok, false);
	assert.match(third.reason, /already waiting_ack/);
});

test("case 1: session_stop delivery is a legal single channel choice", () => {
	const state = readyState();
	const request = requestSummary(state, { attemptId: "a9", runId: "run-9", via: "session_stop" });
	assert.equal(request.ok, true);
	assert.equal(request.delivery, "session_stop");
});

// ---------------------------------------------------------------------------
// Acceptance case 2: timeout / restart recovery, attempts cap, no duplicate
// ---------------------------------------------------------------------------

test("case 2: a timeout alone never terminates; running or unknown host state waits", () => {
	const { accepted } = toWaitingAck(readyState(), { attemptId: "a1", runId: "run-1" });
	assert.equal(summaryAttemptTimedOut(accepted, { now: "2026-12-30T12:00:01Z", timeoutMs: 3_600_000 }), true);
	assert.equal(summaryAttemptTimedOut(accepted, { now: "2026-12-30T10:30:00Z", timeoutMs: 3_600_000 }), false);
	assert.equal(summaryAttemptTimedOut(accepted, { now: "not-a-time", timeoutMs: 3_600_000 }), false);
	assert.equal(summaryAttemptTimedOut(accepted, { now: "2026-12-30T11:00:00Z", timeoutMs: 0 }), false);

	const before = snapshot(accepted);
	const running = recoverSummaryAttempt(accepted, { attemptId: "a1", hostStatus: "running" });
	assert.equal(running.action, "wait");
	assert.match(running.reason, /not proof of non-delivery/);
	assert.equal(snapshot(running.state), before);
	const unknown = recoverSummaryAttempt(accepted, { attemptId: "a1", hostStatus: "unknown" });
	assert.equal(unknown.action, "wait");
	assert.equal(snapshot(unknown.state), before);
});

test("case 2: restart recovery acks the delivered summary exactly once, never twice", () => {
	const { request, accepted } = toWaitingAck(readyState(), { attemptId: "a1", runId: "run-1" });
	const delivered = recoverSummaryAttempt(accepted, {
		attemptId: "a1", hostStatus: "completed",
		finalMessage: finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1", messageId: "m-recovered" }),
	});
	assert.equal(delivered.action, "ack");
	assert.equal(delivered.state.completion.summaryState, "acked");
	assert.equal(delivered.state.completion.summaryMessageId, "m-recovered");
	assert.equal(delivered.state.completion.acknowledged, true);

	const again = recoverSummaryAttempt(delivered.state, { attemptId: "a1", hostStatus: "completed" });
	assert.equal(again.action, "none");
	assert.match(again.reason, /never re-emit/);
	assert.equal(again.state.completion.summaryState, "acked");

	const third = recoverSummaryAttempt(delivered.state, {
		attemptId: "a1", hostStatus: "completed",
		finalMessage: finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1", messageId: "m-second" }),
	});
	assert.equal(third.action, "none");
	assert.equal(third.state.completion.summaryMessageId, "m-recovered", "no second success summary for the same completionId/attempt");
});

test("case 2: host-confirmed lost attempts resend once, then fail; manual resend restarts, auto never does", () => {
	const state = readyState();
	const request = requestSummary(state, { attemptId: "a1", runId: "run-1", now: "2026-12-30T10:00:00Z" });
	assert.equal(request.ok, true);
	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	assert.equal(accepted.ok, true);

	const lost = recoverSummaryAttempt(accepted.state, { attemptId: "a1", hostStatus: "not_found" });
	assert.equal(lost.action, "resend");
	assert.equal(lost.state.completion.summaryState, "requested");
	assert.equal(lost.state.completion.attempts, 1);
	assert.equal(lost.state.completion.attemptId, undefined, "the lost binding is cleared for the resend");

	const accepted2 = hostAccepted(lost.state, { attemptId: "a2", runId: "run-2" });
	assert.equal(accepted2.ok, true);
	const lost2 = recoverSummaryAttempt(accepted2.state, { attemptId: "a2", hostStatus: "failed" });
	assert.equal(lost2.action, "failed");
	assert.equal(lost2.state.completion.summaryState, "failed");
	assert.equal(lost2.state.completion.summaryFailed, true);
	assert.equal(lost2.state.completion.attempts, MAX_SUMMARY_ATTEMPTS);
	assert.equal(MAX_SUMMARY_ATTEMPTS, 2);

	const auto = requestSummary(lost2.state);
	assert.equal(auto.ok, false);
	assert.match(auto.reason, /manual resend/);
	const manual = manualResend(lost2.state);
	assert.equal(manual.ok, true);
	assert.equal(manual.state.completion.summaryState, "requested");
	assert.equal(manual.state.completion.attempts, 0);
	assert.equal(manual.state.completion.summaryFailed, false);
	// manualResend already moved failed -> requested: re-requesting would
	// double-dispatch. The scheduler dispatches from the requested state.
	const manualGate = requestSummary(manual.state, { manual: true, attemptId: "a3" });
	assert.equal(manualGate.ok, false, "requestSummary on an already requested state would double-dispatch");
	assert.equal(snapshot(manualGate.state), snapshot(manual.state));
	assert.equal(manual.state.completion.completionId, request.completionId, "manual resend keeps the completion identity");
	const accepted3 = hostAccepted(manual.state, { attemptId: "a3", runId: "run-3" });
	assert.equal(accepted3.ok, true);
	const acked = applySummaryAck(accepted3.state, finalText({ runId: "run-3", completionId: request.completionId, attemptId: "a3" }));
	assert.equal(acked.ok, true, "the manually resent attempt can still ack");
});

test("manual resend: requestSummary(manual) from exhausted failed resets budget and dispatches", () => {
	const state = readyState();
	const request = requestSummary(state, { attemptId: "a1", runId: "run-1", now: "2026-12-30T10:00:00Z" });
	assert.equal(request.ok, true);
	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	const lost = recoverSummaryAttempt(accepted.state, { attemptId: "a1", hostStatus: "not_found" });
	assert.equal(lost.action, "resend");
	const accepted2 = hostAccepted(lost.state, { attemptId: "a2", runId: "run-2" });
	const failed = recoverSummaryAttempt(accepted2.state, { attemptId: "a2", hostStatus: "failed" });
	assert.equal(failed.action, "failed");
	assert.equal(failed.state.completion.attempts, MAX_SUMMARY_ATTEMPTS);
	assert.equal(requestSummary(failed.state, { attemptId: "a3" }).ok, false, "automatic retry stays blocked");
	const manual = requestSummary(failed.state, { manual: true, attemptId: "a3", runId: "run-3", now: "2026-12-30T11:00:00Z" });
	assert.equal(manual.ok, true, manual.reason);
	assert.equal(manual.state.completion.summaryState, "requested");
	assert.equal(manual.state.completion.attempts, 0, "budget reset");
	assert.equal(manual.state.completion.summaryFailed, false);
	assert.equal(manual.state.completion.completionId, request.completionId, "identity preserved");
	assert.equal(manual.attemptId, "a3");
	const accepted3 = hostAccepted(manual.state, { attemptId: "a3", runId: "run-3" });
	assert.equal(accepted3.ok, true);
});

test("case 2: host rejection counts an attempt and exhausts to failed without any ack", () => {
	const state = readyState();
	const request = requestSummary(state, { attemptId: "a1" });
	assert.equal(request.ok, true);
	const rejected = hostRejected(request.state);
	assert.equal(rejected.ok, true);
	assert.equal(rejected.state.completion.summaryState, "requested");
	assert.equal(rejected.state.completion.attempts, 1);
	// Host rejection is a pre-acceptance dispatch refusal, so the second
	// attempt is rejected from the same `requested` state — no acceptance.
	const rejected2 = hostRejected(rejected.state);
	assert.equal(rejected2.ok, true);
	assert.equal(rejected2.state.completion.summaryState, "failed");
	assert.equal(rejected2.state.completion.summaryFailed, true);
	const blockedByState = requestSummary(rejected2.state);
	assert.equal(blockedByState.ok, false);
});

test("case 2: recovery from a dispatched-but-unbound request needs the attempt id to attribute failure", () => {
	const state = readyState();
	const request = requestSummary(state, { attemptId: "a1", runId: "run-1" });
	assert.equal(request.ok, true);
	const unattributed = recoverSummaryAttempt(request.state, { hostStatus: "failed" });
	assert.equal(unattributed.action, "wait");
	assert.match(unattributed.reason, /attribute/);
	const attributed = recoverSummaryAttempt(request.state, { attemptId: "a1", hostStatus: "not_found" });
	assert.equal(attributed.action, "resend");
	assert.equal(attributed.state.completion.attempts, 1);
	const completedWhileUnbound = recoverSummaryAttempt(request.state, { attemptId: "a1", hostStatus: "completed" });
	assert.equal(completedWhileUnbound.action, "wait");
	assert.match(completedWhileUnbound.reason, /hostAccepted first/);
	assert.equal(attemptTerminated(request.state).ok, false, "terminating without a bound attempt is refused");
});

// ---------------------------------------------------------------------------
// Acceptance case 3: ack discipline
// ---------------------------------------------------------------------------

function waitingState() {
	const { request, accepted } = toWaitingAck(readyState(), { attemptId: "a1", runId: "run-1" });
	return { request, state: accepted };
}

test("case 3: tool calls, progress, cancel, failure and non-final messages never ack", () => {
	const { request, state } = waitingState();
	const bound = { runId: "run-1", completionId: request.completionId, attemptId: "a1" };
	assert.equal(isSummaryAckFor(state, finalText(bound)), true);
	const refusals = {
		toolCall: finalText({ ...bound, toolCalls: [{ id: "call-1", name: "bash" }] }),
		toolCallCount: finalText({ ...bound, toolCalls: 2 }),
		progressFlag: finalText({ ...bound, isProgress: true }),
		progressKind: finalText({ ...bound, kind: "progress" }),
		intermediateEnd: finalText({ ...bound, kind: "agent_end" }),
		notFinal: finalText({ ...bound, isFinal: false }),
		cancelledKind: finalText({ ...bound, kind: "cancelled" }),
		cancelledStop: finalText({ ...bound, stopReason: "cancelled" }),
		toolUseStop: finalText({ ...bound, stopReason: "toolUse" }),
		errorStop: finalText({ ...bound, stopReason: "error" }),
		truncated: finalText({ ...bound, stopReason: "length" }),
		emptyText: finalText({ ...bound, text: "   " }),
		ownerRole: finalText({ ...bound, role: "owner" }),
		noMessageId: finalText({ ...bound, messageId: "" }),
		noFinality: finalText({ ...bound, isFinal: undefined, stopReason: undefined }),
		noStopReason: finalText({ ...bound, stopReason: undefined }),
		noRunId: finalText({ ...bound, runId: undefined }),
	};
	for (const [label, candidate] of Object.entries(refusals)) {
		assert.equal(isSummaryAckFor(state, candidate), false, `${label} must not ack`);
		const applied = applySummaryAck(state, candidate);
		assert.equal(applied.ok, false, `applySummaryAck(${label}) must refuse`);
		assert.equal(snapshot(applied.state), snapshot(state), `applySummaryAck(${label}) must not change state`);
	}
});

test("case 3: an ack bound to another attempt, run or completion is rejected", () => {
	const { request, state } = waitingState();
	assert.equal(isSummaryAckFor(state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a2" })), false);
	assert.equal(isSummaryAckFor(state, finalText({ runId: "run-9", completionId: request.completionId, attemptId: "a1" })), false);
	assert.equal(isSummaryAckFor(state, finalText({ runId: undefined, completionId: request.completionId, attemptId: "a1" })), false, "a bound run must be echoed");
	assert.equal(isSummaryAckFor(state, finalText({ runId: "run-1", completionId: "completion-999", attemptId: "a1" })), false);
	assert.equal(isSummaryAckFor(state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: undefined })), false);
	const wrongAttempt = applySummaryAck(state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a2" }));
	assert.equal(wrongAttempt.ok, false);
	assert.equal(snapshot(wrongAttempt.state), snapshot(state));
	const wrongRun = applySummaryAck(state, finalText({ runId: "run-9", completionId: request.completionId, attemptId: "a1" }));
	assert.equal(wrongRun.ok, false);
	assert.equal(snapshot(wrongRun.state), snapshot(state));
});

test("case 3: a different question's final text for another attempt never acks", () => {
	const { state } = waitingState();
	const otherQuestion = finalText({ runId: "other-run", completionId: "completion-xyz", attemptId: "a-other", text: "关于另一个问题的回答" });
	assert.equal(isSummaryAckFor(state, otherQuestion), false);
	assert.equal(applySummaryAck(state, otherQuestion).ok, false);
});

test("case 3: completionVersion invalidation clears the ack and returns to none", () => {
	const state = nativeReadyState();
	const request = requestSummary(state, { attemptId: "a1", runId: "run-1", now: "2026-12-30T10:00:00Z" });
	assert.equal(request.ok, true);
	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	assert.equal(accepted.ok, true);
	const ack = applySummaryAck(accepted.state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true);
	assert.equal(ack.state.completion.summaryState, "acked");
	assert.equal(ack.state.completion.acknowledged, true);

	const invalidated = invalidateCompletion(ack.state);
	assert.equal(invalidated.ok, true);
	assert.equal(invalidated.state.completion.summaryState, "none");
	assert.equal(invalidated.state.completion.acknowledged, false, "the ack is cleared");
	assert.equal(invalidated.state.completion.attempts, 0);
	assert.equal(invalidated.state.completion.summaryFailed, false);
	assert.equal(invalidated.state.completion.completionId, undefined);
	assert.equal(invalidated.state.versions.completionVersion, ack.state.versions.completionVersion + 1);
	assert.equal(invalidated.state.completion.completionVersion, invalidated.state.versions.completionVersion);

	const oldAck = applySummaryAck(invalidated.state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1" }));
	assert.equal(oldAck.ok, false, "an ack for the invalidated completion can never land");
	const fresh = requestSummary(invalidated.state, { attemptId: "a2", runId: "run-2" });
	assert.equal(fresh.ok, true);
	assert.equal(fresh.completionId, `completion-${fresh.completionVersion}`, "the fresh cycle mints its own completionVersion identity");
	const explicit = invalidateCompletion(fresh.state, { completionVersion: 41 });
	assert.equal(explicit.state.versions.completionVersion, 41);
	const noOp = invalidateCompletion(invalidated.state);
	assert.equal(noOp.ok, false, "invalidating an already-none completion without an explicit version is a no-op");
});

test("case 3: a counter-evidence reopen path invalidates the ack through the same gate", () => {
	const state = nativeReadyState();
	const request = requestSummary(state, { attemptId: "a1", runId: "run-1" });
	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	const ack = applySummaryAck(accepted.state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true);
	assert.equal(buildNativeGoalCompletion(ack.state)?.completionId, request.completionId);
	const invalidated = invalidateCompletion(ack.state);
	assert.equal(buildNativeGoalCompletion(invalidated.state), null, "native completion cannot fire after the conclusion is invalidated");
});

// ---------------------------------------------------------------------------
// Native Goal completeGoal (A.1 native Goal 关闭)
// ---------------------------------------------------------------------------

test("native goal: completeGoal payload is produced once after ack, idempotent, deduped by completionId", () => {
	const state = nativeReadyState();
	assert.equal(shouldCompleteNativeGoal(state), false, "pre-ack states never fire native completion");
	const request = requestSummary(state, { attemptId: "a1", runId: "run-1" });
	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	assert.equal(buildNativeGoalCompletion(accepted.state), null, "waiting_ack cannot complete the native goal");
	const ack = applySummaryAck(accepted.state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true);
	const payload = buildNativeGoalCompletion(ack.state);
	assert.ok(payload, "acked completion fires native completion");
	assert.equal(payload.goalId, "goal-native-1");
	assert.equal(payload.completionId, request.completionId);
	assert.equal(payload.completionVersion, ack.state.completion.completionVersion);
	assert.equal(payload.attemptId, "a1");
	assert.equal(payload.summaryMessageId, "m-final-1");
	assert.equal(payload.acknowledged, true);
	assert.equal(payload.source, "smart-todo:completion-acked");
	assert.equal(payload.idempotencyKey, `completeGoal:${request.completionId}:a1`);
	const again = buildNativeGoalCompletion(ack.state);
	assert.deepEqual(again, payload, "same inputs give a deep-equal payload (idempotent)");
	assert.equal(shouldCompleteNativeGoal(ack.state), true);
	const afterCall = buildNativeGoalCompletion(ack.state, { alreadyCompleted: [payload.completionId] });
	assert.equal(afterCall, null, "a completed completionId is never completed twice");
	assert.equal(shouldCompleteNativeGoal(ack.state, { alreadyCompleted: [payload.completionId] }), false);
});

test("native goal: plugin-only mode maintains smart-todo completion and never calls completeGoal", () => {
	const state = readyState();
	const request = requestSummary(state, { attemptId: "a1", runId: "run-1" });
	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	const ack = applySummaryAck(accepted.state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true);
	assert.equal(buildNativeGoalCompletion(ack.state), null);
	assert.equal(buildNativeGoalCompletion({ ...ack.state, goal: { ...ack.state.goal, source: "native", nativeGoalId: undefined }, goalId: undefined }), null, "native source without any goal id cannot complete");
	assert.equal(buildNativeGoalCompletion({ ...ack.state, goal: { ...ack.state.goal, source: "native", nativeGoalId: "goal-native-9" } })?.goalId, "goal-native-9", "nativeGoalId wins over the stale plugin goalId");
});

// ---------------------------------------------------------------------------
// Blockers
// ---------------------------------------------------------------------------

test("blockers: every gate reports a reason; empty only when requestSummary would succeed", () => {
	let state = agent(undefined, { op: "init", goal: "Busy goal", items: [{ title: "Task" }] });
	state = agent(state, { op: "req_add", text: "Open requirement", quote: "must open", source: "goal" });
	state = agent(state, { op: "add", title: "Undecided idea" });
	const kinds = (s) => completionBlockers(s).map((b) => b.kind);
	for (const expected of ["open_node", "open_requirement", "verification_not_satisfied"]) {
		assert.equal(kinds(state).includes(expected), true, `expected blocker ${expected} before any work is done`);
	}
	assert.equal(isWorkClear(state), false);
	assert.deepEqual(completionBlockers(readyState()), [], "the verified ready state has no blockers at all");

	const met = agent(state, { op: "req_met", id: "R1", evidence: "maybe" });
	assert.equal(kinds(met).includes("unverified_requirement"), true, "met claim without a record blocks");
	const paused = user(met, { op: "control", mode: "paused_by_owner", reason: "owner stop", inputId: "in-1" });
	assert.equal(kinds(paused).includes("control"), true);
	const scope = user(met, { op: "control", mode: "scope_uncertain", reason: "fix or just file?", inputId: "in-2" });
	assert.equal(kinds(scope).includes("control"), true);
	const refused = requestSummary(paused);
	assert.equal(refused.ok, false);
	assert.ok(refused.blockers.some((b) => b.kind === "control"));
});

test("blockers: summary-state, attempts and readiness blocks carry reasons", () => {
	const state = readyState();
	const request = requestSummary(state, { attemptId: "a1" });
	assert.equal(request.ok, true);
	assert.match(completionBlockers(request.state)[0].reason, /awaiting host acceptance/);
	const accepted = hostAccepted(request.state, { attemptId: "a1", runId: "run-1" });
	assert.match(completionBlockers(accepted.state)[0].reason, /waiting for the ack/);
	// waiting_ack cannot be host-rejected; the attempt terminates instead.
	assert.equal(hostRejected(accepted.state).ok, false);
	const terminated1 = attemptTerminated(accepted.state);
	assert.equal(terminated1.ok, true);
	const accepted2 = hostAccepted(terminated1.state, { attemptId: "a2", runId: "run-2" });
	assert.equal(accepted2.ok, true);
	const terminated2 = attemptTerminated(accepted2.state);
	assert.equal(terminated2.ok, true);
	assert.equal(terminated2.state.completion.summaryState, "failed");
	assert.match(completionBlockers(terminated2.state)[0].reason, /manual resend only/);
	const acked = applySummaryAck(accepted.state, finalText({ runId: "run-1", completionId: request.completionId, attemptId: "a1" }));
	assert.match(completionBlockers(acked.state)[0].reason, /already acknowledged/);
	const readiness = completionReadiness(acked.state);
	assert.equal(readiness.ready, true, "work and verification stay satisfied after ack");
	assert.notEqual(readiness.blockers.length, 0, "but the summary gate reports the acked state");
});

test("blockers: synthetic gate views report obligations, decisions, onboarding and disabled", () => {
	const satisfiedRecord = { requirementId: "R0", requirementVersion: 1, kind: "deliverable", status: "verified", evidenceRefs: [{ id: "e0", kind: "artifact", locator: "e0" }], counterEvidenceRefs: [], verifiedBy: "evidence", verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: 1, validForEvidenceVersion: 1 };
	const base = {
		version: 3,
		versions: { inputSeq: 0, inputWatermark: 0, businessVersion: 0, goalVersion: 1, requirementVersion: 1, evidenceVersion: 1, threadVersion: 0, controlVersion: 0, completionVersion: 0, projectionVersion: 0, goalDraftVersion: 0 },
		vision: undefined, verifications: [satisfiedRecord], authorizations: [], inputs: [], reports: [], goalId: "goal-x", sessionId: "s", branchId: "b",
		mainline: { text: "g", seq: 1 }, btw: [], audit: [], goal: { source: "plugin", text: "g" }, goalHistory: [], focus: null,
		requirements: [{ id: "R0", text: "Runs", quote: "runs", source: { kind: "goal", seq: 1 }, origin: "owner", status: "met" }], nodes: [], decisions: [], verdicts: [], seq: 1, revision: 1, pendingContext: false, spend: { calls: 0, inputTokens: 0, outputTokens: 0 },
		completion: { summaryState: "none", completionVersion: 0, attempts: 0, acknowledged: false, summaryFailed: false },
		control: { mode: "active", setBy: "system", inputId: "", seq: 0, reason: "r", allowedActions: [], forbiddenActions: [] },
		onboarding: null, cycle: null, obligations: [], disabled: false,
	};
	const view = (over) => ({ ...base, ...over });
	const clean = completionBlockers(view({}));
	assert.deepEqual(clean, []);
	const noisy = completionBlockers(view({
		obligations: [{ id: "o1", kind: "acceptance", subjectId: "r1", judgementId: "j1", dependencies: { kind: "committed", sessionId: "s", branchId: "b", goalId: "goal-x", goalVersion: 1, controlVersion: 0, inputWatermark: 0 }, status: "running", attempts: 1 }],
		decisions: [{ id: "d1", intentKey: "k", question: "Which database?", why: "w", options: ["a", "b"], whoMustAct: "owner", resolutionType: "owner_action", status: "waiting_owner", thread: [], seq: 1 }],
		requirements: [{ id: "R1", text: "Runs", quote: "runs", source: { kind: "goal", seq: 1 }, origin: "owner", status: "open" }],
		disabled: true,
	}));
	const kinds = noisy.map((b) => b.kind);
	for (const expected of ["pending_obligation", "owner_decision", "open_requirement", "disabled", "verification_not_satisfied"]) {
		assert.equal(kinds.includes(expected), true, `expected blocker ${expected}`);
	}
	const onboarding = completionBlockers(view({ onboarding: { draftId: "draft-1", draftVersion: 1, goalText: "g", status: "draft_proposed", grounding: { facts: [], assumptions: [], unresolved: [] }, vision: { original: "g", successCriteria: [], constraints: [], nonGoals: [] }, plan: { phases: [], requirements: [], risks: [] }, ownerQuestions: [], createdAt: "t", updatedAt: "t" } }));
	assert.equal(onboarding.some((b) => b.kind === "onboarding_active"), true);
});

test("blockers: a draft_confirmed onboarding record is the committed goal, not active onboarding", () => {
	const ready = readyState();
	const confirmed = { ...ready, onboarding: { draftId: "gd-1", draftVersion: 3, goalText: "Plugin goal", status: "draft_confirmed", grounding: { facts: [], assumptions: [], unresolved: [] }, vision: { original: "Plugin goal", successCriteria: [], constraints: [], nonGoals: [] }, plan: { phases: [], requirements: [], risks: [] }, ownerQuestions: [], createdAt: "t", updatedAt: "t" } };
	assert.deepEqual(completionBlockers(confirmed), []);
	assert.equal(requestSummary(confirmed).ok, true);
});

test("unhandled_report: a stored report on an open node blocks, and closing the node with evidence clears it", () => {
	let state = agent(undefined, { op: "init", goal: "Reported", items: [{ title: "x" }] });
	state = agent(state, { op: "start", id: "t1" });
	state = agent(state, { op: "report", id: "t1", result: "done", evidence: "log", method: "ran it" });
	const blocker = completionBlockers(state).find((b) => b.kind === "unhandled_report");
	assert.ok(blocker, "dedicated blocker, not only open_node");
	assert.equal(blocker.id, "t1");
	assert.match(blocker.reason, /unhandled report for node t1/);
	assert.deepEqual(unhandledReports(state).map((r) => r.nodeId), ["t1"]);
	assert.equal(isWorkClear(state), false);
	assert.equal(requestSummary(state).ok, false, "an unhandled report refuses the summary");
	state = agent(state, { op: "done", id: "t1", evidence: "log" });
	assert.deepEqual(unhandledReports(state), []);
	assert.equal(completionBlockers(state).some((b) => b.kind === "unhandled_report"), false);
});

test("unhandled_report: a report filed after the node closed, an incomplete report, and a reports-store record on an open node all block", () => {
	// Report after close: the closing evidence predates the report.
	let late = agent(undefined, { op: "init", goal: "Late", items: [{ title: "x" }] });
	late = agent(late, { op: "done", id: "t1", evidence: "earlier" });
	late = agent(late, { op: "report", id: "t1", result: "new finding", evidence: "new.log", method: "reran" });
	assert.ok(completionBlockers(late).some((b) => b.kind === "unhandled_report" && b.id === "t1"), "late report is unhandled");
	assert.equal(isWorkClear(late), false);
	// Incomplete (head-only) report: never accepted in full.
	let partial = agent(undefined, { op: "init", goal: "Partial", items: [{ title: "x" }] });
	partial = agent(partial, { op: "start", id: "t1" });
	partial = applyReport(partial, "t1", { result: "head only", evidence: "log", method: "ran", incomplete: true }, LIMITS).state;
	assert.ok(completionBlockers(partial).some((b) => b.kind === "unhandled_report" && /incomplete/.test(b.reason)));
	// state.reports record whose node is still open.
	let open = agent(undefined, { op: "init", goal: "Open record", items: [{ title: "x" }] });
	open = { ...open, reports: [{ reportId: "rep-2", nodeId: "t1", fullAvailable: true, previewOnly: false, version: 1, createdAt: "2026-12-30T00:00:00Z" }] };
	const byRecord = completionBlockers(open).find((b) => b.kind === "unhandled_report");
	assert.ok(byRecord, "reports-store record on an open node blocks");
	assert.equal(byRecord.id, "t1");
	assert.match(byRecord.reason, /rep-2/);
	// A ready state has no reports at all and stays clear.
	assert.deepEqual(unhandledReports(readyState()), []);
	assert.equal(isWorkClear(readyState()), true);
});
