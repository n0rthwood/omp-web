// #212 session-host interaction: steer / follow_up admission receipts,
// long `wait` tool visibility, and Smart TODO answer/start command text.
// Individually runnable: bun test ops/session-host/web-compat-smart-todo.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat, buildSmartTodoAnswerText, buildSmartTodoStartText } from "./web-compat.ts";

function makeCompat(t, { commands = {} } = {}) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const runDir = mkdtempSync(join(tmpdir(), "omp212-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  const frames = [];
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
    getHeader: () => ({ id: "212-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => undefined,
    getSessionFile: () => "",
    buildSessionContext: () => ({ messages: [] }),
  };
  const session = {
    agent: { state: { messages: [], systemPrompt: "", thinkingLevel: "off" } },
    extensionRunner: {
      getRegisteredCommands: () => [],
      getCommand: (name) => commands[name],
      createCommandContext: () => ({}),
      runScoped: (fn) => fn(),
    },
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    queuedMessageCount: 0,
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    interruptMode: "immediate",
    sessionName: undefined,
    wakeSources: undefined,
    systemPrompt: [],
    messages: [],
    model: null,
    getContextUsage: () => null,
    getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: [] }),
    getTodoPhases: () => [],
    getPlanModeState: () => undefined,
    isFastModeEnabled: () => false,
    getUsageLimitState: () => null,
    getGoalModeState: () => null,
    tokenRate: { rate: () => null },
    sessionId: "212-session",
    sessionFile: "",
    sessionManager,
    settings,
  };
  const compat = createWebCompat({
    session,
    sessionManager,
    settings,
    cwd: runDir,
    transport: {
      emitHostFrame: (frame) => frames.push(frame),
      forwardToSdk: (frame) => forwarded.push(frame),
      hasOpenPrompt: () => false,
      releasePrompt: () => {},
      currentSeq: () => 0,
      socketPath: join(runDir, "212.sock"),
      socketKey: "212",
    },
    eventBus: { on: () => () => {} },
    getDecoration: () => undefined,
    onShutdown: () => {},
  });
  t.after(() => {
    compat.dispose();
    if (savedRunDir === undefined) delete process.env.OMP_WEB_HOST_RUN_DIR;
    else process.env.OMP_WEB_HOST_RUN_DIR = savedRunDir;
    rmSync(runDir, { recursive: true, force: true });
  });
  compat.handleOutboundFrame({ type: "available_commands_update", commands: [] });
  return { compat, frames, forwarded };
}

async function until(predicate, what) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test("smart-todo answer text: validated, whitespace-collapsed, single-token id", () => {
  assert.equal(buildSmartTodoAnswerText("d1", "use host A"), "/smart-todo answer d1 use host A");
  assert.equal(buildSmartTodoAnswerText(" d1 ", "line one\nline two"), "/smart-todo answer d1 line one line two");
  assert.throws(() => buildSmartTodoAnswerText("", "x"), /decisionId/);
  assert.throws(() => buildSmartTodoAnswerText("d 1", "x"), /single token/);
  assert.throws(() => buildSmartTodoAnswerText("d1", "  "), /answer/);
  assert.equal(buildSmartTodoStartText(), "/smart-todo start");
});

test("smart_todo_answer dispatches an extension command and emits state-changed", async (t) => {
  const calls = [];
  const { compat, frames } = makeCompat(t, {
    commands: {
      "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } },
    },
  });
  compat.handleInboundFrame({ type: "smart_todo_answer", id: "a1", decisionId: "d1", answer: "yes, go" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a1"), "answer response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a1");
  assert.equal(response.success, true);
  assert.deepEqual(response.data, { handled: true, decisionId: "d1" });
  assert.deepEqual(calls, ["answer d1 yes, go"]);
  assert.ok(frames.some((frame) => frame.type === "smart-todo:state-changed" && frame.decisionId === "d1"));
});

test("steer admission emits a queued receipt; failure emits failed", async (t) => {
  const { compat, frames, forwarded } = makeCompat(t);
  compat.handleInboundFrame({ type: "steer", id: "w1", message: "status?", clientId: "c1" });
  await until(() => forwarded.length === 1, "steer forwarding");
  assert.equal(forwarded[0].type, "steer");
  compat.handleOutboundFrame({ type: "response", id: "w1", command: "steer", success: true, data: null });
  const receipt = frames.find((f) => f.type === "queued_message_status");
  assert.deepEqual(
    { kind: receipt.kind, status: receipt.status, message: receipt.message, clientId: receipt.clientId },
    { kind: "steer", status: "queued", message: "status?", clientId: "c1" },
  );

  compat.handleInboundFrame({ type: "follow_up", id: "w2", message: "later" });
  await until(() => forwarded.length === 2, "follow_up forwarding");
  compat.handleOutboundFrame({ type: "response", id: "w2", command: "follow_up", success: false, error: "queue closed" });
  const failed = frames.filter((f) => f.type === "queued_message_status").at(-1);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "queue closed");
});

test("wait tool start/end surface host_wait_tool with elapsed", async (t) => {
  const { compat, frames } = makeCompat(t);
  compat.handleOutboundFrame({ type: "tool_execution_start", toolCallId: "t1", toolName: "wait" });
  const started = frames.find((f) => f.type === "host_wait_tool");
  assert.equal(started.status, "waiting");
  assert.equal(typeof started.startedAt, "number");
  await Bun.sleep(2);
  compat.handleOutboundFrame({ type: "tool_execution_end", toolCallId: "t1", toolName: "wait" });
  const ended = frames.filter((f) => f.type === "host_wait_tool").at(-1);
  assert.equal(ended.status, "ended");
  assert.ok(ended.elapsedMs >= 0);
  // Other tools do not emit wait frames.
  const before = frames.length;
  compat.handleOutboundFrame({ type: "tool_execution_start", toolCallId: "t2", toolName: "read" });
  assert.equal(frames.length, before);
});
