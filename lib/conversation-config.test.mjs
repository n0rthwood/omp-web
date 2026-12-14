// Issue #186 feature A: the conversation-config aggregate reads omp's real
// layered settings (global via the process-wide Settings, project via
// `<cwd>/.omp/config.yml` + SDK project model roles) and persists defaults
// at either layer. Fixtures use Settings.loadIsolated against temp dirs so
// no test touches the developer's real ~/.omp/agent config.
// Individually runnable: bun test lib/conversation-config.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import "@oh-my-pi/pi-coding-agent/config/all-settings";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  ConversationConfigError,
  applyConversationDefaultsTo,
  conversationConfigRevision,
  readConversationConfigFrom,
  readConversationScopes,
  validateConversationDefaultsPatch,
} = await jiti.import("./conversation-config.ts");
const { readConversationToolPreset } = await jiti.import("./conversation-tool-defaults.ts");
const { formatRoleSelector } = await jiti.import("./model-roles.ts");

const MODELS = [
  { id: "model-one", provider: "acme", name: "Model One", api: "openai-completions", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 },
  { id: "model-two", provider: "acme", name: "Model Two", api: "openai-completions", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 },
];

/**
 * Fresh isolated world per test: one loadIsolated Settings (serving as both
 * the process-wide global instance and the cwd-scoped one, mirroring
 * getSettingsForCwd when cwd already matches), a fake registry, and temp
 * agent/project dirs. Project-scope config-file writes are re-read through
 * a fresh cloneForCwd, exactly like a later request would see them.
 */
async function withWorld(run) {
  const root = mkdtempSync(join(tmpdir(), "omp186-convconfig-"));
  const cwd = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const settings = await Settings.loadIsolated({ cwd, agentDir });
  const deps = {
    settings,
    scoped: settings,
    modelRegistry: { getAvailable: () => [...MODELS], getError: () => undefined },
    agentDir,
    cwd,
  };
  try {
    await run({ root, cwd, agentDir, settings, deps });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("empty configuration: schema defaults are the effective values, layers unset", async () => {
  await withWorld(async ({ deps }) => {
    const snapshot = await readConversationConfigFrom(deps, null);
    assert.deepEqual(snapshot.scopes.global, {
      modelSelector: null, thinkingLevel: null, planEnabled: null, planDefaultOnStartup: null, toolPreset: null,
    });
    assert.deepEqual(snapshot.scopes.project, snapshot.scopes.global);
    assert.equal(snapshot.effective.planEnabled, true);
    assert.equal(snapshot.effective.planDefaultOnStartup, false);
    assert.equal(snapshot.effective.startsInPlan, false);
    assert.equal(snapshot.effective.thinkingLevel, "high", "schema default of defaultThinkingLevel");
    assert.equal(snapshot.effective.toolPreset, "default");
    assert.equal(typeof snapshot.revision, "string");
    assert.equal(snapshot.session, null);
  });
});

test("global writes persist through omp's global layer and gate plan startup", async () => {
  await withWorld(async ({ deps, agentDir }) => {
    await applyConversationDefaultsTo(deps, "global", {
      modelSelector: "acme/model-one",
      thinkingLevel: "low",
      planEnabled: false,
      planDefaultOnStartup: true,
      toolPreset: "full",
    });
    const scopes = readConversationScopes(deps);
    assert.equal(scopes.global.modelSelector, "acme/model-one");
    assert.equal(scopes.global.thinkingLevel, "low");
    assert.equal(scopes.global.planEnabled, false);
    assert.equal(scopes.global.planDefaultOnStartup, true);
    assert.equal(readConversationToolPreset(agentDir, null), "full");

    const snapshot = await readConversationConfigFrom(deps, null);
    assert.equal(snapshot.effective.thinkingLevel, "low");
    assert.equal(snapshot.effective.planEnabled, false);
    assert.equal(snapshot.effective.startsInPlan, false, "plan.enabled=false gates defaultOnStartup");
    assert.equal(snapshot.effective.toolPreset, "full");

    await applyConversationDefaultsTo(deps, "global", { planEnabled: null });
    assert.equal(readConversationScopes(deps).global.planEnabled, null, "null clears the layer");
  });
});

test("project writes land in .omp/config.yml and survive a fresh scoped instance", { timeout: 30000 }, async () => {
  await withWorld(async ({ deps, cwd, agentDir, settings }) => {
    const { projectFileWritten } = await applyConversationDefaultsTo(deps, "project", {
      thinkingLevel: "xhigh",
      planDefaultOnStartup: true,
      toolPreset: "none",
      modelSelector: "acme/model-two",
    });
    assert.equal(projectFileWritten, true);
    const configYml = readFileSync(join(cwd, ".omp", "config.yml"), "utf8");
    assert.match(configYml, /xhigh/);
    assert.equal(readConversationToolPreset(agentDir, cwd), "none");
    assert.equal(deps.scoped.getProjectModelRole("default"), "acme/model-two");

    // Re-read the way production does after invalidateOmpRuntime: a fresh
    // Settings instance built from disk (persisted instances flush project
    // writes to .omp/config.yml; in-memory ones keep them per-instance).
    const freshScoped = await Settings.loadIsolated({ cwd, agentDir });
    const freshDeps = { ...deps, scoped: freshScoped };
    const scopes = readConversationScopes(freshDeps);
    assert.equal(scopes.project.thinkingLevel, "xhigh");
    assert.equal(scopes.project.planDefaultOnStartup, true);
    assert.equal(scopes.project.modelSelector, "acme/model-two");
    const snapshot = await readConversationConfigFrom(freshDeps, null);
    assert.equal(snapshot.effective.thinkingLevel, "xhigh");
    assert.equal(snapshot.effective.startsInPlan, true);
    assert.equal(snapshot.effective.toolPreset, "none", "project tool default beats global");

    // Persisted fixture instances keep debounced background saves armed;
    // disarm them so no autosave rewrites the file from a stale layer
    // during the assertions below.
    freshScoped.cancelPendingSaves();
    settings.cancelPendingSaves();
    await applyConversationDefaultsTo(deps, "project", { thinkingLevel: null, toolPreset: null });
    const after = readConversationScopes({
      ...deps,
      scoped: await Settings.loadIsolated({ cwd, agentDir }),
    });
    assert.equal(after.project.thinkingLevel, null);
    assert.equal(after.project.toolPreset, null);
    assert.equal(settings.getCwd(), cwd);
  });
});

test("revision changes iff a layer value changes (conflict token)", async () => {
  await withWorld(async ({ deps }) => {
    const before = conversationConfigRevision(readConversationScopes(deps));
    assert.equal(before, conversationConfigRevision(readConversationScopes(deps)));
    await applyConversationDefaultsTo(deps, "global", { toolPreset: "none" });
    const after = conversationConfigRevision(readConversationScopes(deps));
    assert.notEqual(before, after);
  });
});

test("validation rejects session-only and malformed values", () => {
  // `off` is a per-session thinking level but NOT a valid defaultThinkingLevel.
  assert.throws(() => validateConversationDefaultsPatch({ thinkingLevel: "off" }), ConversationConfigError);
  assert.throws(() => validateConversationDefaultsPatch({ thinkingLevel: "bogus" }), ConversationConfigError);
  assert.throws(() => validateConversationDefaultsPatch({ modelSelector: "has space/model" }), ConversationConfigError);
  assert.throws(() => validateConversationDefaultsPatch({ modelSelector: "" }), ConversationConfigError);
  assert.throws(() => validateConversationDefaultsPatch({ planEnabled: "yes" }), ConversationConfigError);
  assert.throws(() => validateConversationDefaultsPatch({ toolPreset: "everything" }), ConversationConfigError);
  assert.throws(() => validateConversationDefaultsPatch("nope"), ConversationConfigError);
  assert.deepEqual(
    validateConversationDefaultsPatch({ thinkingLevel: "high", planEnabled: null, toolPreset: "full" }),
    { thinkingLevel: "high", planEnabled: null, toolPreset: "full" },
  );
});

test("formatRoleSelector keeps the :off pin instead of dropping it", () => {
  const model = { provider: "acme", modelId: "model-one" };
  assert.equal(formatRoleSelector(model, "off"), "acme/model-one:off");
  assert.equal(formatRoleSelector(model, "high"), "acme/model-one:high");
  assert.equal(formatRoleSelector(model), "acme/model-one");
  assert.equal(formatRoleSelector(model, undefined), "acme/model-one");
});
