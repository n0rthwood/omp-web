import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  buildPromptBlockSaveRequest,
  derivePromptBlockEditTarget,
  extractTemplatePlaceholders,
  missingTemplatePlaceholders,
  promptKeyForBlockEditMode,
  sdkBaseTemplateText,
  savedAppendText,
  seedPromptBlockEditorText,
} = await jiti.import("./prompt-block-editor.ts");

test("block 0 (base template) offers replace-base and append, defaults to replace", () => {
  const target = derivePromptBlockEditTarget(0);
  assert.equal(target.blockIndex, 0);
  assert.equal(target.originKind, "base-template");
  assert.deepEqual([...target.modes], ["replace-base", "append"]);
  assert.equal(target.defaultMode, "replace-base");
});

test("blocks 1..n (SDK-internal sources) offer append only, forced to the end", () => {
  for (const index of [1, 2, 7]) {
    const target = derivePromptBlockEditTarget(index);
    assert.equal(target.originKind, "sdk-source");
    assert.deepEqual([...target.modes], ["append"]);
    assert.equal(target.defaultMode, "append");
  }
});

test("invalid block indexes are rejected", () => {
  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(() => derivePromptBlockEditTarget(bad), RangeError);
  }
});

test("edit modes map to the existing managed profile keys", () => {
  assert.equal(promptKeyForBlockEditMode("replace-base"), "baseTemplate");
  assert.equal(promptKeyForBlockEditMode("append"), "append");
});

test("save requests target exactly one existing profile key with the scope etag", () => {
  assert.deepEqual(
    buildPromptBlockSaveRequest({ cwd: "/proj", scope: "project", etag: "e1", mode: "append", text: "extra" }),
    { cwd: "/proj", scope: "project", etag: "e1", values: { append: "extra" } },
  );
  assert.deepEqual(
    buildPromptBlockSaveRequest({ cwd: null, scope: "global", etag: "e2", mode: "replace-base", text: "tpl {{x}}" }),
    { cwd: null, scope: "global", etag: "e2", values: { baseTemplate: "tpl {{x}}" } },
  );
  assert.deepEqual(
    buildPromptBlockSaveRequest({ scope: "global", etag: "e3", mode: "append", text: "" }),
    { cwd: null, scope: "global", etag: "e3", values: { append: "" } },
  );
});

test("extractTemplatePlaceholders finds {{ }} and {% %} tags, deduped and whitespace-normalized", () => {
  const text = "A {{ toolRefs.bash }} B {% if tools %} C {{toolRefs.bash}} D {{  inner\n spacing  }} E {% endif %}";
  assert.deepEqual(extractTemplatePlaceholders(text), [
    "{{ toolRefs.bash }}",
    "{% if tools %}",
    "{{ inner spacing }}",
    "{% endif %}",
  ]);
  assert.deepEqual(extractTemplatePlaceholders("plain text, no placeholders"), []);
});

test("missingTemplatePlaceholders reports only placeholders removed from the original", () => {
  const original = "{% if x %}{{a}}{% endif %}{{b}}";
  assert.deepEqual(missingTemplatePlaceholders(original, "{% if x %}{{ a }}{% endif %}{{b}}{{new}}"), []);
  assert.deepEqual(missingTemplatePlaceholders(original, "{{a}} {{new}}"), ["{% if x %}", "{% endif %}", "{{ b }}"]);
  assert.deepEqual(missingTemplatePlaceholders("", "anything"), []);
});

function catalogFixture() {
  return {
    cwd: "/proj",
    sdkVersion: "19.4.11",
    sdkTemplateHash: "deadbeef",
    revision: "r1",
    scopes: {
      global: { etag: "g1", values: { append: "global append", baseTemplate: "global base {{x}}" }, path: "/g.json" },
      project: { etag: "p1", values: { append: "project append" }, path: "/p.json" },
    },
    effective: {},
    sources: [{ id: "sdk:base", label: "Installed SDK base template", group: "SDK", content: "sdk base {% if y %}", format: "template", readOnlyReason: "" }],
    presets: [],
    appliesTo: "new-conversations",
  };
}

test("sdkBaseTemplateText reads the sdk:base catalog source", () => {
  assert.equal(sdkBaseTemplateText(catalogFixture()), "sdk base {% if y %}");
  const empty = catalogFixture();
  empty.sources = [];
  assert.equal(sdkBaseTemplateText(empty), "");
});

test("seeds: replace-base inherits own→global→SDK; append always starts empty", () => {
  const catalog = catalogFixture();
  // replace-base seeds from template source, never rendered text.
  assert.equal(seedPromptBlockEditorText(catalog, "global", "replace-base"), "global base {{x}}");
  assert.equal(seedPromptBlockEditorText(catalog, "project", "replace-base"), "global base {{x}}");
  // append never seeds from a saved value: the box takes NEW text that is
  // force-appended; saving replaces the saved append (owner decision 2026-12-14).
  assert.equal(seedPromptBlockEditorText(catalog, "global", "append"), "");
  assert.equal(seedPromptBlockEditorText(catalog, "project", "append"), "");

  const bare = catalogFixture();
  bare.scopes.global.values = {};
  bare.scopes.project.values = {};
  assert.equal(seedPromptBlockEditorText(bare, "global", "replace-base"), "sdk base {% if y %}");
  assert.equal(seedPromptBlockEditorText(bare, "project", "replace-base"), "sdk base {% if y %}");
  assert.equal(seedPromptBlockEditorText(bare, "global", "append"), "");
  assert.equal(seedPromptBlockEditorText(bare, "project", "append"), "");
});

test("savedAppendText reports the scope's own value, then global inheritance", () => {
  const catalog = catalogFixture();
  assert.equal(savedAppendText(catalog, "global"), "global append");
  assert.equal(savedAppendText(catalog, "project"), "project append");
  const bare = catalogFixture();
  bare.scopes.project.values = {};
  assert.equal(savedAppendText(bare, "project"), "global append");
  bare.scopes.global.values = {};
  assert.equal(savedAppendText(bare, "global"), "");
  assert.equal(savedAppendText(bare, "project"), "");
});
