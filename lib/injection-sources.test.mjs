import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  INJECTION_SOURCES,
  classifyCustomType,
  classifyInjection,
  injectionSwitches,
} = await jiti.import("./injection-sources.ts");

// #205: Smart TODO plugin messages are render-only sources: classified and
// labelled, but there is no omp setting that turns them off.

test("smart-todo custom types classify to their own sources", () => {
  const context = classifyCustomType("smart-todo:context", "");
  assert.equal(context.sourceId, "smart-todo-context");
  assert.equal(context.label, "Smart TODO context");
  assert.equal(context.setting, undefined);

  const reminder = classifyCustomType("smart-todo:reminder", "");
  assert.equal(reminder.sourceId, "smart-todo-reminder");
  assert.equal(reminder.label, "Smart TODO reminder");
  assert.equal(reminder.setting, undefined);

  // #209: the late-resume message of the stop judge.
  const resume = classifyCustomType("smart-todo:resume", "");
  assert.equal(resume.sourceId, "smart-todo-resume");
  assert.equal(resume.label, "Smart TODO resume");
  assert.equal(resume.setting, undefined);
});

test("smart-todo sources are defined without a setting", () => {
  for (const id of ["smart-todo-context", "smart-todo-reminder", "smart-todo-resume"]) {
    const def = INJECTION_SOURCES[id];
    assert.equal(def.id, id);
    assert.equal(def.setting, undefined, `${id} must be render-only`);
    assert.equal(typeof def.label, "string");
    assert.ok(def.label.length > 0);
  }
});

test("smart-todo sources never appear in the injection switch list", () => {
  const switchIds = injectionSwitches().flatMap((entry) => entry.sourceIds);
  assert.ok(!switchIds.includes("smart-todo-context"));
  assert.ok(!switchIds.includes("smart-todo-reminder"));
  assert.ok(!switchIds.includes("smart-todo-resume"));
});

test("classifyInjection handles smart-todo UI messages", () => {
  const reminder = classifyInjection({
    role: "custom",
    customType: "smart-todo:reminder",
    content: "[Smart TODO rev 3] Done t1",
  });
  assert.equal(reminder?.sourceId, "smart-todo-reminder");

  const context = classifyInjection({
    role: "custom",
    customType: "smart-todo:context",
    content: [{ type: "text", text: "Goal: migrate" }],
  });
  assert.equal(context?.sourceId, "smart-todo-context");

  assert.equal(classifyInjection({ role: "custom", customType: "other", content: "x" })?.sourceId, "unknown");
});
