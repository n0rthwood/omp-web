// #228 review P2: the startup plan-mode shortcut must consult the ACTIVE
// model branch (getModelBranchView), not getEntries() — the journal array
// also holds abandoned branches, and a navigated-away user message there
// must not suppress `plan.defaultOnStartup`.
// Individually runnable: bun test ops/session-host/web-compat-plan-mode-branch.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "./web-compat.ts";

const user = (id, parentId = null) => ({ id, parentId, type: "message", message: { role: "user", content: `u-${id}` } });
const assistant = (id, parentId = null) => ({ id, parentId, type: "message", message: { role: "assistant", content: `a-${id}` } });
const resetBoundary = (id, parentId = null) => ({ id, parentId, type: "reset_boundary" });
const modelChange = (id, parentId = null) => ({ id, parentId, type: "model_change", model: "p/m" });

// `branch` is what the model reads (active leaf path); `journal` is every
// entry on disk including abandoned branches (what getEntries() returns).
function makeCompat(t, { branch = [], journal = [] } = {}) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const runDir = mkdtempSync(join(tmpdir(), "omp-plan-branch-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;

  const frames = [];
  let contextBuilds = 0;
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: (setting) => (setting.id === "plan.defaultOnStartup" || setting.id === "plan.enabled" ? true : undefined),
    reloadFromDisk: async () => {},
  };
  let planModeState;
  const sessionManager = {
    getEntries: () => journal,
    getModelBranchView: () => branch,
    appendCustomEntry: () => ({}),
    appendModeChange: (mode, data) => {
      const entry = { type: "mode_change", mode, ...(data ? { data } : {}) };
      journal.push(entry);
      branch.push(entry);
      return entry;
    },
    getHeader: () => ({ id: "plan-branch-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => undefined,
    getSessionFile: () => "",
    // Mirrors the real render as closely as the shortcut cares about: the
    // emitted window is the active branch only, after the last boundary,
    // and only persisted message entries reach it.
    buildSessionContext: () => {
      contextBuilds += 1;
      const after = (() => {
        const boundary = branch.map((entry) => entry.type).lastIndexOf("reset_boundary");
        return boundary >= 0 ? branch.slice(boundary + 1) : branch;
      })();
      return { messages: after.filter((entry) => entry.type === "message").map((entry) => entry.message) };
    },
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
    getPlanModeState: () => planModeState,
    setPlanModeState: (state) => {
      planModeState = state;
    },
    setPlanProposalHandler: () => {},
    isFastModeEnabled: () => false,
    isFastModeActive: () => false,
    isSlowModeSupported: () => false,
    isSlowModeEnabled: () => false,
    getSlowModeScope: () => undefined,
    getUsageLimitState: () => null,
    getGoalModeState: () => null,
    tokenRate: { rate: () => null },
    sessionId: "plan-branch-session",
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
      socketPath: join(runDir, "plan.sock"),
      socketKey: "plan",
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
  return { compat, frames, contextBuilds: () => contextBuilds };
}

async function until(predicate, what) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

async function getState(compat, frames, id) {
  const before = frames.length;
  compat.handleInboundFrame({ type: "get_state", id });
  await until(
    () => frames.slice(before).some((f) => f.type === "response" && f.id === id && f.command === "get_state" && f.success === true),
    `get_state ${id}`,
  );
  return frames.slice(before);
}

const planFrames = (frames) => frames.filter((f) => f.type === "mode_change" && f.mode === "plan");

test("abandoned user message does not suppress the startup auto-plan", async (t) => {
  // Navigated back to before the first user message: the leaf (model branch)
  // is empty, but the abandoned prompt is still in the journal. getEntries()
  // would find it and wrongly report a non-zero context.
  const u = user("u1");
  const a = assistant("a1", "u1");
  const { compat, frames } = makeCompat(t, { branch: [], journal: [u, a] });
  const emitted = await getState(compat, frames, "s1");
  assert.equal(planFrames(emitted).length, 1, "plan.defaultOnStartup enters plan mode over an abandoned branch");
});

test("assistant-only active context still counts via the exact build", async (t) => {
  // No user message on the active branch, but the build emits the assistant
  // turn: the exact-build fallback must answer (non-zero → no auto-plan).
  const u = user("u1");
  const a = assistant("a1", null);
  const { compat, frames, contextBuilds } = makeCompat(t, { branch: [a], journal: [u, a] });
  const emitted = await getState(compat, frames, "s2");
  assert.equal(contextBuilds(), 1, "the scan found no user message, so the exact build ran");
  assert.equal(planFrames(emitted).length, 0, "a non-empty context never auto-enters plan mode");
});

test("user message before the last reset boundary does not suppress the auto-plan", async (t) => {
  // /clear leaves the pre-reset prompts on the active branch but the emitted
  // window is empty: the backward scan stops at the boundary and the exact
  // build confirms zero messages.
  const u = user("u1");
  const a = assistant("a1", "u1");
  const r = resetBoundary("r1", "a1");
  const m = modelChange("m1", "r1");
  const { compat, frames } = makeCompat(t, { branch: [u, a, r, m], journal: [u, a, r, m] });
  const emitted = await getState(compat, frames, "s3");
  assert.equal(planFrames(emitted).length, 1, "a cleared chat starts in plan mode again");
});

test("a user message on the active branch skips the exact build", async (t) => {
  // The R4 fast path stays intact for the normal linear session.
  const u = user("u1");
  const { compat, frames, contextBuilds } = makeCompat(t, { branch: [u], journal: [u] });
  const emitted = await getState(compat, frames, "s4");
  assert.equal(contextBuilds(), 0, "a user message on the model branch proves non-zero without building");
  assert.equal(planFrames(emitted).length, 0, "a started chat never auto-enters plan mode");
});
