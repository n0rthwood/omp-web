// #186 feature B through the REAL web-compat: prompt admission stamps
// admittedAt/waitStartedAt (host_wait_timing frame + get_state), segment
// transitions restamp/ clear them, and a fresh get_state (reload/new tab)
// reads the same values back.
// Individually runnable: bun test ops/session-host/web-compat-wait-timing.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "./web-compat.ts";

function makeCompat(t) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const runDir = mkdtempSync(join(tmpdir(), "omp-wait-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;

  const frames = [];
  const forwarded = [];
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: (setting) => setting.id === "plan.defaultOnStartup" || setting.id === "plan.enabled" ? false : undefined,
    reloadFromDisk: async () => {},
  };
  const sessionManager = {
    getEntries: () => [],
    getHeader: () => ({ id: "wait-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => undefined,
    getSessionFile: () => "",
    buildSessionContext: () => ({ messages: [] }),
  };
  const session = {
    agent: { state: { messages: [], systemPrompt: "", thinkingLevel: "off" } },
    extensionRunner: { getRegisteredCommands: () => [] },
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
    isFastModeActive: () => false,
    isSlowModeSupported: () => false,
    isSlowModeEnabled: () => false,
    getSlowModeScope: () => undefined,
    getUsageLimitState: () => null,
    getGoalModeState: () => null,
    tokenRate: { rate: () => null },
    sessionId: "wait-session",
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
      socketPath: join(runDir, "wait.sock"),
      socketKey: "wait",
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

const timingFrames = (frames) => frames.filter((f) => f.type === "host_wait_timing");

async function getState(compat, frames, id) {
  const before = frames.length;
  compat.handleInboundFrame({ type: "get_state", id });
  await until(
    () => frames.slice(before).some((f) => f.type === "response" && f.id === id && f.command === "get_state" && f.success === true),
    `get_state ${id}`,
  );
  return frames.slice(before).find((f) => f.type === "response" && f.id === id).data;
}

test("admission stamps get_state; segment transitions restamp; settlement clears", async (t) => {
  const { compat, frames, forwarded } = makeCompat(t);

  compat.handleInboundFrame({ type: "prompt", id: "p1", message: "hello" });
  await until(() => forwarded.length === 1, "prompt forwarding");
  compat.handleOutboundFrame({ type: "response", id: "p1", command: "prompt", success: true, data: null });
  await until(() => timingFrames(frames).length === 1, "admission timing frame");

  const admitted = timingFrames(frames)[0];
  assert.equal(typeof admitted.admittedAt, "number");
  assert.equal(admitted.waitStartedAt, admitted.admittedAt, "first segment starts at admission");

  // Reload/new-tab snapshot: same stamps, no client seeding involved.
  const snapshot = await getState(compat, frames, "s1");
  assert.equal(snapshot.admittedAt, admitted.admittedAt);
  assert.equal(snapshot.waitStartedAt, admitted.waitStartedAt);

  // agent_start keeps the admission segment (no frame, no restamp).
  compat.handleOutboundType("agent_start");
  assert.equal(timingFrames(frames).length, 1);

  // Assistant output streaming ends the segment; message_end opens the next.
  compat.handleOutboundFrame({ type: "message_start", message: { role: "assistant", content: [] } });
  await until(() => timingFrames(frames).length === 2, "streaming clears segment");
  assert.equal(timingFrames(frames)[1].waitStartedAt, null);
  assert.equal(timingFrames(frames)[1].admittedAt, admitted.admittedAt);
  await Bun.sleep(2);
  compat.handleOutboundType("message_end");
  await until(() => timingFrames(frames).length === 3, "next segment stamp");
  assert.ok(timingFrames(frames)[2].waitStartedAt > admitted.admittedAt);

  // Tools end the segment; the last tool end restarts it.
  compat.handleOutboundType("tool_execution_start");
  await until(() => timingFrames(frames).length === 4, "tool start clears segment");
  assert.equal(timingFrames(frames)[3].waitStartedAt, null);
  await Bun.sleep(2);
  compat.handleOutboundType("tool_execution_end");
  await until(() => timingFrames(frames).length === 5, "tool end restarts segment");
  assert.ok(timingFrames(frames)[4].waitStartedAt > timingFrames(frames)[2].waitStartedAt);

  // Retry restarts the segment; prompt_result settles both stamps.
  await Bun.sleep(2);
  compat.handleOutboundType("auto_retry_start");
  await until(() => timingFrames(frames).length === 6, "retry restamps segment");
  assert.ok(timingFrames(frames)[5].waitStartedAt > timingFrames(frames)[4].waitStartedAt);
  compat.handleOutboundFrame({ type: "prompt_result", id: "p1", status: "completed" });
  await until(() => timingFrames(frames).length === 7, "settlement clears stamps");
  assert.equal(timingFrames(frames)[6].admittedAt, null);
  assert.equal(timingFrames(frames)[6].waitStartedAt, null);

  const settled = await getState(compat, frames, "s2");
  assert.equal(settled.admittedAt, null);
  assert.equal(settled.waitStartedAt, null);
});
