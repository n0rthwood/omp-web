// #220 item 3: a native-goal continuation the host gate ALLOWS must be
// CHARGED into the same unified auto-advance/cycle budget the plugin
// scheduler charges for its own continuations (recordCycleWake / recordWake).
// Commit 241eeaa made the SDK's RpcGoalController consult
// `session.goalContinuationGate` (the Smart TODO arbiter, incl.
// cycleExhausted) before every native continuation enqueue, but the arbiter
// only READ the budget — nothing charged wakesSent for a native continuation,
// so an active goal could loop past maxAutoWakes while the gate kept reading
// an undrained budget.
//
// Design (post-review): the gate is READ-ONLY. The SDK consults the gate when
// it SCHEDULES a continuation AND when it ADMITS it (rpc-goal.ts
// #scheduleContinuation: the schedule check, then the post-idle admission
// check), and probes it on session changes; charging at the gate spends wakes
// without dispatch — with one wake left the schedule probe would consume it
// and the admission would then REJECT the continuation that should have run.
// The host-observable dispatch point is `session.promptCustomMessage` with
// customType "goal-continuation" (the controller's enqueue, rpc-goal.ts:485):
// it resolves true only when the submission is picked up by an agent turn.
// The host wraps that seam and charges exactly once per successful dispatch —
// through the plugin's state owner (chargeSmartTodoWake -> recordCycleWake ->
// save), so the plugin's in-memory state, persistedRevision and the durable
// store move together (no revision clobber), and the plugin's epoch-scoped
// state owns the reset rule (nothing is charged after a reset with no new
// Smart TODO state, and no pre-reset snapshot is republished).
//
// The host-level harness mirrors review8-native-continuation-gate.test.mjs's
// makeGateCompat: the injected `session.goalContinuationGate` and the dispatch
// wrapper are exercised end to end against a live journal
// (getEntries/appendCustomEntry), with the plugin's state owner stood in for
// by a registry owner that records — or books, through the same recordWake
// reducer — the charge. The integration section drives the REAL plugin
// (plugins/smart-todo/tests/fixture.mjs) behind the same seam to prove the
// charge lands in the plugin's authoritative state and survives its next
// revision-bearing save.
//
// Individually runnable: bun test ops/session-host/native-continuation-wake-budget.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "./web-compat.ts";
import { recordWake } from "../../plugins/smart-todo/src/scheduler.ts";
import { started } from "../../plugins/smart-todo/tests/fixture.mjs";

// ---------------------------------------------------------------------------
// Host-level harness: a stub session + a live journal, with the plugin's
// state owner stood in for by a registry owner (chargeSmartTodoWake looks
// the session up in the plugin's cross-copy registry on globalThis).
// ---------------------------------------------------------------------------

const INSTANCES = Symbol.for("omp-smart-todo.v2.instances");

/** Stand in for the plugin's live owner in the cross-copy registry. The
 *  returned array captures every charge the host routes. With `book`, the
 *  owner additionally appends the charged state through the same recordWake
 *  reducer the plugin uses (noProgress preserved, next revision), so gate
 *  reads observe the drained budget exactly as they would the real plugin's
 *  journal. */
function seedChargeOwner(t, sessionId, { book = false, entries = [] } = {}) {
  const charges = [];
  const holder = globalThis[INSTANCES] ??= { apis: new WeakSet(), sessions: new Map() };
  holder.sessions.set(sessionId, {
    chargeWake(source) {
      charges.push(source);
      if (!book) return true;
      let state;
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e && e.type === "custom" && e.customType === "smart-todo-state" && e.data) { state = e.data; break; }
      }
      if (!state || !state.cycle) return true;
      const next = recordWake({ cycle: state.cycle }, "wake", { actionId: source, progress: false });
      entries.push({ type: "custom", customType: "smart-todo-state", data: { ...state, cycle: { ...next.cycle, noProgress: state.cycle.noProgress }, revision: (typeof state.revision === "number" ? state.revision : 0) + 1 } });
      return true;
    },
  });
  t.after(() => { holder.sessions.delete(sessionId); });
  return charges;
}

/** `dispatch` selects the enqueue outcome under test: "resolve-true"
 *  (default), "resolve-false" (a drop during turn setup), or "reject"
 *  (PromptDroppedError). Every call is recorded in `dispatches`. */
function makeBudgetCompat(t, { entries = [], sessionId = "n220-session", dispatch = "resolve-true" } = {}) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const runDir = mkdtempSync(join(tmpdir(), "omp-n220-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  const frames = [];
  const dispatches = [];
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
    getSessionId: () => sessionId,
    getHeader: () => ({ id: sessionId, cwd: runDir, timestamp: new Date().toISOString() }),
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
    sessionId,
    sessionFile: "",
    sessionManager,
    settings,
    // The SDK controller's enqueue seam: resolves true when the submission
    // is picked up by an agent turn, false on a turn-setup drop, rejects on
    // PromptDroppedError. The host wraps it to observe the dispatch.
    promptCustomMessage: (message) => {
      dispatches.push(message);
      if (dispatch === "reject") return Promise.reject(new Error("PromptDroppedError: dispatch refused"));
      return Promise.resolve(dispatch === "resolve-false" ? false : true);
    },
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
  return { compat, session, frames, dispatches };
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

const continuation = { customType: "goal-continuation", content: "continue the goal", display: false };

// ---------------------------------------------------------------------------
// Host-level: the gate is read-only; the charge rides a real dispatch.
// ---------------------------------------------------------------------------

test("#220-3: the gate is READ-ONLY — schedule/admission/probe consultations never charge or append", (t) => {
  const entries = [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) })];
  const charges = seedChargeOwner(t, "n220-session");
  const { session } = makeBudgetCompat(t, { entries });
  // The SDK consults the gate at schedule, at admission, and on session
  // changes; none of those spends a wake or appends.
  assert.equal(session.goalContinuationGate(), true, "a fresh cycle allows the continuation");
  assert.equal(session.goalContinuationGate(), true);
  assert.equal(session.goalContinuationGate(), true);
  assert.equal(entries.length, 1, "gate consultations append nothing to the journal");
  assert.deepEqual(charges, [], "gate consultations never route a charge");
});

test("#220-3: budget exhaustion then blocks the native continuation, and a BLOCK charges nothing", (t) => {
  // maxAutoWakes 2, both wakes already spent by dispatches: the gate must
  // block, and the block itself must charge nothing.
  const entries = [stateEntry({ ...baseState, cycle: cycle({ maxAutoWakes: 2, wakesSent: 2 }) })];
  const charges = seedChargeOwner(t, "n220-session");
  const { session } = makeBudgetCompat(t, { entries });
  assert.equal(session.goalContinuationGate(), false, "an exhausted budget blocks the native continuation");
  assert.equal(session.goalContinuationGate(), false, "still blocked");
  assert.equal(entries.length, 1, "a BLOCK appends nothing");
  assert.deepEqual(charges, [], "a BLOCK routes no charge");
});

test("#220-3: a blocked gate charges nothing (paused control)", (t) => {
  const paused = [stateEntry({ ...baseState, control: { mode: "paused_by_owner" }, cycle: cycle({ wakesSent: 0 }) })];
  const charges = seedChargeOwner(t, "n220-session");
  const { session } = makeBudgetCompat(t, { entries: paused });
  assert.equal(session.goalContinuationGate(), false, "paused blocks");
  assert.equal(paused.length, 1, "a blocked continuation appends nothing");
  assert.deepEqual(charges, [], "a blocked continuation routes no charge");
});

test("#220-3: a successful dispatch charges exactly once through the plugin's state owner — and nothing else does", async (t) => {
  const entries = [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) })];
  const charges = seedChargeOwner(t, "n220-session", { book: true, entries });
  const { session, dispatches } = makeBudgetCompat(t, { entries });
  // Schedule + admission consultations: allowed, silent.
  assert.equal(session.goalContinuationGate(), true, "schedule consultation allows");
  assert.equal(session.goalContinuationGate(), true, "admission consultation allows");
  assert.deepEqual(charges, [], "gate consultations route no charge");
  // The controller's enqueue — the actual dispatch — is the single charge
  // point, keyed to the session, carrying the scheduler's own source name.
  assert.equal(await session.promptCustomMessage(continuation), true, "the dispatch is admitted");
  assert.equal(dispatches.length, 1, "the wrapper passed the enqueue through untouched");
  assert.deepEqual(charges, ["native_goal_continuation"], "exactly one charge, routed through the plugin's state owner");
  assert.equal(entries.length, 2, "the state owner booked the charge into the journal");
  assert.equal(latestWakes(entries), 1, "wakesSent drained 0 -> 1");
  // A different custom type is not a native continuation: no charge.
  await session.promptCustomMessage({ customType: "smart-todo:complete", content: "{}", display: false });
  assert.deepEqual(charges, ["native_goal_continuation"], "unrelated dispatches are not charged");
  assert.equal(entries.length, 2, "an unrelated dispatch appends nothing");
});

test("#220-3: a refused dispatch (resolve false / reject) charges nothing", async (t) => {
  const entriesFalse = [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) })];
  const falseCharges = seedChargeOwner(t, "n220-false");
  const falseCompat = makeBudgetCompat(t, { entries: entriesFalse, sessionId: "n220-false", dispatch: "resolve-false" });
  assert.equal(await falseCompat.session.promptCustomMessage(continuation), false, "a turn-setup drop resolves false");
  assert.deepEqual(falseCharges, [], "a dispatch that never reached a turn charges nothing");

  const entriesReject = [stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) })];
  const rejectCharges = seedChargeOwner(t, "n220-reject");
  const rejectCompat = makeBudgetCompat(t, { entries: entriesReject, sessionId: "n220-reject", dispatch: "reject" });
  await assert.rejects(rejectCompat.session.promptCustomMessage(continuation), /dispatch refused/, "PromptDroppedError passes through to the controller");
  assert.deepEqual(rejectCharges, [], "a rejected dispatch charges nothing");
});

test("#220-3: the last wake survives schedule AND admission; the charge lands once at dispatch", async (t) => {
  // maxAutoWakes 1 with wakesSent 0: one wake remains. The SDK's schedule
  // probe and its post-idle admission must BOTH be allowed (the gate never
  // spends), the single dispatch must charge exactly once, and only the NEXT
  // consultation sees the drained budget. (Charging at the gate would spend
  // the wake at schedule and the admission would then reject.)
  const entries = [stateEntry({ ...baseState, cycle: cycle({ maxAutoWakes: 1, wakesSent: 0 }) })];
  const charges = seedChargeOwner(t, "n220-session", { book: true, entries });
  const { session } = makeBudgetCompat(t, { entries });
  assert.equal(session.goalContinuationGate(), true, "schedule consultation: the last wake is still there");
  assert.equal(session.goalContinuationGate(), true, "admission consultation: still there — the gate never spends");
  assert.equal(entries.length, 1, "no consultation appended");
  assert.equal(await session.promptCustomMessage(continuation), true, "the continuation dispatches");
  assert.deepEqual(charges, ["native_goal_continuation"], "the dispatch charged exactly once");
  assert.equal(latestWakes(entries), 1, "wakesSent drained 0 -> 1");
  assert.equal(session.goalContinuationGate(), false, "only the next consultation sees the exhausted budget");
  assert.equal(entries.length, 2, "the blocked consultation appended nothing");
  assert.equal(charges.length, 1, "the blocked consultation charged nothing");
});

test("#220-3: a reset with no new Smart TODO state republishes nothing — the host appends nothing itself", async (t) => {
  // The arbiter's read side is reset-bounded (post-reset segment only). The
  // charge is routed to the plugin's state owner and the host appends
  // NOTHING to the journal itself: the old whole-journal scan that republished
  // the pre-reset snapshot into the new epoch is gone. What the owner books
  // is the plugin's epoch-scoped state's call — proven against the real
  // plugin below.
  const entries = [
    stateEntry({ ...baseState, cycle: cycle({ wakesSent: 0 }) }),
    { type: "reset_boundary" },
  ];
  const charges = seedChargeOwner(t, "n220-session");
  const { session } = makeBudgetCompat(t, { entries });
  assert.equal(session.goalContinuationGate(), true, "no post-reset state: the arbiter does not block");
  assert.equal(await session.promptCustomMessage(continuation), true);
  assert.deepEqual(charges, ["native_goal_continuation"], "the charge is routed to the state owner, keyed to the session");
  assert.equal(entries.length, 2, "the host itself appended nothing — no pre-reset snapshot republished");
});

// ---------------------------------------------------------------------------
// Integration: the REAL plugin behind the same seam. The stub session shares
// the fixture's journal and session id, so the host's dispatch wrapper
// charges through the REAL plugin owner the fixture instance claimed in the
// cross-copy registry.
// ---------------------------------------------------------------------------

function makePluginCompat(t, f) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const runDir = mkdtempSync(join(tmpdir(), "omp-n220-plugin-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: () => undefined,
    reloadFromDisk: async () => {},
  };
  const sessionManager = {
    getEntries: () => f.entries,
    appendCustomEntry: (customType, data) => { const entry = { type: "custom", customType, data }; f.entries.push(entry); return entry; },
    getSessionId: () => f.session,
    getHeader: () => ({ id: f.session, cwd: runDir, timestamp: new Date().toISOString() }),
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
    sessionId: f.session,
    sessionFile: "",
    sessionManager,
    settings,
    promptCustomMessage: (message) => Promise.resolve(message && typeof message === "object" && message.customType === "goal-continuation"),
  };
  const compat = createWebCompat({
    session,
    sessionManager,
    settings,
    cwd: runDir,
    transport: {
      emitHostFrame: () => {},
      forwardToSdk: () => {},
      hasOpenPrompt: () => false,
      releasePrompt: () => {},
      currentSeq: () => 0,
      socketPath: join(runDir, "n220-plugin.sock"),
      socketKey: "n220-plugin",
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
  return { compat, session };
}

test("#220-3 integration: the charge lands in the plugin's authoritative state", async (t) => {
  const f = await started({}, "Ship the Jetson port");
  t.after(() => { void f.emit("session_shutdown"); });
  const before = f.state();
  assert.ok(before, "the committed goal state is loaded");
  const { session } = makePluginCompat(t, f);
  assert.equal(session.goalContinuationGate(), true, "a committed goal continues");
  const beforeEntries = f.entries.length;
  assert.equal(session.goalContinuationGate(), true, "the read-only gate appends nothing");
  assert.equal(f.entries.length, beforeEntries, "no entry appended before the dispatch");
  assert.equal(await session.promptCustomMessage(continuation), true, "the continuation dispatches");
  const after = f.state();
  assert.ok(after.cycle, "the charge booked a cycle (the plugin's own start rule) or charged the running one");
  assert.equal(after.cycle.wakesSent, (before.cycle?.wakesSent ?? 0) + 1, "the wake was charged exactly once by the plugin's recordCycleWake");
  // recordWake(progress:false) would bump noProgress; recordCycleWake
  // deliberately preserves it (wake bookkeeping is not a progress
  // judgement). A fresh cycle starts at 0, so a preserved charge leaves 0 —
  // the un-preserved default would be 1.
  assert.equal(after.cycle.noProgress, before.cycle?.noProgress ?? 0, "noProgress is preserved by the wake charge");
  assert.ok(after.cycle.actionsSent.includes("native_goal_continuation"), "the charge carries the host's continuation source");
  // The fixture's committed goal carries no cycle yet: the charge opens one
  // (cycle start) and books the wake on it — two revision-bearing saves,
  // exactly the plugin's own stop-continue rule.
  assert.equal(after.revision, before.revision + 2, "cycle start + wake charge, both through the plugin's save()");
});

test("#220-3 integration: the plugin's next revision-bearing save does not clobber the charge", async (t) => {
  const f = await started({}, "Ship the Jetson port");
  t.after(() => { void f.emit("session_shutdown"); });
  const { session } = makePluginCompat(t, f);
  await session.promptCustomMessage(continuation);
  const charged = f.state();
  const chargedWakes = charged.cycle.wakesSent;
  // The plugin's own next save (a business mutation) must build ON the
  // charged state: the old host journal append left the plugin's in-memory
  // state behind, and this save would have republished the stale counter —
  // possibly reusing the same revision number.
  const add = await f.tool({ op: "add", parentId: "t0", title: "Camera migration", kind: "task" });
  assert.equal(add?.isError ?? false, false, `the mutation succeeded: ${add?.content?.[0]?.text ?? ""}`);
  const revisions = [];
  const wakes = [];
  for (const e of f.entries) {
    if (e && e.type === "custom" && e.customType === "smart-todo-state" && e.data) {
      revisions.push(e.data.revision);
      wakes.push(e.data.cycle?.wakesSent);
    }
  }
  const chargedIndex = revisions.indexOf(charged.revision);
  assert.ok(chargedIndex >= 0, "the charged revision is journalled");
  assert.ok(revisions.length > chargedIndex + 1, "the mutation appended a state entry after the charge");
  for (let i = chargedIndex; i < revisions.length; i++) {
    assert.equal(wakes[i], chargedWakes, `state entry #${i} (rev ${revisions[i]}) kept the charged wakesSent — the in-memory state reflects the charge`);
    assert.ok(i === 0 || revisions[i] > revisions[i - 1], `revisions strictly increase (rev ${revisions[i - 1]} -> ${revisions[i]}): no reused revision number`);
  }
});

test("#220-3 integration: after a reset with no new Smart TODO state, a dispatch charges nothing", async (t) => {
  const f = await started({}, "Ship the Jetson port");
  t.after(() => { void f.emit("session_shutdown"); });
  const { session } = makePluginCompat(t, f);
  // Sanity: with the committed state the goal continues and a dispatch
  // charges through the plugin's state owner.
  assert.equal(session.goalContinuationGate(), true, "the committed goal continues");
  await session.promptCustomMessage(continuation);
  assert.ok(f.state().cycle, "the charge was booked before the reset");
  // Now the owner resets: a new epoch begins with NO Smart TODO state. The
  // plugin's rebuild is epoch-scoped (snapshot ignores pre-reset state and
  // never resurrects it), so the charge finds no state and books nothing.
  f.entries.push({ type: "reset_boundary" });
  await f.emit("session_clear");
  const before = f.entries.length;
  assert.equal(session.goalContinuationGate(), true, "no post-reset state: the arbiter does not block");
  assert.equal(await session.promptCustomMessage(continuation), true, "the continuation dispatches");
  assert.equal(f.entries.length, before, "nothing was charged or republished into the new epoch");
  const last = f.entries.at(-1);
  assert.equal(last?.type, "reset_boundary", "the journal tail is still the reset boundary");
});
