import assert from "node:assert/strict";
import test from "node:test";
import "@oh-my-pi/pi-coding-agent/config/all-settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

const { listAgentModelOverrides, writeAgentModelOverride } = await import("./model-roles.ts");
const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");

/**
 * `Settings.isolated` is the only safe way to exercise a write here;
 * `Settings.init` can fall back to the real `~/.omp/agent` config.
 */
function makeSettings(agentModelOverrides) {
  return Settings.isolated(
    {
      modelRoles: {
        default: "anthropic/claude-opus-5",
        slow: "openai-codex/gpt-5.6-terra",
        smol: "anthropic/claude-sonnet-5",
      },
      "task.agentModelOverrides": agentModelOverrides,
    },
    { storage: null },
  );
}

/**
 * Writes land in the persisted layer, which an `isolated` override layer would
 * shadow on read-back — so the write tests start from an empty overlay.
 */
function makeWritableSettings() {
  return Settings.isolated({}, { storage: null });
}

const MODELS = [
  { id: "claude-opus-5", provider: "anthropic", name: "Claude Opus 5" },
  { id: "gpt-5.6-terra", provider: "openai-codex", name: "GPT-5.6 Terra" },
  { id: "claude-sonnet-5", provider: "anthropic", name: "Claude Sonnet 5" },
];

const byAgent = (list, agent) => list.find((entry) => entry.agent === agent);

test("a scalar override keeps its alias verbatim and expands it in effectivePatterns", () => {
  const entry = byAgent(listAgentModelOverrides(makeSettings({ reviewer: "@slow" }), MODELS), "reviewer");
  assert.equal(entry.configured, "@slow");
  assert.deepEqual(entry.effectivePatterns, ["openai-codex/gpt-5.6-terra"]);
  assert.deepEqual(entry.effective, { provider: "openai-codex", modelId: "gpt-5.6-terra", name: "GPT-5.6 Terra" });
});

test("an array override preserves order and unknown entries", () => {
  const configured = { reviewer: ["ghost/model", "@smol"] };
  const entry = byAgent(listAgentModelOverrides(makeSettings(configured), MODELS), "reviewer");
  assert.deepEqual(entry.configured, ["ghost/model", "@smol"]);
  assert.deepEqual(entry.effectivePatterns, ["ghost/model", "anthropic/claude-sonnet-5"]);
  // The first pattern is unknown, so resolution falls through to the second.
  assert.deepEqual(entry.effective, { provider: "anthropic", modelId: "claude-sonnet-5", name: "Claude Sonnet 5" });
});

test("an unknown agent is listed and reports the default role as shadowed", () => {
  const entry = byAgent(listAgentModelOverrides(makeSettings({ mystery: "@smol" }), MODELS), "mystery");
  assert.equal(entry.shadows, "Default role (no agent definition)");
});

test("a bundled agent reports its own model definition as shadowed", () => {
  // `reviewer` is a bundled agent whose definition pins `@slow`.
  const entry = byAgent(listAgentModelOverrides(makeSettings({ reviewer: "@smol" }), MODELS), "reviewer");
  assert.match(entry.shadows, /^Agent definition \(@slow\)$/);
});

test("an unresolved value surfaces a warning and no effective model", () => {
  const entry = byAgent(listAgentModelOverrides(makeSettings({ reviewer: "ghost-gateway/nope" }), MODELS), "reviewer");
  assert.equal(entry.effective, undefined);
  assert.equal(typeof entry.warning, "string");
});

test("writing one agent leaves sibling entries untouched", () => {
  const settings = makeWritableSettings();
  writeAgentModelOverride(settings, "reviewer", "@slow");
  writeAgentModelOverride(settings, "scout", "@smol");
  writeAgentModelOverride(settings, "reviewer", ["@smol", "@slow"]);
  const written = lookup("task.agentModelOverrides").get(settings);
  assert.deepEqual(written.reviewer, ["@smol", "@slow"]);
  assert.deepEqual(written.scout, "@smol");
});

test("clearing one agent removes only its key", () => {
  const settings = makeWritableSettings();
  writeAgentModelOverride(settings, "reviewer", "@slow");
  writeAgentModelOverride(settings, "scout", "@smol");
  writeAgentModelOverride(settings, "reviewer", null);
  const written = lookup("task.agentModelOverrides").get(settings);
  assert.equal(Object.hasOwn(written, "reviewer"), false);
  assert.deepEqual(written.scout, "@smol");
});
