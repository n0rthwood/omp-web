import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { GoalControl } = await jiti.import("./GoalControl.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

const noop = async () => null;

function render(props) {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(GoalControl, { onGoalAction: noop, ...props })),
  );
}

const goalFixture = (status, overrides = {}) => ({
  enabled: status !== "complete" && status !== "dropped",
  mode: "active",
  goal: {
    id: "goal-1",
    objective: "Migrate joysort2026 from x86 to arm64/Jetson",
    status,
    tokenBudget: 5000,
    tokensUsed: 1200,
    timeUsedSeconds: 65,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  },
});

test("renders the create entry point when there is no goal", () => {
  const html = render({ goal: null, goalLoading: false });
  assert.match(html, /data-testid="goal-control"/);
  assert.match(html, /data-testid="goal-create-button"/);
  // Journal-only sessions get a Refresh that brings the host up.
  assert.match(html, /data-testid="goal-refresh-button"/);
  assert.doesNotMatch(html, /data-testid="goal-pause-button"/);
});

test("disables create while host state is still loading", () => {
  const html = render({ goal: null, goalLoading: true });
  assert.match(html, /data-testid="goal-create-button"[^>]*disabled/);
});

test("disables create in plan mode and shows the plan-mode note", () => {
  const html = render({ goal: null, goalLoading: false, planModeEnabled: true });
  assert.match(html, /data-testid="goal-create-button"[^>]*disabled/);
  assert.match(html, /data-testid="goal-plan-mode-note"/);
});

test("renders an active goal with pause, drop and refresh actions", () => {
  const html = render({ goal: goalFixture("active"), goalLoading: false });
  assert.match(html, /data-testid="goal-status"/);
  assert.match(html, /Migrate joysort2026 from x86 to arm64\/Jetson/);
  assert.match(html, /data-testid="goal-pause-button"/);
  assert.match(html, /data-testid="goal-drop-button"/);
  assert.match(html, /data-testid="goal-refresh-button"/);
  assert.doesNotMatch(html, /data-testid="goal-resume-button"/);
});

test("renders a paused goal with resume instead of pause", () => {
  const html = render({ goal: goalFixture("paused"), goalLoading: false });
  assert.match(html, /data-testid="goal-resume-button"/);
  assert.doesNotMatch(html, /data-testid="goal-pause-button"/);
});

test("a budget-limited goal is not resumable", () => {
  const html = render({ goal: goalFixture("budget-limited"), goalLoading: false });
  assert.doesNotMatch(html, /data-testid="goal-resume-button"/);
  assert.match(html, /data-testid="goal-drop-button"/);
});

test("a completed goal falls back to the create entry point", () => {
  const html = render({ goal: goalFixture("complete"), goalLoading: false });
  assert.match(html, /data-testid="goal-create-button"/);
  assert.doesNotMatch(html, /data-testid="goal-drop-button"/);
});
