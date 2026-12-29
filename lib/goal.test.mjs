import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canCreateGoal,
  canDropGoal,
  canPauseGoal,
  canResumeGoal,
  formatGoalElapsed,
  goalCommandForAction,
  goalErrorKey,
  goalStateFromGoalResult,
  goalStateFromGoalUpdated,
  goalUsageParts,
  normalizeGoal,
  normalizeGoalState,
  parseTokenBudgetInput,
} from "./goal.ts";

const baseGoal = {
  id: "goal-1",
  objective: "Migrate joysort2026 from x86 to arm64/Jetson",
  status: "active",
  tokensUsed: 1200,
  timeUsedSeconds: 65,
  createdAt: 1000,
  updatedAt: 2000,
};

const stateFor = (goal, overrides = {}) => ({
  enabled: true,
  mode: "active",
  goal,
  ...overrides,
});

test("normalizeGoalState accepts null and a well-formed state", () => {
  assert.equal(normalizeGoalState(null), null);
  const normalized = normalizeGoalState(stateFor(baseGoal));
  assert.equal(normalized?.goal.objective, baseGoal.objective);
  assert.equal(normalized?.enabled, true);
  assert.equal(normalized?.goal.tokenBudget, undefined);
});

test("normalizeGoalState keeps an optional positive tokenBudget", () => {
  const normalized = normalizeGoalState(stateFor({ ...baseGoal, tokenBudget: 5000 }));
  assert.equal(normalized?.goal.tokenBudget, 5000);
});

test("normalizeGoalState rejects malformed payloads instead of guessing", () => {
  assert.equal(normalizeGoalState({ ...stateFor(baseGoal), enabled: "yes" }), undefined);
  assert.equal(normalizeGoalState({ ...stateFor(baseGoal), mode: "paused" }), undefined);
  assert.equal(normalizeGoalState(stateFor({ ...baseGoal, status: "running" })), undefined);
  assert.equal(normalizeGoalState(stateFor({ ...baseGoal, objective: "" })), undefined);
  assert.equal(normalizeGoalState(stateFor({ ...baseGoal, tokensUsed: -1 })), undefined);
  assert.equal(normalizeGoalState(stateFor({ ...baseGoal, tokenBudget: 0 })), undefined);
  assert.equal(normalizeGoalState(stateFor({ ...baseGoal, tokenBudget: 1.5 })), undefined);
  assert.equal(normalizeGoalState({ enabled: true, mode: "active" }), undefined);
  assert.equal(normalizeGoalState("active"), undefined);
});

test("normalizeGoal validates the bare goal shape", () => {
  assert.equal(normalizeGoal(baseGoal)?.id, "goal-1");
  assert.equal(normalizeGoal({ ...baseGoal, createdAt: Number.NaN }), undefined);
  assert.equal(normalizeGoal(null), undefined);
});

test("goalStateFromGoalResult uses state and maps no-goal to null", () => {
  assert.equal(goalStateFromGoalResult({ goal: null, state: null }), null);
  const fromState = goalStateFromGoalResult({ goal: { ...baseGoal, status: "paused" }, state: stateFor(baseGoal) });
  assert.equal(fromState?.goal.status, "active");
  // No state field = malformed for this controller; never synthesize.
  assert.equal(goalStateFromGoalResult({ goal: baseGoal }), undefined);
  assert.equal(goalStateFromGoalResult({}), undefined);
  assert.equal(goalStateFromGoalResult(null), undefined);
});

test("goalStateFromGoalUpdated: state wins, absent state + null goal clears", () => {
  assert.equal(goalStateFromGoalUpdated({ goal: baseGoal, state: stateFor(baseGoal) })?.goal.id, "goal-1");
  assert.equal(goalStateFromGoalUpdated({ goal: null, state: null }), null);
  assert.equal(goalStateFromGoalUpdated({ goal: null }), null);
  // Absent state with a live goal, or a malformed state, keeps the old value.
  assert.equal(goalStateFromGoalUpdated({ goal: baseGoal }), undefined);
  assert.equal(goalStateFromGoalUpdated({ goal: baseGoal, state: { enabled: true } }), undefined);
  assert.equal(goalStateFromGoalUpdated({}), undefined);
});

test("goalCommandForAction emits the existing wire shape only", () => {
  assert.deepEqual(
    goalCommandForAction({ op: "create", objective: "  Ship it  ", tokenBudget: 4000 }),
    { type: "goal", op: "create", objective: "Ship it", token_budget: 4000 },
  );
  const noBudget = goalCommandForAction({ op: "create", objective: "Ship it" });
  assert.deepEqual(noBudget, { type: "goal", op: "create", objective: "Ship it" });
  assert.ok(!("token_budget" in noBudget));
  assert.deepEqual(goalCommandForAction({ op: "pause" }), { type: "goal", op: "pause" });
  assert.deepEqual(goalCommandForAction({ op: "get" }), { type: "goal", op: "get" });
});

test("parseTokenBudgetInput: empty is no budget, only positive integers pass", () => {
  assert.deepEqual(parseTokenBudgetInput(""), { ok: true });
  assert.deepEqual(parseTokenBudgetInput("  "), { ok: true });
  assert.deepEqual(parseTokenBudgetInput(" 250 "), { ok: true, budget: 250 });
  for (const raw of ["0", "-3", "1.5", "abc", "1e3", "12,000", "9007199254740993"]) {
    assert.deepEqual(parseTokenBudgetInput(raw), { ok: false }, raw);
  }
});

test("action predicates follow the SDK status machine", () => {
  const byStatus = (status) => stateFor({ ...baseGoal, status });
  assert.deepEqual(
    [canCreateGoal, canPauseGoal, canResumeGoal, canDropGoal].map((fn) => fn(null)),
    [true, false, false, false],
  );
  assert.deepEqual(
    [canCreateGoal, canPauseGoal, canResumeGoal, canDropGoal].map((fn) => fn(byStatus("active"))),
    [false, true, false, true],
  );
  assert.deepEqual(
    [canCreateGoal, canPauseGoal, canResumeGoal, canDropGoal].map((fn) => fn(byStatus("paused"))),
    [false, false, true, true],
  );
  assert.deepEqual(
    [canCreateGoal, canPauseGoal, canResumeGoal, canDropGoal].map((fn) => fn(byStatus("budget-limited"))),
    [false, true, false, true],
  );
  for (const status of ["complete", "dropped"]) {
    assert.deepEqual(
      [canCreateGoal, canPauseGoal, canResumeGoal, canDropGoal].map((fn) => fn(byStatus(status))),
      [true, false, false, false],
      status,
    );
  }
});

test("goalErrorKey maps exact SDK messages and leaves the rest raw", () => {
  assert.equal(goalErrorKey("Exit plan mode before starting a goal."), "goalControl.errorPlanMode");
  assert.equal(goalErrorKey("A goal is already active. Drop it before creating another."), "goalControl.errorAlreadyActive");
  assert.equal(goalErrorKey("No paused goal to resume."), "goalControl.errorNoPaused");
  assert.equal(goalErrorKey("token_budget must be a positive integer when provided"), "goalControl.errorTokenBudget");
  assert.equal(goalErrorKey("Goal mode is unavailable in a --no-tools session."), "goalControl.errorNoTools");
  assert.equal(goalErrorKey("Unknown goal op: frobnicate"), "goalControl.errorUnknownOp");
  assert.equal(goalErrorKey("provider exploded"), null);
});

test("formatGoalElapsed renders m:ss / h:mm:ss and clamps junk", () => {
  assert.equal(formatGoalElapsed(0), "0:00");
  assert.equal(formatGoalElapsed(65), "1:05");
  assert.equal(formatGoalElapsed(3600), "1:00:00");
  assert.equal(formatGoalElapsed(3661), "1:01:01");
  assert.equal(formatGoalElapsed(-5), "0:00");
  assert.equal(formatGoalElapsed(Number.NaN), "0:00");
});

test("goalUsageParts clamps remaining at zero", () => {
  assert.deepEqual(goalUsageParts(baseGoal), { used: 1200 });
  assert.deepEqual(goalUsageParts({ ...baseGoal, tokenBudget: 1000 }), { used: 1200, budget: 1000, remaining: 0 });
});
