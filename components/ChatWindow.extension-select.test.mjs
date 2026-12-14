import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ExtensionDialog } = await jiti.import("./ChatWindow.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

function renderDialog(request, onRespond = () => {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ExtensionDialog, { request, onRespond }),
    ),
  );
}

const codexResetRequest = {
  type: "extension_ui_request",
  id: "select-codex-reset",
  method: "select",
  title: "Spend a saved Codex rate-limit reset?",
  options: [
    { label: "Yes", description: "Redeem now and remember yes for future eligible Codex resets." },
    { label: "No", description: "Do not auto-redeem saved Codex resets." },
  ],
};

test("renders select options that carry label/description objects without throwing", () => {
  const html = renderDialog(codexResetRequest);
  assert.match(html, />Yes</);
  assert.match(html, /Redeem now and remember yes for future eligible Codex resets\./);
  assert.match(html, />No</);
  assert.match(html, /Do not auto-redeem saved Codex resets\./);
});

test("still renders plain-string select options", () => {
  const html = renderDialog({
    type: "extension_ui_request",
    id: "select-plain",
    method: "select",
    title: "Pick one",
    options: ["Alpha", "Beta"],
  });
  assert.match(html, />Alpha</);
  assert.match(html, />Beta</);
});

test("renders as an in-flow transcript block, not a full-screen overlay", () => {
  const html = renderDialog({
    type: "extension_ui_request",
    id: "select-inline",
    method: "select",
    title: "Context\n\nWhich region?",
    options: ["Alpha", "Beta"],
  });
  assert.match(html, /data-testid="extension-inline-dialog"/);
  assert.match(html, /Which region\?/);
  assert.doesNotMatch(html, /position:absolute/);
  assert.doesNotMatch(html, /aria-modal/);
});

test("radio selects mark the preselected row", () => {
  const html = renderDialog({
    type: "extension_ui_request",
    id: "select-radio",
    method: "select",
    title: "Pick one",
    options: ["Alpha", "Beta"],
    selectionMarker: "radio",
    initialIndex: 1,
  });
  assert.match(html, /○ Alpha/);
  assert.match(html, /● Beta/);
});

test("checkbox selects mark checked rows and leave the Done row plain", () => {
  const html = renderDialog({
    type: "extension_ui_request",
    id: "select-checkbox",
    method: "select",
    title: "(1 selected) Pick many",
    options: ["Alpha", "Beta", "✓ Done selecting"],
    selectionMarker: "checkbox",
    checkedIndices: [1],
    markableCount: 2,
  });
  assert.match(html, /☐ Alpha/);
  assert.match(html, /☑ Beta/);
  assert.match(html, />✓ Done selecting</);
});

test("input dialogs (ask free-text / Other answers) render inline with their placeholder", () => {
  const html = renderDialog({
    type: "extension_ui_request",
    id: "input-other",
    method: "input",
    title: "Which region?",
    placeholder: "Type your own",
  });
  assert.match(html, /data-testid="extension-inline-dialog"/);
  assert.match(html, /placeholder="Type your own"/);
});
