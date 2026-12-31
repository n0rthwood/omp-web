// BLOCKER 11 (EighthReview): the Smart TODO native-continuation gate must be
// injected onto the session at host construction so the SDK's RpcGoalController
// consults it BEFORE enqueuing any native continuation — including the
// `goal create`/`goal resume` path that schedules a continuation straight from
// `#enter` while idle (no agent_end). These tests prove the host wires
// `session.goalContinuationGate` to the same journal arbiter
// (smartTodoAllowsNativeContinuation) that the agent_end pauseGoal arbiter and
// the plugin scheduler use, so an active onboarding draft / exhausted wake
// budget / non-active control / failed summary / terminal root all suppress the
// native continuation, and a clean committed state does not.
// Individually runnable: bun test ops/session-host/review8-native-continuation-gate.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "./web-compat.ts";

// Minimal session-host harness mirroring web-compat-smart-todo.test.mjs's
// makeCompat, but returning the session so the injected gate can be inspected.
function makeGateCompat(t, { entries = [] } = {}) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const runDir = mkdtempSync(join(tmpdir(), "omp-r8gate-"));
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
    getHeader: () => ({ id: "r8-gate-session", cwd: runDir, timestamp: new Date().toISOString() }),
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
    sessionId: "r8-gate-session",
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
      socketPath: join(runDir, "r8.sock"),
      socketKey: "r8",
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
};
const cycle = (over = {}) => ({
  cycleId: "c1", startedBy: "owner_input",
  maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3, maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8,
  noProgress: 0, wakesSent: 0, judgeRetries: 0, judgeCalls: 0, rejudgeCalls: 0, autoActions: 0,
  actionsSent: [],
  ...over,
});

test("BLOCKER 11: createWebCompat injects a goalContinuationGate function on the session", (t) => {
  const { session } = makeGateCompat(t, { entries: [] });
  assert.equal(typeof session.goalContinuationGate, "function", "the host must wire the gate at construction");
});

test("BLOCKER 11: the injected gate reads the live journal, so an active onboarding draft suppresses native continuation", (t) => {
  const { session } = makeGateCompat(t, { entries: [stateEntry({ ...baseState, onboarding: { status: "draft_planning" } })] });
  assert.equal(session.goalContinuationGate(), false, "an unconfirmed onboarding draft blocks a native create/resume continuation");
});

test("BLOCKER 11: the injected gate enforces the unified wake/auto-advance budget", (t) => {
  const exhausted = makeGateCompat(t, { entries: [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 8 }) })] });
  assert.equal(exhausted.session.goalContinuationGate(), false, "wakesSent == maxAutoWakes exhausts the budget");
  const fresh = makeGateCompat(t, { entries: [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) })] });
  assert.equal(fresh.session.goalContinuationGate(), true, "a fresh cycle does not block");
});

test("BLOCKER 11: the injected gate honours control mode, failed summary, terminal root and disabled", (t) => {
  const paused = makeGateCompat(t, { entries: [stateEntry({ ...baseState, control: { mode: "paused_by_owner" } })] });
  assert.equal(paused.session.goalContinuationGate(), false, "paused_by_owner blocks");
  const failed = makeGateCompat(t, { entries: [stateEntry({ ...baseState, completion: { summaryFailed: true } })] });
  assert.equal(failed.session.goalContinuationGate(), false, "summaryFailed blocks");
  const terminal = makeGateCompat(t, { entries: [stateEntry({ ...baseState, nodes: [{ id: "t0", status: "completed" }] })] });
  assert.equal(terminal.session.goalContinuationGate(), false, "a completed t0 root blocks");
  const off = makeGateCompat(t, { entries: [stateEntry({ ...baseState, disabled: true })] });
  assert.equal(off.session.goalContinuationGate(), false, "disabled blocks");
});

test("BLOCKER 11: the injected gate allows a clean committed state and an empty journal (no arbiter)", (t) => {
  const clean = makeGateCompat(t, { entries: [stateEntry(baseState)] });
  assert.equal(clean.session.goalContinuationGate(), true, "a clean committed state continues");
  const empty = makeGateCompat(t, { entries: [] });
  assert.equal(empty.session.goalContinuationGate(), true, "no journalled state = no arbiter");
});

test("BLOCKER 11: the gate is live — it re-reads the journal on each call, not a construction-time snapshot", (t) => {
  const entries = [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) })];
  const { session } = makeGateCompat(t, { entries });
  assert.equal(session.goalContinuationGate(), true, "fresh cycle: allowed");
  // The journal is append-only and the gate reads the newest state entry, so a
  // later state (an onboarding draft opened afterwards) is APPENDED, exactly as
  // the plugin's own save would — the gate must see it, not a snapshot.
  entries.push(stateEntry({ ...baseState, onboarding: { status: "draft_grounding" } }));
  assert.equal(session.goalContinuationGate(), false, "an onboarding draft opened afterwards blocks");
  entries.push(stateEntry(baseState));
  assert.equal(session.goalContinuationGate(), true, "clearing the draft re-allows continuation");
});
