import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentDir } from "./fixture.mjs";

const { loadSettings, settingsFor, userSettingsPath, USER_FILE_ENV } = await import("../src/settings.ts");

const DEFAULTS = {
  enabled: true, judgeModel: ["@plan", "@task", "@default"], judgeModelFast: ["@smol", "@default"], judgeThinking: "auto", judgeThinkingFast: "low",
  judgeParallel: 2, judgeParallelFast: 12, reminders: true,
  judgeMaxOutputTokens: 4096, judgeTimeoutMs: 120000, judgeTokenBudget: 20000000, maxStopContinues: 6, maxNodes: 64, maxDepth: 5,
};

test("defaults: enabled as a plugin, disabled as the omp-web built-in", () => {
  assert.deepEqual(settingsFor(), DEFAULTS);
  assert.deepEqual(settingsFor({ builtin: true }), { ...DEFAULTS, enabled: false });
  assert.equal(settingsFor({ builtin: true, user: { enabled: true } }).enabled, true);
  assert.equal(settingsFor({ builtin: true, plugin: { enabled: true } }).enabled, true);
  assert.equal(settingsFor({ plugin: { enabled: true }, user: { enabled: false } }).enabled, false, "the user file outranks the lockfile");
});

test("layering: lockfile, then the user file; malformed values keep the lower layer, a malformed budget turns the judge off", () => {
  const settings = settingsFor({
    plugin: { judgeModel: "local/small, @slow", judgeTokenBudget: 500, maxNodes: 16, judgeThinking: "off", maxStopContinues: 3 },
    user: { judgeModel: ["openai/gpt", " "], judgeMaxOutputTokens: 8192, maxNodes: "many", judgeTimeoutMs: 5 },
  });
  assert.deepEqual(settings.judgeModel, ["openai/gpt"]);
  assert.equal(settings.judgeTokenBudget, 500);
  assert.equal(settings.judgeMaxOutputTokens, 8192);
  assert.equal(settings.maxNodes, 16, "a malformed user value does not undo the lockfile");
  assert.equal(settings.judgeTimeoutMs, 120000, "below the minimum: ignored");
  assert.equal(settings.judgeThinking, "off");
  assert.equal(settings.maxStopContinues, 3);
  assert.equal(settingsFor({ user: { judgeTokenBudget: 1.5 } }).judgeTokenBudget, 0);
  assert.equal(settingsFor({ user: { judgeTokenBudget: 0 } }).judgeTokenBudget, 0);
});

test("a project may only lower budgets and disable; it can never enable, raise, or pick the judge", () => {
  const global = { user: { judgeTokenBudget: 1000, maxNodes: 32, maxDepth: 3, maxStopContinues: 4, judgeModel: "local/small", reminders: true } };
  const raised = settingsFor({ ...global, builtin: true, project: {
    enabled: true, judgeTokenBudget: 9_000_000, maxNodes: 96, maxDepth: 8, maxStopContinues: 8, judgeModel: "external/large", judgeThinking: "off",
    judgeMaxOutputTokens: 32768, judgeTimeoutMs: 600000,
  } });
  assert.equal(raised.enabled, false);
  assert.equal(raised.judgeTokenBudget, 1000);
  assert.equal(raised.maxNodes, 32);
  assert.equal(raised.maxDepth, 3);
  assert.equal(raised.maxStopContinues, 4);
  assert.deepEqual(raised.judgeModel, ["local/small"]);
  assert.equal(raised.judgeThinking, "auto");
  assert.equal(raised.judgeMaxOutputTokens, 4096);
  assert.equal(raised.judgeTimeoutMs, 120000);
  const lowered = settingsFor({ ...global, project: { enabled: false, judgeTokenBudget: 0, maxNodes: 8, maxStopContinues: 0, reminders: false, judgeTimeoutMs: 30000 } });
  assert.equal(lowered.enabled, false);
  assert.equal(lowered.judgeTokenBudget, 0);
  assert.equal(lowered.maxNodes, 8);
  assert.equal(lowered.maxStopContinues, 0);
  assert.equal(lowered.reminders, false);
  assert.equal(lowered.judgeTimeoutMs, 30000);
});

test("files: lockfile layer, ~/.omp/agent/omp-web-smart-todo.json, env override, project overrides, unreadable files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "smart-todo-settings-"));
  const previous = process.env[USER_FILE_ENV];
  try {
    delete process.env[USER_FILE_ENV];
    assert.equal(userSettingsPath(), join(agentDir, "omp-web-smart-todo.json"), "resolved under the (isolated) agent dir");
    const lockfile = join(dir, "omp-plugins.lock.json");
    const cwd = join(dir, "project");
    mkdirSync(join(cwd, ".omp"), { recursive: true });
    assert.deepEqual(await loadSettings(cwd, true, { lockfile }), { ...DEFAULTS, enabled: false }, "no file at all");
    writeFileSync(lockfile, JSON.stringify({ plugins: {}, settings: { "omp-smart-todo": { maxNodes: 40, judgeTokenBudget: 9000 }, other: { maxNodes: 1 } } }));
    writeFileSync(join(agentDir, "omp-web-smart-todo.json"), JSON.stringify({ enabled: true, judgeModel: "@slow", maxDepth: 4 }));
    writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-smart-todo": { judgeTokenBudget: 100, maxNodes: 96 } } }));
    const loaded = await loadSettings(cwd, true, { lockfile });
    assert.equal(loaded.enabled, true);
    assert.deepEqual(loaded.judgeModel, ["@slow"]);
    assert.equal(loaded.maxNodes, 40);
    assert.equal(loaded.maxDepth, 4);
    assert.equal(loaded.judgeTokenBudget, 100);
    const override = join(dir, "elsewhere.json");
    writeFileSync(override, JSON.stringify({ enabled: false }));
    process.env[USER_FILE_ENV] = override;
    assert.equal(userSettingsPath(), override);
    assert.equal((await loadSettings(cwd, false, { lockfile })).enabled, false);
    writeFileSync(override, "{ not json");
    const broken = await loadSettings(cwd, false, { lockfile });
    assert.equal(broken.judgeTokenBudget, 0, "an unreadable policy must not spend");
    assert.equal(broken.enabled, true);
  } finally {
    if (previous === undefined) delete process.env[USER_FILE_ENV];
    else process.env[USER_FILE_ENV] = previous;
    rmSync(join(agentDir, "omp-web-smart-todo.json"), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two tiers: fast and deep model lists, the five thinking levels, the parallelism of each tier", () => {
  const settings = settingsFor({
    plugin: { judgeModelFast: "local/fast, @smol", judgeThinking: "high", judgeThinkingFast: "off", judgeParallel: 4, judgeParallelFast: 8 },
    user: { judgeModelFast: ["local/tiny"], judgeThinking: "medium", judgeThinkingFast: "minimal", judgeParallel: "many", judgeParallelFast: 16 },
  });
  assert.deepEqual(settings.judgeModelFast, ["local/tiny"]);
  assert.deepEqual(settings.judgeModel, ["@plan", "@task", "@default"]);
  assert.equal(settings.judgeThinking, "medium");
  assert.equal(settings.judgeThinkingFast, "off", "an unknown level keeps the lower layer");
  assert.equal(settings.judgeParallel, 4, "a malformed value keeps the lower layer");
  assert.equal(settings.judgeParallelFast, 16);
  for (const level of ["off", "low", "medium", "high", "auto"]) {
    assert.equal(settingsFor({ user: { judgeThinking: level } }).judgeThinking, level);
    assert.equal(settingsFor({ user: { judgeThinkingFast: level } }).judgeThinkingFast, level);
  }
  assert.equal(settingsFor({ user: { judgeThinking: "xhigh" } }).judgeThinking, "auto");
  assert.equal(settingsFor({ user: { judgeThinkingFast: 3 } }).judgeThinkingFast, "low");
  // A project changes nothing of the tiers.
  const project = settingsFor({ user: { judgeModelFast: "local/tiny" }, project: { judgeModelFast: "external/large", judgeThinkingFast: "high", judgeThinking: "high", judgeParallel: 32 } });
  assert.deepEqual(project.judgeModelFast, ["local/tiny"]);
  assert.equal(project.judgeThinkingFast, "low");
  assert.equal(project.judgeThinking, "auto");
  assert.equal(project.judgeParallel, 2);
});

test("judge defaults are omp role aliases, and configured chains keep explicit models before fallback roles", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.omp.settings.judgeModel.default, "@plan,@task,@default", "deep default: the omp plan role (explicitly configured only), then the task role, then @default");
  assert.equal(manifest.omp.settings.judgeModelFast.default, "@smol,@default", "fast default: the omp smol (fast) role, then @default");
  assert.equal(manifest.omp.settings.judgeModel.default.includes("@slow"), false, "no @slow in the deep default");
  assert.equal(manifest.omp.settings.judgeModel.default.includes("@judge"), false, "no @judge in the deep default: the deep judge uses the plan role, not the judge role");
  const defaults = settingsFor();
  assert.deepEqual(defaults.judgeModel, ["@plan", "@task", "@default"]);
  assert.deepEqual(defaults.judgeModelFast, ["@smol", "@default"]);
  assert.ok(defaults.judgeModel.indexOf("@plan") < defaults.judgeModel.indexOf("@task"), "@plan is tried before @task");
  assert.ok(defaults.judgeModel.indexOf("@task") < defaults.judgeModel.indexOf("@default"), "@task is tried before @default");
  assert.ok(defaults.judgeModel.every((spec) => spec.startsWith("@")), "no concrete model IDs are hardcoded as defaults");
  assert.ok(defaults.judgeModelFast.every((spec) => spec.startsWith("@")), "no concrete model IDs are hardcoded as defaults");
  // A configured chain is preserved verbatim, in fallback order: explicit
  // provider/model specs first, then role aliases; tests use explicit models
  // this way while production reuses omp modelRoles for the aliases.
  const configured = settingsFor({
    user: { judgeModel: "provider/deep-1, @task, @default", judgeModelFast: ["provider/fast-1", "@smol", "@default"] },
  });
  assert.deepEqual(configured.judgeModel, ["provider/deep-1", "@task", "@default"]);
  assert.deepEqual(configured.judgeModelFast, ["provider/fast-1", "@smol", "@default"]);
});

test("the removed second-opinion switch is tolerated and ignored", () => {
  const settings = settingsFor({ plugin: { stopSecondOpinion: false }, user: { stopSecondOpinion: "yes" }, project: { stopSecondOpinion: true } });
  assert.deepEqual(settings, DEFAULTS);
  assert.equal("stopSecondOpinion" in settings, false);
});

