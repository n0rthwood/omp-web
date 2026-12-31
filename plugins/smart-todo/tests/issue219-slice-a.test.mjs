// Issue #219 Slice A regressions:
// A1 — drop/dropBranch must terminalize live (pending/running) obligations
//      whose subject sits in the dropped subtree, instead of leaving them
//      dispatchable on a dead subject (#219-1).
// A2 — persisted acceptance marker (acceptanceRuns) + internal-only
//      acceptance_start/acceptance_end ops + the reconcile auto-close guard
//      (#219-2).
// A3 — phase-aware ack staleness re-check and the liveGuards injection param
//      (#219-3).
import assert from "node:assert/strict";
import test from "node:test";
import {
	applySummaryAck,
	buildNativeGoalCompletion,
	hostAccepted,
	requestSummary,
	recoverSummaryAttempt,
} from "../src/completion.ts";
import { applyVerdict, isState, mutate, mutateInternal, normalizeState, syncGoal } from "../src/state.ts";
import { INTERNAL_OPS } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const agent = (state, params, limits = LIMITS) => INTERNAL_OPS.includes(params.op) ? mutateInternal(state, params, limits, "judge") : mutate(state, params, limits, "agent");
const system = (state, params, limits = LIMITS) => mutateInternal(state, params, limits, "system");
const checked = (state) => { assert.equal(isState(state), true, "state must satisfy isState"); return state; };
const node = (state, id) => state.nodes.find((n) => n.id === id);
const obligation = (state, id) => state.obligations.find((o) => o.id === id);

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

/** Plugin state: R1 met+verified, t1/t1.1/t1.2 (t1 subgoal) all done. */
function readyTree() {
	let state = agent(undefined, { op: "init", goal: "Plugin goal", items: [
		{ ref: "bench", title: "Bench", kind: "subgoal", purpose: "Know the gap" },
		{ title: "Run A", parentId: "bench" },
		{ title: "Run B", parentId: "bench" },
	] });
	state = agent(state, { op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	state = agent(state, { op: "done", id: "t1.1", evidence: "ran A" });
	state = agent(state, { op: "done", id: "t1.2", evidence: "ran B" });
	state = agent(state, { op: "done", id: "t1", evidence: "bench done" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "fast", nodes: ["t1"] });
	return agent(state, { op: "verification", ...verifiedParams(state, "R1") });
}

/** Committed dependencies for a manually-enqueued obligation. */
function deps(state) {
	return {
		kind: "committed", sessionId: "s1", branchId: "b1", goalId: state.goalId,
		goalVersion: state.versions.goalVersion, requirementVersion: state.versions.requirementVersion,
		evidenceVersion: state.versions.evidenceVersion,
		threadVersion: state.versions.threadVersion, controlVersion: state.versions.controlVersion,
		inputWatermark: state.versions.inputWatermark,
	};
}

const ENQUEUE_ACCEPTANCE = (state, subjectId, judgementId) => system(state, {
	op: "obligation", action: "enqueue", kind: "acceptance", subjectId, judgementId, dependencies: deps(state),
}, LIMITS);

// ---------------------------------------------------------------------------
// A1 (#219-1): drop terminalizes live obligations in the dropped subtree
// ---------------------------------------------------------------------------

test("A1: dropping a subtree terminalizes pending AND running obligations on dropped subjects", () => {
	let state = readyTree();
	// r4: completing both children auto-closed t1. Reopen the branch so it
	// is open and droppable with live obligations attached.
	state = checked(agent(state, { op: "reopen", id: "t1" }));
	state = checked(agent(state, { op: "reopen", id: "t1.1" }));
	state = checked(agent(state, { op: "reopen", id: "t1.2" }));
	state = checked(agent(state, { op: "start", id: "t1.1" }));
	state = checked(ENQUEUE_ACCEPTANCE(state, "t1.1", "j-pending"));
	state = checked(ENQUEUE_ACCEPTANCE(state, "t1.2", "j-running"));
	state = checked(agent(state, { op: "obligation", action: "start", id: "ob2" }));
	assert.equal(obligation(state, "ob1").status, "pending");
	assert.equal(obligation(state, "ob2").status, "running");

	const dropped = checked(agent(state, { op: "drop", id: "t1", rationale: "superseded" }));
	assert.equal(node(dropped, "t1").status, "dropped");
	const limit = 1 + (dropped.cycle?.maxJudgeRetries ?? 2);
	// Acceptance obligations map to `failed` (the terminalRecord kind
	// mapping: only triage/thread/owner_need map to `stale`).
	assert.equal(obligation(dropped, "ob1").status, "failed", "pending obligation is terminalized, never done");
	assert.equal(obligation(dropped, "ob1").terminalReason, "subject_dropped");
	assert.equal(obligation(dropped, "ob1").attempts, limit, "attempts raised to the retry limit so refill keeps it terminal");
	assert.equal(obligation(dropped, "ob2").status, "failed", "running obligation is terminalized too");
	assert.equal(obligation(dropped, "ob2").terminalReason, "subject_dropped");
	assert.equal(obligation(dropped, "ob2").attempts, limit);
	assert.ok(dropped.obligations.every((o) => o.status !== "pending" && o.status !== "running"), "no live obligation survives the drop");
});

test("A1: drop terminalizes obligations on descendants outside the dropped parent's direct children", () => {
	let state = readyTree();
	state = checked(agent(state, { op: "reopen", id: "t1" }));
	state = checked(agent(state, { op: "reopen", id: "t1.1" }));
	state = checked(agent(state, { op: "reopen", id: "t1.2" }));
	// A nested task under t1.1 so the drop subtree has depth.
	state = checked(agent(state, { op: "add", parentId: "t1.1", title: "Deep follow-up", purpose: "check the tail" }));
	assert.equal(node(state, "t1.1.1") ? "t1.1.1" : undefined, "t1.1.1", "the nested task is t1.1.1");
	state = checked(ENQUEUE_ACCEPTANCE(state, "t1.1.1", "j-deep"));
	const dropped = checked(agent(state, { op: "drop", id: "t1", rationale: "whole branch dead" }));
	assert.equal(node(dropped, "t1.1.1").status, "dropped");
	assert.equal(obligation(dropped, "ob1").status, "failed", "a descendant obligation is terminalized with the branch");
	assert.equal(obligation(dropped, "ob1").terminalReason, "subject_dropped");
});

test("A1: terminal obligations on dropped subjects are left untouched", () => {
	let state = readyTree();
	state = checked(agent(state, { op: "reopen", id: "t1" }));
	state = checked(agent(state, { op: "reopen", id: "t1.1" }));
	state = checked(agent(state, { op: "reopen", id: "t1.2" }));
	state = checked(ENQUEUE_ACCEPTANCE(state, "t1.1", "j-done"));
	state = checked(agent(state, { op: "obligation", action: "start", id: "ob1" }));
	state = checked(agent(state, { op: "obligation", action: "finish", id: "ob1" }));
	assert.equal(obligation(state, "ob1").status, "done");
	const dropped = checked(agent(state, { op: "drop", id: "t1", rationale: "superseded" }));
	assert.equal(obligation(dropped, "ob1").status, "done", "an already-done obligation is not rewritten");
	assert.equal(obligation(dropped, "ob1").terminalReason, undefined);
});

test("A1: obligations whose subject is OUTSIDE the dropped subtree stay live", () => {
	// t1 subgoal with one task; the outside task is a sibling under t0.
	let state = agent(undefined, { op: "init", goal: "Plugin goal", items: [
		{ ref: "bench", title: "Bench", kind: "subgoal", purpose: "Know the gap" },
		{ title: "Run A", parentId: "bench" },
		{ title: "Unrelated task" },
	] });
	state = checked(agent(state, { op: "start", id: "t1.1" }));
	state = checked(ENQUEUE_ACCEPTANCE(state, "t2", "j-outside"));
	assert.equal(obligation(state, "ob1").status, "pending");
	const dropped = checked(agent(state, { op: "drop", id: "t1", rationale: "only this branch dies" }));
	assert.equal(node(dropped, "t1").status, "dropped");
	assert.equal(obligation(dropped, "ob1").status, "pending", "the outside obligation keeps running");
	assert.equal(obligation(dropped, "ob1").terminalReason, undefined);
});

// ---------------------------------------------------------------------------
// A2 (#219-2): persisted acceptance marker + internal ops + auto-close guard
// ---------------------------------------------------------------------------

test("A2: acceptance_start registers an internal op; the agent path rejects it", () => {
	assert.ok(INTERNAL_OPS.includes("acceptance"), "acceptance must be in the internal-op list");
	let state = readyTree();
	const started = checked(system(state, { op: "acceptance", action: "start", runId: "run-9", nodeId: "t1" }));
	assert.deepEqual(started.acceptanceRuns, [{ runId: "run-9", nodeId: "t1" }]);
	assert.throws(() => mutate(state, { op: "acceptance", action: "start", runId: "run-9", nodeId: "t1" }, LIMITS, "agent"), /internal state-machine op/);
	assert.throws(() => mutate(started, { op: "acceptance", action: "end", runId: "run-9" }, LIMITS, "agent"), /internal state-machine op/);
});

test("A2: acceptance_end removes only the targeted marker; unknown runId is rejected", () => {
	let state = readyTree();
	state = checked(system(state, { op: "acceptance", action: "start", runId: "run-a", nodeId: "t1" }));
	state = checked(system(state, { op: "acceptance", action: "start", runId: "run-b", nodeId: "t1.1" }));
	assert.equal(state.acceptanceRuns.length, 2);
	const ended = checked(system(state, { op: "acceptance", action: "end", runId: "run-a" }));
	assert.deepEqual(ended.acceptanceRuns, [{ runId: "run-b", nodeId: "t1.1" }]);
	assert.throws(() => system(ended, { op: "acceptance", action: "end", runId: "run-missing" }), /unknown acceptance run/);
	// Re-starting the same runId rebinds its node in place, never duplicates.
	const restarted = checked(system(ended, { op: "acceptance", action: "start", runId: "run-a", nodeId: "t1" }));
	assert.deepEqual(restarted.acceptanceRuns, [{ runId: "run-b", nodeId: "t1.1" }, { runId: "run-a", nodeId: "t1" }]);
	const rebound = checked(system(restarted, { op: "acceptance", action: "start", runId: "run-a", nodeId: "t1.2" }));
	assert.deepEqual(rebound.acceptanceRuns, [{ runId: "run-b", nodeId: "t1.1" }, { runId: "run-a", nodeId: "t1.2" }], "a re-start rebinds the run id in place");
});

test("A2: acceptance_start validates nodeId and the action name", () => {
	let state = readyTree();
	assert.throws(() => system(state, { op: "acceptance", action: "start", runId: "run-x", nodeId: "t9" }), /unknown node id/);
	state = checked(system(state, { op: "acceptance", action: "start", runId: "run-x", nodeId: "t1" }));
	assert.throws(() => system(state, { op: "acceptance", action: "bogus", runId: "run-x" }), /unknown acceptance action/);
	assert.throws(() => system(state, { op: "acceptance", action: "start" }), /runId is required/);
});

/** Open-work fixture: t1 subgoal with two tasks; t1.1 done, t1.2 open.
 *  No completion flow involved — this exercises the reconcile guard only. */
function openBranch() {
	let state = agent(undefined, { op: "init", goal: "Plugin goal", items: [
		{ ref: "bench", title: "Bench", kind: "subgoal", purpose: "Know the gap" },
		{ title: "Run A", parentId: "bench" },
		{ title: "Run B", parentId: "bench" },
	] });
	state = agent(state, { op: "done", id: "t1.1", evidence: "ran A" });
	return state;
}

test("A2: a live acceptance marker blocks the R4 auto-close; ending it lets the scan close", () => {
	let state = openBranch();
	// Register the marker while t1 is still open (t1.2 pending): the scan
	// must not close t1 even though the marker itself does not gate the
	// "all children terminal" check — once t1.2 is done, only the marker
	// keeps t1 from auto-closing.
	state = checked(system(state, { op: "acceptance", action: "start", runId: "run-1", nodeId: "t1" }));
	const settled = checked(agent(state, { op: "done", id: "t1.2", evidence: "ran B" }));
	assert.equal(node(settled, "t1").status, "pending", "the marker keeps the parent open");
	const cleared = checked(system(settled, { op: "acceptance", action: "end", runId: "run-1" }));
	assert.equal(cleared.acceptanceRuns.length, 0);
	assert.equal(node(cleared, "t1").status, "completed", "with the marker gone the reconcile scan auto-closes");
});

test("A2: a marker on a descendant blocks the ancestor auto-close too", () => {
	let state = openBranch();
	state = checked(system(state, { op: "acceptance", action: "start", runId: "run-d", nodeId: "t1.1" }));
	// t1.1 is done and t1.2 done: t1's children are all terminal, but the
	// marker targets t1.1 (inside t1's subtree) so t1 must stay open.
	const settled = checked(agent(state, { op: "done", id: "t1.2", evidence: "ran B" }));
	assert.equal(node(settled, "t1").status, "pending", "a marker inside the subtree blocks the ancestor auto-close");
	const cleared = checked(system(settled, { op: "acceptance", action: "end", runId: "run-d" }));
	assert.equal(node(cleared, "t1").status, "completed");
});

test("A2: old snapshots without acceptanceRuns stay valid and normalize to an empty list", () => {
	let state = openBranch();
	// Simulate a pre-A2 snapshot: strip the field entirely.
	const legacy = { ...state };
	delete legacy.acceptanceRuns;
	assert.equal(isState(legacy), true, "a snapshot without acceptanceRuns must stay valid");
	const normalized = normalizeState(legacy);
	assert.ok(normalized, "normalizeState accepts the legacy snapshot");
	assert.deepEqual(normalized.acceptanceRuns, [], "the missing field normalizes to an empty list");
	assert.equal(normalized.nodes.length, state.nodes.length, "normalization does not touch the tree");
	// The reducer tolerates the missing field: acceptance_start initializes it.
	const started = checked(system(legacy, { op: "acceptance", action: "start", runId: "run-1", nodeId: "t1" }));
	assert.deepEqual(started.acceptanceRuns, [{ runId: "run-1", nodeId: "t1" }]);
	// And a marker on a legacy snapshot still blocks auto-close.
	const settled = checked(agent(started, { op: "done", id: "t1.2", evidence: "ran B" }));
	assert.equal(node(settled, "t1").status, "pending", "the legacy-snapshot marker still blocks the auto-close");
});

test("A2: acceptance marker ops never require owner authority (system/judge/user trusted origins)", () => {
	let state = openBranch();
	const bySystem = checked(system(state, { op: "acceptance", action: "start", runId: "run-s", nodeId: "t1" }));
	assert.deepEqual(bySystem.acceptanceRuns, [{ runId: "run-s", nodeId: "t1" }]);
	const byJudge = checked(mutateInternal(bySystem, { op: "acceptance", action: "end", runId: "run-s" }, LIMITS, "judge"));
	assert.equal(byJudge.acceptanceRuns.length, 0, "the judge trusted origin may end a marker");
	const byUser = checked(mutateInternal(byJudge, { op: "acceptance", action: "start", runId: "run-u", nodeId: "t1" }, LIMITS, "user"));
	assert.deepEqual(byUser.acceptanceRuns, [{ runId: "run-u", nodeId: "t1" }], "the user trusted origin may drive the marker ops too");
	// These are internal state-machine ops: only the agent origin is
	// rejected — no owner-authority gate applies to the trusted origins.
	assert.throws(() => mutate(byUser, { op: "acceptance", action: "start", runId: "run-a", nodeId: "t1" }, LIMITS, "agent"), /internal state-machine op/);
});

// ---------------------------------------------------------------------------
// A3 (#219-3): phase-aware ack staleness + liveGuards injection
// ---------------------------------------------------------------------------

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

test("A3: an open node added while waiting invalidates the ack (staleAckInvalidated)", () => {
	const { accepted } = toWaitingAck(readyTree());
	const drifted = checked(agent(accepted, { op: "add", parentId: "t0", title: "New work found late", purpose: "the tail matters" }));
	const ack = applySummaryAck(drifted, finalText({ runId: "run-1", completionId: accepted.completion.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true, "the ack path reaches a terminal decision");
	assert.equal(ack.staleAckInvalidated, true, "a new open node under the goal invalidates the in-flight summary");
	assert.match(ack.reason, /stale ack/);
	assert.equal(ack.state.completion.summaryState, "none", "the old summary is invalidated, never acked");
	assert.equal(ack.state.completion.acknowledged, false);
});

test("A3: unverifiedClaims still invalidate the ack (BLOCKER 8 preserved)", () => {
	const { accepted } = toWaitingAck(readyTree());
	// Drop the verified record: R1 stays `met` with no current record.
	const drifted = { ...accepted, verifications: [] };
	const ack = applySummaryAck(drifted, finalText({ runId: "run-1", completionId: accepted.completion.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true);
	assert.equal(ack.staleAckInvalidated, true, "unverified claims still invalidate");
	assert.match(ack.reason, /stale ack/);
});

test("A3: a legitimate post-ack native completion still fires (control=completed, claims verified)", () => {
	let state = syncGoal(undefined, { id: "goal-native-a3", objective: "Ship the port", status: "active" });
	state = applyVerdict(state, "ledger", { add: [{ text: "Port runs", quote: "ship it" }], reasoning: "r" }, { source: { kind: "goal" } }, LIMITS).state;
	state = agent(state, { op: "init", items: [{ title: "Do the port" }] });
	state = agent(state, { op: "done", id: "t1", evidence: "built" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "it runs", nodes: ["t1"] });
	state = agent(state, { op: "verification", ...verifiedParams(state, "R1") });
	const { accepted } = toWaitingAck(state);
	const ack = applySummaryAck(accepted, finalText({ runId: "run-1", completionId: accepted.completion.completionId, attemptId: "a1" }));
	assert.equal(ack.ok, true, ack.reason);
	assert.equal(ack.state.completion.summaryState, "acked");
	// Mirror the runtime: the completed control is synced BEFORE native
	// finalize (index.ts syncCompletedControl). buildNativeGoalCompletion
	// must still produce the payload in that post-ack state — the runtime
	// passes { phase: "post_ack" } there (#219-3).
	const synced = {
		...ack.state,
		versions: { ...ack.state.versions, controlVersion: ack.state.versions.controlVersion + 1 },
		control: { mode: "completed", setBy: "system", inputId: ack.state.control.inputId, seq: ack.state.seq + 1, reason: "completion acked", allowedActions: [], forbiddenActions: [] },
	};
	// buildNativeGoalCompletion is inherently a post-ack call: its
	// staleness re-check defaults to phase "post_ack", so the runtime's
	// synced completed control is tolerated without any caller change.
	const payload = buildNativeGoalCompletion(synced);
	assert.ok(payload, "post-ack native completion with a synced completed control still fires");
	assert.equal(payload.completionId, ack.state.completion.completionId);
	assert.equal(payload.acknowledged, true);
	// An explicit pre_ack override still refuses the completed control:
	// the phase default is what tolerates the runtime-synced control.
	assert.equal(buildNativeGoalCompletion(synced, { ackOptions: { phase: "pre_ack" } }), null, "an explicit pre_ack phase still blocks on the completed control");
	// Real staleness still blocks even in post_ack: drift the evidence.
	const driftedEvidence = { ...synced, versions: { ...synced.versions, evidenceVersion: synced.versions.evidenceVersion + 1 } };
	assert.equal(buildNativeGoalCompletion(driftedEvidence), null, "post-ack still blocks when the verification basis moved");
});

test("A3: recovery ack on a state with drifted evidence invalidates instead of acking", () => {
	const { accepted } = toWaitingAck(readyTree());
	const drifted = { ...accepted, versions: { ...accepted.versions, evidenceVersion: accepted.versions.evidenceVersion + 1 } };
	const recovered = recoverSummaryAttempt(drifted, {
		attemptId: "a1", hostStatus: "completed",
		finalMessage: finalText({ runId: "run-1", completionId: accepted.completion.completionId, attemptId: "a1" }),
	});
	assert.equal(recovered.action, "ack", "the recovery path reaches the ack decision");
	assert.equal(recovered.state.completion.summaryState, "none", "the stale ack is invalidated, not applied");
	assert.match(recovered.reason, /stale ack/);
});

test("A3: liveGuards rejection invalidates a waiting ack; clean guards do not", () => {
	const { accepted } = toWaitingAck(readyTree());
	const blocked = applySummaryAck(accepted, finalText({ runId: "run-1", completionId: accepted.completion.completionId, attemptId: "a1" }), {
		liveGuards: () => ["judgement queue is not empty"],
	});
	assert.equal(blocked.ok, true);
	assert.equal(blocked.staleAckInvalidated, true, "a non-empty live guard list invalidates the ack");
	assert.match(blocked.reason, /judgement queue is not empty/);
	assert.equal(blocked.state.completion.summaryState, "none");

	const clean = applySummaryAck(accepted, finalText({ runId: "run-1", completionId: accepted.completion.completionId, attemptId: "a1" }), {
		liveGuards: () => [],
	});
	assert.equal(clean.ok, true, clean.reason);
	assert.equal(clean.staleAckInvalidated, undefined);
	assert.equal(clean.state.completion.summaryState, "acked");

	// Recovery carries the guards through via ackOptions too.
	const recovered = recoverSummaryAttempt(accepted, {
		attemptId: "a1", hostStatus: "completed",
		finalMessage: finalText({ runId: "run-1", completionId: accepted.completion.completionId, attemptId: "a1" }),
		ackOptions: { liveGuards: () => ["queued inputs remain unjudged"] },
	});
	assert.equal(recovered.action, "ack");
	assert.equal(recovered.state.completion.summaryState, "none");
	assert.match(recovered.reason, /queued inputs remain unjudged/);
});

test("A3: ackStalenessReason is exported and phase-aware", async () => {
	const mod = await import("../src/completion.ts");
	assert.equal(typeof mod.ackStalenessReason, "function", "ackStalenessReason must be exported for Slice B wiring");
	const { accepted } = toWaitingAck(readyTree());
	// Default (pre_ack): clean state has no staleness.
	assert.equal(mod.ackStalenessReason(accepted), undefined);
	// post_ack tolerates a completed control (synced before finalize).
	const completedControl = { ...accepted, control: { mode: "completed", setBy: "system", inputId: "", seq: accepted.seq + 1, reason: "completion acked", allowedActions: [], forbiddenActions: [] } };
	assert.notEqual(mod.ackStalenessReason(completedControl, { phase: "pre_ack" }), undefined, "pre_ack still rejects a non-active control");
	assert.equal(mod.ackStalenessReason(completedControl, { phase: "post_ack" }), undefined, "post_ack allows the completed control");
	// Both phases reject real staleness (unverified claims).
	const noRecords = { ...accepted, verifications: [] };
	assert.notEqual(mod.ackStalenessReason(noRecords), undefined);
	assert.notEqual(mod.ackStalenessReason(noRecords, { phase: "post_ack" }), undefined);
});
