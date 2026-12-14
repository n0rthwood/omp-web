// Issue #186 feature A UI contracts, rendered server-side:
// - the editor renders nothing while closed and shows the loading state
//   (never prefetched browser values) on open, before its fetch resolves;
// - the composer shows neutral placeholders while plan/thinking/tools
//   server state is still loading (null), never a guessed Execute/auto.
// Individually runnable: bun test components/ConversationConfigEditor.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ConversationConfigEditor } = await jiti.import("./ConversationConfigEditor.tsx");
const { ChatInput } = await jiti.import("./ChatInput.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

function editor(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ConversationConfigEditor, {
        open: false,
        onClose() {},
        cwd: "/tmp/proj",
        sessionId: null,
        ...props,
      }),
    ),
  );
}

test("editor renders nothing while closed", () => {
  assert.equal(editor({}), "");
});

test("open editor shows the server-loading state, no seeded values", () => {
  const html = editor({ open: true });
  assert.match(html, /Conversation settings/);
  assert.match(html, /Loading server configuration/);
  assert.doesNotMatch(html, /Execute/);
});

function chatInput(extra) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        ...extra,
      }),
    ),
  );
}

test("null planMode shows Loading, never Execute", () => {
  const html = chatInput({ planMode: null, onSetPlanMode() {} });
  assert.match(html, /Loading…/);
  assert.doesNotMatch(html, />Execute</);
});

test("loaded execute planMode still shows Execute", () => {
  const html = chatInput({ planMode: { enabled: false, available: true }, onSetPlanMode() {} });
  assert.match(html, />Execute</);
});

test("null thinking/tools show placeholders, not guessed defaults", () => {
  const html = chatInput({
    thinkingLevel: null,
    onThinkingLevelChange() {},
    toolPreset: null,
    onToolPresetChange() {},
  });
  assert.match(html, /…/);
  assert.doesNotMatch(html, /Use omp default|Reasoning off/);
});
