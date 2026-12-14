import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ExtensionDialog, extensionDialogScrollTop } = await jiti.import("./ChatWindow.tsx");
const { applyInlineFormChoice, collectInlineFormData, InlineFormDialog, parseSafeFormHtml } = await jiti.import("./InlineFormDialog.tsx");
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

test("dialog arrival math lifts the bottom above the composer bound", () => {
  assert.equal(extensionDialogScrollTop({ scrollTop: 120, dialogBottom: 900, boundTop: 720 }), 300);
  assert.equal(extensionDialogScrollTop({ scrollTop: 120, dialogBottom: 700, boundTop: 720 }), 120);
});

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

test("form dialogs render an inline safe surface without injecting raw HTML", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(InlineFormDialog, {
        request: {
          type: "extension_ui_request",
          id: "form-safe",
          method: "form",
          html: "<form><script>alert(1)</script><label><input type=\"radio\" name=\"color\" value=\"red\" checked>Red</label></form>",
        },
        onRespond: () => {},
      }),
    ),
  );
  assert.match(html, /data-testid="extension-inline-dialog"/);
  assert.match(html, /<label/);
  assert.doesNotMatch(html, /alert\\(1\\)/);
  assert.doesNotMatch(html, /<script/);
});

test("clicking a later radio row moves the selection and unchecks the preselected sibling", () => {
  const model = parseSafeFormHtml(
    "<form><fieldset><legend>Seat</legend>"
    + "<label><input type=\"radio\" name=\"seat\" value=\"window\" checked>Window</label>"
    + "<label><input type=\"radio\" name=\"seat\" value=\"aisle\">Aisle</label>"
    + "</fieldset></form>",
  );
  const aisle = model.controls.find((control) => control.value === "aisle");
  const windowControl = model.controls.find((control) => control.value === "window");
  assert.equal(model.initialValues[windowControl.id], true);
  assert.equal(model.initialValues[aisle.id], false);
  // The state transition a real click on the aisle row produces via its change event.
  const next = applyInlineFormChoice(model.initialValues, model.controls, aisle, true);
  assert.equal(next[windowControl.id], false);
  assert.equal(next[aisle.id], true);
  assert.deepEqual({ ...collectInlineFormData(model, next) }, { seat: "aisle" });
});

test("radio inputs cover their option row instead of yielding pointer events to the dot overlay", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(InlineFormDialog, {
        request: {
          type: "extension_ui_request",
          id: "form-radio-hit",
          method: "form",
          html: "<form><label><input type=\"radio\" name=\"seat\" value=\"window\" checked>Window</label></form>",
        },
        onRespond: () => {},
      }),
    ),
  );
  assert.match(html, /<input type="radio" style="[^"]*inset:0[^"]*opacity:0/);
  assert.match(html, /<label/);
});

test("form response mapping matches SDK data shape", () => {
  const model = {
    nodes: [],
    initialValues: {},
    controls: [
      { id: "r1", tag: "input", type: "radio", name: "color", value: "red", checked: false, disabled: false, required: true, multiple: false, options: [] },
      { id: "r2", tag: "input", type: "radio", name: "color", value: "blue", checked: true, disabled: false, required: true, multiple: false, options: [] },
      { id: "c1", tag: "input", type: "checkbox", name: "fruit", value: "apple", checked: true, disabled: false, required: false, multiple: false, options: [] },
      { id: "c2", tag: "input", type: "checkbox", name: "fruit", value: "pear", checked: false, disabled: false, required: false, multiple: false, options: [] },
      { id: "n1", tag: "input", type: "number", name: "count", value: "", checked: false, disabled: false, required: false, multiple: false, options: [] },
    ],
  };
  assert.deepEqual({ ...collectInlineFormData(model, { r1: false, r2: true, c1: true, c2: false, n1: "4" }) }, {
    color: "blue",
    fruit: ["apple"],
    count: 4,
  });
});
