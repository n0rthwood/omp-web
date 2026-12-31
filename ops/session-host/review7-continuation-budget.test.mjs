// BLOCKER 10 regression: the host's native-continuation arbiter must
// enforce the SAME auto-advance/cycle budget the plugin scheduler
// enforces (evaluateGates / cycleExhausted). Once the cycle budget is
// exhausted the plugin refuses to auto-advance, and the host must not
// continue the native goal past it — even when every other Smart TODO
// gate is clear.
import assert from "node:assert/strict";
import test from "node:test";
import { smartTodoAllowsNativeContinuation } from "./web-compat.ts";

const stateEntry = (data) => ({ type: "custom", customType: "smart-todo-state", data });
const baseState = {
	disabled: false,
	onboarding: null,
	control: { mode: "active" },
	nodes: [{ id: "t0", status: "in_progress" }],
	completion: { summaryFailed: false },
};
const cycle = (over = {}) => ({
	cycleId: "c1", startedBy: "owner_input",
	maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3, maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8,
	noProgress: 0, wakesSent: 0, judgeRetries: 0, judgeCalls: 0, rejudgeCalls: 0, autoActions: 0,
	actionsSent: [],
	...over,
});

test("BLOCKER 10: native continuation stops when the wake budget is exhausted", () => {
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle() })]), true, "a fresh cycle continues");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ wakesSent: 7 }) })]), true, "one wake left");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ wakesSent: 8 }) })]), false, "wakesSent == maxAutoWakes exhausts the budget");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ maxAutoWakes: 2, wakesSent: 2 }) })]), false, "a lowered budget binds too");
});

test("BLOCKER 10: every exhausted budget line blocks native continuation, like the scheduler", () => {
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ noProgress: 3 }) })]), false, "noProgress");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ judgeRetries: 2 }) })]), false, "judgeRetries");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ judgeCalls: 12 }) })]), false, "judgeCalls");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ rejudgeCalls: 4 }) })]), false, "rejudgeCalls");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle({ autoActions: 8 }) })]), false, "autoActions");
});

test("BLOCKER 10: no cycle, null cycle or garbage cycle never blocks; other gates still do", () => {
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry(baseState)]), true, "no cycle recorded: no budget to enforce");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: null })]), true);
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: "garbage" })]), true);
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle(), disabled: true })]), false, "the disabled gate is unchanged");
	assert.equal(smartTodoAllowsNativeContinuation([stateEntry({ ...baseState, cycle: cycle(), control: { mode: "paused_by_owner" } })]), false, "the control gate is unchanged");
	assert.equal(smartTodoAllowsNativeContinuation([]), true, "no journalled state = no arbiter");
});
