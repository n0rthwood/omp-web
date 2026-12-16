// Per-provider status-strip display settings (issue #190):
//   T1 row defaults: quota-data providers checked, presence-only unchecked.
//   T2 explicit prefs win over defaults; prefs-only ids still get a row.
//   T3 toggling the checkbox PUTs exactly { [id]: { show } } and dispatches
//      the strip-refetch event.
//   T4 a label commit PUTs { [id]: { label } }.
//   T5 a failed/junk PUT response leaves prefs unchanged (no dispatch);
//      a non-JSON success body falls back to the local merge.
//   T6 every usageDisplay.* key exists in both locales.
// The DOM behaviour (typing, debounce, blur) has no harness in this repo —
// components are rendered with renderToStaticMarkup and the save path is
// exercised through the exported helper the handlers call.
// Individually runnable: bun test components/UsageDisplaySettings.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const {
  USAGE_DISPLAY_CHANGED_EVENT,
  UsageDisplayRows,
  applyUsageDisplayPatch,
  buildUsageDisplayRows,
  saveUsageDisplayPatch,
} = await jiti.import("./UsageDisplaySettings.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");
const { zhCNLocale } = await jiti.import("../lib/i18n/messages/zh-CN.ts");

function entry(overrides) {
  return {
    id: "prov",
    displayName: "Prov",
    kind: "presence",
    status: "ok",
    windows: [],
    ...overrides,
  };
}

const codex = entry({
  id: "openai-codex",
  displayName: "ChatGPT Codex",
  kind: "oauth-usage",
  windows: [{ id: "primary", label: "5h", unit: "percent", usedPercent: 42, status: "ok" }],
});
const litellm = entry({
  id: "litellm",
  displayName: "LiteLLM",
  // A used/limit window with no limit (Key budget) is presence-only data.
  windows: [{ id: "key", label: "Key budget", unit: "usd", used: 3, status: "ok" }],
});
const joyai = entry({
  id: "joyai",
  displayName: "Qwen",
  usage: { total: { totalTokens: 1234 } },
});
const ENTRIES = [codex, litellm, joyai];

function renderRows(rows) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(UsageDisplayRows, {
        rows,
        drafts: {},
        savingId: null,
        onToggle: () => {},
        onLabelChange: () => {},
        onLabelCommit: () => {},
      }),
    ),
  );
}

/** The rendered row segment for one provider (checkbox state lives inside). */
function rowSegment(html, id) {
  const start = html.indexOf(`data-provider-id="${id}"`);
  assert.notEqual(start, -1, `row for ${id} rendered`);
  const next = html.indexOf("data-provider-id=", start + 1);
  return html.slice(start, next === -1 ? undefined : next);
}

// ── T1/T2 row defaults ────────────────────────────────────────────────────────

test("quota-data providers default checked, presence-only unchecked, prefs-only rows included", () => {
  const rows = buildUsageDisplayRows(ENTRIES, { ghost: { label: "Ghost" } });
  assert.deepEqual(
    rows.map((row) => [row.id, row.show]),
    [
      ["openai-codex", true],
      ["litellm", false],
      ["joyai", true],
      ["ghost", false],
    ],
  );
  const ghost = rows.find((row) => row.id === "ghost");
  assert.equal(ghost.displayName, "ghost");
  assert.equal(ghost.label, "Ghost");
});

test("explicit prefs win over the quota-data default", () => {
  const rows = buildUsageDisplayRows(ENTRIES, {
    "openai-codex": { show: false },
    litellm: { show: true, label: "LM" },
  });
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.equal(byId["openai-codex"].show, false);
  assert.equal(byId.litellm.show, true);
  assert.equal(byId.litellm.label, "LM");
  assert.equal(byId.litellm.displayName, "LiteLLM");
});

test("rendered rows carry the default checkbox state and the display-name placeholder", () => {
  const html = renderRows(buildUsageDisplayRows(ENTRIES, {}));
  assert.equal((html.match(/data-testid="usage-display-row"/g) ?? []).length, 3);
  assert.match(rowSegment(html, "openai-codex"), /data-testid="usage-display-show"[^>]*checked=""/);
  assert.doesNotMatch(rowSegment(html, "litellm"), /checked=""/);
  assert.match(rowSegment(html, "litellm"), /placeholder="LiteLLM"/);
});

// ── T3/T4 save path ───────────────────────────────────────────────────────────

function stubFetch(response) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  return { calls, fetchImpl };
}

test("toggling the checkbox PUTs the exact patch body and dispatches the changed event", async () => {
  const { calls, fetchImpl } = stubFetch({ ok: true, status: 200, json: async () => ({}) });
  const dispatched = [];
  const prefs = await saveUsageDisplayPatch("openai-codex", { show: false }, {}, fetchImpl, (event) => {
    dispatched.push(event);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/usage-display");
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.body, JSON.stringify({ "openai-codex": { show: false } }));
  assert.deepEqual(prefs, { "openai-codex": { show: false } });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, USAGE_DISPLAY_CHANGED_EVENT);
  assert.deepEqual(dispatched[0].detail, { id: "openai-codex", patch: { show: false } });
});

test("a label commit PUTs { label } and merges onto existing prefs", async () => {
  const { calls, fetchImpl } = stubFetch({ ok: true, status: 200, json: async () => ({}) });
  const current = { anthropic: { show: true } };
  const prefs = await saveUsageDisplayPatch("anthropic", { label: "CC" }, current, fetchImpl, () => true);
  assert.equal(calls[0].init.body, JSON.stringify({ anthropic: { label: "CC" } }));
  assert.deepEqual(prefs, { anthropic: { show: true, label: "CC" } });
  // The caller's record is not mutated.
  assert.deepEqual(current, { anthropic: { show: true } });
});

test("server-returned prefs win over the local merge", async () => {
  const serverPrefs = { anthropic: { show: false, label: "S" } };
  const { fetchImpl } = stubFetch({ ok: true, status: 200, json: async () => ({ prefs: serverPrefs }) });
  const prefs = await saveUsageDisplayPatch("anthropic", { show: false }, {}, fetchImpl, () => true);
  assert.deepEqual(prefs, serverPrefs);
});

// ── T5 failure handling ───────────────────────────────────────────────────────

test("a failed PUT throws, dispatches nothing, and leaves prefs untouched", async () => {
  const { fetchImpl } = stubFetch({ ok: false, status: 500, json: async () => ({ error: "boom" }) });
  let dispatched = 0;
  const current = { litellm: { show: true, label: "LM" } };
  await assert.rejects(
    saveUsageDisplayPatch("litellm", { show: false }, current, fetchImpl, () => {
      dispatched += 1;
      return true;
    }),
    /boom/,
  );
  assert.equal(dispatched, 0);
  assert.deepEqual(current, { litellm: { show: true, label: "LM" } });
});

test("an error field on a 200 response also fails the save", async () => {
  const { fetchImpl } = stubFetch({ ok: true, status: 200, json: async () => ({ error: "nope" }) });
  await assert.rejects(saveUsageDisplayPatch("joyai", { label: "x" }, {}, fetchImpl, () => true), /nope/);
});

test("a non-JSON success body falls back to the local merge; junk patch fields are ignored", async () => {
  const { fetchImpl } = stubFetch({
    ok: true,
    status: 200,
    json: async () => {
      throw new Error("not json");
    },
  });
  const prefs = await saveUsageDisplayPatch("joyai", { show: "yes", label: 42 }, {}, fetchImpl, () => true);
  assert.deepEqual(prefs, { joyai: {} });
  assert.deepEqual(applyUsageDisplayPatch({ a: { show: true } }, "a", { label: "L" }), { a: { show: true, label: "L" } });
});

// ── T6 i18n ───────────────────────────────────────────────────────────────────

test("every usageDisplay key exists in both locales with matching placeholders", () => {
  const keys = Object.keys(enLocale.messages).filter((key) => key.startsWith("usageDisplay."));
  assert.ok(keys.length >= 5, `expected the usageDisplay keys, got ${keys.join(", ")}`);
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of keys) {
    const zh = zhCNLocale.messages[key];
    assert.equal(typeof zh, "string", `${key} missing in zh-CN`);
    assert.deepEqual(placeholders(zh), placeholders(enLocale.messages[key]), `${key} placeholders differ`);
  }
  assert.match(zhCNLocale.messages["usageDisplay.heading"], /[一-鿿]/);
});
