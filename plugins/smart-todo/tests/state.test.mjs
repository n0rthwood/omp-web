import assert from "node:assert/strict";
import test from "node:test";
import {
	MAX_RECAP_BYTES,
	MAX_STATE_BYTES,
	MAX_STATE_WORKING_BYTES,
	applyReview as applyRawReview,
	escapeData,
	isState,
	mutate,
	recap,
	syncGoal,
} from "../src/state.ts";

const LIMITS = { maxNodes: 64, maxDepth: 4 };
const encoder = new TextEncoder();
const bytes = (s) => encoder.encode(s).length;
const node = (state, id) => state.nodes.find((n) => n.id === id);
const snapshot = (state) => JSON.stringify(state);
const applyReview = (state, fields, limits) => applyRawReview(state, {
	progress: "on_track", focus: null, apply: [], propose: [], flag: { kind: "none", note: "" }, ...fields,
}, limits);

function jetsonSeed() {
	return syncGoal(undefined, {
		id: "goal-1",
		objective: "Migrate joysort2026 from x86 to arm64/Jetson",
		status: "active",
	});
}

function jetsonInit() {
	const seeded = jetsonSeed();
	return mutate(seeded, {
		op: "init",
		items: [
			{ ref: "compat", title: "Compatibility migration", kind: "subgoal", rationale: "first-level work continues in parallel" },
			{ ref: "bench", parentId: "compat", title: "Run a benchmark" },
			{ ref: "remaining", parentId: "compat", title: "Remaining package compatibility tests" },
			{ ref: "perf", title: "Performance target", kind: "subgoal", rationale: "latency target must hold on Jetson" },
			{ ref: "baseline", parentId: "perf", title: "Benchmark baseline" },
		],
	}, LIMITS, "agent");
}

test("init creates a plugin root and allocates stable ids from refs", () => {
	const state = mutate(undefined, {
		op: "init",
		goal: "Ship the thing",
		items: [
			{ ref: "a", title: "Alpha", kind: "subgoal", rationale: "because" },
			{ ref: "b", parentId: "a", title: "Beta" },
		],
	}, LIMITS, "user");
	assert.equal(state.goal.source, "plugin");
	assert.equal(node(state, "t0").kind, "goal");
	assert.equal(node(state, "t0").status, "in_progress");
	assert.equal(node(state, "t1").title, "Alpha");
	assert.equal(node(state, "t1.1").parentId, "t1");
	assert.equal(state.seq, 1);
	assert.ok(isState(state));
});

test("init without a goal and without state throws", () => {
	assert.throws(() => mutate(undefined, { op: "init", items: [] }, LIMITS, "agent"), /requires a goal/);
});

test("init batch is atomic: bad parent, duplicate ref, forward ref, missing subgoal rationale", () => {
	const before = jetsonSeed();
	const beforeJson = snapshot(before);
	assert.throws(() => mutate(before, {
		op: "init",
		items: [{ title: "Good" }, { title: "Bad", parentId: "nope" }],
	}, LIMITS, "agent"), /unknown parentId/);
	assert.throws(() => mutate(before, {
		op: "init",
		items: [{ ref: "x", title: "One" }, { ref: "x", title: "Two" }],
	}, LIMITS, "agent"), /duplicate ref/);
	assert.throws(() => mutate(before, {
		op: "init",
		items: [{ title: "Child", parentId: "later" }, { ref: "later", title: "Parent" }],
	}, LIMITS, "agent"), /unknown parentId/);
	assert.throws(() => mutate(before, {
		op: "init",
		items: [{ title: "Sub", kind: "subgoal" }],
	}, LIMITS, "agent"), /rationale is required/);
	assert.equal(snapshot(before), beforeJson);
});

test("add respects maxDepth and maxNodes and never reuses ids", () => {
	let state = mutate(undefined, { op: "init", goal: "Deep" }, LIMITS, "agent");
	state = mutate(state, { op: "add", title: "L1" }, LIMITS, "agent");
	state = mutate(state, { op: "add", title: "L2", parentId: "t1" }, LIMITS, "agent");
	state = mutate(state, { op: "add", title: "L3", parentId: "t1.1" }, LIMITS, "agent");
	state = mutate(state, { op: "add", title: "L4", parentId: "t1.1.1" }, LIMITS, "agent");
	assert.throws(
		() => mutate(state, { op: "add", title: "L5", parentId: "t1.1.1.1" }, LIMITS, "agent"),
		/maxDepth/,
	);
	// Drop t1.1.1 then add again: next sibling id is t1.1.2, not a reuse.
	state = mutate(state, { op: "drop", id: "t1.1.1", rationale: "no longer needed" }, LIMITS, "agent");
	assert.equal(node(state, "t1.1").status, "completed");
	state = mutate(state, { op: "reopen", id: "t1.1" }, LIMITS, "agent");
	state = mutate(state, { op: "add", title: "Replacement", parentId: "t1.1" }, LIMITS, "agent");
	assert.ok(node(state, "t1.1.2"));
	assert.equal(node(state, "t1.1.2").title, "Replacement");
	assert.throws(
		() => mutate(state, { op: "add", title: "Too many" }, { maxNodes: 3, maxDepth: 4 }, "agent"),
		/maxNodes/,
	);
});

test("syncGoal seeds, maps statuses, is idempotent, and preserves history on null", () => {
	const pausedSeed = syncGoal(undefined, { id: "goal-p", objective: "Paused from the start", status: "paused" });
	assert.equal(node(pausedSeed, "t0").status, "pending");
	const active = jetsonSeed();
	assert.equal(node(active, "t0").status, "in_progress");
	assert.equal(active.goal.source, "native");
	assert.equal(active.goal.nativeGoalId, "goal-1");
	assert.equal(syncGoal(active, { id: "goal-1", objective: active.goal.text, status: "active" }), active);
	const paused = syncGoal(active, { id: "goal-1", objective: active.goal.text, status: "paused" });
	assert.equal(node(paused, "t0").status, "pending");
	assert.notEqual(paused, active);
	const done = syncGoal(paused, { id: "goal-1", objective: active.goal.text, status: "complete" });
	assert.equal(node(done, "t0").status, "completed");
	assert.equal(syncGoal(done, null), done);
	const dropped = syncGoal(active, { id: "goal-1", objective: active.goal.text, status: "dropped" });
	assert.equal(syncGoal(dropped, null), dropped);
	const changed = syncGoal(active, { id: "goal-1", objective: "Migrate joysort2026 to Jetson (revised)", status: "active" });
	assert.equal(changed.goal.text, "Migrate joysort2026 to Jetson (revised)");
	assert.equal(changed.goalHistory.length, 2);
	assert.ok(changed.seq > active.seq);
});

test("syncGoal with a different native goal id resets branches instead of inheriting them", () => {
	const withBranches = jetsonInit();
	const replaced = syncGoal(withBranches, { id: "goal-2", objective: "A different goal", status: "active" });
	assert.equal(replaced.nodes.length, 1);
	assert.equal(replaced.goal.nativeGoalId, "goal-2");
	assert.equal(replaced.focus, null);
	assert.equal(replaced.proposals.length, 0);
	assert.ok(replaced.seq > withBranches.seq);
});

test("init cannot overwrite a live native goal, but may replace a terminated one", () => {
	const active = jetsonSeed();
	assert.throws(() => mutate(active, { op: "init", goal: "Other goal" }, LIMITS, "user"), /native goal/);
	const done = syncGoal(active, { id: "goal-1", objective: active.goal.text, status: "complete" });
	const fresh = mutate(done, { op: "init", goal: "Next goal", items: [{ title: "First step" }] }, LIMITS, "user");
	assert.equal(fresh.goal.source, "plugin");
	assert.equal(fresh.goal.text, "Next goal");
	assert.equal(fresh.nodes.length, 2);
	assert.ok(fresh.seq > done.seq);
	// init without a goal on an existing native root keeps the root.
	const kept = mutate(active, { op: "init", items: [{ title: "Extra" }] }, LIMITS, "agent");
	assert.equal(kept.goal.source, "native");
	assert.equal(node(kept, "t0").title, active.goal.text);
});

test("view and no-ops return the same reference", () => {
	const state = jetsonInit();
	assert.equal(mutate(state, { op: "view" }, LIMITS, "agent"), state);
	const focused = mutate(state, { op: "focus", id: "t2.1" }, LIMITS, "agent");
	assert.equal(mutate(focused, { op: "focus", id: "t2.1" }, LIMITS, "agent"), focused);
	assert.equal(mutate(focused, { op: "start", id: "t2.1" }, LIMITS, "agent").nodes.length, state.nodes.length);
});

test("start, done, block, note and priority transitions; done rejected with open descendants", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "start", id: "t1.1" }, LIMITS, "agent");
	assert.equal(node(state, "t1.1").status, "in_progress");
	assert.throws(() => mutate(state, { op: "done", id: "t1" }, LIMITS, "agent"), /open descendants/);
	assert.throws(() => mutate(state, { op: "done", id: "t0" }, LIMITS, "agent"), /use `goal` complete/);
	state = mutate(state, { op: "block", id: "t1.1", evidence: "waiting on device" }, LIMITS, "agent");
	assert.equal(node(state, "t1.1").status, "blocked");
	assert.equal(node(state, "t1.1").evidence, "waiting on device");
	state = mutate(state, { op: "start", id: "t1.1" }, LIMITS, "agent");
	state = mutate(state, { op: "note", id: "t1.1", text: "3.1 tok/s baseline" }, LIMITS, "agent");
	assert.equal(node(state, "t1.1").evidence, "3.1 tok/s baseline");
	state = mutate(state, { op: "done", id: "t1.1", evidence: "benchmark recorded" }, LIMITS, "agent");
	assert.equal(node(state, "t1.1").status, "completed");
	assert.ok(node(state, "t1.1").completedSeq > 0);
	// Priority updates ride along with a status op.
	state = mutate(state, { op: "start", id: "t1.2", priority: "now" }, LIMITS, "agent");
	assert.equal(node(state, "t1.2").priority, "now");
	// Invalid ops throw without touching the input.
	const before = snapshot(state);
	assert.throws(() => mutate(state, { op: "done", id: "missing" }, LIMITS, "agent"), /unknown node/);
	assert.throws(() => mutate(state, { op: "start", id: "t0" }, LIMITS, "agent"), /root/);
	assert.throws(() => mutate(state, { op: "explode", id: "t1.2" }, LIMITS, "agent"), /unknown op/);
	assert.equal(snapshot(state), before);
});

test("closing the last open child auto-closes a non-root parent but not the root", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "done", id: "t1.1" }, LIMITS, "agent");
	assert.equal(node(state, "t1").status, "pending");
	state = mutate(state, { op: "done", id: "t1.2" }, LIMITS, "agent");
	assert.equal(node(state, "t1").status, "completed");
	assert.equal(node(state, "t0").status, "in_progress");
});

test("drop drops open descendants and reopen reopens closed ancestors", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "drop", id: "t1", rationale: "compatibility covered elsewhere" }, LIMITS, "agent");
	assert.equal(node(state, "t1").status, "dropped");
	assert.equal(node(state, "t1.1").status, "dropped");
	assert.equal(node(state, "t1.2").status, "dropped");
	assert.equal(node(state, "t2").status, "pending");
	assert.throws(() => mutate(state, { op: "done", id: "t1.1" }, LIMITS, "agent"), /dropped/);
	state = mutate(state, { op: "reopen", id: "t1.2" }, LIMITS, "agent");
	assert.equal(node(state, "t1.2").status, "pending");
	assert.equal(node(state, "t1").status, "pending");
	assert.equal(node(state, "t1.1").status, "dropped");
});

test("focus clears when the focused node closes and rejects terminal nodes", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "focus", id: "t1.1" }, LIMITS, "agent");
	assert.equal(state.focus, "t1.1");
	state = mutate(state, { op: "done", id: "t1.1" }, LIMITS, "agent");
	assert.equal(state.focus, null);
	assert.throws(() => mutate(state, { op: "focus", id: "t1.1" }, LIMITS, "agent"), /completed/);
});

test("applyReview applies adds and notes atomically with reviewer origin, capped at 3 adds", () => {
	const state = jetsonInit();
	const before = snapshot(state);
	const next = applyReview(state, {
		progress: "stalled",
		apply: [
			{ op: "add", ref: "opt", parentId: "t2", title: "Optimize Jetson inference performance", kind: "subgoal", rationale: "baseline 3.1x below target" },
			{ op: "note", id: "t2.1", text: "baseline 3.1 tok/s vs 10 target" },
		],
		propose: [{ op: "done", id: "t2.1", evidence: "benchmark recorded" }],
		flag: { kind: "drift", note: "work has moved away from the performance branch" },
	}, LIMITS);
	assert.equal(snapshot(state), before);
	assert.equal(node(next, "t2.2").origin, "reviewer");
	assert.equal(node(next, "t2.2").parentId, "t2");
	assert.equal(node(next, "t2.1").evidence, "baseline 3.1 tok/s vs 10 target");
	assert.equal(next.lastProgress, "stalled");
	assert.deepEqual(next.flag, { kind: "drift", note: "work has moved away from the performance branch" });
	assert.equal(next.proposals.length, 1);
	assert.equal(next.proposals[0].op, "done");
	assert.equal(next.proposals[0].nodeId, "t2.1");
	assert.ok(next.proposals[0].id);
	// Parent via earlier ref inside the same apply batch.
	const chained = applyReview(state, {
		apply: [
			{ op: "add", ref: "parent", title: "New branch", kind: "subgoal", rationale: "discovered need" },
			{ op: "add", parentId: "parent", title: "Child of new branch" },
		],
	}, LIMITS);
	assert.equal(node(chained, "t3.1").parentId, "t3");
	// >3 adds rejected, input untouched.
	assert.throws(() => applyReview(state, {
		apply: [1, 2, 3, 4].map((i) => ({ op: "add", title: `Extra ${i}` })),
	}, LIMITS), /at most 3/);
	// apply may not do status changes.
	assert.throws(() => applyReview(state, { apply: [{ op: "done", id: "t1.1" }] }, LIMITS), /only add or note/);
	assert.equal(snapshot(state), before);
});

test("applyReview never moves focus and returns the same reference when nothing changes", () => {
	const state = jetsonInit();
	assert.throws(() => applyRawReview(state, { progress: "done" }, LIMITS), /focus/);
	assert.throws(() => applyReview(state, { propose: [{ op: "done", id: "t0" }] }, LIMITS), /root/);
	assert.throws(() => applyReview(state, { apply: [{ op: "add", title: "Uncommitted" }], propose: [{ op: "done", id: "bad" }] }, LIMITS), /unknown node/);
	assert.equal(state.nodes.length, 6);
	const focused = mutate(state, { op: "focus", id: "t1.1" }, LIMITS, "agent");
	const reviewed = applyReview(focused, { focus: "t2.1", progress: "on_track" }, LIMITS);
	assert.equal(reviewed.focus, "t1.1");
	assert.equal(reviewed.lastProgress, "on_track");
	const cleared = applyReview(
		applyReview(state, { flag: { kind: "blocker", note: "blocked on hardware" } }, LIMITS),
		{ flag: { kind: "none", note: "" } }, LIMITS,
	);
	assert.equal(cleared.flag, undefined);
});

test("confirm accepts or rejects proposals; done confirm is gated on open descendants", () => {
	const state = jetsonInit();
	const proposed = applyReview(state, {
		propose: [
			{ op: "done", id: "t1", evidence: "branch finished" },
			{ op: "start", id: "t2.1" },
		],
	}, LIMITS);
	const [doneProposal, startProposal] = proposed.proposals;
	// Re-filing an already-open proposal dedups away: no change, same reference.
	assert.equal(applyReview(proposed, { propose: [{ op: "done", id: "t1" }] }, LIMITS), proposed);
	// Accepting done on t1 must fail while t1.1/t1.2 are open, and keep the proposal.
	assert.throws(() => mutate(proposed, { op: "confirm", id: doneProposal.id, accept: true }, LIMITS, "agent"), /open descendants/);
	const started = mutate(proposed, { op: "confirm", id: startProposal.id, accept: true }, LIMITS, "agent");
	assert.equal(node(started, "t2.1").status, "in_progress");
	assert.equal(started.proposals.length, 1);
	const rejected = mutate(started, { op: "confirm", id: doneProposal.id, accept: false }, LIMITS, "agent");
	assert.equal(rejected.proposals.length, 0);
	assert.throws(() => mutate(rejected, { op: "confirm", id: doneProposal.id, accept: true }, LIMITS, "agent"), /unknown proposal/);
});

test("Jetson scenario end to end (issue section 7)", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "start", id: "t1.2" }, LIMITS, "agent");
	state = applyReview(state, {
		progress: "stalled",
		apply: [
			{ op: "add", parentId: "t2", title: "Optimize Jetson inference performance", kind: "subgoal", rationale: "baseline 3.1x below target" },
			{ op: "note", id: "t2.1", text: "3.1 tok/s, target 10" },
		],
		propose: [{ op: "done", id: "t2.1", evidence: "baseline recorded" }],
	}, LIMITS);
	assert.equal(node(state, "t1.2").status, "in_progress"); // parallel branch untouched
	state = mutate(state, { op: "confirm", id: state.proposals[0].id, accept: true }, LIMITS, "agent");
	assert.equal(node(state, "t2.1").status, "completed");
	state = mutate(state, { op: "done", id: "t1.1", evidence: "benchmark recorded" }, LIMITS, "agent");
	const text = recap(state);
	assert.ok(text.startsWith("[Smart TODO rev "));
	assert.match(text, /Goal: "Migrate joysort2026 from x86 to arm64\/Jetson"/);
	assert.match(text, /Optimize Jetson inference performance/);
	assert.ok(bytes(text) <= MAX_RECAP_BYTES);
	assert.ok(isState(state));
	// Root closes only via the native goal, not via smart_todo.
	assert.throws(() => mutate(state, { op: "done", id: "t0" }, LIMITS, "agent"), /use `goal` complete/);
	const finished = syncGoal(state, { id: "goal-1", objective: state.goal.text, status: "complete" });
	assert.equal(node(finished, "t0").status, "completed");
});

test("recap diffs against previous, reports proposals/flag/progress, and stays within the UTF-8 budget", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "focus", id: "t2.1" }, LIMITS, "agent");
	const before = state;
	state = applyReview(state, {
		apply: [{ op: "add", parentId: "t2", title: "Optimize Jetson inference performance", kind: "subgoal", rationale: "baseline 3.1x below target" }],
	}, LIMITS);
	state = mutate(state, { op: "add", title: "Profile kernel launch overhead", parentId: "t2.2" }, LIMITS, "agent");
	const withReview = applyReview(state, {
		progress: "off_track",
		propose: [{ op: "done", id: "t2.1", evidence: "baseline recorded" }],
		flag: { kind: "blocker", note: "no Jetson device attached" },
	}, LIMITS);
	const text = recap(withReview, before);
	assert.ok(text.startsWith("[Smart TODO rev "));
	assert.match(text, /added t2\.2 "Optimize Jetson inference performance"/);
	assert.match(text, /added .*t2\.2\.1 "Profile kernel launch overhead"/);
	assert.match(text, /proposed p1 done t2\.1/);
	assert.match(text, /Progress: off_track/);
	assert.match(text, /Flag \(blocker, unverified reviewer note\): "no Jetson device attached"/);
	assert.match(text, /Focus: t2\.1/);
	assert.match(text, /Open proposals: p1 done t2\.1/);
	assert.ok(bytes(text) <= MAX_RECAP_BYTES);
});

test("recap collapses non-focus branches to counts and escapes control characters", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "focus", id: "t2.1" }, LIMITS, "agent");
	const text = recap(state);
	// t1 branch is collapsed to a count line only.
	assert.match(text, /t1 "Compatibility migration" 0\/2 done/);
	assert.doesNotMatch(text.split("Next:")[0], /Run a benchmark/);
	assert.match(text, /Benchmark baseline/);
	const nasty = mutate(state, { op: "add", title: "A\nB\x01C \"quoted\" \\ back" }, LIMITS, "agent");
	const escaped = recap(nasty);
	assert.doesNotMatch(escaped, /A\nB/);
	assert.ok(escaped.split("\n").some((line) => line.includes("A B C")));
	assert.equal(escapeData("x\n\ty\r\x07"), "x y");
});

test("recap hard-truncates oversized unicode trees to the byte budget", () => {
	let state = mutate(undefined, { op: "init", goal: "G".repeat(50) }, LIMITS, "user");
	for (let i = 0; i < 20; i += 1) {
		state = mutate(state, { op: "add", title: `任务 ${i} ` + "超长标题".repeat(12) }, LIMITS, "agent");
	}
	const text = recap(state);
	assert.ok(text.startsWith("[Smart TODO rev "));
	assert.ok(bytes(text) <= MAX_RECAP_BYTES, `recap is ${bytes(text)} bytes`);
});

test("state size budget rejects oversized mutations without mutating prev", () => {
	const state = mutate(undefined, { op: "init", goal: "Big" }, LIMITS, "user");
	const before = snapshot(state);
	const items = Array.from({ length: 60 }, (_, i) => ({ title: `Node ${i} ` + "x".repeat(90) }));
	assert.throws(() => mutate(state, { op: "init", items }, LIMITS, "agent"), /exceed 11264 bytes/);
	assert.equal(snapshot(state), before);
});

test("requestExcerpt is redacted when stored via the trusted argument, never as a tool param", () => {
	assert.throws(() => mutate(undefined, {
		op: "init",
		goal: "Do it",
		requestExcerpt: "please use token=supersecret123",
	}, LIMITS, "user"), /unknown field: requestExcerpt/);
	const state = mutate(undefined, {
		op: "init",
		goal: "Do it",
	}, LIMITS, "user", "please use token=supersecret123 and Bearer abc.def");
	assert.doesNotMatch(state.goal.requestExcerpt ?? "", /supersecret123/);
	assert.doesNotMatch(state.goal.requestExcerpt ?? "", /Bearer abc\.def/);
	assert.match(state.goal.requestExcerpt ?? "", /\[redacted\]/);
});

test("isState rejects tampered snapshots", () => {
	const state = jetsonInit();
	assert.ok(isState(state));
	const dup = structuredClone(state);
	dup.nodes.push(structuredClone(dup.nodes[1]));
	assert.equal(isState(dup), false);
	const badParent = structuredClone(state);
	badParent.nodes[2].parentId = "t9";
	assert.equal(isState(badParent), false);
	const badStatus = structuredClone(state);
	badStatus.nodes[1].status = "flying";
	assert.equal(isState(badStatus), false);
	const wrongParent = structuredClone(state);
	wrongParent.nodes[2].parentId = "t2"; // t1.1 must live under t1, not t2
	assert.equal(isState(wrongParent), false);
	const negativeSeq = structuredClone(state);
	negativeSeq.seq = -1;
	assert.equal(isState(negativeSeq), false);
	const badFocus = structuredClone(state);
	badFocus.focus = "t42";
	assert.equal(isState(badFocus), false);
	const badVersion = structuredClone(state);
	badVersion.version = 2;
	assert.equal(isState(badVersion), false);
	assert.equal(isState(null), false);
	assert.equal(isState({}), false);
});

test("exact issue reviewer payload: ref r1 is allocated, proposals resolve refs, focus is not auto-moved", () => {
	const state = jetsonInit();
	const next = applyReview(state, {
		progress: "stalled",
		focus: "t2.2",
		apply: [
			{ op: "add", ref: "r1", parentId: "t2", title: "Optimize Jetson inference performance", kind: "subgoal", rationale: "baseline 3.1x below target" },
			{ op: "note", id: "t2.1", text: "3.1 tok/s, target 10" },
		],
		propose: [
			{ op: "done", id: "t2.1", evidence: "baseline recorded" },
			{ op: "start", id: "r1" },
		],
		flag: { kind: "drift", note: "performance branch is being ignored" },
	}, LIMITS);
	const added = node(next, "t2.2");
	assert.equal(added?.title, "Optimize Jetson inference performance");
	assert.equal(added?.origin, "reviewer");
	assert.equal(next.focus, null); // reviewer focus is advisory only
	assert.equal(next.proposals.length, 2);
	assert.equal(next.proposals[0].op, "done");
	assert.equal(next.proposals[0].nodeId, "t2.1");
	assert.equal(next.proposals[1].op, "start");
	assert.equal(next.proposals[1].nodeId, "t2.2"); // resolved from ref r1
	assert.ok(next.proposals.every((p) => p.id));
	assert.equal(next.flag?.kind, "drift");
	// Confirming the start proposal starts the newly added node.
	const confirmed = mutate(next, { op: "confirm", id: next.proposals[1].id, accept: true }, LIMITS, "agent");
	assert.equal(node(confirmed, "t2.2").status, "in_progress");
});

test("reviewer notes never replace evidence a human already recorded", () => {
	let state = jetsonInit();
	state = mutate(state, { op: "note", id: "t2.1", text: "human: 3.1 tok/s measured on device" }, LIMITS, "agent");
	state = applyReview(state, {}, LIMITS);
	const reviewed = applyReview(state, { apply: [{ op: "note", id: "t2.1", text: "reviewer guess" }] }, LIMITS);
	assert.equal(reviewed, state);
	assert.equal(node(reviewed, "t2.1").evidence, "human: 3.1 tok/s measured on device");
});

test("direct completion expires the matching proposal and a delayed confirm cannot affect the next one", () => {
	const proposed = applyReview(jetsonInit(), { propose: [{ op: "done", id: "t1.1" }] }, LIMITS);
	const done = mutate(proposed, { op: "done", id: "t1.1" }, LIMITS, "agent");
	assert.deepEqual(done.proposals, []);
	const next = applyReview(done, { propose: [{ op: "drop", id: "t1.2", evidence: "new scope" }] }, LIMITS);
	assert.throws(() => mutate(next, { op: "confirm", id: proposed.proposals[0].id, accept: true }, LIMITS, "agent"), /unknown proposal/);
	const confirmed = mutate(next, { op: "confirm", id: next.proposals[0].id, accept: true }, LIMITS, "agent");
	assert.equal(node(confirmed, "t1.2").status, "dropped");
	assert.equal(node(confirmed, "t1").status, "completed");
	assert.ok(isState(confirmed));
});

test("oversized escaped fields cannot crowd out focus, next steps, evidence or unbalance quoting", () => {
	const seed = syncGoal(undefined, { id: "wide", objective: "&".repeat(10000), status: "active" });
	const init = mutate(seed, { op: "init", items: [{title:"测量"}, {title:"兼容"}] }, LIMITS, "agent");
	const before = mutate(init, { op: "focus", id: "t2" }, LIMITS, "agent");
	const done = mutate(before, { op: "done", id: "t1", evidence: "3.1 tok/s" }, LIMITS, "agent");
	const text = recap(done, before);
	assert.match(text, /Goal: "[^"]+"\nFocus: t2/);
	assert.match(text, /Next: t2/);
	assert.match(text, /evidence: "3.1 tok\/s"/);
	assert.ok(bytes(text) <= MAX_RECAP_BYTES);
});

test("recap diff includes completion evidence", () => {
	const before = jetsonInit();
	const after = mutate(before, { op: "done", id: "t1.1", evidence: "benchmark recorded, 3.1 tok/s" }, LIMITS, "agent");
	const text = recap(after, before);
	assert.match(text, /completed t1\.1 "Run a benchmark" \(evidence: "benchmark recorded, 3\.1 tok\/s"\)/);
});

test("escapeData neutralizes markup and format characters", () => {
	assert.equal(escapeData("<script>&\"x\""), "&lt;script&gt;&amp;\\\"x\\\"");
	assert.equal(escapeData("a​b"), "a b");
	assert.equal(escapeData("a\ufeffb"), "a b");
});

// Working ceiling measures tree content only: growth of the review-booked
// rollingSummary / spend / lastReviewSeq is charged to the 1 KiB reserve
// between MAX_STATE_WORKING_BYTES and MAX_STATE_BYTES.
function workingBytesOf(state) {
	// Tree-content size: reserved fields reset to their zero/empty baseline.
	return bytes(JSON.stringify({
		...state,
		rollingSummary: "",
		spend: { reviews: 0, inputTokens: 0, outputTokens: 0 },
		lastReviewSeq: 0,
	}));
}

// Leave enough space for a completion record but less than a full summary.
function nearFullTree() {
	let state = mutate(undefined, { op: "init", goal: "Near full" }, LIMITS, "user");
	while (bytes(snapshot(state)) < MAX_STATE_WORKING_BYTES - 300) {
		state = mutate(state, { op: "add", title: `Node ${state.nodes.length} ` + "x".repeat(48) }, LIMITS, "agent");
	}
	assert.ok(bytes(snapshot(state)) <= MAX_STATE_WORKING_BYTES - 64);
	return state;
}

test("a large node cannot spend the space reserved for review bookkeeping", () => {
	const state = nearFullTree();
	assert.ok(isState(state));
	assert.throws(() => mutate(state, { op: "add", title: "检".repeat(100) }, LIMITS, "agent"), /exceed 11264 bytes/);
});

test("focus and completion succeed on a near-full tree with a legitimately booked summary", () => {
	const booked = nearFullTree();
	// Normal case: a full 320-byte rolling summary (reviewer cap) must be
	// funded from the reserve, not from tree budget.
	booked.rollingSummary = "s".repeat(320);
	assert.ok(bytes(booked.rollingSummary) >= 300 && bytes(booked.rollingSummary) <= 320);
	booked.spend = { reviews: 3, inputTokens: 123456, outputTokens: 7890 };
	booked.lastReviewSeq = booked.seq;
	const before = snapshot(booked);
	assert.ok(workingBytesOf(booked) <= MAX_STATE_WORKING_BYTES);
	assert.ok(bytes(before) > MAX_STATE_WORKING_BYTES, "booked fields spend the reserve");
	assert.ok(bytes(before) <= MAX_STATE_BYTES);
	assert.ok(isState(booked));
	const focused = mutate(booked, { op: "focus", id: "t1" }, LIMITS, "agent");
	assert.equal(focused.focus, "t1");
	assert.equal(focused.rollingSummary, booked.rollingSummary);
	assert.deepEqual(focused.spend, booked.spend);
	const completed = mutate(booked, { op: "done", id: "t1", evidence: "measured" }, LIMITS, "agent");
	assert.equal(node(completed, "t1").status, "completed");
	assert.equal(completed.rollingSummary, booked.rollingSummary);
	assert.ok(isState(focused));
	assert.ok(isState(completed));
	assert.equal(snapshot(booked), before);
});

test("absolute cap still rejects mutations when reserved-field growth overflows 12288", () => {
	const overbooked = nearFullTree();
	overbooked.rollingSummary = "s".repeat(1400);
	const before = snapshot(overbooked);
	assert.ok(workingBytesOf(overbooked) <= MAX_STATE_WORKING_BYTES);
	assert.ok(bytes(before) > MAX_STATE_BYTES);
	assert.equal(isState(overbooked), false);
	assert.throws(() => mutate(overbooked, { op: "focus", id: "t1" }, LIMITS, "agent"), /exceed 12288 bytes/);
	assert.equal(snapshot(overbooked), before);
});

test("block on t0 is rejected for plugin roots and stays read-only for native roots", () => {
	const plugin = mutate(undefined, { op: "init", goal: "Plugin goal", items: [{ title: "Step" }] }, LIMITS, "user");
	const pluginBefore = snapshot(plugin);
	assert.throws(() => mutate(plugin, { op: "block", id: "t0" }, LIMITS, "agent"), /cannot block the root/);
	assert.equal(node(plugin, "t0").status, "in_progress");
	assert.equal(snapshot(plugin), pluginBefore);
	assert.equal(mutate(plugin, { op: "note", id: "t0", text: "still editable" }, LIMITS, "agent").nodes[0].evidence, "still editable");
	const native = jetsonSeed();
	const nativeBefore = snapshot(native);
	assert.throws(() => mutate(native, { op: "block", id: "t0" }, LIMITS, "agent"), /read-only/);
	assert.throws(() => mutate(native, { op: "start", id: "t0" }, LIMITS, "agent"), /read-only/);
	assert.equal(node(native, "t0").status, "in_progress");
	assert.equal(snapshot(native), nativeBefore);
});

test("native idempotence keeps room for a real tree after a long objective and honors mode exit", () => {
	const goal = { id: "id", objective: "长目标".repeat(5000), status: "active" };
	const seed = syncGoal(undefined, goal);
	assert.equal(syncGoal(seed, goal), seed);
	const added = mutate(seed, { op: "add", title: "measure" }, LIMITS, "agent");
	assert.ok(isState(added));
	assert.equal(syncGoal(added, null).nodes[0].status, "dropped");
	assert.equal(isState({ ...added, spend: { ...added.spend, inputTokens: -1 } }), false);
});
