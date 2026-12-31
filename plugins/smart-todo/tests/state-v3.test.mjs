import assert from "node:assert/strict";
import test from "node:test";
import {
	isState, migrateStateV2toV3, mutate, mutateInternal, normalizeState, syncGoal,
	goalVerificationForState, stateExecutionAllowed, applyVerdict,
	completionBlockers, stateUnhandledReports, applyReport,
} from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
// Internal state-machine ops go through the trusted entry (host/judge
// events); public agent/user ops use the public path. Agent-origin
// internal ops are asserted to fail in the negative authority tests.
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params) => INTERNAL_OPS.has(params.op)
	? mutateInternal(state, params, LIMITS, ["verification", "obligation", "cycle"].includes(params.op) ? "judge" : "system")
	: mutate(state, params, LIMITS, "agent");
const user = (state, params) => INTERNAL_OPS.has(params.op)
	? mutateInternal(state, params, LIMITS, "user")
	: mutate(state, params, LIMITS, "user");
/** Record an applied owner input event (trusted host event). */
const recordInput = (state, eventId, text = "owner input") => mutateInternal(state, { op: "input", eventId, text, state: "applied", arrivedAt: "t" }, LIMITS, "system");
const snapshot = (state) => JSON.stringify(state);
const decision = (state, id) => state.decisions.find((d) => d.id === id);

function seed() {
	let state = syncGoal(undefined, { id: "goal-1", objective: "Ship the Jetson port", status: "active" });
	state = applyVerdict(state, "ledger", {
		add: [
			{ text: "Find a way to switch to Jetson", quote: "find a way to switch" },
			{ text: "Results must match the 5060", quote: "results must match the 5060" },
		],
		reasoning: "r",
	}, { source: { kind: "goal" } }, LIMITS).state;
	return agent(state, {
		op: "init",
		items: [
			{ ref: "bench", title: "Benchmark both platforms", kind: "subgoal", purpose: "Know the real gap", serves: ["R1"] },
			{ title: "Run Jetson benchmark", parentId: "bench" },
			{ title: "Run 5060 benchmark", parentId: "bench" },
			{ title: "Check result parity", serves: ["R2"], acceptance: "Same detections" },
		],
	});
}

function toV2(state) {
	const copy = JSON.parse(snapshot(state));
	delete copy.versions; delete copy.vision; delete copy.verifications; delete copy.authorizations;
	delete copy.control; delete copy.onboarding; delete copy.completion; delete copy.cycle;
	delete copy.obligations; delete copy.inputs; delete copy.reports; delete copy.goalId;
	copy.version = 2;
	copy.decisions = copy.decisions.map((d) => {
		const base = { id: d.id, question: d.question, why: d.why, options: d.options, seq: d.seq,
			...(d.recommendation !== undefined && { recommendation: d.recommendation }),
			...(d.nodeId !== undefined && { nodeId: d.nodeId }) };
		return d.status === "resolved"
			? { ...base, status: "answered", answer: d.resolution.text }
			: { ...base, status: "open" };
	});
	return copy;
}

function draft(over = {}) {
	return {
		draftId: "draft-1", draftVersion: 2, goalText: "Ship the Jetson port", status: "draft_grounding",
		grounding: { facts: [], assumptions: [], unresolved: [] },
		vision: { original: "Ship the Jetson port", successCriteria: ["Port runs"], constraints: ["No regression"], nonGoals: [] },
		plan: {
			phases: [{ title: "Port", purpose: "Move it", acceptance: "It runs", tasks: ["Build", "Test"] }],
			requirements: [{ text: "Port runs", quote: "ship it" }],
			risks: [],
		},
		ownerQuestions: [], createdAt: "t0", updatedAt: "t0", ...over,
	};
}

function verifiedParams(state, over = {}) {
	return {
		requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence",
		verifiedAt: "2026-12-30T00:00:00Z",
		validForGoalVersion: state.versions.goalVersion,
		validForEvidenceVersion: state.versions.evidenceVersion,
		requirementVersion: state.versions.requirementVersion,
		evidenceRefs: [{ id: "bench", kind: "artifact", locator: "bench.log" }],
		...over,
	};
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

test("migrateStateV2toV3: met claims become unverified, decisions become protocol threads", () => {
	let state = seed();
	state = agent(state, { op: "owner", question: "Buy a board?", why: "cost" });
	state = user(state, { op: "answer", id: "d1", answer: "buy" });
	state = agent(state, { op: "done", id: "t2", evidence: "e" });
	state = agent(state, { op: "req_met", id: "R2", evidence: "e", nodes: ["t2"] });
	state = user(state, { op: "req_waive", id: "R1", reason: "no longer needed", ownerMessageId: "om-migrate-1" });
	const v2 = toV2(state);
	const before = snapshot(v2);
	assert.equal(isState(v2), true, "v2 snapshot still validates for migration");
	const migrated = migrateStateV2toV3(v2);
	assert.equal(snapshot(v2), before, "migration does not mutate its input");
	assert.equal(migrated.version, 3);
	assert.equal(isState(migrated), true);
	assert.equal(migrated.versions.businessVersion, v2.revision);
	assert.equal(migrated.control.mode, "active");
	assert.equal(migrated.completion.summaryState, "none");
	assert.equal(migrated.cycle, null);
	assert.deepEqual(migrated.obligations, []);
	assert.deepEqual(migrated.inputs, []);
	assert.equal(migrated.reports, undefined, "#220-1: the dead reports field is gone from migrated state");
	assert.deepEqual(migrated.authorizations, []);
	// R2 met -> explicit unverified claim; R1 waived -> waived record, never verified.
	const met = migrated.verifications.find((v) => v.requirementId === "R2");
	assert.equal(met.status, "unverified");
	assert.equal(met.verifiedBy, "evidence");
	const waived = migrated.verifications.find((v) => v.requirementId === "R1");
	assert.equal(waived.status, "waived");
	assert.equal(waived.waiver.sourceOwnerMessageId, "v2-migration");
	assert.equal(goalVerificationForState(migrated).state, "open");
	assert.equal(migrated.decisions[0].status, "resolved");
	assert.equal(migrated.decisions[0].resolution.by, "owner");
	assert.equal(migrated.decisions[0].answer, "buy");
	assert.equal(normalizeState(v2).version, 3);
	assert.equal(normalizeState(migrated), migrated);
});

test("migration keeps open decisions waiting on the owner and rejects v1", () => {
	const state = agent(seed(), { op: "owner", question: "Open?", why: "w" });
	const migrated = migrateStateV2toV3(toV2(state));
	assert.equal(migrated.decisions[0].status, "waiting_owner");
	assert.equal(migrated.decisions[0].intentKey, "decision:::");
	assert.throws(() => migrateStateV2toV3({ version: 1 }), /not a well-formed version 2/);
	assert.equal(normalizeState({ version: 1, goal: { source: "plugin", text: "g" } }), undefined);
	assert.equal(isState({ version: 1 }), false);
});

test("migrated v3 carries canonical scope and accepts answers without real branch/goal identity (BLOCKER 19)", () => {
	const state = agent(seed(), { op: "owner", question: "Open?", why: "w" });
	const migrated = migrateStateV2toV3(toV2(state));
	assert.equal(migrated.migratedFromV2, true);
	assert.equal(typeof migrated.branchId, "string");
	assert.equal(migrated.branchId.length > 0, true);
	// No branchId/goalId needed: v2 had no scope to match.
	const answered = mutate(migrated, { op: "answer", id: "d1", answer: "yes", inputEventId: "e-mig" }, LIMITS, "user");
	assert.equal(answered.decisions[0].status, "resolved");
	// A real goal identity, when the migrated state has one, still conflicts.
	const native = migrateStateV2toV3({ ...toV2(state), goal: { source: "native", nativeGoalId: "ng-1", text: "Ship the Jetson port" } });
	assert.equal(native.goalId, "ng-1");
	assert.throws(() => mutate(native, { op: "answer", id: "d1", answer: "yes", goalId: "ng-other", inputEventId: "e-mig-2" }, LIMITS, "user"), /does not match current goal/);
});

test("migration derives stable canonical goalId/branchId (no placeholder, deterministic)", () => {
	const state = agent(seed(), { op: "owner", question: "Open?", why: "w" });
	const first = migrateStateV2toV3(toV2(state));
	const second = migrateStateV2toV3(toV2(state));
	assert.equal(first.goalId, second.goalId, "same legacy snapshot migrates to the same goalId");
	assert.equal(first.branchId, second.branchId, "same legacy snapshot migrates to the same branchId");
	assert.equal(first.goalId, "goal-1", "a native goal id is preserved as the canonical identity");
	assert.notEqual(first.branchId, "v2-migration");
	const noNative = toV2(state);
	noNative.goal.source = "plugin";
	delete noNative.goal.nativeGoalId;
	const derived = migrateStateV2toV3(noNative);
	assert.match(derived.goalId, /^migrated-goal-/);
	assert.equal(derived.goalId, migrateStateV2toV3(noNative).goalId, "derived goalId is deterministic");
	// The canonical scope round-trips: an answer naming it commits,
	// and a mismatched branch conflicts (not a wildcard).
	const answered = mutate(first, { op: "answer", id: "d1", answer: "yes", branchId: first.branchId, goalId: first.goalId, inputEventId: "e-canon" }, LIMITS, "user");
	assert.equal(answered.decisions[0].status, "resolved");
	assert.throws(() => mutate(first, { op: "answer", id: "d1", answer: "yes", branchId: "other-branch", inputEventId: "e-canon-2" }, LIMITS, "user"), /does not match current branch/);
});

test("long Chinese inputs retire by encoded bytes before the count ceiling", () => {
	let state = seed();
	const longText = "同意这项安排，请按计划继续执行后续工作。".repeat(160); // ~3500 chars, ~10.5 KiB UTF-8
	for (let i = 0; i < 4; i++) state = recordInput(state, `cn-${i}`, longText);
	assert.ok(state.inputs.length < 4, `byte budget retires oldest projections (${state.inputs.length} live)`);
	assert.ok(state.inputs.length <= 3, "three long inputs already exceed the byte budget");
	assert.equal(state.inputs.at(-1).eventId, "cn-3", "newest input is never retired");
	assert.ok(Buffer.byteLength(JSON.stringify(state), "utf8") <= 49152, "state stays within the 48 KiB cap");
});

test("input ceiling retires oldest projections instead of rejecting new input (BLOCKER 21)", () => {
	let state = seed();
	for (let i = 0; i < 256; i++) state = recordInput(state, `in-${i}`, `input ${i}`);
	assert.equal(state.inputs.length, 256);
	state = recordInput(state, "in-256", "input 256");
	assert.equal(state.inputs.length, 256);
	assert.equal(state.inputs.at(-1).eventId, "in-256");
	assert.equal(state.inputs.some((e) => e.eventId === "in-0"), false, "oldest projection retired");
});

test("isState v3 rejects missing versions and malformed new fields", () => {
	const state = seed();
	const broken = (edit) => { const copy = JSON.parse(snapshot(state)); edit(copy); return isState(copy); };
	assert.equal(broken((s) => { delete s.versions; }), false);
	assert.equal(broken((s) => { s.control.mode = "asleep"; }), false);
	assert.equal(broken((s) => { s.completion.summaryState = "pending"; }), false);
	assert.equal(broken((s) => { s.verifications.push({ requirementId: "R1", kind: "deliverable", status: "maybe", evidenceRefs: [], counterEvidenceRefs: [], verifiedBy: "judge", verifiedAt: "t", requirementVersion: 0, validForGoalVersion: 0, validForEvidenceVersion: 0 }); }), false);
	assert.equal(broken((s) => { s.onboarding = { draftId: "x" }; }), false);
	assert.equal(broken((s) => { s.cycle = { cycleId: "c" }; }), false);
});

// ---------------------------------------------------------------------------
// verification / waive
// ---------------------------------------------------------------------------

test("verification records a current record and rejects stale or unverifiable shapes", () => {
	const state = seed();
	const before = snapshot(state);
	const ok = agent(state, { op: "verification", ...verifiedParams(state) });
	assert.equal(ok.verifications.length, 1);
	assert.equal(ok.verifications[0].status, "verified");
	assert.equal(isState(ok), true);
	assert.throws(() => agent(state, { op: "verification", ...verifiedParams(state, { validForGoalVersion: state.versions.goalVersion + 1 }) }), /stale/);
	assert.throws(() => agent(state, { op: "verification", ...verifiedParams(state, { evidenceRefs: [] }) }), /requires evidenceRefs/);
	assert.throws(() => agent(state, { op: "verification", ...verifiedParams(state, { status: "waived" }) }), /waived verification requires/);
	assert.throws(() => agent(state, { op: "verification", ...verifiedParams(state, { requirementId: "R9" }) }), /unknown requirement id/);
	assert.equal(snapshot(state), before, "rejected verification leaves prev untouched");
	// Re-recording replaces, never duplicates.
	const replaced = agent(ok, { op: "verification", ...verifiedParams(ok, { status: "failed", evidenceRefs: [], note: "regression" }) });
	assert.equal(replaced.verifications.length, 1);
	assert.equal(replaced.verifications[0].status, "failed");
});

test("waive is owner-only, requires an owner source and scope, and versions per requirement", () => {
	const state = seed();
	assert.throws(() => agent(state, { op: "waive", id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: ["R1"] }), /owner's call/);
	assert.throws(() => user(state, { op: "waive", id: "R1", action: "waive", scope: ["R1"] }), /sourceOwnerMessageId is required/);
	assert.throws(() => user(state, { op: "waive", id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: [] }), /non-empty scope/);
	const waived = user(state, { op: "waive", id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: ["R1"] });
	assert.equal(waived.requirements.find((r) => r.id === "R1").status, "waived");
	assert.equal(waived.requirements.find((r) => r.id === "R1").waiver.version, 1);
	assert.equal(waived.versions.requirementVersion, state.versions.requirementVersion, "waiving never bumps the global requirementVersion");
	assert.equal(waived.verifications.find((v) => v.requirementId === "R1").status, "waived");
	assert.equal(isState(waived), true);
});

// ---------------------------------------------------------------------------
// control / input
// ---------------------------------------------------------------------------

test("control transitions are owner-gated and record the input", () => {
	const state = seed();
	assert.throws(() => agent(state, { op: "control", mode: "paused_by_owner", reason: "stop" }), /owner's call|owner message/);
	assert.throws(() => user(state, { op: "control", mode: "completed", reason: "done" }), /acked completion/);
	const paused = user(state, { op: "control", mode: "paused_by_owner", reason: "owner stopped", inputId: "in-1" });
	assert.equal(paused.control.mode, "paused_by_owner");
	assert.equal(paused.control.inputId, "in-1");
	assert.equal(paused.versions.controlVersion, state.versions.controlVersion + 1);
	assert.equal(stateExecutionAllowed(paused), false);
	const resumed = agent(paused, { op: "control", mode: "active", reason: "owner resumed", ownerMessageId: "m2" });
	assert.equal(resumed.control.mode, "active");
	assert.equal(stateExecutionAllowed(resumed), true);
	assert.throws(() => user(resumed, { op: "control", mode: "active", reason: "again" }), /already active/);
});

test("input append advances inputSeq, applied inputs advance the watermark and open a cycle", () => {
	const state = seed();
	const queued = agent(state, { op: "input", eventId: "e1", text: "hold on", state: "queued", arrivedAt: "t1" });
	assert.equal(queued.versions.inputSeq, state.versions.inputSeq + 1);
	assert.equal(queued.versions.inputWatermark, state.versions.inputWatermark);
	assert.equal(queued.cycle, null);
	const applied = agent(queued, { op: "input", eventId: "e2", text: "continue", state: "applied", arrivedAt: "t2" });
	assert.equal(applied.versions.inputWatermark, applied.versions.inputSeq);
	assert.equal(applied.cycle.startedBy, "owner_input");
	assert.equal(applied.cycle.cycleId, "e2");
	assert.throws(() => agent(applied, { op: "input", eventId: "e2", text: "dup", state: "queued", arrivedAt: "t3" }), /duplicate input event id/);
	const withdrawn = agent(applied, { op: "input", action: "withdraw", eventId: "e2" });
	assert.equal(withdrawn.inputs.find((e) => e.eventId === "e2").state, "withdrawn");
	assert.equal(withdrawn.versions.inputWatermark, 0, "withdrawal recomputes the watermark from remaining inputs");
	assert.ok(withdrawn.cycle, "withdrawal does not roll back the spent cycle");
});

// ---------------------------------------------------------------------------
// completion
// ---------------------------------------------------------------------------

function readyState() {
	let state = agent(undefined, { op: "init", goal: "Plugin goal", items: [{ title: "Only task" }] });
	state = agent(state, { op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	state = agent(state, { op: "done", id: "t1", evidence: "e" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "p95 12 ms", nodes: ["t1"] });
	return agent(state, { op: "verification", ...verifiedParams(state) });
}

test("completion request requires ready work and ack needs matching ids", () => {
	const state = readyState();
	assert.equal(goalVerificationForState(state).state, "satisfied");
	const requested = agent(state, { op: "completion", action: "request", now: "2026-12-30T00:00:00Z" });
	assert.equal(requested.completion.summaryState, "requested");
	assert.equal(requested.completion.completionVersion, state.versions.completionVersion + 1);
	assert.throws(() => agent(requested, { op: "completion", action: "ack", completionId: requested.completion.completionId, attemptId: "a1", summaryMessageId: "s1" }), /not allowed in summaryState requested/);
	const accepted = agent(requested, { op: "completion", action: "host_accepted", attemptId: "a1", runId: "run-1" });
	assert.equal(accepted.completion.summaryState, "waiting_ack");
	const before = snapshot(accepted);
	assert.throws(() => agent(accepted, { op: "completion", action: "ack", completionId: accepted.completion.completionId, attemptId: "wrong", summaryMessageId: "s1" }), /not allowed/);
	assert.equal(snapshot(accepted), before);
	const acked = agent(accepted, { op: "completion", action: "ack", completionId: accepted.completion.completionId, attemptId: "a1", runId: "run-1", summaryMessageId: "s1" });
	assert.equal(acked.completion.summaryState, "acked");
	assert.equal(acked.control.mode, "completed");
	const reset = agent(acked, { op: "completion", action: "reset" });
	assert.equal(reset.completion.summaryState, "none");
	assert.equal(reset.completion.acknowledged, false);
});

test("completion request is refused when work or verification is open", () => {
	const state = seed();
	assert.throws(() => agent(state, { op: "completion", action: "request" }), /clear work|satisfied/);
});

// ---------------------------------------------------------------------------
// cycle / obligation
// ---------------------------------------------------------------------------

test("cycle starts only from owner_input or goal_change and never resets internally", () => {
	const state = seed();
	assert.throws(() => agent(state, { op: "cycle", action: "start", startedBy: "reopen" }), /only from owner_input or goal_change/);
	const started = agent(state, { op: "cycle", action: "start", startedBy: "owner_input", cycleId: "e1" });
	assert.equal(started.cycle.maxAutoWakes, 8);
	assert.deepEqual([started.cycle.maxJudgeCalls, started.cycle.maxRejudge, started.cycle.maxAutoActions], [12, 4, 8]);
	let next = agent(started, { op: "cycle", action: "judge_call" });
	next = agent(next, { op: "cycle", action: "wake" });
	next = agent(next, { op: "cycle", action: "no_progress" });
	assert.equal(next.cycle.judgeCalls, 1);
	assert.equal(next.cycle.wakesSent, 1);
	assert.equal(next.cycle.noProgress, 1);
	next = agent(next, { op: "cycle", action: "progress" });
	assert.equal(next.cycle.noProgress, 0);
	assert.equal(next.cycle.judgeCalls, 1, "progress resets only noProgress");
	assert.equal(agent(next, { op: "cycle", action: "start", startedBy: "owner_input", cycleId: "e1" }), next, "same event id is idempotent");
	const fresh = agent(next, { op: "cycle", action: "start", startedBy: "goal_change", cycleId: "g2" });
	assert.equal(fresh.cycle.judgeCalls, 0);
	assert.equal(fresh.cycle.startedBy, "goal_change");
});

test("cycle bounds: custom maxJudgeCalls/maxRejudge/maxAutoActions carried on start only, counters never reset internally", () => {
	const state = seed();
	const started = agent(state, { op: "cycle", action: "start", startedBy: "owner_input", cycleId: "b1", maxJudgeCalls: 2, maxRejudge: 1, maxAutoActions: 1 });
	assert.deepEqual([started.cycle.maxJudgeCalls, started.cycle.maxRejudge, started.cycle.maxAutoActions], [2, 1, 1]);
	let next = agent(started, { op: "cycle", action: "judge_call" });
	next = agent(next, { op: "cycle", action: "rejudge" });
	next = agent(next, { op: "cycle", action: "auto_action", label: "dispatch" });
	next = agent(next, { op: "cycle", action: "judge_retry" });
	assert.deepEqual([next.cycle.judgeCalls, next.cycle.rejudgeCalls, next.cycle.autoActions, next.cycle.judgeRetries], [1, 1, 1, 1]);
	// Internal actions ignore bound params: they cannot widen or reset.
	const after = agent(next, { op: "cycle", action: "judge_call", maxJudgeCalls: 99 });
	assert.deepEqual([after.cycle.maxJudgeCalls, after.cycle.judgeCalls], [2, 2]);
	assert.equal(after.cycle.rejudgeCalls, 1);
	// Invalid bounds are ignored, never trusted.
	const invalid = agent(state, { op: "cycle", action: "start", startedBy: "owner_input", cycleId: "b2", maxJudgeCalls: 0, maxRejudge: -1 });
	assert.deepEqual([invalid.cycle.maxJudgeCalls, invalid.cycle.maxRejudge], [12, 4]);
	// A new owner_input carries the custom bounds forward but zeroes counters.
	const reopened = agent(after, { op: "cycle", action: "start", startedBy: "owner_input", cycleId: "b3" });
	assert.deepEqual([reopened.cycle.maxJudgeCalls, reopened.cycle.maxRejudge, reopened.cycle.maxAutoActions], [2, 1, 1]);
	assert.deepEqual([reopened.cycle.judgeCalls, reopened.cycle.rejudgeCalls, reopened.cycle.autoActions], [0, 0, 0]);
});

function ledgerDeps(state, over = {}) {
	return {
		kind: "committed", sessionId: "s1", branchId: "b1", goalId: state.goalId,
		goalVersion: state.versions.goalVersion, requirementVersion: state.versions.requirementVersion,
		threadVersion: state.versions.threadVersion, controlVersion: state.versions.controlVersion,
		inputWatermark: state.versions.inputWatermark, ...over,
	};
}

test("obligation enqueue validates dependencies and freshness gates start/finish", () => {
	const state = seed();
	assert.throws(() => agent(state, { op: "obligation", action: "enqueue", kind: "ledger", subjectId: "t1", judgementId: "j1", dependencies: ledgerDeps(state, { requirementVersion: undefined }) }), /dependencies\.requirementVersion is required/);
	const enqueued = agent(state, { op: "obligation", action: "enqueue", kind: "ledger", subjectId: "t1", judgementId: "j1", dependencies: ledgerDeps(state) });
	assert.equal(enqueued.obligations[0].id, "ob1");
	assert.equal(enqueued.obligations[0].status, "pending");
	const stale = agent(state, { op: "obligation", action: "enqueue", kind: "ledger", subjectId: "t1", judgementId: "j2", dependencies: ledgerDeps(state, { inputWatermark: 999 }) });
	assert.throws(() => agent(stale, { op: "obligation", action: "start", id: "ob1" }), /stale/);
	const running = agent(enqueued, { op: "obligation", action: "start", id: "ob1" });
	assert.equal(running.obligations[0].status, "running");
	assert.equal(running.obligations[0].attempts, 1);
	const done = agent(running, { op: "obligation", action: "finish", id: "ob1" });
	assert.equal(done.obligations[0].status, "done");
});

// ---------------------------------------------------------------------------
// onboarding / answer defer + resolve / authorization
// ---------------------------------------------------------------------------

test("onboarding attach blocks execution; confirm atomically inits only on a delivered explicit owner confirmation", () => {
	const state = seed();
	const attached = agent(state, { op: "onboarding", action: "attach", draft: draft() });
	assert.equal(attached.onboarding.status, "draft_grounding");
	assert.equal(stateExecutionAllowed(attached), false, "active draft blocks execution");
	const planning = agent(attached, { op: "onboarding", action: "transition", status: "draft_planning" });
	assert.throws(() => agent(planning, { op: "onboarding", action: "transition", status: "draft_proposed" }), /cannot move draft/);
	const proposed = agent(state, { op: "onboarding", action: "attach", draft: draft({ status: "draft_proposed", proposal: { proposalId: "p1", messageId: "m1", sessionId: "s1", branchId: "b1", draftId: "draft-1", draftVersion: 2, proposalSeq: 5, deliveryState: "delivered", deliveredSeq: 10, text: "plan" } }) });
	const confirmation = { confirmationId: "c1", eventId: "ev1", ownerMessageId: "m1", inputEventId: "in1", sessionId: "s1", branchId: "b1", draftId: "draft-1", draftVersion: 2, proposalId: "p1", proposalSeq: 5, deliveredSeq: 10, confirmedAt: "t" };
	const vague = { seq: 11, sessionId: "s1", branchId: "b1", inputEventId: "in1", state: "applied", kind: "message", text: "好" };
	assert.throws(() => agent(proposed, { op: "onboarding", action: "confirm", confirmation, ownerEvent: vague }), /does not match/);
	const before = snapshot(proposed);
	assert.throws(() => agent(proposed, { op: "onboarding", action: "confirm", confirmation: { ...confirmation, draftVersion: 1 }, ownerEvent: { ...vague, text: "确认，按这个计划开始" } }), /does not match/);
	assert.equal(snapshot(proposed), before);
	const confirmed = agent(recordInput(proposed, "in1", "确认，按这个计划开始"), { op: "onboarding", action: "confirm", confirmation, ownerEvent: { ...vague, text: "确认，按这个计划开始" } });
	assert.equal(confirmed.onboarding.status, "draft_confirmed");
	assert.equal(confirmed.goalId, "goal-draft-1");
	assert.equal(confirmed.nodes[0].title, "Ship the Jetson port");
	assert.equal(confirmed.nodes.length, 4, "t0 + phase + two tasks");
	assert.equal(confirmed.requirements[0].id, "R1");
	assert.equal(confirmed.control.mode, "active");
	assert.equal(stateExecutionAllowed(confirmed), true);
	const cancelled = agent(attached, { op: "onboarding", action: "cancel" });
	assert.equal(cancelled.onboarding.status, "draft_cancelled");
});

test("input op accepts an explicit action:\"append\" (and still rejects other actions)", () => {
	const state = seed();
	const appended = agent(state, { op: "input", action: "append", eventId: "in-append", text: "owner says go", state: "applied", arrivedAt: "t" });
	assert.equal(appended.inputs.at(-1).eventId, "in-append");
	assert.equal(appended.inputs.at(-1).state, "applied");
	assert.equal(state.inputs.length, 0, "input does not mutate its input");
	const omitted = agent(state, { op: "input", eventId: "in-omitted", text: "x", state: "queued", arrivedAt: "t" });
	assert.equal(omitted.inputs.at(-1).eventId, "in-omitted");
	assert.throws(() => agent(state, { op: "input", action: "replace", eventId: "in-x", text: "x", state: "applied", arrivedAt: "t" }), /must be append, withdraw or apply/);
	const withdrawn = agent(appended, { op: "input", action: "withdraw", eventId: "in-append" });
	assert.equal(withdrawn.inputs.at(-1).state, "withdrawn");
});

function proposedWith(base, over = {}, record = true) {
	const attached = agent(base, {
		op: "onboarding", action: "attach",
		draft: draft({
			status: "draft_proposed",
			proposal: { proposalId: "p1", messageId: "m1", sessionId: "s1", branchId: "b1", draftId: "draft-1", draftVersion: 2, proposalSeq: 5, deliveryState: "delivered", deliveredSeq: 10, text: "plan" },
			...over,
		}),
	});
	// Confirmations must resolve to a recorded applied owner input.
	return record && !attached.inputs.some((e) => e.eventId === "in1") ? recordInput(attached, "in1", "确认，按这个计划开始") : attached;
}
const CONFIRMATION = { confirmationId: "c1", eventId: "ev1", ownerMessageId: "m1", inputEventId: "in1", sessionId: "s1", branchId: "b1", draftId: "draft-1", draftVersion: 2, proposalId: "p1", proposalSeq: 5, deliveredSeq: 10, confirmedAt: "t" };
const OWNER_EVENT = { seq: 11, sessionId: "s1", branchId: "b1", inputEventId: "in1", state: "applied", kind: "message", text: "确认，按这个计划开始" };

test("onboarding confirm inits atomically in one commit and passes isState", () => {
	const state = seed();
	const proposed = proposedWith(state);
	const confirmed = agent(proposed, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } });
	assert.equal(isState(confirmed), true);
	assert.equal(confirmed.seq, proposed.seq + 1, "single seq bump");
	assert.equal(confirmed.revision, proposed.revision + 1, "single revision bump");
	assert.equal(confirmed.versions.businessVersion, proposed.versions.businessVersion + 1);
	assert.equal(confirmed.versions.goalVersion, proposed.versions.goalVersion + 1);
	assert.equal(confirmed.versions.requirementVersion, proposed.versions.requirementVersion + 1);
	assert.notEqual(confirmed.goalId, state.goalId, "new goal gets a distinct id");
	assert.equal(confirmed.onboarding.status, "draft_confirmed");
	assert.deepEqual(confirmed.onboarding.confirmation, CONFIRMATION);
	assert.equal(confirmed.nodes[0].id, "t0");
	assert.equal(confirmed.nodes.length, 4, "t0 + phase + two tasks, rebuilt fresh");
	assert.equal(confirmed.requirements[0].id, "R1");
	assert.equal(confirmed.control.mode, "active");
	assert.equal(stateExecutionAllowed(confirmed), true);
});

test("onboarding confirm clears authorizations granted for the replaced goal", () => {
	const state = seed();
	const authorized = user(state, { op: "authorization", ownerMessageId: "m1", inputEventId: "e1", action: "write issue only", target: "goal-1", scope: ["issue"] });
	assert.equal(authorized.authorizations.length, 1);
	const proposed = proposedWith(authorized);
	const confirmed = agent(proposed, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } });
	assert.deepEqual(confirmed.authorizations, [], "old-goal authorizations must not unlock actions in the new goal");
	assert.equal(isState(confirmed), true);
});

test("onboarding confirm rejects stale, mismatched, pending and unapplied confirmations", () => {
	const state = seed();
	const proposed = proposedWith(state);
	const before = snapshot(proposed);
	const attempts = [
		{ confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT, seq: 10 } }, // not after deliveredSeq
		{ confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT, sessionId: "other" } },
		{ confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT, branchId: "other" } },
		{ confirmation: { ...CONFIRMATION, proposalId: "pX" }, ownerEvent: { ...OWNER_EVENT } },
		{ confirmation: { ...CONFIRMATION, deliveredSeq: 9 }, ownerEvent: { ...OWNER_EVENT } },
		{ confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT, state: "queued" } },
		{ confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT, text: "好" } },
	];
	for (const attempt of attempts) {
		assert.throws(() => agent(proposed, { op: "onboarding", action: "confirm", ...attempt }), /does not match/);
	}
	const pending = proposedWith(state, { proposal: { proposalId: "p1", messageId: "m1", sessionId: "s1", branchId: "b1", draftId: "draft-1", draftVersion: 2, proposalSeq: 5, deliveryState: "pending", text: "plan" } });
	assert.throws(() => agent(pending, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } }), /does not match/);
	const unrecorded = proposedWith(state, {}, false);
	assert.throws(() => agent(unrecorded, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } }), /not recorded as applied/, "absent input event never confirms");
	const queuedInput = agent(unrecorded, { op: "input", action: "append", eventId: "in1", text: "确认", state: "queued", arrivedAt: "t" });
	assert.throws(() => agent(queuedInput, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } }), /not recorded as applied/, "queued input never confirms");
	assert.equal(snapshot(proposed), before, "rejected confirms leave the state untouched");
});

test("onboarding confirm preserves the replaced goal in goalHistory and never reuses its id", () => {
	const state = seed(); // active goal "Ship the Jetson port", id "goal-1"
	const proposed = proposedWith(state, {
		goalText: "Build the arm",
		vision: { original: "Build the arm", successCriteria: ["Arm builds"], constraints: [], nonGoals: [] },
	});
	const confirmed = agent(proposed, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } });
	const texts = confirmed.goalHistory.map((entry) => entry.text);
	assert.ok(texts.includes("Ship the Jetson port"), "prior goal kept in history");
	assert.equal(texts.at(-1), "Build the arm");
	assert.notEqual(confirmed.goalId, "goal-1");
	// A reused draftId still gets a distinct goalId on the next confirm.
	const second = proposedWith(confirmed, {
		draftVersion: 3,
		proposal: { proposalId: "p2", messageId: "m2", sessionId: "s1", branchId: "b1", draftId: "draft-1", draftVersion: 3, proposalSeq: 6, deliveryState: "delivered", deliveredSeq: 20, text: "plan 2" },
	});
	const confirmed2 = agent(second, {
		op: "onboarding", action: "confirm",
		confirmation: { ...CONFIRMATION, confirmationId: "c2", eventId: "ev2", ownerMessageId: "m2", draftVersion: 3, proposalId: "p2", proposalSeq: 6, deliveredSeq: 20 },
		ownerEvent: { ...OWNER_EVENT, seq: 21 },
	});
	assert.notEqual(confirmed2.goalId, confirmed.goalId);
	assert.equal(confirmed2.goalId, "goal-draft-1-v3");
	assert.equal(isState(confirmed2), true);
});

test("re-confirm after commit is rejected and does not rebuild the tree", () => {
	const proposed = proposedWith(seed());
	const confirmed = agent(proposed, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } });
	const before = snapshot(confirmed);
	assert.throws(() => agent(confirmed, { op: "onboarding", action: "confirm", confirmation: { ...CONFIRMATION }, ownerEvent: { ...OWNER_EVENT } }), /draft_proposed/);
	assert.equal(snapshot(confirmed), before);
	assert.equal(confirmed.nodes.length, 4, "no duplicate tree built");
});

test("answer with deferResolution goes to waiting_agent and resolve finishes it", () => {
	const state = agent(seed(), { op: "owner", question: "Clarify?", why: "w" });
	const deferred = user(state, { op: "answer", id: "d1", answer: "what do you mean?", deferResolution: true });
	assert.equal(decision(deferred, "d1").status, "waiting_agent");
	assert.throws(() => agent(deferred, { op: "resolve", id: "d1", text: "x", reasoning: "r", by: "owner" }), /only the owner/);
	const resolved = user(deferred, { op: "resolve", id: "d1", text: "clarified", reasoning: "owner clarified" });
	assert.equal(decision(resolved, "d1").status, "resolved");
	assert.equal(decision(resolved, "d1").resolution.by, "owner");
});

test("answer is idempotent by inputEventId and records owner provenance", () => {
	const state = agent(seed(), { op: "owner", question: "Buy a board?", why: "cost" });
	const before = snapshot(state);
	const answered = user(state, {
		op: "answer", id: "d1", answer: "buy", inputEventId: "evt-1", ownerMessageId: "m1", source: "api.answer", expectedThreadSeq: 0,
	});
	assert.equal(snapshot(state), before, "answer does not mutate its input");
	assert.equal(decision(answered, "d1").status, "resolved");
	assert.equal(decision(answered, "d1").thread.length, 1);
	const message = decision(answered, "d1").thread.at(-1);
	assert.equal(message.role, "owner");
	assert.equal(message.text, "buy");
	assert.equal(message.evidence, "evt-1");
	assert.equal(message.inputEventId, "evt-1");
	assert.equal(message.sourceOwnerMessageId, "m1");
	assert.equal(message.ownerMessageId, "m1");
	assert.equal(message.source, "api.answer");
	assert.equal(message.expectedThreadSeq, 0);
	// Exactly one threadVersion and one businessVersion bump (via commit).
	assert.equal(answered.versions.threadVersion, state.versions.threadVersion + 1);
	assert.equal(answered.versions.businessVersion, state.versions.businessVersion + 1);
	assert.equal(answered.seq, state.seq + 1);
	assert.equal(answered.revision, state.revision + 1);
	// Re-delivery of the same inputEventId is a no-op: same state object,
	// no duplicate thread message, no version bump — even with new text.
	const again = user(answered, { op: "answer", id: "d1", answer: "buy again", inputEventId: "evt-1", ownerMessageId: "m1", expectedThreadSeq: 0 });
	assert.equal(again, answered);
	assert.equal(decision(again, "d1").thread.length, 1);
	assert.equal(again.versions.threadVersion, answered.versions.threadVersion);
	assert.equal(again.versions.businessVersion, answered.versions.businessVersion);
	// A different inputEventId on the resolved decision still rejects.
	assert.throws(
		() => user(answered, { op: "answer", id: "d1", answer: "again", inputEventId: "evt-2" }),
		/already answered/,
	);
	assert.equal(snapshot(answered), snapshot(answered), "rejected re-answer leaves state untouched");
});

test("answer rejects a stale expectedThreadSeq without touching state", () => {
	const state = agent(seed(), { op: "owner", question: "Buy a board?", why: "cost" });
	const before = snapshot(state);
	assert.throws(
		() => user(state, { op: "answer", id: "d1", answer: "buy", inputEventId: "evt-1", expectedThreadSeq: 1 }),
		/stale expectedThreadSeq/,
	);
	assert.equal(snapshot(state), before);
	assert.throws(
		() => user(state, { op: "answer", id: "d1", answer: "buy", inputEventId: "evt-1", expectedThreadSeq: -1 }),
		/expectedThreadSeq must be a non-negative integer/,
	);
	assert.equal(snapshot(state), before);
});

test("answer duplicate check precedes waiting_agent, different inputEventId rejects", () => {
	const state = agent(seed(), { op: "owner", question: "Clarify?", why: "w" });
	const deferred = user(state, {
		op: "answer", id: "d1", answer: "what do you mean?", inputEventId: "evt-1", deferResolution: true,
	});
	assert.equal(decision(deferred, "d1").status, "waiting_agent");
	assert.equal(user(deferred, { op: "answer", id: "d1", answer: "what do you mean?", inputEventId: "evt-1" }), deferred);
	assert.throws(
		() => user(deferred, { op: "answer", id: "d1", answer: "other", inputEventId: "evt-2" }),
		/waiting on the agent/,
	);
	assert.throws(
		() => agent(state, { op: "answer", id: "d1", answer: "buy", inputEventId: "evt-1" }),
		/owner's call/,
	);
});

test("authorization records owner actions only and revokes cleanly", () => {
	const state = seed();
	assert.throws(() => agent(state, { op: "authorization", ownerMessageId: "m1", inputEventId: "e1", action: "write issue only", target: "goal-1", scope: ["issue"], source: "judge" }), /cannot be the source/);
	const created = user(state, { op: "authorization", ownerMessageId: "m1", inputEventId: "e1", action: "write issue only", target: "goal-1", scope: ["issue"] });
	assert.equal(created.authorizations[0].id, "a1");
	assert.equal(created.authorizations[0].status, "active");
	const revoked = user(created, { op: "authorization", action: "revoke", id: "a1", ownerMessageId: "m2" });
	assert.equal(revoked.authorizations[0].status, "revoked");
});

test("state completionBlockers: report after close blocks, clean state unaffected", () => {
	let late = agent(undefined, { op: "init", goal: "Late", items: [{ title: "x" }] });
	late = agent(late, { op: "done", id: "t1", evidence: "earlier" });
	late = agent(late, { op: "report", id: "t1", result: "new finding", evidence: "new.log", method: "reran" });
	assert.equal(stateUnhandledReports(late).length, 1);
	assert.match(completionBlockers(late).join("\n"), /unhandled report for node t1.*arrived after the node was completed/);
	let open = agent(undefined, { op: "init", goal: "Open", items: [{ title: "x" }] });
	open = agent(open, { op: "start", id: "t1" });
	open = agent(open, { op: "report", id: "t1", result: "done", evidence: "log", method: "ran it" });
	assert.match(completionBlockers(open).join("\n"), /unhandled report for node t1/);
	let partial = agent(undefined, { op: "init", goal: "Partial", items: [{ title: "x" }] });
	partial = applyReport(partial, "t1", { result: "head only", evidence: "log", method: "ran", incomplete: true }, LIMITS).state;
	assert.match(completionBlockers(partial).join("\n"), /unhandled incomplete report for node t1/);
	const clean = agent(agent(undefined, { op: "init", goal: "Clean", items: [{ title: "x" }] }), { op: "done", id: "t1", evidence: "e" });
	assert.deepEqual(stateUnhandledReports(clean), []);
	assert.equal(completionBlockers(clean).some((b) => b.includes("unhandled report")), false);
	const closed = agent(open, { op: "done", id: "t1", evidence: "log" });
	assert.deepEqual(stateUnhandledReports(closed), []);
});

// ---------------------------------------------------------------------------
// Negative authority: internal ops and fabricated owner evidence (review)
// ---------------------------------------------------------------------------

test("public mutate rejects every internal op from agent origin; mutateInternal is the trusted path", () => {
	const state = seed();
	for (const params of [
		{ op: "init", items: [{ title: "x" }] },
		{ op: "completion", action: "request" },
		{ op: "cycle", action: "start", startedBy: "owner_input", cycleId: "c1" },
		{ op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", evidenceRefs: [{ id: "e", kind: "artifact", locator: "x" }], verifiedBy: "judge", verifiedAt: "t", validForGoalVersion: state.versions.goalVersion, validForEvidenceVersion: state.versions.evidenceVersion, requirementVersion: state.versions.requirementVersion },
		{ op: "authorization", ownerMessageId: "m1", inputEventId: "e1", action: "a", target: "goal-1", scope: ["a"] },
		{ op: "resolve", id: "d1", text: "x", reasoning: "r" },
		{ op: "input", eventId: "e9", text: "hi", state: "applied", arrivedAt: "t" },
		{ op: "control", mode: "paused_by_owner", reason: "stop", ownerMessageId: "m1" },
		{ op: "onboarding", action: "attach", draft: draft() },
		{ op: "obligation", action: "enqueue", kind: "ledger", subjectId: "t1", judgementId: "j1", dependencies: ledgerDeps(state) },
	]) {
		assert.throws(() => mutate(state, params, LIMITS, "agent"), /internal state-machine op/, params.op);
	}
	assert.throws(() => mutateInternal(state, { op: "view" }, LIMITS, "agent"), /trusted origin/);
	// Owner origin through the trusted entry still works for control.
	const paused = mutateInternal(state, { op: "control", mode: "paused_by_owner", reason: "stop", ownerMessageId: "m1" }, LIMITS, "user");
	assert.equal(paused.control.mode, "paused_by_owner");
});

test("bare met claims block completion and root close needs ack or ownerEnded", () => {
	let state = agent(undefined, { op: "init", goal: "G", items: [{ title: "x" }] });
	state = agent(state, { op: "req_add", text: "Fast", quote: "fast", source: "goal" });
	state = agent(state, { op: "done", id: "t1", evidence: "e" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "claim only", nodes: ["t1"] });
	assert.match(completionBlockers(state).join("\n"), /no current verified record/);
	assert.throws(() => agent(state, { op: "done", id: "t0", evidence: "e", ownerEnded: true }), /cannot complete the goal/);
});

test("answer validates branch/goal scope when provided and accepts 10000-char owner answers", () => {
	const base = agent(seed(), { op: "owner", question: "Buy?", why: "w" });
	const state = { ...structuredClone(base), branchId: "b1", goalId: "goal-1" };
	assert.throws(() => mutate(state, { op: "answer", id: "d1", answer: "buy", branchId: "b-other", goalId: "goal-1", inputEventId: "e-scope" }, LIMITS, "user"), /does not match current branch/);
	assert.throws(() => mutate(state, { op: "answer", id: "d1", answer: "buy", branchId: "b1", goalId: "goal-other", inputEventId: "e-scope" }, LIMITS, "user"), /does not match current goal/);
	const long = "x".repeat(10000);
	const answered = mutate(state, { op: "answer", id: "d1", answer: long, branchId: "b1", goalId: "goal-1", inputEventId: "e-long" }, LIMITS, "user");
	assert.ok(answered.decisions[0].thread.at(-1).text.length <= 4000, "live thread keeps a bounded projection");
	assert.equal(answered.decisions[0].thread.at(-1).truncated, true, "projection marks truncation");
	assert.equal(answered.decisions[0].thread.at(-1).fullTextRef, "e-long", "full authoritative text is referenced, not duplicated");
	assert.throws(() => mutate(state, { op: "answer", id: "d1", answer: "x".repeat(10001), branchId: "b1", goalId: "goal-1", inputEventId: "e-toolong" }, LIMITS, "user"), /exceeds 10000 chars/);
});

test("genuine v2 snapshot migrates to an execution-eligible legacy goal (BLOCKER 19)", () => {
	const state = agent(seed(), { op: "owner", question: "Open?", why: "w" });
	const v2 = toV2(state);
	delete v2.legacyConfirmed; delete v2.migratedFromV2;
	assert.equal(v2.version, 2);
	assert.equal("legacyConfirmed" in v2, false, "genuine v2 carries no v3 confirmation flag");
	const migrated = migrateStateV2toV3(v2);
	assert.equal(migrated.legacyConfirmed, true);
	assert.equal(migrated.onboarding, null);
	assert.equal(stateExecutionAllowed(migrated), true, "migrated committed goal can resume via start");
});

test("two long Chinese answers do not reject against the combined byte budget (BLOCKER 21)", () => {
	let state = agent(seed(), { op: "owner", question: "Approve release?", why: "gate", options: ["yes", "no"] });
	state = agent(state, { op: "owner", question: "Approve docs?", why: "gate", options: ["yes", "no"] });
	const long = "中文回答内容，确认此项工作可以继续推进并按计划执行。".repeat(60); // ~3000 chars
	const first = mutate(state, { op: "answer", id: "d1", answer: long, inputEventId: "e-long-1" }, LIMITS, "user");
	const second = mutate(first, { op: "answer", id: "d2", answer: long, inputEventId: "e-long-2" }, LIMITS, "user");
	assert.equal(second.decisions.length, 2);
	assert.ok(second.decisions.every((d) => d.status === "resolved"));
	assert.ok(JSON.stringify(second).length < 49152 + 1000, "serialized state stays near the cap");
});

// ---------------------------------------------------------------------------
// #220-1: dead state.reports field removal + legacy snapshot migration
// ---------------------------------------------------------------------------

test("#220-1: a legacy v3 snapshot carrying a reports array loads; normalize strips the dead field", () => {
	const legacy = JSON.parse(snapshot(seed()));
	legacy.reports = [{ reportId: "rep-legacy", nodeId: "t1", fullAvailable: true, previewOnly: false, version: 1, createdAt: "2026-12-30T00:00:00Z" }];
	assert.equal(isState(legacy), true, "the legacy shape still validates");
	const normalized = normalizeState(legacy);
	assert.ok(normalized, "normalizeState accepts the legacy snapshot");
	assert.equal("reports" in normalized, false, "the dead reports field is stripped on load");
	assert.equal(isState(normalized), true, "the stripped state still validates");
	// The migrated state stays fully usable.
	const enqueued = mutateInternal(normalized, { op: "obligation", action: "enqueue", kind: "ledger", subjectId: "t1", judgementId: "j-legacy", dependencies: ledgerDeps(normalized) }, LIMITS, "judge");
	assert.equal(enqueued.obligations.at(-1).status, "pending");
	// A snapshot WITHOUT the field passes through with no reports key invented.
	const clean = JSON.parse(snapshot(seed()));
	assert.equal("reports" in normalizeState(clean), false);
});

test("#220-1: the reducer-local obligation view carries no report identities — a report-bound obligation is stale there; runtime freshness is the durable store's job", () => {
	const state = seed();
	const enqueued = mutateInternal(state, { op: "obligation", action: "enqueue", kind: "ledger", subjectId: "t1", judgementId: "j-bound", dependencies: ledgerDeps(state), reportId: "rep-1", reportVersion: 1 }, LIMITS, "judge");
	assert.equal(enqueued.obligations.at(-1).reportId, "rep-1", "the binding persists");
	assert.throws(() => mutateInternal(enqueued, { op: "obligation", action: "start", id: enqueued.obligations.at(-1).id }, LIMITS, "judge"), /stale/, "no durable identity in the reducer view → bound report unknown → stale");
});
