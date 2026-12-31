// BLOCKER 11 (EighthReview) — SDK side: the patched RpcGoalController must
// consult the host-injected `goalContinuationGate` (AgentSession field, read in
// `RpcGoalSession`'s Pick) inside `#continuationWanted`, the single decision
// point for EVERY native continuation enqueue. This proves the gate actually
// withholds the continuation that `goal create` / `goal resume` schedule
// straight from `#enter` while idle — the exact path the old agent_end-only
// arbiter missed — and that an unset gate preserves the SDK's prior behavior.
//
// The mock session satisfies the SDK's config reads through `settings.rawValue`
// (goal.continuationModes => ["interactive","rpc"], goal.enabled => default
// true), mirroring how the host tests stub Settings.
// Individually runnable: bun test ops/session-host/review8-native-gate-sdk.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await sleep(2);
  }
  return true;
}

const activeGoalState = (objective) => ({ enabled: true, mode: "active", goal: { id: "g1", status: "active", objective: objective ?? "obj" } });

function makeController({ gate, initialGoalState = undefined, waitForIdleDelayMs = 0 }) {
  const promptCalls = [];
  let currentState = initialGoalState;
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: (descriptor) => {
      if (descriptor && typeof descriptor === "object" && descriptor.id === "goal.continuationModes") return ["interactive", "rpc"];
      return undefined;
    },
    reloadFromDisk: async () => {},
  };
  const session = {
    settings,
    sessionManager: {
      getSessionId: () => "r8-sdk-session",
      buildSessionContext: () => ({ mode: "none", modeData: undefined }),
      appendModeChange: () => {},
      appendCustomEntry: () => {},
    },
    goalRuntime: {
      createGoal: async ({ objective }) => activeGoalState(objective),
      resumeGoal: async () => activeGoalState(),
      buildContinuationPrompt: () => "continue the goal",
      pauseGoal: async () => {},
    },
    getGoalModeState: () => currentState,
    setGoalModeState: (state) => { currentState = state; },
    getPlanModeState: () => undefined,
    restrictToolNames: false,
    getEnabledToolNames: () => [],
    setActiveToolsByName: async () => {},
    sendGoalModeContext: async () => {},
    getTodoPhases: () => [],
    promptCustomMessage: async (message) => { promptCalls.push(message); return true; },
    waitForIdle: async () => { if (waitForIdleDelayMs > 0) await sleep(waitForIdleDelayMs); },
    isStreaming: false,
    isRunActive: false,
    isDisposed: false,
    isSessionTransitioning: false,
    hasAdmittedSubmission: false,
    queuedMessageCount: 0,
    goalContinuationGate: gate,
  };
  return { controller: new RpcGoalController(session), promptCalls };
}

test("BLOCKER 11 SDK: a false gate withholds the continuation that `goal create` schedules while idle", async () => {
  const { controller, promptCalls } = makeController({ gate: () => false });
  await controller.handle({ op: "create", objective: "test objective" });
  const appeared = await waitFor(() => promptCalls.length > 0, 80);
  assert.equal(appeared, false, "no continuation turn may be enqueued while the host gate blocks");
  assert.equal(promptCalls.length, 0);
});

test("BLOCKER 11 SDK: a true gate admits the `goal create` continuation (goal-continuation custom message)", async () => {
  const { controller, promptCalls } = makeController({ gate: () => true });
  await controller.handle({ op: "create", objective: "test objective" });
  const appeared = await waitFor(() => promptCalls.length > 0, 1000);
  assert.equal(appeared, true, "the continuation must be enqueued when the gate allows");
  assert.equal(promptCalls[0].customType, "goal-continuation");
});

test("BLOCKER 11 SDK: a false gate withholds the continuation that `goal resume` schedules while idle", async () => {
  const paused = { enabled: false, mode: "active", goal: { id: "g1", status: "paused" } };
  const { controller, promptCalls } = makeController({ gate: () => false, initialGoalState: paused });
  await controller.handle({ op: "resume" });
  const appeared = await waitFor(() => promptCalls.length > 0, 80);
  assert.equal(appeared, false, "resume must obey the host gate too (same #enter -> #scheduleContinuation path)");
  assert.equal(promptCalls.length, 0);
});

test("BLOCKER 11 SDK: an unset gate preserves the SDK's prior behavior (continuation admitted)", async () => {
  const { controller, promptCalls } = makeController({ gate: undefined });
  await controller.handle({ op: "create", objective: "test objective" });
  const appeared = await waitFor(() => promptCalls.length > 0, 1000);
  assert.equal(appeared, true, "with no host gate the controller must continue exactly as before the patch");
  assert.equal(promptCalls[0].customType, "goal-continuation");
});

test("BLOCKER 11 SDK: the gate is re-consulted at continuation admission, not only at schedule time", async () => {
  // The gate is OPEN when `goal create` schedules the continuation, then CLOSES
  // while the continuation waits for idle. The admission re-check in
  // #scheduleContinuation must see the closed gate and drop the enqueue — the
  // gate binds at admission, not just at schedule time.
  let open = true;
  const { controller, promptCalls } = makeController({ gate: () => open, waitForIdleDelayMs: 50 });
  await controller.handle({ op: "create", objective: "test objective" });
  await sleep(15); // continuation scheduled (gate open); now parked in waitForIdle
  open = false;    // gate closes before the admission re-check runs
  await sleep(100); // admission proceeds with the closed gate and must drop it
  assert.equal(promptCalls.length, 0, "a continuation admitted after the gate closed is dropped");
});
