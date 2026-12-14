// Turn latency chip + popover beside the provider status strip (issue #186):
//   T1 formatting of durations, T2 nothing rendered without turns,
//   T3 compact summary text, T4 popover detail (totals/by-model/per-turn),
//   T5 the chip renders inside ProviderStatusStrip beside the providers.
// Individually runnable: bun test components/TurnLatencySummary.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { TurnLatencySummary, TurnLatencyPopover, formatLatencyDuration } = await jiti.import("./TurnLatencySummary.tsx");
const { ProviderStatusStrip } = await jiti.import("./ProviderStatusStrip.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");
const { zhCNLocale } = await jiti.import("../lib/i18n/messages/zh-CN.ts");

function latency(overrides = {}) {
  return {
    scope: "session",
    sessionId: "sess-1",
    cwd: "/tmp/project",
    projectRoot: "/tmp/project",
    summary: {
      turnCount: 3,
      durationCount: 2,
      ttftCount: 2,
      durationSumMs: 4000,
      ttftSumMs: 300,
      avgDurationMs: 2000,
      maxDurationMs: 3000,
      avgTtftMs: 150,
      maxTtftMs: 200,
      totalRetries: 1,
      providerRetryCount: 1,
      retryRecoveryCount: 0,
      abortedCount: 1,
      errorCount: 0,
      missingDurationCount: 1,
      missingTtftCount: 1,
    },
    byModel: [
      {
        turnCount: 3, durationCount: 2, ttftCount: 2, durationSumMs: 4000, ttftSumMs: 300,
        avgDurationMs: 2000, maxDurationMs: 3000, avgTtftMs: 150, maxTtftMs: 200,
        totalRetries: 1, providerRetryCount: 1, retryRecoveryCount: 0,
        abortedCount: 1, errorCount: 0, missingDurationCount: 1, missingTtftCount: 1,
        provider: "prov-a", model: "model-a", key: "prov-a/model-a",
      },
    ],
    turns: [
      {
        entryId: "a1", index: 0, startedAtMs: 1000, completedAtMs: 2000,
        completedAt: new Date(2026, 0, 1, 10, 0, 2).toISOString(),
        durationMs: 1000, ttftMs: 100, durationSource: "reported",
        provider: "prov-a", model: "model-a", stopReason: "toolUse",
        retries: 1, providerRetries: 1, retryRecovery: false, aborted: false,
      },
      {
        entryId: "a2", index: 1, startedAtMs: 3000, completedAtMs: 6000,
        completedAt: new Date(2026, 0, 1, 10, 0, 6).toISOString(),
        durationMs: 3000, ttftMs: 200, durationSource: "reported",
        provider: "prov-a", model: "model-a", stopReason: "aborted",
        retries: 0, providerRetries: 0, retryRecovery: false, aborted: true,
      },
    ],
    sessions: [],
    generatedAt: 0,
    ...overrides,
  };
}

function renderWithLocale(element, locale = enLocale) {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, { locale }, element),
  );
}

test("formatLatencyDuration renders ms/s/m forms and a dash for missing values", () => {
  assert.equal(formatLatencyDuration(null), "—");
  assert.equal(formatLatencyDuration(undefined), "—");
  assert.equal(formatLatencyDuration(850), "850ms");
  assert.equal(formatLatencyDuration(2000), "2s");
  assert.equal(formatLatencyDuration(4200), "4.2s");
  assert.equal(formatLatencyDuration(65_000), "1m 05s");
  assert.equal(formatLatencyDuration(600_000), "10m 00s");
});

test("renders nothing without latency data or with zero turns", () => {
  assert.equal(renderWithLocale(React.createElement(TurnLatencySummary, { latency: null })), "");
  assert.equal(renderWithLocale(React.createElement(TurnLatencySummary, { latency: undefined })), "");
  const zero = latency();
  zero.summary = { ...zero.summary, turnCount: 0 };
  assert.equal(renderWithLocale(React.createElement(TurnLatencySummary, { latency: zero })), "");
});

test("the compact chip shows turn count, average duration, and average TTFT", () => {
  const html = renderWithLocale(React.createElement(TurnLatencySummary, { latency: latency() }));
  assert.match(html, /data-testid="turn-latency-summary"/);
  assert.match(html, /3 turns · avg 2s · TTFT 150ms/);
});

test("every latency string is translated in both locales", () => {
  for (const key of [
    "providerStatus.latencyTitle", "providerStatus.latencySummary", "providerStatus.latencyTtftSuffix",
    "providerStatus.latencySessionTitle", "providerStatus.latencyProjectTitle", "providerStatus.latencyGlobalTitle",
    "providerStatus.latencyTurns", "providerStatus.latencyAvgDuration", "providerStatus.latencyMaxDuration",
    "providerStatus.latencyAvgTtft", "providerStatus.latencyMaxTtft", "providerStatus.latencyRetries",
    "providerStatus.latencyAbortedErrors", "providerStatus.latencyMissing", "providerStatus.latencyByModel",
    "providerStatus.latencyModelLine", "providerStatus.latencySessions", "providerStatus.latencySessionLine",
    "providerStatus.latencyPerTurn", "providerStatus.latencyTurnLine",
  ]) {
    assert.equal(typeof enLocale.messages[key], "string", `en missing ${key}`);
    assert.equal(typeof zhCNLocale.messages[key], "string", `zh-CN missing ${key}`);
    assert.notEqual(enLocale.messages[key], zhCNLocale.messages[key], `${key} is untranslated`);
  }
});
test("the popover shows totals, by-model rows, and per-turn detail", () => {
  const html = renderWithLocale(React.createElement(TurnLatencyPopover, { latency: latency() }));
  assert.match(html, /Session turn latency/);
  assert.match(html, /Turns: 3/);
  assert.match(html, /avg duration 2s/);
  assert.match(html, /max duration 3s/);
  assert.match(html, /avg TTFT 150ms/);
  assert.match(html, /Retries: 1/);
  assert.match(html, /Aborted: 1 · errors: 0/);
  assert.match(html, /1 missing duration · 1 missing TTFT/);
  assert.match(html, /data-testid="turn-latency-model-row"/);
  assert.match(html, /prov-a\/model-a · 3 turns · avg 2s · TTFT 150ms/);
  const turnRows = html.match(/data-testid="turn-latency-row"/g) ?? [];
  assert.equal(turnRows.length, 2);
  assert.match(html, /#1 .*1s · TTFT 100ms · model-a · toolUse · ↻ 1/);
  assert.match(html, /#2 .*3s · TTFT 200ms · model-a · aborted/);
});

test("the chip renders beside providers inside ProviderStatusStrip", () => {
  const snapshot = {
    fetchedAt: Date.now(),
    nextPollAt: null,
    providers: [
      { id: "joyai", displayName: "Qwen", kind: "presence", status: "ok", windows: [], keyCount: 1 },
    ],
  };
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ProviderStatusStrip, {
        snapshot,
        onOpenModels: () => {},
        onOpenAllowList: () => {},
        latency: latency(),
      }),
    ),
  );
  assert.match(html, /data-testid="provider-status-strip"/);
  assert.match(html, /data-testid="turn-latency-summary"/);
  assert.match(html, /3 turns · avg 2s/);

  // Without latency the strip markup is unchanged (no chip placeholder).
  const bare = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ProviderStatusStrip, {
        snapshot,
        onOpenModels: () => {},
        onOpenAllowList: () => {},
      }),
    ),
  );
  assert.doesNotMatch(bare, /turn-latency/);
});
