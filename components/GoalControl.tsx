"use client";

import React, { useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  canCreateGoal,
  canDropGoal,
  canPauseGoal,
  canResumeGoal,
  formatGoalElapsed,
  goalErrorKey,
  goalStatusLabelKey,
  goalUsageParts,
  parseTokenBudgetInput,
  type GoalAction,
  type GoalModeState,
} from "@/lib/goal";

export interface GoalControlProps {
  /** Host-mirrored goal state; `null` = loaded, no goal. */
  goal: GoalModeState | null;
  /** True until the first host state has been mirrored. */
  goalLoading?: boolean;
  /** Goal mode refuses to start while plan mode is on; surface that here. */
  planModeEnabled?: boolean;
  /** Sends the `goal` wire command; resolves with a raw error message or null. */
  onGoalAction: (action: GoalAction) => Promise<string | null>;
}

const chipStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  padding: "3px 10px",
  border: "1px solid var(--border)",
  borderRadius: 999,
  background: "none",
  color: "var(--text-muted)",
  fontSize: 11,
  fontWeight: 600,
  letterSpacing: "0.01em",
  whiteSpace: "nowrap",
};

const buttonStyle: React.CSSProperties = {
  ...chipStyle,
  cursor: "pointer",
};

const disabledButtonStyle: React.CSSProperties = {
  ...buttonStyle,
  cursor: "not-allowed",
  opacity: 0.55,
};

function ActionButton({
  testId,
  label,
  hint,
  pending,
  disabled,
  armed,
  submit,
  onClick,
}: {
  testId: string;
  label: string;
  hint?: string;
  pending?: boolean;
  disabled?: boolean;
  armed?: boolean;
  submit?: boolean;
  onClick?: () => void;
}) {
  const isDisabled = disabled || pending;
  return (
    <button
      type={submit ? "submit" : "button"}
      data-testid={testId}
      onClick={onClick}
      disabled={isDisabled}
      aria-busy={pending || undefined}
      aria-pressed={armed || undefined}
      title={hint}
      style={isDisabled ? disabledButtonStyle : buttonStyle}
    >
      {label}
    </button>
  );
}

/**
 * Composer goal control: create / pause / resume / drop / get for the
 * native goal mode. State is mirrored from the host (get_state +
 * goal_updated); this component only renders it and sends commands.
 */
export function GoalControl({ goal, goalLoading = false, planModeEnabled = false, onGoalAction }: GoalControlProps) {
  const { t } = useI18n();
  const [formOpen, setFormOpen] = useState(false);
  const [objective, setObjective] = useState("");
  const [tokenBudgetRaw, setTokenBudgetRaw] = useState("");
  const [pendingOp, setPendingOp] = useState<GoalAction["op"] | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [errorRaw, setErrorRaw] = useState<string | null>(null);
  const [dropArmed, setDropArmed] = useState(false);

  const goalKey = goal ? `${goal.goal.id}:${goal.goal.status}` : "";
  // Reset transient UI when the mirrored goal changes (render-time
  // adjustment, not an effect).
  const [prevGoalKey, setPrevGoalKey] = useState(goalKey);
  if (prevGoalKey !== goalKey) {
    setPrevGoalKey(goalKey);
    setDropArmed(false);
    setErrorKey(null);
    setErrorRaw(null);
  }

  const showError = (message: string) => {
    const key = goalErrorKey(message);
    setErrorKey(key);
    setErrorRaw(key ? null : message);
  };

  const run = async (action: GoalAction) => {
    setPendingOp(action.op);
    try {
      const error = await onGoalAction(action);
      if (error) {
        showError(error);
        return false;
      }
      setErrorKey(null);
      setErrorRaw(null);
      return true;
    } catch (e) {
      showError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setPendingOp(null);
    }
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!objective.trim()) {
      setErrorKey("goalControl.errorObjectiveRequired");
      setErrorRaw(null);
      return;
    }
    const parsed = parseTokenBudgetInput(tokenBudgetRaw);
    if (!parsed.ok) {
      setErrorKey("goalControl.errorTokenBudget");
      setErrorRaw(null);
      return;
    }
    const ok = await run({
      op: "create",
      objective: objective.trim(),
      ...(parsed.budget !== undefined ? { tokenBudget: parsed.budget } : {}),
    });
    if (ok) {
      setFormOpen(false);
      setObjective("");
      setTokenBudgetRaw("");
    }
  };

  const handleDrop = async () => {
    if (!dropArmed) {
      setDropArmed(true);
      return;
    }
    setDropArmed(false);
    await run({ op: "drop" });
  };

  const busy = pendingOp !== null;
  const errorText = errorKey ? t(errorKey) : errorRaw;
  const errorAlert = errorText ? (
    <div
      role="alert"
      data-testid="goal-error"
      style={{ flexBasis: "100%", fontSize: 12, color: "var(--error, #dc2626)" }}
    >
      {errorText}
    </div>
  ) : null;

  const createDisabled = goalLoading || planModeEnabled || busy;
  const createHint = goalLoading
    ? t("goalControl.loading")
    : planModeEnabled
      ? t("goalControl.errorPlanMode")
      : t("goalControl.createHint");

  if (!goal || canCreateGoal(goal)) {
    return (
      <div
        data-testid="goal-control"
        role="region"
        aria-label={t("goalControl.label")}
        style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}
      >
        {formOpen ? (
          <form
            data-testid="goal-create-form"
            onSubmit={handleCreate}
            style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: "1 1 260px" }}
          >
            <label
              htmlFor="goal-objective-input"
              style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", whiteSpace: "nowrap" }}
            >
              {t("goalControl.objectiveLabel")}
            </label>
            <input
              id="goal-objective-input"
              data-testid="goal-objective-input"
              type="text"
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder={t("goalControl.objectivePlaceholder")}
              aria-label={t("goalControl.objectiveLabel")}
              disabled={busy}
              autoFocus
              style={{
                flex: "1 1 180px",
                minWidth: 120,
                maxWidth: 420,
                padding: "5px 9px",
                border: "1px solid var(--border)",
                borderRadius: 8,
                background: "var(--bg)",
                color: "var(--text)",
                fontSize: 12,
              }}
            />
            <label
              htmlFor="goal-token-budget-input"
              style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", whiteSpace: "nowrap" }}
            >
              {t("goalControl.tokenBudgetLabel")}
            </label>
            <input
              id="goal-token-budget-input"
              data-testid="goal-token-budget-input"
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={tokenBudgetRaw}
              onChange={(e) => setTokenBudgetRaw(e.target.value)}
              placeholder={t("goalControl.tokenBudgetPlaceholder")}
              aria-label={t("goalControl.tokenBudgetLabel")}
              disabled={busy}
              style={{
                width: 110,
                padding: "5px 9px",
                border: "1px solid var(--border)",
                borderRadius: 8,
                background: "var(--bg)",
                color: "var(--text)",
                fontSize: 12,
              }}
            />
            <ActionButton
              testId="goal-submit-button"
              label={t("goalControl.create")}
              pending={pendingOp === "create"}
              disabled={busy}
              submit
            />
            <button
              type="button"
              data-testid="goal-cancel-button"
              onClick={() => setFormOpen(false)}
              disabled={busy}
              style={busy ? disabledButtonStyle : buttonStyle}
            >
              {t("goalControl.cancel")}
            </button>
            {errorAlert}
          </form>
        ) : (
          <>
            <ActionButton
              testId="goal-create-button"
              label={goalLoading ? t("goalControl.loading") : t("goalControl.setGoal")}
              hint={createHint}
              pending={pendingOp === "create"}
              disabled={createDisabled}
              onClick={() => setFormOpen(true)}
            />
            {planModeEnabled && (
              <span data-testid="goal-plan-mode-note" style={{ fontSize: 11, color: "var(--text-dim)" }}>
                {t("goalControl.errorPlanMode")}
              </span>
            )}
            {/* Journal-only sessions mirror no host state; Refresh brings
                the host up and restores the authoritative goal. */}
            <ActionButton
              testId="goal-refresh-button"
              label={t("goalControl.refresh")}
              pending={pendingOp === "get"}
              disabled={goalLoading || busy}
              onClick={() => void run({ op: "get" })}
            />
            {errorAlert}
          </>
        )}
      </div>
    );
  }

  const { goal: current } = goal;
  const usage = goalUsageParts(current);
  return (
    <div
      data-testid="goal-control"
      role="region"
      aria-label={t("goalControl.label")}
      style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: "1 1 220px" }}
    >
      <span data-testid="goal-status" style={{ ...chipStyle, color: "var(--accent)", borderColor: "color-mix(in srgb, var(--accent) 45%, transparent)" }}>
        {t(goalStatusLabelKey(current.status))}
      </span>
      <span
        data-testid="goal-objective"
        title={current.objective}
        style={{
          minWidth: 0,
          flex: "1 1 140px",
          maxWidth: 420,
          fontSize: 12,
          color: "var(--text)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {current.objective}
      </span>
      <span data-testid="goal-usage" style={{ fontSize: 11, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
        {usage.budget !== undefined
          ? t("goalControl.usage", { used: String(usage.used), budget: String(usage.budget) })
          : t("goalControl.usageNoBudget", { used: String(usage.used) })}
      </span>
      <span data-testid="goal-elapsed" style={{ fontSize: 11, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
        {t("goalControl.elapsed", { duration: formatGoalElapsed(current.timeUsedSeconds) })}
      </span>
      {canPauseGoal(goal) && (
        <ActionButton
          testId="goal-pause-button"
          label={t("goalControl.pause")}
          pending={pendingOp === "pause"}
          disabled={busy}
          onClick={() => void run({ op: "pause" })}
        />
      )}
      {canResumeGoal(goal) && (
        <ActionButton
          testId="goal-resume-button"
          label={t("goalControl.resume")}
          hint={planModeEnabled ? t("goalControl.errorPlanMode") : undefined}
          pending={pendingOp === "resume"}
          disabled={busy || planModeEnabled}
          onClick={() => void run({ op: "resume" })}
        />
      )}
      {canDropGoal(goal) && (
        <ActionButton
          testId="goal-drop-button"
          label={dropArmed ? t("goalControl.confirmDrop") : t("goalControl.drop")}
          pending={pendingOp === "drop"}
          disabled={busy}
          armed={dropArmed}
          onClick={() => void handleDrop()}
        />
      )}
      <ActionButton
        testId="goal-refresh-button"
        label={t("goalControl.refresh")}
        pending={pendingOp === "get"}
        disabled={busy}
        onClick={() => void run({ op: "get" })}
      />
      {planModeEnabled && canResumeGoal(goal) && (
        <span data-testid="goal-plan-mode-note" style={{ fontSize: 11, color: "var(--text-dim)" }}>
          {t("goalControl.errorPlanMode")}
        </span>
      )}
      {errorAlert}
    </div>
  );
}
