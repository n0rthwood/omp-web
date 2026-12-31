// #220 item 3: a native-goal continuation the host gate ALLOWS must be CHARGED
// into the same unified auto-advance/cycle budget the plugin scheduler charges
// for its own continuations (recordCycleWake / recordWake). Commit 241eeaa made
// the SDK's RpcGoalController consult `session.goalContinuationGate` (the
// Smart TODO arbiter, incl. cycleExhausted) before every native continuation
// enqueue, but the arbiter only READ the budget — nothing charged wakesSent for
// a native continuation, so an active goal could loop past maxAutoWakes while
// the gate kept reading an undrained budget. The gate must therefore charge a
// wake on ALLOW (the single choke point), mirroring the stop-continue charge
// path exactly: recordWake reducer, noProgress preserved, revision bumped.
//
// Harness mirrors review8-native-continuation-gate.test.mjs's makeGateCompat so
// the injected `session.goalContinuationGate` is exercised end to end against a
// live journal (getEntries/appendCustomEntry).
// Individually runnable: bun test ops/session-host/native-continuation-wake-budget.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "./web-compat.ts";

function makeBudgetCompat(t, { entries = [] } = {}) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const runDir = mkdtempSync(join(tmpdir(), "omp-n220-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  const frames = [];
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: () => undefined,
    reloadFromDisk: async () => {},
  };
  const sessionManager = {
    getEntries: () => entries,
    appendCustomEntry: (customType, data) => { const entry = { type: "custom", customType, data }; entries.push(entry); return entry; },
    getHeader: () => ({ id: "n220-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => undefined,
    getSessionFile: () => "",
    buildSessionContext: () => ({ messages: [] }),
  };
  const session = {
    agent: { state: { messages: [], systemPrompt: "", thinkingLevel: "off" } },
    extensionRunner: {
      getRegisteredCommands: () => [],
      getCommand: () => undefined,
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
    goalRuntime: undefined,
    tokenRate: { rate: () => null },
    sessionId: "n220-session",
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
      socketPath: join(runDir, "n220.sock"),
      socketKey: "n220",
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
  return { compat, session, frames };
}

const stateEntry = (data) => ({ type: "custom", customType: "smart-todo-state", data });
const baseState = {
  disabled: false,
  onboarding: null,
  control: { mode: "active" },
  nodes: [{ id: "t0", status: "in_progress" }],
  completion: { summaryFailed: false },
  revision: 0,
};
const cycle = (over = {}) => ({
  cycleId: "c1", startedBy: "owner_input",
  maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3, maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8,
  noProgress: 0, wakesSent: 0, judgeRetries: 0, judgeCalls: 0, rejudgeCalls: 0, autoActions: 0,
  actionsSent: [],
  ...over,
});

// The wake count the live gate would read: the newest journalled state's cycle.
const latestWakes = (entries) => {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.type === "custom" && e.customType === "smart-todo-state" && e.data && e.data.cycle) return e.data.cycle.wakesSent;
  }
  return undefined;
};
const latestNoProgress = (entries) => {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.type === "custom" && e.customType === "smart-todo-state" && e.data && e.data.cycle) return e.data.cycle.noProgress;
  }
  return undefined;
};

test("#220-3: an allowed native continuation charges a wake into the unified cycle budget", (t) => {
  const entries = [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) })];
  const { session } = makeBudgetCompat(t, { entries });
  assert.equal(session.goalContinuationGate(), true, "a fresh cycle allows the continuation");
  assert.equal(latestWakes(entries), 1, "ALLOW must charge exactly one wake (wakesSent 0 -> 1)");
  assert.equal(session.goalContinuationGate(), true, "the next continuation is still allowed");
  assert.equal(latestWakes(entries), 2, "each ALLOW charges one more wake (wakesSent 1 -> 2)");
  assert.equal(session.goalContinuationGate(), true);
  assert.equal(latestWakes(entries), 3, "wakesSent 2 -> 3");
});

test("#220-3: budget exhaustion then blocks the native continuation, and BLOCK charges nothing", (t) => {
  // maxAutoWakes 2: two ALLOWs drain the budget, the third consultation must block.
  const entries = [stateEntry({ ...baseState, cycle: cycle({ maxAutoWakes: 2, wakesSent: 0 }) })];
  const { session } = makeBudgetCompat(t, { entries });
  assert.equal(session.goalContinuationGate(), true, "first continuation allowed");
  assert.equal(latestWakes(entries), 1);
  assert.equal(session.goalContinuationGate(), true, "second continuation allowed");
  assert.equal(latestWakes(entries), 2, "wakesSent == maxAutoWakes now");
  assert.equal(session.goalContinuationGate(), false, "an exhausted budget blocks the native continuation");
  assert.equal(latestWakes(entries), 2, "a BLOCK must not charge a wake");
  assert.equal(session.goalContinuationGate(), false, "still blocked");
  assert.equal(latestWakes(entries), 2, "still no charge on BLOCK");
});

test("#220-3: the charge preserves noProgress and records the native-continuation action, mirroring the stop-continue path", (t) => {
  // recordWake(progress:false) would bump noProgress; the plugin's recordCycleWake
  // deliberately preserves it (judge/wake bookkeeping is not a progress judgement).
  // The native-continuation charge must mirror that exactly.
  const entries = [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 3, noProgress: 1 }) })];
  const { session } = makeBudgetCompat(t, { entries });
  assert.equal(session.goalContinuationGate(), true);
  assert.equal(latestWakes(entries), 4, "the wake is charged");
  assert.equal(latestNoProgress(entries), 1, "noProgress is preserved, not incremented, by a wake charge");
  const newest = entries.at(-1);
  assert.ok(newest.data.cycle.actionsSent.includes("native-continuation"), "the charge is labelled like the other scheduler wakes");
});

test("#220-3: a blocked gate charges nothing, and a state without a cycle is never charged", (t) => {
  // A paused control blocks: no wake may be charged.
  const paused = [stateEntry({ ...baseState, control: { mode: "paused_by_owner" }, cycle: cycle({ wakesSent: 0 }) })];
  const pausedCompat = makeBudgetCompat(t, { entries: paused });
  assert.equal(pausedCompat.session.goalContinuationGate(), false, "paused blocks");
  assert.equal(latestWakes(paused), 0, "a blocked continuation charges nothing");

  // No cycle recorded: there is no budget to charge; the gate allows and stays silent.
  const noCycle = [stateEntry(baseState)];
  const noCycleCompat = makeBudgetCompat(t, { entries: noCycle });
  assert.equal(noCycleCompat.session.goalContinuationGate(), true, "no cycle: the arbiter does not block");
  assert.equal(noCycle.length, 1, "no state entry is appended when there is no cycle to charge");
});
