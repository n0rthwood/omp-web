import assert from "node:assert/strict";
import test from "node:test";

const I = await import("../src/input.ts");
const P = await import("../src/protocol.ts");

const T0 = "2026-12-30T00:00:00Z";
const active = (inputId = "", seq = 0) => I.defaultActiveControl(inputId, seq);
const mkState = (extra = {}) => I.createInputState(active(), extra);

function ingest(state, args) {
	const r = I.ingestInputEvent(state, args);
	assert.equal(r.added, true, `ingest ${args.eventId ?? args.seq}`);
	return r.state;
}
function apply(state, eventId) {
	const r = I.applyInputEvent(state, eventId);
	assert.equal(r.applied, true, `apply ${eventId}: ${r.reason}`);
	return r.state;
}

// ---------------------------------------------------------------------------
// createInputEvent / dedupe
// ---------------------------------------------------------------------------

test("createInputEvent: queued, stable id, source default, deterministic generated id", () => {
	const event = I.createInputEvent({ eventId: "ev-1", seq: 1, text: "hello", messageId: "m1", arrivedAt: T0 });
	assert.equal(event.eventId, "ev-1");
	assert.equal(event.state, "queued");
	assert.equal(event.source, "owner");
	assert.equal(event.appliedAt, undefined);
	const generated = I.createInputEvent({ seq: 2, text: "hi", messageId: "m2", arrivedAt: T0, source: "sdk" });
	assert.equal(generated.eventId, "input-2-m2-2026-12-30T00-00-00Z");
	assert.equal(I.createInputEvent({ seq: 2, text: "hi", messageId: "m2", arrivedAt: T0 }).eventId, generated.eventId);
	assert.notEqual(I.createInputEvent({ seq: 3, text: "hi", messageId: "m2", arrivedAt: T0 }).eventId, generated.eventId);
});

test("createInputEvent: supplied id dedupes against existing, returning the existing object", () => {
	const existing = I.createInputEvent({ eventId: "ev-1", seq: 1, text: "original", messageId: "m1", arrivedAt: T0 });
	const again = I.createInputEvent({ eventId: "ev-1", seq: 99, text: "redelivery", messageId: "m9", arrivedAt: "2026-12-30T01:00:00Z" }, [existing]);
	assert.equal(again, existing);
	assert.equal(again.text, "original");
});

test("ingestInputEvent: duplicate eventId does not append and returns unchanged state", () => {
	let state = mkState();
	state = ingest(state, { eventId: "ev-1", seq: 1, text: "one", messageId: "m1", arrivedAt: T0 });
	const dup = I.ingestInputEvent(state, { eventId: "ev-1", seq: 1, text: "one", messageId: "m1", arrivedAt: T0 });
	assert.equal(dup.added, false);
	assert.equal(dup.state, state);
	assert.equal(dup.event, state.events[0]);
	assert.equal(dup.state.events.length, 1);
	const other = I.ingestInputEvent(state, { eventId: "ev-2", seq: 2, text: "two", messageId: "m2", arrivedAt: T0 });
	assert.equal(other.added, true);
	assert.equal(other.state.events.length, 2);
	assert.equal(state.events.length, 1, "pure: input state untouched");
});

// ---------------------------------------------------------------------------
// classifyInput
// ---------------------------------------------------------------------------

test("classifyInput: delegates pause/resume/scope/goal to protocol, normal otherwise", () => {
	assert.equal(I.classifyInput("停下来先").kind, "pause");
	assert.equal(I.classifyInput("pause").kind, "pause");
	assert.equal(I.classifyInput("继续").kind, "resume");
	assert.equal(I.classifyInput("resume").kind, "resume");
	assert.equal(I.classifyInput("写到 issue 里面修啊").kind, "scope_uncertain");
	assert.equal(I.classifyInput("put it in an issue and fix it").kind, "scope_uncertain");
	assert.equal(I.classifyInput("把这个文档作为 goal 启动 smart todo").kind, "goal");
	assert.equal(I.classifyInput("/smart-todo goal").kind, "goal");
	const normal = I.classifyInput("你自己看截图就行");
	assert.equal(normal.kind, "normal");
	assert.equal(normal.protocolKind, "none");
	assert.deepEqual(normal.barriers, []);
	assert.equal(I.classifyInput("").kind, "none");
	assert.equal(I.classifyInput("abort").kind, "abort");
	assert.equal(I.classifyInput("abort").imposesBarrier, "paused_by_owner");
});

test("classifyInput: ambiguous scope is conservative, not an auto-widened fix", () => {
	const c = I.classifyInput("写到 issue 里面修");
	assert.equal(c.kind, "scope_uncertain");
	assert.ok(c.confidence < 0.9, "ambiguous, low confidence");
	assert.equal(c.imposesBarrier, "scope_uncertain");
	assert.equal(I.classifyInput("fix it").kind, "normal", "explicit fix alone is clear scope");
	assert.equal(I.classifyInput("继续修代码").kind, "normal", "resume only when the whole text is an explicit resume");
});

test("classifyInput: resume is only explicit; vague replies are normal", () => {
	for (const text of ["嗯", "好", "ok", "继续工作", "恢复", "go ahead"]) {
		assert.equal(I.classifyInput(text).kind, text === "继续工作" || text === "恢复" || text === "go ahead" ? "resume" : "normal", text);
	}
});

test("classifyInput: context barriers for normal inputs, off wins over everything", () => {
	assert.deepEqual(I.classifyInput("do work", { mode: "paused_by_owner" }).barriers, ["paused_by_owner"]);
	assert.deepEqual(I.classifyInput("do work", { mode: "scope_uncertain" }).barriers, ["scope_uncertain"]);
	assert.deepEqual(I.classifyInput("do work", { mode: "completed" }).barriers, ["completed"]);
	assert.deepEqual(I.classifyInput("do work", { mode: "active", planMode: true }).barriers, ["plan_mode"]);
	assert.deepEqual(I.classifyInput("do work", { mode: "active", summaryFailed: true }).barriers, ["summaryFailed"]);
	assert.equal(I.classifyInput("pause", { enabled: false }).kind, "off");
	assert.equal(I.classifyInput("pause", { noStart: true }).kind, "off");
	assert.deepEqual(I.classifyInput("pause", { enabled: false }).barriers, ["off"]);
});

test("classifyInput: goal while a goal is active is a goal-change request requiring confirmation", () => {
	const change = I.classifyInput("把这个文档作为 goal 启动 smart todo", { activeGoalId: "goal-1" });
	assert.equal(change.kind, "goal");
	assert.equal(change.goalChangeRequest, true);
	assert.equal(change.requiresOnboardingConfirmation, true);
	assert.deepEqual(change.barriers, ["onboarding_confirmation"]);
	const fresh = I.classifyInput("把这个文档作为 goal 启动 smart todo");
	assert.equal(fresh.requiresOnboardingConfirmation, true, "every goal start goes through onboarding");
	assert.equal(fresh.goalChangeRequest, false);
});

// ---------------------------------------------------------------------------
// transitionControl
// ---------------------------------------------------------------------------

test("transitionControl: transitions from every mode", () => {
	assert.equal(I.transitionControl(active(), { type: "pause", inputId: "e1", seq: 1 }).mode, "paused_by_owner");
	assert.equal(I.transitionControl(active(), { type: "abort", inputId: "e1", seq: 1 }).mode, "paused_by_owner");
	assert.equal(I.transitionControl(active(), { type: "scope_uncertain", inputId: "e1", seq: 1 }).mode, "scope_uncertain");
	assert.equal(I.transitionControl(active(), { type: "complete", inputId: "e1", seq: 1 }).mode, "completed");
	assert.equal(I.transitionControl(active(), { type: "goal", newGoalWhileActive: true, inputId: "e1", seq: 1 }).mode, "paused_by_owner");
	assert.equal(I.transitionControl(active(), { type: "goal", inputId: "e1", seq: 1 }).mode, "active");

	const paused = I.transitionControl(active(), { type: "pause", inputId: "e1", seq: 1 });
	assert.equal(I.transitionControl(paused, { type: "resume", inputId: "e2", seq: 2 }).mode, "active");
	assert.equal(I.transitionControl(paused, { type: "scope_uncertain", inputId: "e2", seq: 2 }).mode, "paused_by_owner", "pause outranks scope");
	assert.equal(I.transitionControl(paused, { type: "scope_clarified", inputId: "e2", seq: 2 }).mode, "paused_by_owner", "clarification does not resume");

	const scope = I.transitionControl(active(), { type: "scope_uncertain", inputId: "e1", seq: 1 });
	assert.equal(I.transitionControl(scope, { type: "scope_clarified", inputId: "e2", seq: 2 }).mode, "active");
	assert.equal(I.transitionControl(scope, { type: "resume", inputId: "e2", seq: 2 }).mode, "scope_uncertain", "resume alone does not clarify scope");
	assert.equal(I.transitionControl(scope, { type: "pause", inputId: "e2", seq: 2 }).mode, "paused_by_owner");
	assert.equal(I.transitionControl(scope, { type: "complete", inputId: "e2", seq: 2 }).mode, "completed");

	const completed = I.transitionControl(active(), { type: "complete", inputId: "e1", seq: 1 });
	assert.equal(I.transitionControl(completed, { type: "resume", inputId: "e2", seq: 2 }).mode, "completed", "resume does not restart a completed goal");
	assert.equal(I.transitionControl(completed, { type: "reopen", inputId: "e2", seq: 2 }).mode, "active");
	assert.equal(I.transitionControl(completed, { type: "pause", inputId: "e2", seq: 2 }).mode, "paused_by_owner");
	assert.equal(I.transitionControl(completed, { type: "scope_uncertain", inputId: "e2", seq: 2 }).mode, "scope_uncertain");
	assert.equal(I.transitionControl(completed, { type: "goal", inputId: "e2", seq: 2 }).mode, "completed");
	assert.equal(I.transitionControl(completed, { type: "normal" }), completed, "no-op returns the same control");
});

test("transitionControl: allowed/forbidden lists follow the mode; plan mode and summaryFailed only tighten lists", () => {
	const paused = I.transitionControl(active(), { type: "pause", inputId: "e1", seq: 1 });
	assert.deepEqual(paused.allowedActions, ["answer_owner", "record_only", "resume_explicit"]);
	assert.ok(paused.forbiddenActions.includes("auto_continue"));
	assert.ok(paused.forbiddenActions.includes("auto_dispatch"));
	assert.ok(paused.forbiddenActions.includes("native_continuation"));
	const scope = I.transitionControl(active(), { type: "scope_uncertain", inputId: "e1", seq: 1 });
	assert.ok(scope.forbiddenActions.includes("widen_scope"));
	const completed = I.transitionControl(active(), { type: "complete", inputId: "e1", seq: 1 });
	assert.ok(completed.forbiddenActions.includes("restart_goal"));
	const plan = I.transitionControl(active(), { type: "plan_mode_enter", inputId: "e1", seq: 1 });
	assert.equal(plan.mode, "active");
	assert.ok(plan.forbiddenActions.includes("dispatch"));
	assert.equal(I.transitionControl(plan, { type: "plan_mode_exit", inputId: "e2", seq: 2 }).mode, "active");
	assert.deepEqual(I.transitionControl(plan, { type: "plan_mode_exit", inputId: "e2", seq: 2 }).forbiddenActions, []);
	const failed = I.transitionControl(active(), { type: "summary_failed", inputId: "e1", seq: 1 });
	assert.equal(failed.mode, "active");
	assert.ok(failed.forbiddenActions.includes("auto_summary_retry"));
});

// ---------------------------------------------------------------------------
// applyInputEvent / barriers
// ---------------------------------------------------------------------------

test("applyInputEvent: normal applies, watermark advances over applied only", () => {
	let state = mkState();
	state = ingest(state, { eventId: "n1", seq: 1, text: "do the work", messageId: "m1", arrivedAt: T0 });
	state = ingest(state, { eventId: "n2", seq: 2, text: "more work", messageId: "m2", arrivedAt: T0 });
	assert.equal(state.inputWatermark, 0, "queued does not advance the watermark");
	state = apply(state, "n1");
	assert.equal(state.inputWatermark, 1);
	assert.equal(state.events.find((e) => e.eventId === "n1").state, "applied");
	assert.equal(state.events.find((e) => e.eventId === "n2").state, "queued");
	const again = I.applyInputEvent(state, "n1");
	assert.equal(again.applied, false);
	assert.equal(again.reason, "already_applied");
	assert.equal(again.state, state);
	assert.equal(I.applyInputEvent(state, "missing").reason, "not_found");
});

test("applyInputEvent: pause then old-task results are recorded only — normal inputs blocked, no auto wake", () => {
	let state = mkState({ autoContinueAvailable: true });
	state = ingest(state, { eventId: "p1", seq: 1, text: "暂停", messageId: "m1", arrivedAt: T0 });
	state = ingest(state, { eventId: "r1", seq: 2, text: "old task result arrived", messageId: "m2", arrivedAt: T0 });
	state = apply(state, "p1");
	assert.equal(state.control.mode, "paused_by_owner");
	const blocked = I.applyInputEvent(state, "r1");
	assert.equal(blocked.applied, false);
	assert.equal(blocked.reason, "control_barrier:paused_by_owner");
	assert.equal(blocked.state, state, "blocked apply is a no-op");
	assert.equal(blocked.state.events.find((e) => e.eventId === "r1").state, "queued", "result stays queued/recorded, not consumed as work");
	assert.equal(I.nextActionPriority({ control: state.control, autoContinueAvailable: true, hasOwnerInput: true }).action, "paused_by_owner");
	assert.ok(!I.controlAllowsAutoContinue(state.control));
});

test("applyInputEvent: a queued (unapplied) pause already blocks later normal inputs", () => {
	let state = mkState();
	state = ingest(state, { eventId: "n1", seq: 1, text: "do work", messageId: "m1", arrivedAt: T0 });
	state = ingest(state, { eventId: "p1", seq: 2, text: "pause", messageId: "m2", arrivedAt: T0 });
	state = ingest(state, { eventId: "n2", seq: 3, text: "more work", messageId: "m3", arrivedAt: T0 });
	state = apply(state, "p1");
	assert.equal(state.control.mode, "paused_by_owner");
	assert.equal(I.applyInputEvent(state, "n1").applied, false);
	assert.equal(I.applyInputEvent(state, "n2").applied, false);
});

test("applyInputEvent: explicit resume clears a pause; vague replies do not", () => {
	let state = mkState();
	state = ingest(state, { eventId: "p1", seq: 1, text: "pause", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "p1");
	assert.equal(state.control.mode, "paused_by_owner");
	state = ingest(state, { eventId: "v1", seq: 2, text: "嗯", messageId: "m2", arrivedAt: T0 });
	assert.equal(I.applyInputEvent(state, "v1").applied, false, "vague reply is a normal input, blocked while paused");
	state = ingest(state, { eventId: "r1", seq: 3, text: "继续", messageId: "m3", arrivedAt: T0 });
	state = apply(state, "r1");
	assert.equal(state.control.mode, "active");
	assert.equal(I.controlAllowsNormalApply(state.control), true);
});

test("applyInputEvent: ambiguous scope enters scope_uncertain and blocks normal work", () => {
	let state = mkState();
	state = ingest(state, { eventId: "s1", seq: 1, text: "写到 issue 里面修啊", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "s1");
	assert.equal(state.control.mode, "scope_uncertain");
	state = ingest(state, { eventId: "n1", seq: 2, text: "fix the code now", messageId: "m2", arrivedAt: T0 });
	assert.equal(I.applyInputEvent(state, "n1").applied, false);
	assert.equal(I.applyInputEvent(state, "n1").reason, "control_barrier:scope_uncertain");
});

test("applyInputEvent: goal change while active pauses for onboarding; goal with no active goal leaves control", () => {
	let state = mkState({ activeGoalId: "goal-1" });
	state = ingest(state, { eventId: "g1", seq: 1, text: "把这个文档作为 goal 启动 smart todo", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "g1");
	assert.equal(state.control.mode, "paused_by_owner");
	assert.match(state.control.reason, /onboarding confirmation/);

	let fresh = mkState();
	fresh = ingest(fresh, { eventId: "g1", seq: 1, text: "/smart-todo goal", messageId: "m1", arrivedAt: T0 });
	fresh = apply(fresh, "g1");
	assert.equal(fresh.control.mode, "active");
});

// ---------------------------------------------------------------------------
// withdrawInputEvent / recompute
// ---------------------------------------------------------------------------

test("withdrawInputEvent: withdrawing a pause recomputes, releases queued input, preserves budget", () => {
	const budget = { judgeCalls: 3, autoActions: 2, wakesSent: 1 };
	let state = mkState({ budget });
	state = ingest(state, { eventId: "n1", seq: 1, text: "do work", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "n1");
	state = ingest(state, { eventId: "p1", seq: 2, text: "pause", messageId: "m2", arrivedAt: T0 });
	state = apply(state, "p1");
	assert.equal(state.control.mode, "paused_by_owner");
	assert.equal(state.inputWatermark, 2);
	state = ingest(state, { eventId: "n2", seq: 3, text: "queued work", messageId: "m3", arrivedAt: T0 });
	assert.deepEqual(I.releasableInputs(state), []);

	const result = I.withdrawInputEvent(state, "p1");
	assert.equal(result.withdrawn, true);
	assert.equal(result.state.control.mode, "active", "recomputed from remaining inputs, not restored snapshot");
	assert.equal(result.state.events.find((e) => e.eventId === "p1").state, "withdrawn");
	assert.equal(result.state.inputWatermark, 1, "watermark re-derived from remaining applied inputs");
	assert.deepEqual(result.releasable.map((e) => e.eventId), ["n2"], "queued input behind the withdrawn pause is released");
	assert.equal(result.state.events.find((e) => e.eventId === "n2").state, "queued", "release does not apply internally");
	assert.equal(result.state.budget, budget, "budget object untouched");
	assert.deepEqual(result.state.budget, { judgeCalls: 3, autoActions: 2, wakesSent: 1 });
	// The released event now applies.
	assert.equal(I.applyInputEvent(result.state, "n2").applied, true);
});

test("withdrawInputEvent: withdrawing a queued pause restores the previous control", () => {
	let state = mkState();
	state = ingest(state, { eventId: "n1", seq: 1, text: "do work", messageId: "m1", arrivedAt: T0 });
	state = ingest(state, { eventId: "p1", seq: 2, text: "pause", messageId: "m2", arrivedAt: T0 });
	state = ingest(state, { eventId: "n2", seq: 3, text: "more work", messageId: "m3", arrivedAt: T0 });
	state = apply(state, "p1");
	assert.equal(state.control.mode, "paused_by_owner");
	const result = I.withdrawInputEvent(state, "p1");
	assert.equal(result.state.control.mode, "active");
	assert.deepEqual(result.releasable.map((e) => e.eventId), ["n1", "n2"], "both queued inputs releasable in seq order");
	assert.equal(result.state.inputWatermark, 0);
});

test("withdrawInputEvent: withdrawn input cannot be re-applied; withdraw is idempotent", () => {
	let state = mkState();
	state = ingest(state, { eventId: "n1", seq: 1, text: "do work", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "n1");
	const withdrawn = I.withdrawInputEvent(state, "n1");
	assert.equal(withdrawn.withdrawn, true);
	assert.equal(I.applyInputEvent(withdrawn.state, "n1").applied, false);
	assert.equal(I.applyInputEvent(withdrawn.state, "n1").reason, "withdrawn");
	const again = I.withdrawInputEvent(withdrawn.state, "n1");
	assert.equal(again.withdrawn, false);
	assert.equal(again.reason, "already_withdrawn");
	assert.equal(again.state, withdrawn.state);
	assert.equal(I.withdrawInputEvent(state, "missing").reason, "not_found");
});

test("withdrawInputEvent: withdrawing a scope input restores active; withdrawing a normal input keeps pause", () => {
	let state = mkState();
	state = ingest(state, { eventId: "s1", seq: 1, text: "写到 issue 里面修", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "s1");
	assert.equal(I.withdrawInputEvent(state, "s1").state.control.mode, "active");

	let paused = mkState();
	paused = ingest(paused, { eventId: "n1", seq: 1, text: "do work", messageId: "m1", arrivedAt: T0 });
	paused = apply(paused, "n1");
	paused = ingest(paused, { eventId: "p1", seq: 2, text: "pause", messageId: "m2", arrivedAt: T0 });
	paused = apply(paused, "p1");
	assert.equal(I.withdrawInputEvent(paused, "n1").state.control.mode, "paused_by_owner", "pause remains: recompute, not snapshot restore");
});

// ---------------------------------------------------------------------------
// nextActionPriority
// ---------------------------------------------------------------------------

test("nextActionPriority: every §5.3 row wins over all lower rows", () => {
	const all = {
		enabled: true, control: active(), planMode: true, abort: true, summaryFailed: true,
		completed: true, autoContinueAvailable: true, hasOwnerInput: true,
	};
	assert.equal(I.nextActionPriority({ ...all, enabled: false }).action, "off/--no-start");
	assert.equal(I.nextActionPriority({ ...all, control: { ...active(), mode: "paused_by_owner" } }).action, "paused_by_owner");
	assert.equal(I.nextActionPriority({ ...all, control: { ...active(), mode: "scope_uncertain" } }).action, "scope_uncertain");
	assert.equal(I.nextActionPriority({ ...all, planMode: true, abort: true, summaryFailed: true }).action, "plan_mode");
	assert.equal(I.nextActionPriority({ ...all, planMode: false, abort: true, summaryFailed: true }).action, "abort/user_stop");
	assert.equal(I.nextActionPriority({ ...all, planMode: false, abort: false, summaryFailed: true, completed: false }).action, "summaryFailed");
	assert.equal(I.nextActionPriority({ ...all, planMode: false, abort: false, summaryFailed: false, completed: true }).action, "completed");
	assert.equal(I.nextActionPriority({ ...all, planMode: false, abort: false, summaryFailed: false, completed: false }).action, "auto_continue/reflect/churn");
	assert.equal(I.nextActionPriority({ ...all, planMode: false, abort: false, summaryFailed: false, completed: false, autoContinueAvailable: false }).action, "owner_wake");
});

test("nextActionPriority: ranks follow CONTROL_PRIORITY and barriers beat auto work", () => {
	const rows = [
		[{ enabled: false }, "off/--no-start"],
		[{ control: { ...active(), mode: "paused_by_owner" }, autoContinueAvailable: true }, "paused_by_owner"],
		[{ control: { ...active(), mode: "scope_uncertain" }, autoContinueAvailable: true }, "scope_uncertain"],
		[{ planMode: true, autoContinueAvailable: true }, "plan_mode"],
		[{ userStop: true, summaryFailed: true }, "abort/user_stop"],
		[{ summaryState: "failed", completed: true }, "summaryFailed"],
		[{ control: { ...active(), mode: "completed" }, autoContinueAvailable: true }, "completed"],
		[{ autoContinueAvailable: true, hasOwnerInput: true }, "auto_continue/reflect/churn"],
		[{ hasOwnerInput: true }, "owner_wake"],
	];
	for (const [input, expected] of rows) {
		const result = I.nextActionPriority(input);
		assert.equal(result.action, expected, JSON.stringify(input));
		assert.equal(result.priority, expected);
		assert.equal(result.rank, P.CONTROL_PRIORITY.indexOf(expected));
		assert.ok(result.reason.length > 0);
	}
	assert.deepEqual(
		rows.map(([input]) => I.nextActionPriority(input).action),
		[...P.CONTROL_PRIORITY],
	);
});

test("nextActionPriority: quiescent/budget-exhausted blocks auto-continue and idles", () => {
	const result = I.nextActionPriority({ autoContinueAvailable: true, budgetExhausted: true });
	assert.equal(result.action, "none");
	assert.match(result.reason, /budget exhausted/);
	assert.equal(I.nextActionPriority({}).action, "none");
});
