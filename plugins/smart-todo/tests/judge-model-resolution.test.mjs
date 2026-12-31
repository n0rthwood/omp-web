import assert from "node:assert/strict";
import test from "node:test";
import "./fixture.mjs"; // sets an isolated agent dir before index.ts loads

const { createDefaultResolveModel, isPlanRoleConfigured, isPlanRoleSpec } = await import("../src/index.ts");
const { resolveJudgeModel } = await import("../src/judge.ts");

// Distinct stub models per spec, so a test can tell which chain entry won.
// `@plan` deliberately resolves to a model when it is asked: that is what
// omp's built-in plan defaults would return, and exactly what the guard
// must keep out of the deep-judge chain when `plan` is not configured.
const MODELS = {
  "@plan": { provider: "stub", id: "plan-configured" },
  "@plan:high": { provider: "stub", id: "plan-configured" },
  "@task": { provider: "stub", id: "task" },
  "@smol": { provider: "stub", id: "smol" },
  "@smol:low": { provider: "stub", id: "smol" },
  "provider/explicit": { provider: "provider", id: "explicit" },
};
const CURRENT = { provider: "stub", id: "current" };

function ctx({ resolve = (spec) => MODELS[spec], current = () => CURRENT, model } = {}) {
  return { cwd: "/tmp/smart-todo-plan-resolution", models: { resolve, current }, model };
}
const authOk = async () => ({ ok: true, apiKey: "test-only" });

test("isPlanRoleSpec: bare and thinking-suffixed @plan only", () => {
  assert.equal(isPlanRoleSpec("@plan"), true);
  assert.equal(isPlanRoleSpec("@plan:high"), true);
  assert.equal(isPlanRoleSpec("  @plan:low  "), true);
  assert.equal(isPlanRoleSpec("@task"), false);
  assert.equal(isPlanRoleSpec("@smol"), false);
  assert.equal(isPlanRoleSpec("@default"), false);
  assert.equal(isPlanRoleSpec("@judge"), false);
  assert.equal(isPlanRoleSpec("provider/plan"), false);
  assert.equal(isPlanRoleSpec("@planX"), false);
  assert.equal(isPlanRoleSpec("@plan:"), false);
});

test("isPlanRoleConfigured: provenance decides; unconfigured, missing, and throwing all fail closed", () => {
  assert.equal(isPlanRoleConfigured({ getModelRoleProvenance: () => "global" }), true);
  assert.equal(isPlanRoleConfigured({ getModelRoleProvenance: () => "project" }), true);
  assert.equal(isPlanRoleConfigured({ getModelRoleProvenance: () => "runtime" }), true);
  assert.equal(isPlanRoleConfigured({ getModelRoleProvenance: () => "default" }), false);
  // Provenance "default" wins even if a stale getModelRole reports a value.
  assert.equal(
    isPlanRoleConfigured({ getModelRoleProvenance: () => "default", getModelRole: () => "provider/plan" }),
    false,
  );
  // Without provenance, fall back to an explicitly configured role value.
  assert.equal(isPlanRoleConfigured({ getModelRole: () => "provider/plan" }), true);
  assert.equal(isPlanRoleConfigured({ getModelRole: () => undefined }), false);
  assert.equal(isPlanRoleConfigured({ getModelRole: () => "  " }), false);
  assert.equal(isPlanRoleConfigured(undefined), false);
  assert.equal(isPlanRoleConfigured(null), false);
  assert.equal(isPlanRoleConfigured({}), false);
  assert.equal(
    isPlanRoleConfigured({ getModelRoleProvenance: () => { throw new Error("uninitialized"); } }),
    false,
  );
});

test("configured plan resolves @plan (bare and with a thinking suffix); fast and explicit specs pass through", () => {
  const resolve = createDefaultResolveModel(ctx(), () => true);
  assert.deepEqual(resolve("@plan"), MODELS["@plan"]);
  assert.deepEqual(resolve("@plan:high"), MODELS["@plan:high"]);
  assert.deepEqual(resolve("@smol"), MODELS["@smol"]);
  assert.deepEqual(resolve("@smol:low"), MODELS["@smol:low"]);
  assert.deepEqual(resolve("provider/explicit"), MODELS["provider/explicit"]);
  assert.deepEqual(resolve("@task"), MODELS["@task"]);
});

test("unconfigured plan resolves to nothing, so the chain continues to @task, never to omp's built-in plan defaults", async () => {
  const resolve = createDefaultResolveModel(ctx(), () => false);
  assert.equal(resolve("@plan"), undefined, "the guard must not return the built-in-default model");
  assert.equal(resolve("@plan:high"), undefined);
  assert.deepEqual(resolve("@task"), MODELS["@task"], "the next chain entry still resolves");
  assert.deepEqual(resolve("@smol"), MODELS["@smol"], "the fast tier is untouched");
  const picked = await resolveJudgeModel({ resolveModel: resolve, getAuth: authOk }, ["@plan", "@task", "@default"]);
  assert.equal(picked?.label, "stub/task", "deep chain falls back to @task");
});

test("configured plan that resolves to no model also falls through to @task", async () => {
  const resolve = createDefaultResolveModel(ctx({ resolve: (spec) => (spec === "@plan" ? undefined : MODELS[spec]) }), () => true);
  assert.equal(resolve("@plan"), undefined);
  const picked = await resolveJudgeModel({ resolveModel: resolve, getAuth: authOk }, ["@plan", "@task", "@default"]);
  assert.equal(picked?.label, "stub/task");
});

test("configured plan with credentials wins the deep chain; fast chain stays @smol first", async () => {
  const resolve = createDefaultResolveModel(ctx(), () => true);
  const deep = await resolveJudgeModel({ resolveModel: resolve, getAuth: authOk }, ["@plan", "@task", "@default"]);
  assert.equal(deep?.label, "stub/plan-configured");
  const fast = await resolveJudgeModel({ resolveModel: resolve, getAuth: authOk }, ["@smol", "@default", "@plan", "@task"]);
  assert.equal(fast?.label, "stub/smol", "fast tier tries @smol before any deep fallback");
});

test("@default keeps its session-model fallback when no model resolves it", () => {
  const resolve = createDefaultResolveModel(ctx({ resolve: () => undefined }), () => false);
  assert.deepEqual(resolve("@default"), CURRENT, "falls back to models.current()");
  const withModel = createDefaultResolveModel(ctx({ resolve: () => undefined, model: MODELS["@task"] }), () => false);
  assert.deepEqual(withModel("@default"), MODELS["@task"], "the session model wins over current()");
});

test("default planConfigured lookup: with no initialized omp settings, @plan is unconfigured", () => {
  // This process never calls Settings.init(), so isSettingsInitialized()
  // is false and the real lookup must fail closed instead of throwing.
  const resolve = createDefaultResolveModel(ctx());
  assert.equal(resolve("@plan"), undefined);
  assert.deepEqual(resolve("@task"), MODELS["@task"]);
});
