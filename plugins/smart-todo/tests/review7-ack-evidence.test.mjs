// BLOCKER 8 regression: a summary ACK must be revalidated against the
// CURRENT evidence / completion conditions, not accepted on message
// identity alone. While the summary run was in flight, `evidenceVersion`
// can move or a bare report can invalidate the verification the summary
// was built on; the old summary must then be invalidated (summaryState
// back to `none`, fresh completionVersion) and the completion conditions
// re-checked — never acked, never natively completed.
import assert from "node:assert/strict";
import test from "node:test";
import {
	applySummaryAck,
	buildNativeGoalCompletion,
	completionReadiness,
	hostAccepted,
	recoverSummaryAttempt,
	requestSummary,
	shouldCompleteNativeGoal,
} from "../src/completion.ts";
import { applyVerdict, mutate, mutateInternal, syncGoal } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "judge") : mutate(state, params, LIMITS, "agent");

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

/** Drive a ready state through request -> hostAccepted -> waiting_ack. */
function toWaitingAck(state, { attemptId = "a1", runId = "run-1" } = {}) {
	const request = requestSummary(state, { attemptId, runId, now: "2026-12-30T10:00:00Z" });
	assert.equal(request.ok, true, `requestSummary refused: ${request.ok ? "" : request.reason}`);
	const accepted = hostAccepted(request.state, { attemptId, runId });
	assert.equal(accepted.ok, true, `hostAccepted refused: ${accepted.ok ? "" : accepted.reason}`);
	return { request, accepted: accepted.state };
}

const finalText = (over = {}) => ({
	messageId: "m-final-1", role: "assistant", text: "All verified; no open risks. Goal complete.",
	toolCalls: [], isFinal: true, stopReason: "stop", ...over,
});

const boundAck = (state, completionId) => finalText({ runId: "run-1", completionId, attemptId: "a1" });

// ---------------------------------------------------------------------------
// The revalidation must not over-reject: an unchanged ledger still acks.
// ---------------------------------------------------------------------------

test("BLOCKER 8: an ack with unchanged conditions still acks (revalidation does not over-reject)", () => {
	const { accepted } = toWaitingAck(readyState());
	const ack = applySummaryAck(accepted, boundAck(accepted, accepted.completion.completionId));
	assert.equal(ack.ok, true, ack.reason);
	assert.equal(ack.staleAckInvalidated, undefined, "a fresh ack carries no staleness flag");
	assert.equal(ack.state.completion.summaryState, "acked");
	assert.equal(ack.state.completion.acknowledged, true);
});

test("BLOCKER 8: a fresh ack on a native goal still produces the completeGoal payload", () => {
	const { request, accepted } = toWaitingAck(nativeReadyState());
	const ack = applySummaryAck(accepted, boundAck(accepted, request.completionId));
	assert.equal(ack.ok, true);
	assert.equal(ack.state.completion.summaryState, "acked");
	const payload = buildNativeGoalCompletion(ack.state);
	assert.ok(payload, "acked completion with a satisfied ledger fires native completion");
	assert.equal(payload.completionId, request.completionId);
});

// ---------------------------------------------------------------------------
// evidenceVersion moving while the summary is in flight.
// ---------------------------------------------------------------------------

test("BLOCKER 8: evidenceVersion moving while waiting invalidates the stale ack instead of accepting it", () => {
	const { accepted } = toWaitingAck(readyState());
	// The summary was built on evidenceVersion N; the ledger moves to N+1
	// while the run is in flight. The verification record bound to N stops
	// counting, so the ack arriving now is stale.
	const drifted = { ...accepted, versions: { ...accepted.versions, evidenceVersion: accepted.versions.evidenceVersion + 1 } };
	const ack = applySummaryAck(drifted, boundAck(drifted, accepted.completion.completionId));
	assert.equal(ack.ok, true, "the ack path reaches a terminal decision");
	assert.equal(ack.staleAckInvalidated, true, "the result is flagged as a stale invalidation");
	assert.match(ack.reason, /stale ack/);
	assert.equal(ack.state.completion.summaryState, "none", "the old summary is invalidated, never acked");
	assert.equal(ack.state.completion.acknowledged, false);
	assert.equal(ack.state.completion.summaryMessageId, undefined);
	assert.equal(ack.state.completion.attemptId, undefined);
	assert.equal(ack.state.completion.completionId, undefined);
	assert.equal(ack.state.versions.completionVersion, accepted.versions.completionVersion + 1, "a fresh completionVersion is minted");
	// Native completion must not fire for the stale summary.
	assert.equal(buildNativeGoalCompletion(ack.state), null);
	assert.equal(shouldCompleteNativeGoal(ack.state), false);
});

test("BLOCKER 8: a stale ack never produces a native completeGoal payload (native goal)", () => {
	const { request, accepted } = toWaitingAck(nativeReadyState());
	const drifted = { ...accepted, versions: { ...accepted.versions, evidenceVersion: accepted.versions.evidenceVersion + 1 } };
	const ack = applySummaryAck(drifted, boundAck(drifted, request.completionId));
	assert.equal(ack.staleAckInvalidated, true);
	assert.equal(ack.state.completion.summaryState, "none");
	assert.equal(buildNativeGoalCompletion(ack.state), null, "no native completion for the stale summary");
	assert.equal(shouldCompleteNativeGoal(ack.state), false);
});

test("BLOCKER 8: safety net — an acked ledger whose evidence moved afterwards gets no native completion", () => {
	const { request, accepted } = toWaitingAck(nativeReadyState());
	const ack = applySummaryAck(accepted, boundAck(accepted, request.completionId));
	assert.equal(ack.state.completion.summaryState, "acked");
	assert.ok(buildNativeGoalCompletion(ack.state), "a fresh ack fires native completion");
	// Evidence moves AFTER a legitimate ack without an invalidation landing
	// (e.g. a missed counter-evidence path): the native-completion gate
	// re-checks the ledger instead of completing on a stale basis.
	const drifted = { ...ack.state, versions: { ...ack.state.versions, evidenceVersion: ack.state.versions.evidenceVersion + 1 } };
	assert.equal(buildNativeGoalCompletion(drifted), null, "no native completion once the ledger no longer holds");
	assert.equal(shouldCompleteNativeGoal(drifted), false);
});

// ---------------------------------------------------------------------------
// A bare report filed while waiting (real mechanism: storeReport bumps
// evidenceVersion AND flags an unhandled report on the closed node).
// ---------------------------------------------------------------------------

test("BLOCKER 8: a bare report filed while waiting makes the ack stale (evidence bumped, work no longer clear)", () => {
	const { accepted } = toWaitingAck(readyState());
	const reported = agent(accepted, { op: "report", id: "t1", result: "done", evidence: "log", method: "ran it" });
	assert.equal(reported.versions.evidenceVersion, accepted.versions.evidenceVersion + 1, "the report moved the evidence basis");
	assert.equal(completionReadiness(reported).ready, false, "the unhandled report blocks completion");
	const ack = applySummaryAck(reported, boundAck(reported, accepted.completion.completionId));
	assert.equal(ack.staleAckInvalidated, true);
	assert.match(ack.reason, /stale ack/);
	assert.equal(ack.state.completion.summaryState, "none", "the old summary built on the old evidence is invalidated");
	assert.equal(ack.state.completion.acknowledged, false);
	assert.equal(buildNativeGoalCompletion(ack.state), null);
});

// ---------------------------------------------------------------------------
// Recovery path and the re-check after invalidation.
// ---------------------------------------------------------------------------

test("BLOCKER 8: recovery with a stale final message invalidates instead of acking", () => {
	const { request, accepted } = toWaitingAck(nativeReadyState());
	const drifted = { ...accepted, versions: { ...accepted.versions, evidenceVersion: accepted.versions.evidenceVersion + 1 } };
	const recovered = recoverSummaryAttempt(drifted, {
		attemptId: "a1", runId: "run-1", hostStatus: "completed",
		finalMessage: { messageId: "m-final-1", role: "assistant", text: "All verified.", toolCalls: [], isFinal: true, stopReason: "stop", completionId: request.completionId, attemptId: "a1", runId: "run-1" },
	});
	assert.equal(recovered.action, "ack", "the recovery still drives its persist+finalize path");
	assert.equal(recovered.state.completion.summaryState, "none", "stale ack invalidated during recovery");
	assert.equal(recovered.state.completion.acknowledged, false);
	assert.match(recovered.reason, /stale ack during recovery/);
	assert.equal(buildNativeGoalCompletion(recovered.state), null);
});

test("BLOCKER 8: recovery with a fresh final message still acks exactly once", () => {
	const { request, accepted } = toWaitingAck(nativeReadyState());
	const recovered = recoverSummaryAttempt(accepted, {
		attemptId: "a1", runId: "run-1", hostStatus: "completed",
		finalMessage: { messageId: "m-final-1", role: "assistant", text: "All verified.", toolCalls: [], isFinal: true, stopReason: "stop", completionId: request.completionId, attemptId: "a1", runId: "run-1" },
	});
	assert.equal(recovered.action, "ack");
	assert.equal(recovered.state.completion.summaryState, "acked");
	assert.ok(buildNativeGoalCompletion(recovered.state), "the recovered fresh completion fires native completion");
});

test("BLOCKER 8: after a stale invalidation the conditions are re-checked and a fresh summary can be requested", () => {
	const { accepted } = toWaitingAck(readyState());
	const drifted = { ...accepted, versions: { ...accepted.versions, evidenceVersion: accepted.versions.evidenceVersion + 1 } };
	const ack = applySummaryAck(drifted, boundAck(drifted, accepted.completion.completionId));
	assert.equal(ack.state.completion.summaryState, "none");
	// Conditions restored: the verification record is re-bound to the new
	// evidence version, so the re-check passes and a new cycle may run.
	const reverified = {
		...ack.state,
		verifications: ack.state.verifications.map((v) => ({ ...v, validForEvidenceVersion: ack.state.versions.evidenceVersion })),
	};
	assert.equal(completionReadiness(reverified).ready, true, "conditions restored: the re-check passes");
	const fresh = requestSummary(reverified, { attemptId: "a2", runId: "run-2", now: "2026-12-30T11:00:00Z" });
	assert.equal(fresh.ok, true, `a fresh summary cycle can be requested after revalidation: ${fresh.ok ? "" : fresh.reason}`);
	assert.notEqual(fresh.completionId, accepted.completion.completionId, "the invalidated completion is never reused");
	assert.equal(fresh.state.completion.summaryState, "requested");
});
