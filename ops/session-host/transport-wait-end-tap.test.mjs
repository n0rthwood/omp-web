// #222 regression: a `wait` tool's tool_execution_end carries its result (the
// subagent report) and routinely exceeds the 1 KiB tap prefix, so the
// size-gated decode in tapOutbound skipped it and the host never saw the wait
// end — every wait of a long run stacked as a stuck timer in the UI. The tap
// must recover the frame's leading identity fields (type, toolCallId,
// toolName) for oversized tool-execution frames WITHOUT decoding the body,
// and web-compat must turn that into the host_wait_tool ended frame.
// Drives the REAL transport tap (stdoutAdapter.write), not a synthetic
// handleOutboundFrame injection.
// Individually runnable: bun test ops/session-host/transport-wait-end-tap.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "./web-compat.ts";

const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
let keyCounter = 0;

function setRunDir(name) {
  const runDir = mkdtempSync(join(tmpdir(), name));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  return runDir;
}

async function makeTransport(t, extraOptions = {}) {
  const runDir = setRunDir("omp222-tap-");
  const { createSessionTransport } = await import("./transport.ts");
  const key = `w222-${Date.now()}-${++keyCounter}`;
  const transport = await createSessionTransport({
    sessionId: key, helloSessionId: `real-${key}`, sessionFile: "", cwd: runDir,
    onFrame: () => {},
    ...extraOptions,
  });
  t.after(async () => {
    await transport.close();
    if (savedRunDir === undefined) delete process.env.OMP_WEB_HOST_RUN_DIR;
    else process.env.OMP_WEB_HOST_RUN_DIR = savedRunDir;
    rmSync(runDir, { recursive: true, force: true });
  });
  return transport;
}

/** An oversized tool_execution_end frame: the wait result rides in `result`,
 *  exactly like a real subagent report (well past the 1 KiB tap prefix). */
function waitEndLine(toolCallId, resultBytes = 4096) {
  return `${JSON.stringify({
    type: "tool_execution_end",
    toolCallId,
    toolName: "wait",
    result: { content: [{ type: "text", text: "x".repeat(resultBytes) }], details: { note: "d".repeat(600) } },
    isError: false,
  })}\n`;
}

test("#222 T1: an oversized wait tool_execution_end reaches the frame tap as a minimal identity frame, body undecoded", async (t) => {
  const frames = [];
  const types = [];
  const transport = await makeTransport(t, {
    onOutboundType: (type) => types.push(type),
    onOutboundFrame: (frame) => frames.push(frame),
  });
  const line = waitEndLine("call_w1");
  assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
  assert.equal(transport.stdoutAdapter.write(line), true);

  assert.deepEqual(types, ["tool_execution_end"], "type channel unchanged");
  assert.equal(frames.length, 1, "exactly one frame observation");
  assert.deepEqual(frames[0], {
    type: "tool_execution_end",
    toolCallId: "call_w1",
    toolName: "wait",
  }, "only the leading identity fields are recovered — the multi-KiB result stays out of the decode path");
});

test("#222 T2: small tool-execution frames keep their exact current behavior (full parsed frame)", async (t) => {
  const frames = [];
  const transport = await makeTransport(t, { onOutboundFrame: (frame) => frames.push(frame) });
  const line = `${JSON.stringify({ type: "tool_execution_end", toolCallId: "call_s1", toolName: "wait", result: { content: [] }, isError: false })}\n`;
  assert.ok(Buffer.byteLength(line) <= 1024);
  transport.stdoutAdapter.write(line);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], JSON.parse(line.trim()), "small frames still arrive fully parsed");
});

test("#222 T3: oversized frames with unrecoverable identity stay invisible (no truncated-value false positive)", async (t) => {
  const frames = [];
  const transport = await makeTransport(t, { onOutboundFrame: (frame) => frames.push(frame) });
  // toolName value straddles the 1 KiB prefix cut: its closing quote never
  // lands inside the prefix, so the extraction regex must not match and the
  // frame must stay undelivered (a partial value is worse than none).
  const truncatedValue = `${JSON.stringify({ type: "tool_execution_end", toolCallId: "call_x1", toolName: "w".repeat(1500), result: { text: "y".repeat(2048) } })}\n`;
  assert.ok(Buffer.byteLength(truncatedValue) > 1024);
  transport.stdoutAdapter.write(truncatedValue);
  // A frame that simply lacks the identity fields delivers nothing either.
  const noFields = `${JSON.stringify({ type: "tool_execution_end", result: { text: "z".repeat(2048) } })}\n`;
  transport.stdoutAdapter.write(noFields);
  assert.deepEqual(frames, [], "frames whose identity fields are not fully inside the prefix stay invisible, as before");
});

test("#222 T4: oversized tool_execution_start also surfaces its identity (waits become visible, not just ended)", async (t) => {
  const frames = [];
  const transport = await makeTransport(t, { onOutboundFrame: (frame) => frames.push(frame) });
  const line = `${JSON.stringify({ type: "tool_execution_start", toolCallId: "call_big", toolName: "wait", args: { task: "a".repeat(2048) } })}\n`;
  assert.ok(Buffer.byteLength(line) > 1024);
  transport.stdoutAdapter.write(line);
  assert.deepEqual(frames, [{ type: "tool_execution_start", toolCallId: "call_big", toolName: "wait" }]);
});

test("#222 T5: multi-MiB agent_end / message_update stay undecoded (the size gate is not weakened)", async (t) => {
  const frames = [];
  const transport = await makeTransport(t, { onOutboundFrame: (frame) => frames.push(frame) });
  transport.stdoutAdapter.write(`${JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(2 * 1024) }] }] })}\n`);
  transport.stdoutAdapter.write(`${JSON.stringify({ type: "message_update", message: { role: "assistant", content: "y".repeat(2 * 1024 * 1024) } })}\n`);
  assert.deepEqual(frames, [], "lifecycle/message frames past the prefix remain out of the decode path");
});

// ---- End to end: real transport tap → real web-compat → host_wait_tool ----

function makeCompatHarness(t, frames) {
  const runDir = setRunDir("omp222-compat-");
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: () => undefined,
    reloadFromDisk: async () => {},
  };
  const sessionManager = {
    getEntries: () => [],
    appendCustomEntry: () => ({}),
    getHeader: () => ({ id: "222-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => undefined,
    getSessionFile: () => "",
    buildSessionContext: () => ({ messages: [] }),
  };
  const session = {
    agent: { state: { messages: [], systemPrompt: "", thinkingLevel: "off" } },
    extensionRunner: { getRegisteredCommands: () => [], getCommand: () => undefined, createCommandContext: () => ({}), runScoped: (fn) => fn() },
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
    goalRuntime: undefined,
    tokenRate: { rate: () => null },
    sessionId: "222-session",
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
      forwardToSdk: () => {},
      hasOpenPrompt: () => false,
      releasePrompt: () => {},
      currentSeq: () => 0,
      socketPath: join(runDir, "222.sock"),
      socketKey: "222",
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
  return compat;
}

test("#222 E2E: an oversized wait end frame drives host_wait_tool waiting → ended through the real tap", async (t) => {
  const hostFrames = [];
  let compat;
  const transport = await makeTransport(t, {
    onOutboundFrame: (frame) => compat?.handleOutboundFrame(frame),
  });
  compat = makeCompatHarness(t, hostFrames);

  const startLine = `${JSON.stringify({ type: "tool_execution_start", toolCallId: "call_e2e", toolName: "wait", args: { task: "t" } })}\n`;
  transport.stdoutAdapter.write(startLine);
  transport.stdoutAdapter.write(waitEndLine("call_e2e"));

  const waiting = hostFrames.filter((f) => f.type === "host_wait_tool" && f.status === "waiting");
  const ended = hostFrames.filter((f) => f.type === "host_wait_tool" && f.status === "ended");
  assert.equal(waiting.length, 1, "start frame observed through the tap");
  assert.equal(ended.length, 1, "the oversized end frame still produces the ended host frame");
  assert.equal(ended[0].toolCallId, "call_e2e");
  assert.ok(typeof ended[0].startedAt === "number" && typeof ended[0].elapsedMs === "number", "ended frame carries the timing contract");
});
