import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { PromptBlockEditor } = await jiti.import("./PromptBlockEditor.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

function renderEditor(blockIndex) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(PromptBlockEditor, { blockIndex, cwd: "/proj", onClose: () => {} }),
    ),
  );
}

test("block 1 editor offers both replace-base and append modes", () => {
  const html = renderEditor(0);
  assert.match(html, /data-testid="prompt-block-editor"/);
  assert.match(html, /Edit system prompt block 1/);
  assert.match(html, /Base template block/);
  assert.match(html, /Replace the base template/);
  assert.match(html, /Append at the end of the prompt/);
  // Exactly the two SDK-allowed modes for the base block.
  assert.equal((html.match(/type="radio"/g) ?? []).length, 2);
  // Honesty note about non-base blocks must NOT appear for block 1.
  assert.doesNotMatch(html, /does not support replacing an individual non-base block/);
});

test("non-base block editor offers append only and states replace is unsupported", () => {
  const html = renderEditor(2);
  assert.match(html, /Edit system prompt block 3/);
  assert.match(html, /SDK-internal block/);
  assert.match(html, /does not support replacing an individual non-base block without patching the SDK/);
  assert.match(html, /Append at the end of the prompt/);
  assert.doesNotMatch(html, /Replace the base template/);
  assert.equal((html.match(/type="radio"/g) ?? []).length, 1);
  // Append is forced to the very end — no position choice is offered.
  assert.match(html, /very end of the whole system prompt/);
  assert.match(html, /no position choice/);
});
