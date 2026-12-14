// End-to-end guard for the extension UI select round trip on the host seam:
//   SDK recovery code calls ctx.select(title, [{label,description} x3]) with no
//   tool call active → decorateWebUiContext emits extension_ui_request →
//   web-compat forwards it (host frame, never the SDK's own request) → the
//   browser answers extension_ui_response → web-compat routes it to the host
//   pending map (NOT the SDK) → the awaited SDK promise resolves with the
//   chosen label.
// Runs the REAL decorator over a stub ExtensionUIContext + the REAL
// createWebCompat host minus the SDK agent. Individually runnable:
//   bun test ops/session-host/extension-select-roundtrip.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
const savedNoTitle = process.env.PI_NO_TITLE;
const runDir = mkdtempSync(join(tmpdir(), "omp-select-rt-"));
process.env.OMP_WEB_HOST_RUN_DIR = runDir;
delete process.env.PI_NO_TITLE;

const { decorateWebUiContext } = await import("./ui-decoration.ts");
const { createWebCompat } = await import("./web-compat.ts");

after(() => {
  if (savedRunDir === undefined) delete process.env.OMP_WEB_HOST_RUN_DIR;
  else process.env.OMP_WEB_HOST_RUN_DIR = savedRunDir;
  if (savedNoTitle === undefined) delete process.env.PI_NO_TITLE;
  else process.env.PI_NO_TITLE = savedNoTitle;
  rmSync(runDir, { recursive: true, force: true });
});

async function until(predicate, what, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

function makeHost() {
  const forwarded = [];
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: () => undefined,
    reloadFromDisk: async () => {},
  };
  const sessionManager = {
    getEntries: () => [],
    getHeader: () => ({ id: "select-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => undefined,
    getSessionFile: () => "",
    buildSessionContext: () => ({ messages: [] }),
  };
  const session = {
    agent: { state: { messages: [] } },
    extensionRunner: { getRegisteredCommands: () => [] },
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    getTodoPhases: () => [],
    getPlanModeState: () => undefined,
    sessionId: "select-session",
    sessionFile: "",
    sessionManager,
    settings,
    modelRegistry: { getAvailable: () => [] },
  };
  // The decoration is created AFTER the compat object (main.ts does the same
  // through the getDecoration thunk: runRpcMode calls the setter later).
  let decoration;
  const compat = createWebCompat({
    session,
    sessionManager,
    settings,
    cwd: runDir,
    transport: {
      emitHostFrame() {},
      forwardToSdk: (frame) => forwarded.push(frame),
      hasOpenPrompt: () => false,
      releasePrompt: () => {},
      socketPath: join(runDir, "select.sock"),
      socketKey: "select",
    },
    eventBus: { on: () => () => {} },
    getDecoration: () => decoration,
    onShutdown: () => {},
  });
  // runRpcMode's setToolUIContext hook: decorate the SDK's UI context inside
  // the callback, forwarding frames to the wire as host-only frames.
  const hostFrames = [];
  const sdkContext = {}; // every browser-facing method is installed by the decorator
  decoration = decorateWebUiContext(sdkContext, (frame) => hostFrames.push(frame));
  compat.handleOutboundFrame({ type: "available_commands_update", commands: [] });
  return { compat, decoration, sdkContext, hostFrames, forwarded };
}

const OPTIONS = [
  { label: "describe", description: "Explain the failure, then stop." },
  { label: "ignore", description: "Retry the turn without the image attachment." },
  { label: "switch", description: "Fail over to the fallback model." },
];

test("select raised with no tool call arrives as one frame and resolves from the browser answer", async (t) => {
  const { compat, sdkContext, hostFrames, forwarded } = makeHost();
  t.after(() => compat.dispose());

  const pending = sdkContext.select("Recover the image turn", OPTIONS);
  await until(() => hostFrames.length === 1, "select frame emission");

  const frame = hostFrames[0];
  assert.equal(frame.type, "extension_ui_request");
  assert.equal(frame.method, "select", "not a tool-scoped dialog: host handles select");
  assert.equal(frame.title, "Recover the image turn");
  assert.equal(typeof frame.id, "string");
  assert.deepEqual(frame.options, OPTIONS, "three labelled options preserved verbatim");
  assert.equal(forwarded.length, 0, "host-issued requests never reach the SDK wire");

  // The label the browser button posts for the middle option.
  compat.handleInboundFrame({ type: "extension_ui_response", id: frame.id, value: "ignore" });
  assert.equal(await pending, "ignore", "the awaited SDK promise resolves with the chosen label");
  assert.equal(hostFrames.length, 1, "no cancellation frame for an answered dialog");
  assert.equal(forwarded.length, 0, "the answer is consumed host-side, never forwarded to the SDK");
});

test("a select response for an unknown id is forwarded to the SDK (login/open_url owners)", async (t) => {
  const { compat, forwarded } = makeHost();
  t.after(() => compat.dispose());
  compat.handleInboundFrame({ type: "extension_ui_response", id: "sdk-owned", value: "x" });
  assert.equal(forwarded.length, 1);
  assert.deepEqual(forwarded[0], { type: "extension_ui_response", id: "sdk-owned", value: "x" });
});

test("a timed-out select settles its default and tells the browser to close", async (t) => {
  const { compat, sdkContext, hostFrames } = makeHost();
  t.after(() => compat.dispose());
  const started = sdkContext.select("Recover the image turn", OPTIONS, { timeout: 25 });
  assert.equal(await started, undefined, "timeout resolves the SDK default");
  const cancel = hostFrames.find((f) => f.method === "cancel");
  assert.ok(cancel, "browser gets the wrapper-consumed dismissal");
  assert.equal(cancel.targetId, hostFrames[0].id);
});
test("formDialog emits the whole HTML form and resolves SDK-shaped data", async (t) => {
  const { compat, sdkContext, hostFrames } = makeHost();
  t.after(() => compat.dispose());
  const pending = sdkContext.formDialog(
    "<form><p>Which color?</p><label><input type=\"radio\" name=\"color\" value=\"red\" checked>Red</label><label><input type=\"radio\" name=\"color\" value=\"blue\">Blue</label></form>",
  );
  await until(() => hostFrames.length === 1, "form frame emission");
  const frame = hostFrames[0];
  assert.equal(frame.method, "form", "ask whole-form path remains available");
  assert.match(frame.html, /Which color/);
  compat.handleInboundFrame({ type: "extension_ui_response", id: frame.id, data: { color: "blue" } });
  assert.deepEqual(await pending, { data: { color: "blue" } });
});

test("decorated select still supports the field-by-field fallback channel", async (t) => {
  const frames = [];
  const sdkContext = {};
  // The SDK RPC context exposes formDialog as an always-present prototype
  // getter; decoration shadows it with the web form implementation.
  Object.defineProperty(sdkContext, "formDialog", {
    configurable: true,
    get: () => () => Promise.resolve(undefined),
  });
  assert.equal(typeof sdkContext.formDialog, "function", "getter present before decoration");
  const decoration = decorateWebUiContext(sdkContext, (frame) => frames.push(frame));
  assert.equal(typeof sdkContext.formDialog, "function", "decoration installs whole-form support");

  // A fallback-style radio select round-trips its presentation options.
  const pending = sdkContext.select("Context\n\nPick one?", ["Alpha", "Beta"], {
    selectionMarker: "radio",
    initialIndex: 1,
    outline: true,
    helpText: "navigate",
  });
  await until(() => frames.length === 1, "fallback select frame emission");
  assert.equal(frames[0].method, "select");
  assert.equal(frames[0].selectionMarker, "radio");
  assert.equal(frames[0].initialIndex, 1);
  decoration.resolveResponse(frames[0].id, { type: "extension_ui_response", id: frames[0].id, value: "Beta" });
  assert.equal(await pending, "Beta");
});

test("form timeout returns SDK defaults and marks the result timed out", async (t) => {
  const { compat, sdkContext, hostFrames } = makeHost();
  t.after(() => compat.dispose());
  const pending = sdkContext.formDialog(
    "<form><label><input type=\"radio\" name=\"color\" value=\"red\" checked>Red</label><label><input type=\"radio\" name=\"color\" value=\"blue\">Blue</label></form>",
    { timeout: 25 },
  );
  const result = await pending;
  assert.deepEqual({ ...result.data }, { color: "red" });
  assert.equal(result.timedOut, true);
  assert.equal(hostFrames.find((frame) => frame.method === "cancel").targetId, hostFrames[0].id);
});
