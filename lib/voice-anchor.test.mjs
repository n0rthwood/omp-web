// #193: pure live-text anchor helpers — caret insertion, in-place delta
// replacement, detach on user edits, and final polished replacement.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  createVoiceAnchor,
  isVoiceAnchorIntact,
  applyVoiceAnchorUpdate,
  applyVoiceAnchorFinal,
} = await jiti.import("./voice-anchor.ts");

test("createVoiceAnchor inserts the first live text at the caret with the composer separator rule", () => {
  // Empty composer, empty selection.
  const created = createVoiceAnchor("", 0, 0, "hello");
  assert.equal(created.value, "hello");
  assert.equal(created.caret, 5);
  assert.deepEqual({ ...created.anchor }, { start: 0, end: 5, before: "", text: "hello" });

  // Text before the caret: a separator space joins them.
  const joined = createVoiceAnchor("do it", 5, 5, "now");
  assert.equal(joined.value, "do it now");
  assert.equal(joined.caret, 9);
  assert.equal(joined.anchor.before, "do it");
  assert.equal(joined.anchor.text, " now");

  // Trailing space already present: no double separator.
  const spaced = createVoiceAnchor("do it ", 6, 6, "now");
  assert.equal(spaced.value, "do it now");
  assert.equal(spaced.anchor.text, "now");

  // A selection is replaced by the live text.
  const selection = createVoiceAnchor("keep this", 5, 9, "that");
  assert.equal(selection.value, "keep that");
});

test("createVoiceAnchor rejects empty live text", () => {
  assert.equal(createVoiceAnchor("abc", 3, 3, ""), null);
});

test("isVoiceAnchorIntact requires unchanged text before the region and the exact live text inside", () => {
  const created = createVoiceAnchor("note: ", 6, 6, "hello");
  assert.equal(isVoiceAnchorIntact(created.anchor, created.value), true);
  // Typing after the region keeps the anchor trustworthy.
  assert.equal(isVoiceAnchorIntact(created.anchor, created.value + "!!"), true);
  // An edit inside the region does not.
  assert.equal(isVoiceAnchorIntact(created.anchor, "note: hellp"), false);
  // An edit before the region does not.
  assert.equal(isVoiceAnchorIntact(created.anchor, "NOTE: hello"), false);
});

test("applyVoiceAnchorUpdate replaces the live region in place", () => {
  const created = createVoiceAnchor("note: ", 6, 6, "hello");
  const updated = applyVoiceAnchorUpdate(created.anchor, created.value, "hello world");
  assert.equal(updated.value, "note: hello world");
  assert.equal(updated.caret, 17);
  assert.deepEqual({ ...updated.anchor }, { start: 6, end: 17, before: "note: ", text: "hello world" });
});

test("applyVoiceAnchorUpdate survives typing after the anchor", () => {
  const created = createVoiceAnchor("", 0, 0, "hello");
  const updated = applyVoiceAnchorUpdate(created.anchor, created.value + "!!", "hello world");
  assert.equal(updated.value, "hello world!!");
  assert.equal(updated.caret, 11);
});

test("applyVoiceAnchorUpdate detaches when the user edited inside the region", () => {
  const created = createVoiceAnchor("", 0, 0, "hello");
  assert.equal(applyVoiceAnchorUpdate(created.anchor, "hellp", "hello world"), null);
});

test("applyVoiceAnchorUpdate detaches when text before the anchor changed", () => {
  const created = createVoiceAnchor("x", 1, 1, "hello");
  assert.equal(applyVoiceAnchorUpdate(created.anchor, "xyhello", "hello world"), null);
});

test("applyVoiceAnchorUpdate rejects empty next text", () => {
  const created = createVoiceAnchor("", 0, 0, "hello");
  assert.equal(applyVoiceAnchorUpdate(created.anchor, created.value, ""), null);
});

test("applyVoiceAnchorFinal replaces the region with the polished text and dissolves the anchor", () => {
  const created = createVoiceAnchor("note: ", 6, 6, "hello");
  const finished = applyVoiceAnchorFinal(created.anchor, created.value, "Hello, world.");
  assert.equal(finished.value, "note: Hello, world.");
  assert.equal(finished.caret, 6 + 13);
});

test("applyVoiceAnchorFinal keeps a tail typed after the anchor", () => {
  const created = createVoiceAnchor("", 0, 0, "hello");
  const finished = applyVoiceAnchorFinal(created.anchor, created.value + " (draft)", "Hello!");
  assert.equal(finished.value, "Hello! (draft)");
  assert.equal(finished.caret, 6);
});

test("applyVoiceAnchorFinal detaches when the user edited inside the region", () => {
  const created = createVoiceAnchor("", 0, 0, "hello");
  assert.equal(applyVoiceAnchorFinal(created.anchor, "hellx", "Hello!"), null);
});
