/**
 * Native goal mode as the browser sees it.
 *
 * Goal anchoring and continuation belong to the SDK (`goals/*`,
 * `modes/rpc/rpc-goal.ts`); omp-web only mirrors the state the host
 * publishes in `get_state` / `goal_updated` and sends the existing `goal`
 * wire command back. Nothing here starts a continuation or re-implements
 * goal lifecycle rules — server errors are surfaced, not pre-judged,
 * except for the client-side budget parse (the SDK validates again).
 */

export type GoalStatus = "active" | "paused" | "budget-limited" | "complete" | "dropped";

export const GOAL_STATUSES: readonly GoalStatus[] = [
  "active",
  "paused",
  "budget-limited",
  "complete",
  "dropped",
];

/** Serializable goal progress and resource budget (SDK `tools/details/goal`). */
export interface Goal {
  id: string;
  objective: string;
  status: GoalStatus;
  tokenBudget?: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

/** Host-published goal-mode state (`get_state.goal` / `goal_updated.state`). */
export interface GoalModeState {
  enabled: boolean;
  mode: "active" | "exiting";
  reason?: "completed";
  goal: Goal;
}

export type GoalAction =
  | { op: "create"; objective: string; tokenBudget?: number }
  | { op: "pause" }
  | { op: "resume" }
  | { op: "drop" }
  | { op: "get" }
  /**
   * Smart TODO completion-acked close. Deliberately NOT a `goal` wire op:
   * the SDK goal controller has no `complete` op; the host calls
   * `session.goalRuntime.completeGoalFromTool()` directly (see
   * ops/session-host/web-compat.ts `smart_todo_complete_goal`), guarded by
   * the acked payload below and idempotent by completionId.
   */
  | { op: "complete"; goalId: string; completionId: string; idempotencyKey?: string };

/** Acked completion payload recorded by the Smart TODO plugin
 *  (`buildNativeGoalCompletion`, journal entry `smart-todo-completion`). */
export interface NativeGoalCompletionPayload {
  goalId: string;
  completionId: string;
  completionVersion: number;
  attemptId?: string;
  summaryMessageId?: string;
  acknowledged: true;
  source: "smart-todo:completion-acked";
  idempotencyKey: string;
}

/** Validate an untrusted recorded completion payload. Pre-ack payloads
 *  (acknowledged !== true) and foreign sources are rejected, so a host can
 *  only close a native goal on a real plugin ack. */
export function isNativeGoalCompletionPayload(value: unknown): value is NativeGoalCompletionPayload {
  if (!isRecord(value)) return false;
  if (value.acknowledged !== true || value.source !== "smart-todo:completion-acked") return false;
  if (typeof value.goalId !== "string" || !value.goalId) return false;
  if (typeof value.completionId !== "string" || !value.completionId) return false;
  if (!Number.isInteger(value.completionVersion) || (value.completionVersion as number) < 0) return false;
  if (value.attemptId !== undefined && typeof value.attemptId !== "string") return false;
  if (value.summaryMessageId !== undefined && typeof value.summaryMessageId !== "string") return false;
  if (typeof value.idempotencyKey !== "string" || !value.idempotencyKey.startsWith(`completeGoal:${value.completionId}:`)) return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isGoalStatus(value: unknown): value is GoalStatus {
  return typeof value === "string" && (GOAL_STATUSES as readonly string[]).includes(value);
}

/** Validate an untrusted `Goal` (host state, SSE frame, command result). */
export function normalizeGoal(value: unknown): Goal | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "string" || !value.id) return undefined;
  if (typeof value.objective !== "string" || !value.objective) return undefined;
  if (!isGoalStatus(value.status)) return undefined;
  if (!isFiniteNumber(value.tokensUsed) || value.tokensUsed < 0) return undefined;
  if (!isFiniteNumber(value.timeUsedSeconds) || value.timeUsedSeconds < 0) return undefined;
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.updatedAt)) return undefined;
  if (
    value.tokenBudget !== undefined
    && (!Number.isInteger(value.tokenBudget) || (value.tokenBudget as number) <= 0)
  ) {
    return undefined;
  }
  const goal: Goal = {
    id: value.id,
    objective: value.objective,
    status: value.status,
    tokensUsed: value.tokensUsed,
    timeUsedSeconds: value.timeUsedSeconds,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
  if (typeof value.tokenBudget === "number") goal.tokenBudget = value.tokenBudget;
  return goal;
}

/**
 * Normalize a host-published goal-mode state. Returns `null` for a valid
 * "no goal" payload and `undefined` for a malformed one, so callers can
 * tell "server says no goal" from "server sent garbage — keep the old one".
 */
export function normalizeGoalState(value: unknown): GoalModeState | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.enabled !== "boolean") return undefined;
  if (value.mode !== "active" && value.mode !== "exiting") return undefined;
  const goal = normalizeGoal(value.goal);
  if (!goal) return undefined;
  return {
    enabled: value.enabled,
    mode: value.mode,
    ...(value.reason === "completed" ? { reason: "completed" as const } : {}),
    goal,
  };
}

/**
 * Normalize a `goal` command result. The controller always returns
 * `{ goal, state }`; `state` is authoritative and null when no goal
 * remains, so no bare-goal synthesis is needed.
 */
export function goalStateFromGoalResult(result: unknown): GoalModeState | null | undefined {
  if (!isRecord(result) || result.state === undefined) return undefined;
  return normalizeGoalState(result.state);
}

/**
 * Normalize a `goal_updated` SSE frame. The runtime always emits `state`
 * alongside `goal`; an absent state with a null goal means the goal was
 * cleared. Anything else is malformed and keeps the previous value.
 */
export function goalStateFromGoalUpdated(event: { goal?: unknown; state?: unknown }): GoalModeState | null | undefined {
  if (event.state !== undefined) return normalizeGoalState(event.state);
  return event.goal === null ? null : undefined;
}

/** Build the wire command for a goal action (existing `goal` seam). */
export function goalCommandForAction(action: GoalAction): Record<string, unknown> {
  const command: Record<string, unknown> = { type: "goal", op: action.op };
  if (action.op === "create") {
    command.objective = action.objective.trim();
    if (action.tokenBudget !== undefined) command.token_budget = action.tokenBudget;
  }
  return command;
}

/**
 * Parse the optional token-budget field. Empty means "no budget" (the
 * field is omitted from the command); anything that is not a positive
 * integer is rejected before the round-trip.
 */
export function parseTokenBudgetInput(
  raw: string,
): { ok: true; budget?: number } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const budget = Number(trimmed);
  if (!Number.isSafeInteger(budget) || budget <= 0) return { ok: false };
  return { ok: true, budget };
}

export function isTerminalGoalStatus(status: GoalStatus): boolean {
  return status === "complete" || status === "dropped";
}

/** A new goal may be created when none exists or the previous one finished. */
export function canCreateGoal(state: GoalModeState | null): boolean {
  return !state || isTerminalGoalStatus(state.goal.status);
}

export function canPauseGoal(state: GoalModeState | null): boolean {
  return state?.goal.status === "active" || state?.goal.status === "budget-limited";
}

export function canResumeGoal(state: GoalModeState | null): boolean {
  return state?.goal.status === "paused";
}

export function canDropGoal(state: GoalModeState | null): boolean {
  return Boolean(state) && !isTerminalGoalStatus(state!.goal.status);
}

export function goalStatusLabelKey(status: GoalStatus): string {
  return `goalControl.status.${status}`;
}

export interface GoalUsageParts {
  used: number;
  budget?: number;
  remaining?: number;
}

export function goalUsageParts(goal: Goal): GoalUsageParts {
  if (goal.tokenBudget !== undefined) {
    return { used: goal.tokensUsed, budget: goal.tokenBudget, remaining: Math.max(0, goal.tokenBudget - goal.tokensUsed) };
  }
  return { used: goal.tokensUsed };
}

/** `m:ss` below an hour, `h:mm:ss` at or above it. */
export function formatGoalElapsed(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return h > 0 ? `${h}:${mm}:${String(s).padStart(2, "0")}` : `${mm}:${String(s).padStart(2, "0")}`;
}

/**
 * Map a server goal error to a localizable key. Exact SDK strings only;
 * anything else returns `null` and the raw message is shown verbatim.
 */
export function goalErrorKey(raw: string): string | null {
  const message = raw.trim();
  if (message === "Exit plan mode before starting a goal.") return "goalControl.errorPlanMode";
  if (message.startsWith("A goal is already active.")) return "goalControl.errorAlreadyActive";
  if (message === "Resume or drop the paused goal before creating another.") return "goalControl.errorPausedExists";
  if (message === "No paused goal to resume.") return "goalControl.errorNoPaused";
  if (message === "objective is required when op=create") return "goalControl.errorObjectiveRequired";
  if (message === "token_budget must be a positive integer when provided") return "goalControl.errorTokenBudget";
  if (message === "Goal mode is disabled (goal.enabled).") return "goalControl.errorDisabled";
  if (message === "Goal mode is unavailable in a --no-tools session.") return "goalControl.errorNoTools";
  if (message.startsWith("Unknown goal op:")) return "goalControl.errorUnknownOp";
  return null;
}
