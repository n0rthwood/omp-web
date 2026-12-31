import assert from "node:assert/strict";
import test from "node:test";
import {
	applyVerdict,
	completionBlockers,
	goalVerificationForState,
	isState,
	mutate,
	mutateInternal,
	syncGoal,
} from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const node = (state, id) => state.nodes.find((n) => n.id === id);
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params, limits = LIMITS) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, limits, "judge") : mutate(state, params, limits, "agent");
const verdict = (state, kind, output, meta = {}, limits = LIMITS) => applyVerdict(state, kind, output, meta, limits);
const checked = (state) => { assert.equal(isState(state), true); return state; };

function nativeSeed(objective = "Evaluate moving joysort2026 to Jetson") {
	return syncGoal(undefined, { id: "goal-1", objective, status: "active" });
}
function withRequirements(state = nativeSeed()) {
	return verdict(state, "ledger", {
		add: [
			{ text: "Find a way to switch to Jetson", quote: "find a way to switch" },
			{ text: "Results must match the 5060", quote: "results must match the 5060" },
		],
		reasoning: "Both are stated by the owner.",
	}, { source: { kind: "goal" } }).state;
}
/** t1 subgoal with tasks t1.1, t1.2; t2 task. */
function tree() {
	return agent(withRequirements(), {
		op: "init",
		items: [
			{ ref: "bench", title: "Benchmark both platforms", kind: "subgoal", purpose: "Know the real gap", serves: ["R1"] },
			{ title: "Run Jetson benchmark", parentId: "bench" },
			{ title: "Run 5060 benchmark", parentId: "bench" },
			{ title: "Check result parity", serves: ["R2"], acceptance: "Same detections on both" },
		],
	});
}
function verifiedParams(state, requirementId = "R1") {
	return {
		requirementId, kind: "deliverable", status: "verified", verifiedBy: "evidence",
		verifiedAt: "2026-12-30T00:00:00Z",
		validForGoalVersion: state.versions.goalVersion,
		validForEvidenceVersion: state.versions.evidenceVersion,
		requirementVersion: state.versions.requirementVersion,
		evidenceRefs: [{ id: "bench", kind: "artifact", locator: "bench.log" }],
	};
}
/** Single leaf t1, requirement R1 met and verified, completion acked. */
function ackedSingleLeaf() {
	let state = agent(undefined, { op: "init", goal: "Plugin goal", items: [{ title: "Only task" }] });
	state = agent(state, { op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	state = agent(state, { op: "done", id: "t1", evidence: "e" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "p95 12 ms", nodes: ["t1"] });
	state = agent(state, { op: "verification", ...verifiedParams(state) });
	const requested = agent(state, { op: "completion", action: "request", now: "2026-12-30T00:00:00Z" });
	const accepted = agent(requested, { op: "completion", action: "host_accepted", attemptId: "a1", runId: "run-1" });
	return agent(accepted, { op: "completion", action: "ack", completionId: accepted.completion.completionId, attemptId: "a1", runId: "run-1", summaryMessageId: "s1" });
}

test("R3: a clean stop done verdict closes its subject without a model done call", () => {
	const state = tree();
	const out = verdict(state, "stop", { verdict: "done", reasoning: "parity checked on 200 frames", gaps: [], decisions: [] }, { subject: "t2" });
	assert.deepEqual(out.applied, ["stop t2: done → completed"]);
	assert.equal(node(out.state, "t2").status, "completed");
	assert.equal(node(out.state, "t2").verdictId, out.state.verdicts.at(-1).id);
	assert.equal(node(out.state, "t2").evidence, "parity checked on 200 frames");
	assert.equal(out.state.verdicts.at(-1).conclusion, "done: t2 closed");
});

test("R3: stop done with gaps, decisions, open descendants or the root does not close", () => {
	const withGaps = verdict(tree(), "stop", { verdict: "done", reasoning: "r", gaps: [{ title: "x", purpose: "p" }], decisions: [] }, { subject: "t2" });
	assert.equal(node(withGaps.state, "t2").status, "pending");
	assert.deepEqual(withGaps.dropped, ["stop: gaps ignored on verdict done"]);

	const withDecision = verdict(tree(), "stop", { verdict: "done", reasoning: "r", gaps: [], decisions: [{ question: "Ship?", why: "w" }] }, { subject: "t2" });
	assert.equal(node(withDecision.state, "t2").status, "pending");
	assert.equal(withDecision.state.decisions.length, 1, "the owner obligation is still filed");

	const parent = verdict(tree(), "stop", { verdict: "done", reasoning: "r", gaps: [], decisions: [] }, { subject: "t1" });
	assert.equal(node(parent.state, "t1").status, "pending");
	assert.match(parent.dropped[0], /open descendants t1\.1, t1\.2/);

	const root = verdict(tree(), "stop", { verdict: "done", reasoning: "r", gaps: [], decisions: [] }, { subject: "t0" });
	assert.equal(node(root.state, "t0").status, "in_progress");
	assert.match(root.dropped[0], /root closes only through goal completion/);

	const noSubject = verdict(tree(), "stop", { verdict: "done", reasoning: "r", gaps: [], decisions: [] });
	assert.deepEqual(noSubject.applied, []);
	assert.equal(node(noSubject.state, "t1").status, "pending");
});

test("R3: acceptance achieved still closes its subject and cascades to the parent", () => {
	let state = tree();
	state = agent(state, { op: "done", id: "t1.1", evidence: "ran" });
	const out = verdict(state, "acceptance", { achieved: true, reasoning: "purpose reached", method_ok: true, gaps: [] }, { subject: "t1.2" });
	assert.equal(node(out.state, "t1.2").status, "completed");
	// Both children are terminal now: R4 closes t1 in the same commit.
	assert.equal(node(out.state, "t1").status, "completed");
	assert.match(node(out.state, "t1").evidence, /all children closed: t1\.1 \(completed\), t1\.2 \(completed\)/);
});

test("R4: all children terminal auto-closes the parent and cascades up", () => {
	let state = agent(withRequirements(), {
		op: "init",
		items: [
			{ ref: "outer", title: "Outer", kind: "subgoal", purpose: "outer purpose" },
			{ ref: "inner", title: "Inner", kind: "subgoal", purpose: "inner purpose", parentId: "outer" },
			{ title: "Leaf A", parentId: "inner" },
			{ title: "Leaf B", parentId: "inner" },
			{ title: "Sibling", parentId: "outer" },
		],
	});
	assert.deepEqual([node(state, "t1"), node(state, "t1.1"), node(state, "t1.1.1"), node(state, "t1.1.2"), node(state, "t1.2")].map((n) => n.id), ["t1", "t1.1", "t1.1.1", "t1.1.2", "t1.2"]);
	state = agent(state, { op: "done", id: "t1.1.1", evidence: "a" });
	assert.equal(node(state, "t1.1").status, "pending", "one open child keeps the inner parent open");
	state = agent(state, { op: "done", id: "t1.1.2", evidence: "b" });
	assert.equal(node(state, "t1.1").status, "completed", "inner parent auto-closes");
	assert.match(node(state, "t1.1").evidence, /all children closed: t1\.1\.1 \(completed\), t1\.1\.2 \(completed\)/);
	assert.equal(node(state, "t1").status, "pending", "outer still waits on its sibling");
	state = agent(state, { op: "drop", id: "t1.2", rationale: "not needed" });
	assert.equal(node(state, "t1").status, "completed", "closure cascades to the outer parent");
	assert.match(node(state, "t1").evidence, /all children closed: t1\.1 \(completed\), t1\.2 \(dropped\)/);
});

test("R4: a pending obligation on a child blocks the parent auto-close", () => {
	let state = tree();
	const deps = {
		kind: "committed", sessionId: "s1", branchId: "b1", goalId: state.goalId,
		goalVersion: state.versions.goalVersion, requirementVersion: state.versions.requirementVersion,
		evidenceVersion: state.versions.evidenceVersion,
		threadVersion: state.versions.threadVersion, controlVersion: state.versions.controlVersion,
		inputWatermark: state.versions.inputWatermark,
	};
	state = agent(state, { op: "obligation", action: "enqueue", kind: "acceptance", subjectId: "t1.1", judgementId: "j1", dependencies: deps });
	state = agent(state, { op: "done", id: "t1.1", evidence: "ran" });
	state = agent(state, { op: "done", id: "t1.2", evidence: "ran" });
	assert.equal(node(state, "t1").status, "pending", "the pending obligation keeps the parent open");
	state = agent(state, { op: "obligation", action: "stale", id: "ob1" });
	assert.equal(node(state, "t1").status, "completed", "settling the obligation lets the scan close the parent");
});

test("R5: adding under a completed parent reopens the chain and invalidates verification", () => {
	let state = tree();
	state = agent(state, { op: "done", id: "t1.1", evidence: "ran" });
	state = agent(state, { op: "done", id: "t1.2", evidence: "ran" });
	assert.equal(node(state, "t1").status, "completed");
	state = agent(state, { op: "done", id: "t2", evidence: "ran" });
	let before = agent(state, { op: "req_met", id: "R1", evidence: "measured", nodes: ["t1.1"] });
	before = agent(before, { op: "req_met", id: "R2", evidence: "parity", nodes: ["t2"] });
	before = agent(before, { op: "verification", ...verifiedParams(before, "R1") });
	before = agent(before, { op: "verification", ...verifiedParams(before, "R2") });
	assert.equal(goalVerificationForState(before).state, "satisfied");
	const added = checked(agent(before, { op: "add", parentId: "t1", title: "Follow-up measurement", purpose: "Close the gap" }));
	assert.equal(node(added, "t1").status, "pending", "the completed parent reopens");
	assert.equal(node(added, "t1.3").status, "pending");
	assert.ok(added.versions.evidenceVersion > before.versions.evidenceVersion, "evidenceVersion bump stales the record");
	assert.ok(added.verifications.every((v) => v.validForEvidenceVersion < added.versions.evidenceVersion));
	assert.notEqual(goalVerificationForState(added).state, "satisfied");
	assert.ok(completionBlockers(added).some((line) => line.includes("no current verified record")));
});

test("R5: reopening a closed node invalidates an acked completion and completed control", () => {
	const acked = checked(ackedSingleLeaf());
	assert.equal(acked.completion.summaryState, "acked");
	assert.equal(acked.completion.acknowledged, true);
	assert.equal(acked.control.mode, "completed");
	const reopened = checked(agent(acked, { op: "reopen", id: "t1" }));
	assert.equal(node(reopened, "t1").status, "pending");
	assert.equal(reopened.completion.summaryState, "none", "stale ack cleared");
	assert.equal(reopened.completion.acknowledged, false);
	assert.equal(reopened.control.mode, "active", "completed control reopens");
});

test("R5: adding under a completed leaf invalidates an acked completion", () => {
	const acked = checked(ackedSingleLeaf());
	const added = checked(agent(acked, { op: "add", parentId: "t1", title: "Regression check", purpose: "Confirm the fix holds" }));
	assert.equal(node(added, "t1").status, "pending");
	assert.equal(node(added, "t1.1").status, "pending");
	assert.equal(added.completion.summaryState, "none");
	assert.equal(added.completion.acknowledged, false);
	assert.equal(added.control.mode, "active");
});

test("R4/R5: the root t0 never auto-closes and still needs verification plus ack", () => {
	let state = agent(undefined, {
		op: "init", goal: "Plugin goal",
		items: [
			{ ref: "bench", title: "Benchmark", kind: "subgoal", purpose: "Know the gap" },
			{ title: "Run Jetson", parentId: "bench" },
			{ title: "Check parity" },
		],
	});
	state = agent(state, { op: "req_add", text: "Results must match", quote: "results must match", source: "goal" });
	state = agent(state, { op: "done", id: "t1.1", evidence: "ran" });
	assert.equal(node(state, "t1").status, "completed", "child auto-closes");
	state = agent(state, { op: "done", id: "t2", evidence: "ran" });
	assert.equal(node(state, "t0").status, "in_progress", "root stays open with all children terminal");
	assert.throws(() => agent(state, { op: "done", id: "t0", evidence: "all done" }), /cannot complete the goal/);
	assert.throws(() => agent(state, { op: "done", id: "t0", evidence: "all done" }), /requirement R1 is not met/);
});

test("explicit done remains accepted and is idempotent on auto-closed nodes", () => {
	let state = tree();
	state = agent(state, { op: "done", id: "t2", evidence: "diff is empty" });
	assert.equal(node(state, "t2").status, "completed");
	const again = checked(agent(state, { op: "done", id: "t2", evidence: "diff is empty on 200 frames" }));
	assert.equal(node(again, "t2").status, "completed");
	assert.equal(node(again, "t2").evidence, "diff is empty on 200 frames");
	assert.equal(node(again, "t2").updatedSeq, node(state, "t2").updatedSeq, "idempotent done does not move updatedSeq");
});
