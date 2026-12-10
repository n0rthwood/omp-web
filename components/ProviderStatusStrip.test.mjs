// Provider status strip above the composer (issue #145):
//   T1 nothing to show → nothing rendered.
//   T2 codex lists every metered window, not only `primary`.
//   T3 the trailing time is the oldest measurement on the line.
//   T4 one line: nowrap row + mobile headline rule in globals.css.
//   T5 mounted above the composer by ChatWindow, polled once by the shell.
//   T7 measured local usage for window-less providers (issue #178).
// Individually runnable: bun test components/ProviderStatusStrip.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ProviderStatusStrip } = await jiti.import("./ProviderStatusStrip.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");
const { zhCNLocale } = await jiti.import("../lib/i18n/messages/zh-CN.ts");

const LONG_TIME = { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };

/** Today at 09:05 local, so the strip label is the short clock form. */
function todayAt(hour, minute) {
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

function clock(time) {
  return new Date(time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

const CODEX_WINDOWS = [
  { id: "openai-codex:primary", label: "5 hours", unit: "percent", usedPercent: 12, status: "ok", windowId: "5h" },
  { id: "openai-codex:secondary", label: "7 days", unit: "percent", usedPercent: 30, status: "ok", windowId: "7d" },
  { id: "openai-codex:spark:primary", label: "5 hours (Spark)", unit: "percent", usedPercent: 80, status: "warning", windowId: "5h" },
];

function codex(overrides = {}) {
  return {
    id: "openai-codex",
    displayName: "OpenAI",
    kind: "oauth-usage",
    status: "warning",
    windows: CODEX_WINDOWS,
    ...overrides,
  };
}

function render(snapshot, extra = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ProviderStatusStrip, { snapshot, onOpenModels: () => {}, onOpenAllowList: () => {}, ...extra }),
    ),
  );
}

// ── T1 nothing to show ──────────────────────────────────────────────────────

test("renders nothing without a snapshot or without providers", () => {
  assert.equal(render(null), "");
  assert.equal(render({ fetchedAt: Date.now(), nextPollAt: null, providers: [] }), "");
});

// ── T2 every codex window ───────────────────────────────────────────────────

test("codex shows every metered window, not only the primary one", () => {
  const html = render({ fetchedAt: Date.now(), nextPollAt: null, providers: [codex()] });
  const shown = html.match(/provider-status-headline[^>]*>([^<]*)</)[1];
  assert.equal(shown, "5h 12% · 7d 30% · spark 5h 80%");
});

test("a codex window without an SDK window id falls back to the id's last segment", () => {
  const providers = [codex({
    windows: [{ id: "openai-codex:secondary", label: "Secondary window", unit: "percent", usedPercent: 30, status: "ok" }],
  })];
  const html = render({ fetchedAt: Date.now(), nextPollAt: null, providers });
  assert.match(html, /provider-status-headline[^>]*>secondary 30%</);
});

// ── T3 data time ────────────────────────────────────────────────────────────

test("the trailing time is the oldest measurement on the line, not the poll cycle", () => {
  const cycle = todayAt(10, 0);
  const measured = todayAt(9, 5);
  const html = render({
    fetchedAt: cycle,
    nextPollAt: todayAt(10, 30),
    // A presence row has no measurement of its own: it counts as the cycle.
    providers: [
      codex({ recordedAt: measured }),
      { id: "zhipu-coding-plan", displayName: "Zhipu", kind: "presence", status: "ok", windows: [] },
    ],
  });
  assert.ok(html.includes(`as of ${clock(measured)}`), "label names the stalest report");
  assert.ok(!html.includes(`as of ${clock(cycle)}`), "the fresher cycle time must not be claimed");
  assert.match(html, new RegExp(`Data as of ${new Date(measured).toLocaleString(undefined, LONG_TIME)}`));
  assert.match(html, new RegExp(`Data as of ${new Date(cycle).toLocaleString(undefined, LONG_TIME)}`));
  assert.match(html, new RegExp(`next poll ${new Date(todayAt(10, 30)).toLocaleString(undefined, LONG_TIME)}`));
});

test("a measurement older than today is labelled with its date", () => {
  const measured = todayAt(9, 5) - 24 * 60 * 60_000;
  const html = render({ fetchedAt: Date.now(), nextPollAt: null, providers: [codex({ recordedAt: measured })] });
  assert.ok(html.includes(`as of ${new Date(measured).toLocaleString(undefined, LONG_TIME)}`));
  assert.doesNotMatch(html, /data-testid="provider-status-data-time"[^>]*>as of \d\d:\d\d</);
});

test("no time is claimed before any measurement exists", () => {
  const html = render({ fetchedAt: null, nextPollAt: null, providers: [codex()] });
  assert.doesNotMatch(html, /provider-status-data-time/);
  assert.match(html, /Fetching…/);
});

// ── T4 one line ─────────────────────────────────────────────────────────────

test("the row never wraps and the mobile rule drops headline text", async () => {
  const html = render({ fetchedAt: Date.now(), nextPollAt: null, providers: [codex()] });
  assert.match(html, /data-testid="provider-status-strip"[^>]*style="[^"]*white-space:nowrap/);
  assert.match(html, /flex-wrap:nowrap/);
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width: 640px\)\s*\{\s*\.provider-status-headline\s*\{\s*display:\s*none;/);
});

test("every strip string is translated in both locales", () => {
  for (const key of [
    "providerStatus.title", "providerStatus.openrouterHeadline", "providerStatus.modelWindow",
    "providerStatus.resetsAt", "providerStatus.accounts", "providerStatus.unnamedKey",
    "providerStatus.errorLine", "providerStatus.absent", "providerStatus.dataAt",
    "providerStatus.dataTime", "providerStatus.ageMinutes", "providerStatus.ageHours",
    "providerStatus.nextPoll", "providerStatus.pending",
    "providerStatus.hiddenIcon", "providerStatus.hiddenTitle", "providerStatus.hiddenTotal",
    "providerStatus.hiddenProviderCounts",
    "providerStatus.hiddenAction", "providerStatus.hiddenWarningsTitle",
    "providerStatus.localUsage", "providerStatus.localUsageModel", "providerStatus.localUsageMeasured",
  ]) {
    assert.equal(typeof enLocale.messages[key], "string", `en missing ${key}`);
    assert.equal(typeof zhCNLocale.messages[key], "string", `zh-CN missing ${key}`);
    assert.notEqual(enLocale.messages[key], zhCNLocale.messages[key], `${key} is untranslated`);
  }
});

// ── T6 hidden-model warning icon (#147) ──────────────────────────────────────

const withCodex = (extra) => render({ fetchedAt: Date.now(), nextPollAt: null, providers: [codex()] }, extra);

test("no warning icon without hidden models and without scope warnings", () => {
  assert.doesNotMatch(withCodex({}), /providerStatus\.hiddenIcon|hiddenIcon/);
  assert.doesNotMatch(withCodex({ hiddenModelCount: 0 }), /aria-label="Models hidden/);
  assert.doesNotMatch(withCodex({ modelScopeWarnings: [] }), /aria-label="Models hidden/);
});

test("the warning icon appears when models are hidden", () => {
  const html = withCodex({ hiddenModelCount: 696 });
  assert.match(html, /<button[^>]*aria-label="Models hidden by the enabledModels allow-list"/);
  assert.match(html, /aria-expanded="false"/);
});

test("the warning icon appears when only a scope warning exists", () => {
  const html = withCodex({ modelScopeWarnings: ['No models match pattern "ghost/*"'] });
  assert.match(html, /aria-label="Models hidden by the enabledModels allow-list"/);
});

test("the icon is a real button outside the row's own button region", () => {
  const html = withCodex({ hiddenModelCount: 5 });
  // The row is a plain container; only the provider region carries the row's
  // open action, so a click on the icon can never reach it.
  const rowOpen = html.indexOf('role="button"');
  const icon = html.indexOf('aria-label="Models hidden by the enabledModels allow-list"');
  assert.ok(rowOpen > 0 && icon > rowOpen, "the icon follows the provider region");
  assert.match(html, /data-testid="provider-status-strip"[^>]*style="[^"]*white-space:nowrap/);
  // The icon is a sibling of the provider region, not nested inside it.
  const regionEnd = html.indexOf('data-testid="provider-status-data-time"');
  assert.ok(regionEnd > rowOpen && regionEnd < icon, "the icon sits after the provider region closes");
  assert.match(html, /<button[^>]*type="button"[^>]*aria-expanded="false"/);
});

test("the icon never shrinks and the provider region absorbs the squeeze", () => {
  const html = withCodex({ hiddenModelCount: 5 });
  const iconAt = html.indexOf('aria-label="Models hidden by the enabledModels allow-list"');
  // The icon's wrapper is the last child of the row and is pinned at its size,
  // so the provider region (flex:1 1 auto, min-width:0) is what gives way.
  assert.match(html.slice(iconAt - 200, iconAt), /flex-shrink:0;display:inline-flex;align-items:center/);
  const rowEnd = html.indexOf("</div>", iconAt);
  assert.ok(rowEnd > iconAt, "the icon closes the row");
});

test("the icon still renders when no provider row exists", () => {
  const html = render({ fetchedAt: Date.now(), nextPollAt: null, providers: [] }, { hiddenModelCount: 12 });
  assert.match(html, /aria-label="Models hidden by the enabledModels allow-list"/);
  assert.doesNotMatch(html, /provider-status-headline/);
});

// ── T5 mount points ─────────────────────────────────────────────────────────

test("the shell owns the poll and the strip sits above the composer in both layouts", async () => {
  const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const chatWindow = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

  // The sidebar mount is gone; the shell polls once and hands the result down.
  assert.doesNotMatch(shell, /<ProviderStatusStrip/);
  assert.doesNotMatch(shell, /from "\.\/ProviderStatusStrip"/);
  assert.match(shell, /const providerStatus = useProviderStatus\(\);/);
  assert.match(shell, /providerStatus=\{providerStatus\}/);
  assert.match(shell, /onOpenModels=\{openModelsSettings\}/);

  // Empty-session layout and conversation layout each render the strip
  // immediately before the composer.
  // (three matches: the empty-session layout, and the conversation layout's
  // guard plus the element inside it).
  const stripAt = [...chatWindow.matchAll(/\{providerStatusElement/g)].map((match) => match.index);
  const inputAt = [...chatWindow.matchAll(/\{chatInputElement\}/g)].map((match) => match.index);
  assert.equal(stripAt.length, 3, "both layouts mount the strip");
  assert.equal(inputAt.length, 2, "both layouts mount the composer");
  assert.ok(stripAt[0] < inputAt[0] && inputAt[0] < stripAt[1] && stripAt[2] < inputAt[1]);
});

// ── T7 measured local usage (#178) ───────────────────────────────────────────

const CONTROL_AT = todayAt(9, 40);

/** formatAge's wording, recomputed: the age depends on the wall clock. */
function ageLabel(at) {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

const CONTROL_DATA_AT = new Date(CONTROL_AT).toLocaleString(undefined, LONG_TIME);

// Byte-for-byte the markup the PRE-change component renders for a plain
// presence entry (captured from HEAD during #178 development; an A/B render
// of HEAD vs. the changed component was identical). Only the locale-formatted
// data time and its age are recomputed so the guard does not rot with the date.
const PRE_CHANGE_JOYAI_MARKUP = `<div data-testid="provider-status-strip" style="display:flex;flex-wrap:nowrap;align-items:center;gap:12px;height:26px;flex-shrink:0;min-width:0;overflow:hidden;white-space:nowrap;font-family:var(--font-mono);font-size:10.5px;color:var(--text-muted);user-select:none"><div role="button" tabindex="0" aria-label="Provider status — click to open model settings" style="display:flex;align-items:center;gap:12px;flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;cursor:pointer"><span title="千问\nData as of ${CONTROL_DATA_AT}" style="display:inline-flex;align-items:center;gap:4px;flex:0 1 auto;min-width:0"><span style="flex-shrink:0;max-width:72px;overflow:hidden;text-overflow:ellipsis">千问</span><span aria-hidden="true" style="width:6px;height:6px;border-radius:50%;background:var(--success);flex-shrink:0;box-shadow:0 0 0 2px color-mix(in srgb, var(--success) 15%, transparent)"></span></span><span data-testid="provider-status-data-time" title="Data as of ${CONTROL_DATA_AT} · ${ageLabel(CONTROL_AT)}" style="flex-shrink:0;margin-left:auto;color:var(--text-dim)">as of ${clock(CONTROL_AT)}</span></div></div>`;

function joyai(overrides = {}) {
  return { id: "joyai", displayName: "千问", kind: "presence", status: "ok", windows: [], keyCount: 1, ...overrides };
}

const JOYAI_USAGE = {
  window: "7d",
  today: { requests: 312, inputTokens: 12_000, outputTokens: 4_400, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 16_400 },
  total: { requests: 12_040, inputTokens: 240_000_000, outputTokens: 24_000_000, cacheReadTokens: 16_000_000, cacheWriteTokens: 6_000_000, totalTokens: 286_102_733 },
  models: [
    { provider: "joyai", model: "qwen4-35b-a3b", lastAt: CONTROL_AT, requests: 9_000, inputTokens: 180_000_000, outputTokens: 18_000_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0, totalTokens: 200_000_000 },
    { provider: "joyai", model: "qwen3-coder", lastAt: CONTROL_AT, requests: 3_040, inputTokens: 60_000_000, outputTokens: 6_000_000, cacheReadTokens: 14_000_000, cacheWriteTokens: 6_000_000, totalTokens: 86_102_733 },
  ],
  lastAt: CONTROL_AT,
  sampledAt: CONTROL_AT,
};

test("a presence entry with measured usage renders the compact token headline and tooltip", () => {
  const html = render({ fetchedAt: Date.now(), nextPollAt: null, providers: [joyai({ usage: JOYAI_USAGE })] });
  const shown = html.match(/provider-status-headline[^>]*>([^<]*)</)[1];
  assert.equal(shown, "286M");
  // Measured usage has no limit: the dot stays green, never warning/danger.
  assert.match(html, /--success/);
  assert.doesNotMatch(html, /--danger|--warning/);
  // Tooltip: today/7d line, one line per model, and the measurement time.
  assert.ok(html.includes("Today 16.4K · 7d 286M"));
  assert.ok(html.includes("qwen4-35b-a3b 200M · 9000 requests"));
  assert.ok(html.includes("qwen3-coder 86.1M · 3040 requests"));
  assert.ok(html.includes(`Measured locally · data as of ${new Date(CONTROL_AT).toLocaleString(undefined, LONG_TIME)}`));
});

test("an entry without usage renders byte-identical markup to the pre-change component", () => {
  const html = render({ fetchedAt: CONTROL_AT, nextPollAt: null, providers: [joyai()] });
  assert.equal(html, PRE_CHANGE_JOYAI_MARKUP);
});

test("an entry with windows keeps its window headline even if usage is present", () => {
  const html = render({
    fetchedAt: Date.now(),
    nextPollAt: null,
    providers: [{
      id: "zhipu-coding-plan", displayName: "Zhipu", kind: "presence", status: "ok",
      windows: [{ id: "zai:weekly", label: "ZAI Weekly", unit: "percent", usedPercent: 41, status: "ok", windowId: "7d" }],
      usage: JOYAI_USAGE,
    }],
  });
  const shown = html.match(/provider-status-headline[^>]*>([^<]*)</)[1];
  assert.equal(shown, "41%");
  assert.ok(!html.includes("Measured locally"));
  assert.ok(!html.includes("7d 286M"));
});
