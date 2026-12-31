import assert from "node:assert/strict";
import test from "node:test";

const S = await import("../src/scheduler.ts");
const P = await import("../src/protocol.ts");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const T0 = "2026-12-30T00:00:00.000Z";
const plus = (base, ms) => new Date(new Date(base).getTime() + ms).toISOString();

const control = (mode) => ({
	mode, setBy: "owner", inputId: "in-1", seq: 1, reason: "fixture",
	allowedActions: [], forbiddenActions: [],
});

const committedView = (over = {}) => ({
	sessionId: "s1", branchId: "b1", controlVersion: 1, inputWatermark: 5,
	goalId: "g1", goalVersion: 2, requirementVersion: 3, evidenceVersion: 4,
	threadVersion: 2, completionVersion: 0,
	reports: { "rep-a": 1, "rep-b": 1 },
	...over,
});

const acceptanceObligation = (over = {}) => {
	const state = committedView();
	const dependencies = S.bindDependencies("acceptance", state);
	return {
		id: "acceptance:node-a#5.0", kind: "acceptance", subjectId: "node-a",
		reportId: "rep-a", reportVersion: 1,
		judgementId: "j-acceptance-a",
		dependencies, status: "pending", attempts: 0, history: [], ...over,
	};
};

const freshCycle = (over = {}) => ({
	cycleId: "c1", startedBy: "owner_input",
	maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3,
	maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8,
	noProgress: 0, wakesSent: 0, judgeRetries: 0, judgeCalls: 0, rejudgeCalls: 0,
	autoActions: 0, actionsSent: [], ...over,
});

const snapshot = (v) => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------
// 1. Dependency validation: B updating while A is in flight must not stale A
// ---------------------------------------------------------------------------

test("in-flight acceptance survives unrelated B updates; commit re-checks only its bound scope", () => {
	const ob = { ...acceptanceObligation(), status: "running", attempts: 1 };
	// B's node completed and business moved on while A's judgement runs —
	// neither counter is bound by A's dependency.
	const during = committedView({ businessVersion: 7, nodeVersion: 9 });
	const flight = S.validateObligationDependencies(ob, during, { at: "flight" });
	assert.equal(flight.fresh, true);
	assert.equal(flight.reason, "in_flight_identity_ok");
	assert.deepEqual(flight.diff, []);
	// At commit the full bound check runs: still fresh, same verdict.
	const commit = S.validateObligationDependencies(ob, during, { at: "commit" });
	assert.equal(commit.fresh, true);
	assert.equal(commit.reason, "ok");
	assert.equal(commit.scope, "current_input");
	// The default phase for a running obligation is flight.
	assert.equal(S.validateObligationDependencies(ob, during).fresh, true);
	// A pending obligation validates at commit by default.
	const pending = acceptanceObligation();
	assert.equal(S.validateObligationDependencies(pending, during).fresh, true);
});

test("commit after a newer owner input records the older input scope instead of discarding silently", () => {
	const ob = { ...acceptanceObligation(), status: "running", attempts: 1 };
	const afterInput = committedView({ inputWatermark: 6 });
	const commit = S.validateObligationDependencies(ob, afterInput, { at: "commit" });
	assert.equal(commit.fresh, false);
	assert.equal(commit.reason, "input_superseded");
	assert.equal(commit.scope, "preceded_current_input");
	// Still in flight it stays valid — release/commit decides, not B.
	assert.equal(S.validateObligationDependencies(ob, afterInput, { at: "flight" }).fresh, true);
});

test("A stales only on its own report changing, never on another report changing", () => {
	const ob = acceptanceObligation();
	const otherReportChanged = committedView({ reports: { "rep-a": 1, "rep-b": 2 } });
	assert.equal(S.validateObligationDependencies(ob, otherReportChanged).fresh, true);
	const ownReportChanged = committedView({ reports: { "rep-a": 2, "rep-b": 1 } });
	const verdict = S.validateObligationDependencies(ob, ownReportChanged);
	assert.equal(verdict.fresh, false);
	assert.equal(verdict.reason, "report_changed");
	assert.deepEqual(verdict.diff, [{ field: "report:rep-a", bound: 1, current: 2 }]);
});

test("draft plan review stays fresh until committed; goal change stales it with a diff", () => {
	const draftView = { sessionId: "s1", branchId: "b1", controlVersion: 1, inputWatermark: 5, draftId: "d1", draftVersion: 3, goalId: undefined };
	const dep = S.bindDependencies("plan", draftView);
	assert.equal(dep.kind, "draft");
	const ob = { id: "plan:draft#5.0", kind: "plan", subjectId: "draft", judgementId: "j-plan", dependencies: dep, status: "running", attempts: 1, history: [] };
	const unrelated = { ...draftView, businessVersion: 12 };
	assert.equal(S.validateObligationDependencies(ob, unrelated, { at: "flight" }).reason, "in_flight_draft_identity_ok");
	assert.equal(S.validateObligationDependencies(ob, unrelated, { at: "commit" }).fresh, true);
	const revised = { ...draftView, draftVersion: 4 };
	const verdict = S.validateObligationDependencies(ob, revised, { at: "commit" });
	assert.equal(verdict.fresh, false);
	assert.equal(verdict.reason, "draft_changed");
	// A non-plan kind can never carry a draft dependency.
	const bad = { ...acceptanceObligation(), dependencies: dep };
	assert.equal(S.validateObligationDependencies(bad, draftView).fresh, false);
	assert.equal(S.validateObligationDependencies(bad, draftView).reason, "kind_dependency_mismatch");
});

test("missing kind-required bound versions are stale, and goal identity changes are fatal", () => {
	const ob = acceptanceObligation({ dependencies: { ...acceptanceObligation().dependencies, evidenceVersion: undefined } });
	const verdict = S.validateObligationDependencies(ob, committedView());
	assert.equal(verdict.fresh, false);
	assert.equal(verdict.reason, "missing_bound_version:evidenceVersion");
	const switched = S.validateObligationDependencies(acceptanceObligation(), committedView({ goalId: "g2" }));
	assert.equal(switched.fresh, false);
	assert.equal(switched.reason, "goal_identity_changed");
});

// ---------------------------------------------------------------------------
// 2. Refill: enqueue missing, requeue stale/failed/timeout, bound retries
// ---------------------------------------------------------------------------

test("refill enqueues missing required judgements with bound current dependencies, purely", () => {
	const state = {
		...committedView(),
		required: [
			{ kind: "acceptance", subjectId: "node-a", reportId: "rep-a", reportVersion: 1 },
			{ kind: "stop", subjectId: "goal" },
		],
	};
	const before = snapshot(state);
	const r = S.refillObligations(state, T0);
	assert.deepEqual(snapshot(state), before, "input untouched");
	assert.deepEqual(r.enqueued, ["acceptance:node-a#5.0", "stop:goal#5.0"]);
	assert.equal(r.obligations[0].dependencies.goalVersion, 2);
	assert.equal(r.obligations[0].dependencies.evidenceVersion, 4);
	assert.ok(r.obligations[0].dependencies.nodeVersion === undefined, "global counters are never bound");
	// Second refill sees live obligations and enqueues nothing new.
	const r2 = S.refillObligations({ ...state, obligations: r.obligations }, T0);
	assert.deepEqual(r2.enqueued, []);
	// Without a committed goal nothing can bind.
	const orphan = S.refillObligations({ ...committedView(), goalId: undefined, required: [{ kind: "stop", subjectId: "goal" }] }, T0);
	assert.deepEqual(orphan.enqueued, []);
	assert.deepEqual(orphan.unenqueued, [{ kind: "stop", subjectId: "goal", reason: "no_committed_goal" }]);
});

test("refill alone releases a wedged in-flight judgement past its timeout and requeues it", () => {
	const started = S.applyJudgementStart({ obligations: [acceptanceObligation()] }, "acceptance:node-a#5.0", { now: T0, timeoutMs: 1000 });
	assert.equal(started.ok, true);
	const timeoutAt = started.obligations[0].timeoutAt;
	assert.equal(timeoutAt, plus(T0, 1000));
	const r = S.refillObligations({ ...committedView(), obligations: started.obligations, cycle: freshCycle() }, plus(T0, 2000));
	assert.deepEqual(r.released, ["acceptance:node-a#5.0"]);
	assert.equal(r.obligations[0].status, "timeout");
	const requeued = r.obligations.find((ob) => ob.status === "pending");
	assert.ok(requeued, "timed-out obligation is requeued, not dropped");
	assert.equal(requeued.attempts, 1, "attempt count carries across requeues");
	assert.equal(r.cycle.judgeRetries, 1);
	// Before the deadline nothing is released.
	const early = S.refillObligations({ ...committedView(), obligations: started.obligations, cycle: freshCycle() }, plus(T0, 500));
	assert.deepEqual(early.released, []);
});

test("failed/timeout retries are bounded, then settle into blocked/inconclusive", () => {
	// Initial attempt + maxJudgeRetries (2) retries = 3 runs; the 4th refill
	// must settle the obligation, not requeue it forever.
	let obligations = [acceptanceObligation()];
	let cycle = freshCycle();
	for (let attempt = 1; attempt <= 3; attempt++) {
		const refill = S.refillObligations({ ...committedView(), obligations, cycle }, T0);
		cycle = refill.cycle;
		const pending = refill.obligations.find((ob) => ob.subjectId === "node-a" && ob.status === "pending");
		assert.ok(pending, `attempt ${attempt}: obligation is pending before run ${attempt}`);
		const start = S.applyJudgementStart({ obligations: refill.obligations }, pending.id, { now: T0 });
		const finish = S.applyJudgementFinish({ obligations: start.obligations, cycle }, pending.id, { outcome: "failed", reason: "judge_unavailable" }, T0);
		obligations = finish.obligations;
		assert.equal(finish.ok, true);
		assert.equal(finish.released, true);
		assert.equal(finish.retryable, attempt < 3);
	}
	const settled = S.refillObligations({ ...committedView(), obligations, cycle }, T0);
	const dead = settled.obligations.find((ob) => ob.subjectId === "node-a" && ob.status === "blocked");
	assert.ok(dead, "retry limit reached: obligation is blocked, not dropped");
	assert.ok(settled.terminal.includes(dead.id));
	assert.equal(dead.terminalReason, "retry_limit_reached");
	assert.deepEqual(settled.enqueued, []);
	assert.ok(dead.history.some((h) => h.outcome === "failed"), "evidence of old failures kept");
	// thread judgements settle into inconclusive instead of blocked.
	const thread = { ...acceptanceObligation(), kind: "thread", subjectId: "t1", reportId: undefined, reportVersion: undefined, attempts: 3, dependencies: S.bindDependencies("thread", committedView()), status: "failed", history: [] };
	const r = S.refillObligations({ ...committedView(), obligations: [thread] }, T0);
	assert.equal(r.obligations[0].status, "inconclusive");
});

test("retired subjects are never requeued into pending replacements (BLOCKER 6/10)", () => {
	const done = { ...acceptanceObligation(), kind: "thread", subjectId: "d1", reportId: undefined, reportVersion: undefined, dependencies: S.bindDependencies("thread", committedView()), status: "done", attempts: 1, history: [{ event: "finished", outcome: "done" }] };
	// The apply bumped threadVersion after the obligation was bound.
	const r = S.refillObligations({ ...committedView({ threadVersion: 3 }), obligations: [done], cycle: freshCycle(), retiredSubjects: ["thread:d1"] }, T0);
	assert.deepEqual(r.enqueued, []);
	assert.deepEqual(r.rejudged, []);
	assert.equal(r.obligations[0].status, "done");
	const pending = { ...done, status: "pending" };
	const r2 = S.refillObligations({ ...committedView({ threadVersion: 3 }), obligations: [pending], cycle: freshCycle(), retiredSubjects: ["thread:d1"] }, T0);
	assert.deepEqual(r2.enqueued, []);
	assert.equal(r2.obligations[0].status, "cancelled");
	// Without the retirement, the stale done record requeues as before.
	const r3 = S.refillObligations({ ...committedView({ threadVersion: 3 }), obligations: [done], cycle: freshCycle() }, T0);
	assert.ok(r3.rejudged.length === 1, "non-retired stale done still requeues");
});

test("refill retires a stale pending obligation and rebinds it fresh in the same pass", () => {
	const pending = acceptanceObligation({ status: "pending", attempts: 0, subjectKey: "acceptance:node-a", candidates: ["n1", "n2"], retryCount: 1 });
	// Fresh pending: untouched.
	const fresh = S.refillObligations({ ...committedView(), obligations: [pending], cycle: freshCycle() }, T0);
	assert.equal(fresh.obligations[0].status, "pending");
	assert.deepEqual(fresh.enqueued, []);
	// Watermark moved: the stale pending record must not survive as a
	// permanent completion blocker next to a fresh replacement.
	const stale = S.refillObligations({ ...committedView({ inputWatermark: 6 }), obligations: [pending], cycle: freshCycle() }, T0);
	assert.equal(stale.obligations[0].status, "stale");
	const replacement = stale.obligations.find((ob) => ob.status === "pending");
	assert.ok(replacement, "fresh replacement enqueued");
	assert.equal(replacement.dependencies.inputWatermark, 6);
	assert.equal(replacement.subjectKey, "acceptance:node-a", "subject identity survives the rebind");
	assert.deepEqual(replacement.candidates, ["n1", "n2"]);
	assert.equal(replacement.retryCount, 1);
	assert.deepEqual(stale.enqueued, [replacement.id]);
});

test("a failed obligation that was never started is still retried (stop retry id consumed)", () => {
	const failed = acceptanceObligation({ status: "failed", attempts: 0 });
	const r = S.refillObligations({ ...committedView(), obligations: [failed], cycle: freshCycle() }, T0);
	const pending = r.obligations.find((ob) => ob.status === "pending");
	assert.ok(pending, "never-started failure requeues instead of settling terminal");
	assert.deepEqual(r.terminal, []);
});
test("refill requeues a done judgement only when its own bound scope changed (rejudge budget)", () => {
	const done = { ...acceptanceObligation(), status: "done", attempts: 1, history: [{ event: "finished", outcome: "done" }] };
	const r1 = S.refillObligations({ ...committedView(), obligations: [done], cycle: freshCycle() }, T0);
	assert.deepEqual(r1.rejudged, [], "B's world unchanged: done stays done");
	assert.equal(r1.obligations[0].status, "done");
	const r2 = S.refillObligations({ ...committedView({ reports: { "rep-a": 2, "rep-b": 1 } }), obligations: [done], cycle: freshCycle() }, T0);
	assert.equal(r2.obligations[0].status, "stale");
	const requeued = r2.obligations.find((ob) => ob.status === "pending");
	assert.ok(requeued.judgementId.startsWith("j-"));
	assert.equal(requeued.attempts, 1, "attempt count carries across the rejudge");
	assert.equal(r2.cycle.rejudgeCalls, 1);
	const history = r2.obligations[0].history;
	assert.ok(history.some((h) => h.outcome === "done"), "evidence of the old result survives");
	// At maxRejudge, a stale done judgement stays done (no new judge work).
	const capped = S.refillObligations({ ...committedView({ reports: { "rep-a": 2, "rep-b": 1 } }), obligations: [done], cycle: freshCycle({ rejudgeCalls: 4 }) }, T0);
	assert.deepEqual(capped.rejudged, []);
	assert.equal(capped.obligations[0].status, "done");
	assert.equal(capped.statusUpdates.find((u) => u.id === done.id)?.reason, "stale_but_rejudge_budget_exhausted");
	assert.equal(capped.cycle.rejudgeCalls, 4);
});

// ---------------------------------------------------------------------------
// 3. Lifecycle: distinct outcomes, old-result evidence preserved
// ---------------------------------------------------------------------------

test("start/finish lifecycle: duplicate start rejected, outcomes recorded distinctly, input pure", () => {
	const state = { obligations: [acceptanceObligation()], cycle: freshCycle() };
	const before = snapshot(state);
	const dup = S.applyJudgementStart(state, "acceptance:node-a#5.0", { now: T0 });
	assert.equal(dup.ok, true);
	const twice = S.applyJudgementStart({ obligations: dup.obligations }, "acceptance:node-a#5.0", { now: T0 });
	assert.equal(twice.ok, false);
	assert.equal(twice.reason, "not_startable:running");
	assert.deepEqual(snapshot(state), before, "input never mutated");
	const finish = S.applyJudgementFinish({ obligations: dup.obligations }, "acceptance:node-a#5.0", { outcome: "skipped", reason: "intent_resolved" }, T0);
	assert.equal(finish.obligations[0].status, "skipped");
	assert.equal(finish.released, true);
	const restarted = S.applyJudgementStart({ obligations: finish.obligations }, "acceptance:node-a#5.0", { now: T0 });
	assert.equal(restarted.ok, false, "skipped is terminal for this record; refill requeues fresh");
	const unknown = S.applyJudgementFinish(state, "nope", { outcome: "done" }, T0);
	assert.equal(unknown.ok, false);
	// cancelled (owner stop) is distinct from timeout/failed.
	const cancel = S.applyJudgementFinish({ obligations: [{ ...acceptanceObligation(), status: "running", attempts: 1 }] }, "acceptance:node-a#5.0", { outcome: "cancelled", reason: "owner_stop" }, T0);
	assert.equal(cancel.obligations[0].status, "cancelled");
});

test("a done whose dependencies went stale at commit is superseded but its result kept as evidence", () => {
	const running = { ...acceptanceObligation(), status: "running", attempts: 1 };
	const finish = S.applyJudgementFinish({ obligations: [running] }, "acceptance:node-a#5.0", {
		outcome: "done",
		fresh: false,
		reason: "report_changed_during_run",
	}, T0);
	assert.equal(finish.obligations[0].status, "stale");
	assert.equal(finish.released, true);
	assert.deepEqual(
		finish.obligations[0].history.at(-1),
		{ at: T0, event: "released", outcome: "done", reason: "report_changed_during_run" },
	);
	const realProgress = S.applyJudgementFinish(
		{ obligations: [{ ...acceptanceObligation(), status: "running", attempts: 1 }] },
		"acceptance:node-a#5.0",
		{ outcome: "done", progress: { prev: { nodeStatuses: { "node-a": "open" } }, next: { nodeStatuses: { "node-a": "done" } } } },
		T0,
	);
	assert.equal(realProgress.progressed, true);
});

// ---------------------------------------------------------------------------
// 4. Partial/final share one judgementId; findings add/replace/revoke
// ---------------------------------------------------------------------------

test("partial and final verdicts of one judgement merge by (judgementId, findingKey)", () => {
	const r = S.refillObligations({ ...committedView(), required: [{ kind: "acceptance", subjectId: "node-a", reportId: "rep-a", reportVersion: 1, judgementId: "j-shared" }] }, T0);
	const ob = r.obligations[0];
	assert.equal(ob.judgementId, "j-shared");
	const key = P.findingKey("does node-a meet its acceptance criteria?", "node-a");
	let findings = P.mergeFinding({}, { judgementId: ob.judgementId, question: "does node-a meet its acceptance criteria?", subject: "node-a", operation: "add", status: "provisional", value: "gap: edge case" });
	assert.equal(findings[key].status, "provisional");
	// add on an existing key is a no-op (never append-only)
	findings = P.mergeFinding(findings, { judgementId: ob.judgementId, question: "does node-a meet its acceptance criteria?", subject: "node-a", operation: "add", status: "final", value: "different" });
	assert.equal(findings[key].value, "gap: edge case");
	findings = P.mergeFinding(findings, { judgementId: ob.judgementId, question: "does node-a meet its acceptance criteria?", subject: "node-a", operation: "replace", status: "final", value: "met" });
	assert.deepEqual([findings[key].status, findings[key].value], ["final", "met"]);
	// final flipping a partial agent gap to owner revokes the provisional record
	findings = P.mergeFinding(findings, { judgementId: ob.judgementId, question: "does node-a meet its acceptance criteria?", subject: "node-a", operation: "revoke", status: "final" });
	assert.ok(!(key in findings));
	// a different finding under the same judgementId is untouched by the revoke
	let two = P.mergeFinding({}, { judgementId: ob.judgementId, question: "q2", subject: "node-a", operation: "add", status: "final", value: "v2" });
	two = P.mergeFinding(two, { judgementId: ob.judgementId, question: "does node-a meet its acceptance criteria?", subject: "node-a", operation: "revoke", status: "final" });
	assert.equal(two[P.findingKey("q2", "node-a")].value, "v2");
});

// ---------------------------------------------------------------------------
// 5. Cycle: budget monotonic, no-progress limit, quiescent stays quiescent
// ---------------------------------------------------------------------------

test("no-change verdicts hit the no-progress limit and go quiescent; only new owner input reopens", () => {
	let state = { control: control("active"), workPhase: "waiting_judge", cycle: S.startCycle({}, { kind: "owner_input", eventId: "e1" }).cycle };
	assert.equal(S.canAutoAdvance(state, T0).allowed, true);
	for (let i = 0; i < 3; i++) {
		const wake = S.recordWake(state, "judge", { progress: false, prev: { inputWatermark: 5 }, next: { inputWatermark: 5 } });
		state = { ...state, cycle: wake.cycle };
	}
	assert.equal(state.cycle.noProgress, 3);
	assert.deepEqual([state.cycle.judgeCalls, state.cycle.wakesSent], [3, 0]);
	const gate = S.canAutoAdvance(state, T0);
	assert.equal(gate.allowed, false);
	assert.equal(gate.reason, "budget_exhausted:noProgress");
	assert.equal(gate.suggestPhase, "quiescent");
	// Internal churn cannot resurrect the cycle.
	for (const kind of ["judge_result", "report", "reconcile", "wake", "reopen"]) {
		const r = S.startCycle(state, { kind });
		assert.equal(r.started, false);
		assert.equal(r.cycle.noProgress, 3);
	}
	const stillDead = S.recordWake(state, "judge", { progress: false });
	assert.equal(S.canAutoAdvance({ ...state, cycle: stillDead.cycle }, T0).allowed, false);
	// A real owner input opens a new cycle; the system may advance again.
	const next = S.startCycle(state, { kind: "owner_input", eventId: "e2" });
	assert.notEqual(next.cycle.cycleId, "c1");
	assert.equal(next.cycle.noProgress, 0);
	const reopened = S.canAutoAdvance({ ...state, cycle: next.cycle, workPhase: "executing" }, T0);
	assert.equal(reopened.allowed, true);
});

test("real progress resets noProgress only, never the other budgets", () => {
	const base = { control: control("active"), cycle: freshCycle({ wakesSent: 7, judgeRetries: 2 }) };
	const w = S.recordWake(base, "wake", { progress: true });
	assert.deepEqual([w.cycle.noProgress, w.cycle.wakesSent, w.cycle.judgeRetries], [0, 8, 2]);
	assert.equal(w.exhausted, true, "the wake cap still binds despite progress");
	assert.equal(w.exhaustedReason, "budget_exhausted:maxAutoWakes");
});

test("reopen never starts a cycle and never resets budget", () => {
	const spent = freshCycle({ wakesSent: 5, noProgress: 2, cycleId: "c9" });
	const r = S.startCycle({ cycle: spent }, { kind: "reopen" });
	assert.equal(r.started, false);
	assert.deepEqual(r.cycle, spent);
	for (const kind of ["judge_result", "report", "reconcile", "wake"]) {
		assert.deepEqual(S.startCycle({ cycle: spent }, { kind }).cycle, spent);
	}
	// goal_change does open one.
	assert.equal(S.startCycle({ cycle: spent }, { kind: "goal_change", eventId: "g" }).started, true);
});

test("judge-only loop stops at maxJudgeCalls without any wake; owner input reopens", () => {
	let state = { control: control("active"), workPhase: "waiting_judge", cycle: S.startCycle({}, { kind: "owner_input", eventId: "j1" }).cycle };
	// progress:true keeps noProgress from tripping first, isolating judgeCalls.
	for (let i = 0; i < 12; i++) {
		const w = S.recordWake(state, "judge", { progress: true });
		state = { ...state, cycle: w.cycle };
		assert.equal(S.canAutoAdvance(state, T0).allowed, i < 11, `judge ${i + 1} of 12`);
		assert.equal(w.exhausted, i === 11);
	}
	assert.deepEqual([state.cycle.judgeCalls, state.cycle.wakesSent], [12, 0]);
	const gate = S.canAutoAdvance(state, T0);
	assert.equal(gate.reason, "budget_exhausted:maxJudgeCalls");
	assert.equal(gate.suggestPhase, "quiescent");
	// Reopen / internal churn cannot reset judgeCalls.
	assert.deepEqual(S.startCycle(state, { kind: "reopen" }).cycle, state.cycle);
	const next = S.startCycle(state, { kind: "owner_input", eventId: "j2" });
	assert.equal(next.cycle.judgeCalls, 0);
	assert.equal(S.canAutoAdvance({ ...state, cycle: next.cycle, workPhase: "waiting_judge" }, T0).allowed, true);
});

test("rejudge and auto-action caps refuse auto-advance on their own lines", () => {
	const base = { control: control("active"), workPhase: "executing" };
	assert.equal(S.canAutoAdvance({ ...base, cycle: freshCycle({ rejudgeCalls: 3 }) }, T0).allowed, true);
	const rejudged = S.canAutoAdvance({ ...base, cycle: freshCycle({ rejudgeCalls: 4 }) }, T0);
	assert.equal(rejudged.allowed, false);
	assert.equal(rejudged.reason, "budget_exhausted:maxRejudge");
	const acted = S.recordWake({ cycle: freshCycle({ autoActions: 7 }) }, "action", { progress: true });
	assert.equal(acted.cycle.autoActions, 8);
	assert.equal(acted.exhausted, true);
	assert.equal(acted.exhaustedReason, "budget_exhausted:maxAutoActions");
	assert.equal(S.canAutoAdvance({ ...base, cycle: acted.cycle }, T0).allowed, false);
});

test("the 8-wake cap exhausts the cycle and the system stays quiescent without new input", () => {
	let state = { control: control("active"), workPhase: "executing", cycle: S.startCycle({}, { kind: "owner_input", eventId: "w1" }).cycle };
	for (let i = 0; i < 8; i++) {
		const w = S.recordWake(state, "wake", { progress: true, actionId: `a${i}` });
		state = { ...state, cycle: w.cycle };
		assert.equal(S.canAutoAdvance(state, T0).allowed, i < 7);
	}
	assert.equal(state.cycle.wakesSent, 8);
	assert.equal(state.cycle.actionsSent.length, 8);
	const gate = S.canAutoAdvance(state, T0);
	assert.equal(gate.allowed, false);
	assert.equal(gate.reason, "budget_exhausted:maxAutoWakes");
	assert.equal(gate.suggestPhase, "quiescent");
	// recordWake beyond the cap cannot un-exhaust it.
	const extra = S.recordWake(state, "wake", { progress: true });
	assert.equal(S.canAutoAdvance({ ...state, cycle: extra.cycle }, T0).allowed, false);
	// and no new input means it stays put.
	assert.equal(S.canAutoAdvance({ ...state, workPhase: "quiescent" }, T0).reason, "phase_quiescent");
});

// ---------------------------------------------------------------------------
// 6. Control gates: pause/scope/completed/plan-mode/abort/summaryFailed
// ---------------------------------------------------------------------------

test("pause blocks auto-advance and both continuations; resume needs owner input", () => {
	const base = { control: control("active"), workPhase: "executing", cycle: freshCycle({ noProgress: 5 }) };
	// noProgress 5 of limit 3 is already exhausted — use a fresh budget line-up.
	const alive = { ...base, cycle: freshCycle() };
	assert.equal(S.canAutoAdvance(alive, T0).allowed, true);
	const paused = { ...alive, control: control("paused_by_owner") };
	assert.equal(S.canAutoAdvance(paused, T0).allowed, false);
	assert.equal(S.canAutoAdvance(paused, T0).reason, "paused_by_owner");
	assert.equal(S.canAutoAdvance({ ...alive, control: control("scope_uncertain") }, T0).reason, "scope_uncertain");
	assert.equal(S.canAutoAdvance({ ...alive, control: control("completed") }, T0).reason, "completed");
	assert.equal(S.canAutoAdvance({ ...alive, planMode: true }, T0).reason, "plan_mode");
	assert.equal(S.canAutoAdvance({ ...alive, userStop: true }, T0).reason, "abort_user_stop");
	assert.equal(S.canAutoAdvance({ ...alive, summaryFailed: true }, T0).reason, "summary_failed");
	assert.equal(S.canAutoAdvance({ ...alive, onboardingActive: true }, T0).reason, "onboarding_active");
	assert.equal(S.canAutoAdvance({ ...alive, cycle: undefined }, T0).reason, "no_cycle");
	assert.equal(S.canAutoAdvance({ ...alive, workPhase: "waiting_owner" }, T0).reason, "waiting_owner_no_repeat");
	assert.equal(S.canAutoAdvance({ ...alive, workPhase: "waiting_judge", judgementRunning: true }, T0).reason, "waiting_judge_inflight_no_duplicate_wake");
	assert.equal(S.canAutoAdvance({ ...alive, workPhase: "waiting_judge", judgementRunning: false }, T0).allowed, true);
});

// ---------------------------------------------------------------------------
// 7. Unique continuation arbitration
// ---------------------------------------------------------------------------

test("at most one mechanism continues; gate states suppress everything including native", () => {
	const candidates = [
		{ id: "ext-1", source: "extension_prompt" },
		{ id: "native-1", source: "native_goal_continuation" },
		{ id: "plug-1", source: "plugin_auto_continue" },
	];
	const alive = { control: control("active"), workPhase: "executing", cycle: freshCycle() };
	const win = S.arbitrateContinuation(alive, candidates);
	assert.equal(win.winner.id, "plug-1", "plugin path outranks native when allowed");
	assert.deepEqual(win.suppressed.map((s) => [s.id, s.reason]), [
		["native-1", "superseded_by:plug-1"],
		["ext-1", "superseded_by:plug-1"],
	]);
	assert.deepEqual(S.arbitrateContinuation(alive, []).suppressed, []);
	for (const [state, reason] of [
		[{ ...alive, control: control("paused_by_owner") }, "paused_by_owner"],
		[{ ...alive, control: control("scope_uncertain") }, "scope_uncertain"],
		[{ ...alive, control: control("completed") }, "completed"],
		[{ ...alive, summaryFailed: true }, "summary_failed"],
		[{ ...alive, cycle: freshCycle({ noProgress: 3 }) }, "budget_exhausted:noProgress"],
		[{ ...alive, workPhase: "quiescent" }, "phase_quiescent"],
		[{ ...alive, workPhase: "blocked" }, "phase_blocked"],
	]) {
		const arb = S.arbitrateContinuation(state, candidates);
		assert.deepEqual(arb.winner, undefined);
		assert.deepEqual(arb.suppressed.map((s) => s.reason), [reason, reason, reason]);
	}
});

// ---------------------------------------------------------------------------
// 8. Refill respects the exhausted judge budget instead of requeueing forever
// ---------------------------------------------------------------------------

test("refill does not requeue once the cycle's judge budget is spent", () => {
	const failed = { ...acceptanceObligation(), status: "failed", attempts: 1, history: [] };
	const exhausted = freshCycle({ judgeRetries: 2 });
	const r = S.refillObligations({ ...committedView(), obligations: [failed], cycle: exhausted }, T0);
	assert.deepEqual(r.enqueued, []);
	assert.equal(r.obligations[0].status, "blocked");
	assert.equal(r.cycle.judgeRetries, 2, "no further retry consumption");
});

// ---------------------------------------------------------------------------
// 9. Waiting-owner scopes: a thread blocks only its own scope
// ---------------------------------------------------------------------------

test("deriveWorkPhase: unrelated pending work keeps the phase executing despite a waiting_owner thread", () => {
	const waiting = [{ id: "d1", status: "waiting_owner", nodeId: "t1" }];
	assert.equal(S.deriveWorkPhase({ decisions: waiting, obligations: [{ kind: "acceptance", subjectId: "t2", status: "pending" }] }), "executing");
	assert.equal(S.deriveWorkPhase({ decisions: waiting, openNodeIds: ["t1", "t2"] }), "executing");
	assert.equal(S.deriveWorkPhase({ decisions: waiting, obligations: [{ kind: "acceptance", subjectId: "t1", status: "pending" }] }), "waiting_owner", "the decision's own scope is blocked");
	assert.equal(S.deriveWorkPhase({ decisions: waiting }), "waiting_owner");
	assert.equal(S.deriveWorkPhase({ decisions: waiting, obligations: [{ kind: "acceptance", subjectId: "t2", status: "running" }] }), "waiting_judge");
	assert.equal(S.deriveWorkPhase({ decisions: [{ id: "d2", status: "waiting_agent" }] }), "waiting_agent");
	assert.equal(S.deriveWorkPhase({}), "quiescent");
});

test("waiting_owner gate: unrelated runnable work is allowed, its own scope is not", () => {
	const base = { control: control("active"), workPhase: "waiting_owner", cycle: freshCycle(), decisions: [{ id: "d1", status: "waiting_owner", nodeId: "t1" }] };
	assert.equal(S.canAutoAdvance(base, T0).reason, "waiting_owner_no_repeat");
	assert.equal(S.canAutoAdvance({ ...base, obligations: [{ kind: "acceptance", subjectId: "t2", status: "pending" }] }, T0).allowed, true);
	assert.equal(S.canAutoAdvance({ ...base, openNodeIds: ["t2"] }, T0).allowed, true);
	assert.equal(S.canAutoAdvance({ ...base, obligations: [{ kind: "acceptance", subjectId: "t1", status: "pending" }] }, T0).reason, "waiting_owner_no_repeat");
});
