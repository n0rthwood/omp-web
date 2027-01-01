// #229 review round 2 (finding 4) regression: both activity surfaces — the
// history-browsing header indicator and the live phase row — must render the
// EFFECTIVE activity (background hold / stop-check note / phase), never the
// raw installed phase. A snapshot-recovered hold installs `finishing`, and a
// live hold keeps the last waiting_model phase; rendering that raw text told
// the owner "Finishing turn..." / "Waiting for model..." over a wait on
// background work that can last minutes.
// Runs the REAL ChatWindow render against a stubbed useAgentSession via
// renderToStaticMarkup; the mock delegates to the real hook when no fixture
// is active, so other test files in the same bun run are unaffected.
import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const fixture = {
  active: false,
  messages: [],
  entryIds: [],
  outline: [],
  historyHasEarlier: false,
  historyBrowsing: false,
  agentRunning: false,
  agentPhase: null,
  backgroundHold: false,
  extensionStatuses: [],
};
const realHookModule = await import("../hooks/useAgentSession.ts");
mock.module("@/hooks/useAgentSession", () => ({
  ...realHookModule,
  useAgentSession: (opts) => {
    if (!fixture.active) return realHookModule.useAgentSession(opts);
    return {
      loading: false, error: null, refreshError: null,
      data: { messages: fixture.messages }, messages: fixture.messages, entryIds: fixture.entryIds,
      streamState: { isStreaming: false, streamingMessage: null },
      agentRunning: fixture.agentRunning, bashRunning: false, pendingBash: null,
      modelNames: {}, modelList: [], modelError: null, modelScopeWarnings: [], hiddenModelCount: 0,
      modelThinkingLevels: {}, modelThinkingLevelMaps: {}, modelRoles: [], toolPreset: null, thinkingLevel: null,
      retryInfo: null, contextUsage: null, tokensPerSecond: null, forkingEntryId: null,
      isCompacting: false, compactError: null, compactResult: null, displayModel: null, modelSwitching: false, sessionStats: null,
      slashCommands: [], slashCommandsLoading: false, queuedMessages: null, activeWaits: [], subagents: [], planMode: null,
      notices: [], recapNotices: [], extensionDialog: null, extensionCustomUi: null,
      extensionStatuses: fixture.extensionStatuses, extensionWidgets: [],
      respondToExtensionUi: () => {}, sendExtensionCustomInput: () => {},
      isAutoModelSelection: false, agentPhase: fixture.agentPhase, backgroundHold: fixture.backgroundHold, isNew: false,
      historyHasEarlier: fixture.historyHasEarlier, historyLoading: false, handleLoadEarlier: async () => {},
      sessionIdRef: { current: "sess-activity-test" }, scrollContainerRef: { current: null }, scrollContentRef: { current: null },
      autoFollow: true, toggleAutoFollow: () => {},
      outline: fixture.outline, outlineLoading: false, outlineError: null, loadOutline: async () => {},
      historyBrowsing: fixture.historyBrowsing, historyTargetEntryId: null, historyNavigationLoading: false, historyNavigationError: null,
      handleJumpToEntry: async () => {}, handleReturnToLatest: async () => {}, cancelHistoryNavigation: () => {},
      handleSend: () => {}, handleAbort: () => {}, handleFork: () => {}, handleNavigate: () => {},
      handleModelChange: () => {}, handleRoleModelChange: () => {},
      handleCompact: () => {}, handleSteer: () => {}, handleFollowUp: () => {}, handlePromptWithStreamingBehavior: () => {},
      handleAbortCompaction: () => {}, handleRecallQueue: () => {}, handleBuiltinSlashCommand: () => {}, handleSetPlanMode: () => {},
      handleToolPresetChange: () => {}, handleThinkingLevelChange: () => {}, loadSlashCommands: async () => {}, uploadSessionFiles: async () => ({}),
    };
  },
}));

const { ChatWindow } = await import("./ChatWindow.tsx");
const { I18nProvider } = await import("../hooks/useI18n.tsx");

const BACKGROUND_TEXT = "Waiting for background work";
const FINISHING_TEXT = "Finishing turn";
const WAITING_MODEL_TEXT = "Waiting for model";

function renderChat() {
  fixture.active = true;
  try {
    return renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ChatWindow, { session: { id: "s-activity", cwd: "/tmp" }, newSessionCwd: null }),
      ),
    );
  } finally {
    fixture.active = false;
  }
}

function historyActivityText(html) {
  const match = html.match(/data-testid="history-live-activity"[\s\S]*?<\/span><span class="max-w-\[260px\] truncate">([^<]*)</);
  assert.ok(match, "history-browsing header must show the live activity indicator");
  return match[1];
}

test("history-browsing indicator names the hold, not the installed finishing phase", () => {
  fixture.messages = [{ role: "user", content: "q", timestamp: 1_700_000_000_000 }];
  fixture.entryIds = ["entry-0"];
  fixture.outline = [];
  fixture.historyBrowsing = true;
  fixture.agentRunning = true;
  // Exactly what snapshot recovery installs (#229 E3 finding 1): hold + finishing.
  fixture.backgroundHold = true;
  fixture.agentPhase = { kind: "finishing" };
  fixture.extensionStatuses = [];
  try {
    const html = renderChat();
    const activity = historyActivityText(html);
    assert.ok(activity.includes(BACKGROUND_TEXT), `hold must label the indicator "${BACKGROUND_TEXT}", got: ${activity}`);
    assert.ok(!activity.includes(FINISHING_TEXT), "a held run must not advertise finishing");
  } finally {
    fixture.historyBrowsing = false;
    fixture.agentRunning = false;
    fixture.backgroundHold = false;
    fixture.agentPhase = null;
  }
});

test("history-browsing indicator shows the stop-check note over the raw phase", () => {
  fixture.messages = [{ role: "user", content: "q", timestamp: 1_700_000_000_000 }];
  fixture.entryIds = ["entry-0"];
  fixture.outline = [];
  fixture.historyBrowsing = true;
  fixture.agentRunning = true;
  fixture.backgroundHold = false;
  fixture.agentPhase = { kind: "waiting_model" };
  fixture.extensionStatuses = [{ key: "smart-todo-check", text: "Checking completion RIGHTNOW" }];
  try {
    const html = renderChat();
    const activity = historyActivityText(html);
    assert.ok(activity.includes("Checking completion RIGHTNOW"), `stop-check note must replace the phase label, got: ${activity}`);
    assert.ok(!activity.includes(WAITING_MODEL_TEXT), "the misleading waiting-model label must not sit next to the note");
  } finally {
    fixture.historyBrowsing = false;
    fixture.agentRunning = false;
    fixture.agentPhase = null;
    fixture.extensionStatuses = [];
  }
});

test("live hold shows only the background row; the raw phase row never renders beside it", () => {
  fixture.messages = [{ role: "user", content: "q", timestamp: 1_700_000_000_000 }];
  fixture.entryIds = ["entry-0"];
  fixture.outline = [];
  fixture.historyBrowsing = false;
  fixture.agentRunning = true;
  fixture.backgroundHold = true;
  fixture.agentPhase = { kind: "finishing" };
  fixture.extensionStatuses = [];
  try {
    const html = renderChat();
    assert.ok(html.includes('data-testid="background-work-status"'), "the background hold row must render");
    assert.ok(!html.includes(FINISHING_TEXT), "the recovered finishing phase must never surface while held");
    assert.ok(!html.includes('data-testid="history-live-activity"'), "no history indicator outside browsing");
  } finally {
    fixture.agentRunning = false;
    fixture.backgroundHold = false;
    fixture.agentPhase = null;
  }
});

// #229 review round 3 (finding 2): the history-browsing indicator must not
// append the model-wait timer while a background hold or the stop-check note
// overrides the activity label — the clock would present model-wait time as
// background-work / completion-check time. The live phase row already hid it;
// both surfaces agree via one showWaitElapsed gate.
test("history indicator hides the model-wait timer during a live hold", () => {
  fixture.messages = [{ role: "user", content: "q", timestamp: 1_700_000_000_000 }];
  fixture.entryIds = ["entry-0"];
  fixture.outline = [];
  fixture.historyBrowsing = true;
  fixture.agentRunning = true;
  // A LIVE hold keeps the waiting_model phase the loop last had — exactly
  // the state that made the timer sit next to "Waiting for background work".
  fixture.backgroundHold = true;
  fixture.agentPhase = { kind: "waiting_model", waitStartedAt: Date.now() - 30_000 };
  fixture.extensionStatuses = [];
  try {
    const html = renderChat();
    const activity = historyActivityText(html);
    assert.ok(activity.includes(BACKGROUND_TEXT), `hold must label the indicator, got: ${activity}`);
    assert.ok(!html.includes('data-testid="history-wait-elapsed"'), "no model-wait clock over a background hold");
    assert.ok(!html.includes('data-testid="wait-elapsed"'), "no model-wait clock in the live row during a hold");
  } finally {
    fixture.historyBrowsing = false;
    fixture.agentRunning = false;
    fixture.backgroundHold = false;
    fixture.agentPhase = null;
  }
});

test("history indicator hides the model-wait timer during the stop-check note", () => {
  fixture.messages = [{ role: "user", content: "q", timestamp: 1_700_000_000_000 }];
  fixture.entryIds = ["entry-0"];
  fixture.outline = [];
  fixture.historyBrowsing = true;
  fixture.agentRunning = true;
  fixture.backgroundHold = false;
  fixture.agentPhase = { kind: "waiting_model", waitStartedAt: Date.now() - 30_000 };
  fixture.extensionStatuses = [{ key: "smart-todo-check", text: "Checking completion RIGHTNOW" }];
  try {
    const html = renderChat();
    assert.ok(html.includes("Checking completion RIGHTNOW"), "note must render");
    assert.ok(!html.includes('data-testid="history-wait-elapsed"'), "no model-wait clock next to the stop-check note");
  } finally {
    fixture.historyBrowsing = false;
    fixture.agentRunning = false;
    fixture.agentPhase = null;
    fixture.extensionStatuses = [];
  }
});

test("plain model wait still shows the timer on both surfaces", () => {
  fixture.messages = [{ role: "user", content: "q", timestamp: 1_700_000_000_000 }];
  fixture.entryIds = ["entry-0"];
  fixture.outline = [];
  fixture.historyBrowsing = true;
  fixture.agentRunning = true;
  fixture.backgroundHold = false;
  fixture.agentPhase = { kind: "waiting_model", waitStartedAt: Date.now() - 30_000 };
  fixture.extensionStatuses = [];
  try {
    const browsing = renderChat();
    assert.ok(browsing.includes('data-testid="history-wait-elapsed"'), "an ordinary model wait keeps its elapsed clock (header)");
    fixture.historyBrowsing = false;
    const live = renderChat();
    assert.ok(live.includes('data-testid="wait-elapsed"'), "an ordinary model wait keeps its elapsed clock (live row)");
  } finally {
    fixture.historyBrowsing = false;
    fixture.agentRunning = false;
    fixture.agentPhase = null;
  }
});
