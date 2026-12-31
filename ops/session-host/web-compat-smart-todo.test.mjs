// #212 session-host interaction: steer / follow_up admission receipts,
// long `wait` tool visibility, and Smart TODO answer/start command text.
// Individually runnable: bun test ops/session-host/web-compat-smart-todo.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat, buildSmartTodoAnswerText, buildSmartTodoStartText, parseSmartTodoAnswerText, createSmartTodoAttemptQuery, smartTodoAttemptStatusFromEntries, smartTodoAllowsNativeContinuation, createSmartTodoProposalDeliveryQuery } from "./web-compat.ts";

function makeCompat(t, { commands = {}, goalState = null, goalRuntime, entries = [] } = {}) {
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
    getEntries: () => entries,
    appendCustomEntry: (customType, data) => { const entry = { type: "custom", customType, data }; entries.push(entry); return entry; },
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
    getGoalModeState: () => goalState,
    goalRuntime,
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

test("smart-todo answer text carries the owner-input flags; parse inverts it", () => {
  const text = buildSmartTodoAnswerText("d1", "line one\nline two", { inputEventId: "evt-9", expectedThreadSeq: 41 });
  assert.equal(text, "/smart-todo answer d1 line one line two --input-event-id=evt-9 --owner-message-id=evt-9 --expected-thread-seq=41");
  const parsed = parseSmartTodoAnswerText(text);
  assert.deepEqual(parsed, {
    decisionId: "d1",
    answer: "line one line two",
    meta: { inputEventId: "evt-9", ownerMessageId: "evt-9", expectedThreadSeq: 41 },
  });
  const explicitOwner = buildSmartTodoAnswerText("d2", "go", { inputEventId: "evt-2", ownerMessageId: "m-7", expectedThreadSeq: 0 });
  assert.deepEqual(parseSmartTodoAnswerText(explicitOwner).meta, { inputEventId: "evt-2", ownerMessageId: "m-7", expectedThreadSeq: 0 });
  assert.deepEqual(parseSmartTodoAnswerText("/smart-todo answer d3 plain"), { decisionId: "d3", answer: "plain", meta: {} });
  assert.throws(() => buildSmartTodoAnswerText("d1", "say --input-event-id=x"), /answer flags/);
  assert.throws(() => buildSmartTodoAnswerText("d1", "go", { inputEventId: "e 1" }), /inputEventId/);
  assert.throws(() => buildSmartTodoAnswerText("d1", "go", { inputEventId: "e1", expectedThreadSeq: -2 }), /expectedThreadSeq/);
});

/** A stub extension handler that commits like the real reducer: appends a
 *  `smart-todo-state` journal entry carrying the owner thread message. */
function committingHandler(calls, entries, seq = 41) {
  return async (args) => {
    calls.push(args);
    const parsed = parseSmartTodoAnswerText(args);
    entries.push({
      type: "custom", customType: "smart-todo-state",
      data: {
        decisions: [{ id: parsed.decisionId, thread: [{ seq, role: "owner", text: parsed.answer, evidence: parsed.meta.inputEventId, inputEventId: parsed.meta.inputEventId }] }],
        versions: { threadVersion: 6 },
      },
    });
  };
}

test("smart_todo_answer dispatches an extension command and emits state-changed", async (t) => {
  const calls = [];
  const entries = [];
  const { compat, frames } = makeCompat(t, {
    entries,
    commands: {
      "smart-todo": { extensionPath: "test", handler: committingHandler(calls, entries) },
    },
  });
  compat.handleInboundFrame({ type: "smart_todo_answer", id: "a1", decisionId: "d1", answer: "yes, go", inputEventId: "evt-1" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a1"), "answer response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a1");
  assert.equal(response.success, true);
  assert.deepEqual(response.data, { handled: true, committed: true, duplicate: false, decisionId: "d1", inputEventId: "evt-1", threadMessageId: "d1:41", threadMessageSeq: 41, threadVersion: 6 });
  assert.deepEqual(calls, ["answer d1 yes, go --input-event-id=evt-1 --owner-message-id=evt-1"]);
  assert.ok(frames.some((frame) => frame.type === "smart-todo:state-changed" && frame.decisionId === "d1"));
});

test("smart_todo_answer passes inputEventId / expectedThreadSeq as flags and echoes them", async (t) => {
  const calls = [];
  const entries = [];
  const { compat, frames } = makeCompat(t, {
    entries,
    commands: {
      "smart-todo": { extensionPath: "test", handler: committingHandler(calls, entries) },
    },
  });
  compat.handleInboundFrame({
    type: "smart_todo_answer", id: "a2", decisionId: "d1", answer: "use 24 fps",
    inputEventId: "evt-9", expectedThreadSeq: 41, ownerMessageId: "m-7",
  });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a2"), "answer response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a2");
  assert.equal(response.success, true);
  assert.deepEqual(response.data, { handled: true, committed: true, duplicate: false, decisionId: "d1", inputEventId: "evt-9", ownerMessageId: "m-7", expectedThreadSeq: 41, threadMessageId: "d1:41", threadMessageSeq: 41, threadVersion: 6 });
  assert.deepEqual(parseSmartTodoAnswerText(calls[0]), {
    decisionId: "d1",
    answer: "use 24 fps",
    meta: { inputEventId: "evt-9", ownerMessageId: "m-7", expectedThreadSeq: 41 },
  });
});

test("smart_todo_answer reports committed:false when the extension handles but never commits", async (t) => {
  const calls = [];
  const { compat, frames } = makeCompat(t, {
    commands: {
      "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } },
    },
  });
  compat.handleInboundFrame({ type: "smart_todo_answer", id: "a5", decisionId: "d1", answer: "go", inputEventId: "evt-5" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a5"), "answer response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a5");
  assert.equal(response.success, true, "the host command ran; the failure is in the structured result, not the transport");
  assert.equal(response.data.committed, false);
  assert.match(response.data.error, /did not commit/);
  assert.equal(frames.some((frame) => frame.type === "smart-todo:state-changed"), false, "no broadcast for an uncommitted answer");
});

test("smart_todo_answer carries branchId/goalId scope as flags and echoes them", async (t) => {
  const calls = [];
  const entries = [];
  const { compat, frames } = makeCompat(t, {
    entries,
    commands: {
      "smart-todo": { extensionPath: "test", handler: committingHandler(calls, entries) },
    },
  });
  compat.handleInboundFrame({
    type: "smart_todo_answer", id: "a6", decisionId: "d1", answer: "go",
    inputEventId: "evt-6", branchId: "br-1", goalId: "g-1",
  });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a6"), "answer response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a6");
  assert.equal(response.data.committed, true);
  assert.equal(response.data.branchId, "br-1");
  assert.equal(response.data.goalId, "g-1");
  assert.deepEqual(parseSmartTodoAnswerText(calls[0]).meta, { inputEventId: "evt-6", ownerMessageId: "evt-6", branchId: "br-1", goalId: "g-1" });
});

test("smart_todo_answer rejects an invalid inputEventId host-side without dispatching", async (t) => {
  const calls = [];
  const { compat, frames } = makeCompat(t, {
    commands: {
      "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } },
    },
  });
  compat.handleInboundFrame({ type: "smart_todo_answer", id: "a3", decisionId: "d1", answer: "go", inputEventId: "has space" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a3"), "answer response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a3");
  assert.equal(response.success, false);
  assert.match(response.error, /inputEventId/);
  assert.deepEqual(calls, []);
});

test("the async thread judge completion flushes a second state-changed on run settle", async (t) => {
  const calls = [];
  const entries = [];
  const { compat, frames } = makeCompat(t, {
    entries,
    commands: {
      "smart-todo": { extensionPath: "test", handler: committingHandler(calls, entries) },
    },
  });
  compat.handleInboundFrame({ type: "smart_todo_answer", id: "a4", decisionId: "d1", answer: "go", inputEventId: "evt-9" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a4"), "answer response");
  const syncFrames = frames.filter((frame) => frame.type === "smart-todo:state-changed");
  assert.equal(syncFrames.length, 1, "exactly one synchronous broadcast at command time");
  assert.equal(syncFrames[0].async, undefined);

  compat.handleOutboundFrame({ type: "message_end" });
  const asyncFrames = frames.filter((frame) => frame.type === "smart-todo:state-changed" && frame.async === true);
  assert.equal(asyncFrames.length, 1, "the queued async broadcast lands when the run settles");
  assert.equal(asyncFrames[0].decisionId, "d1");
  assert.equal(asyncFrames[0].phase, "thread_judge_complete");
  compat.handleOutboundFrame({ type: "message_end" });
  assert.equal(frames.filter((frame) => frame.type === "smart-todo:state-changed").length, 2, "the queue is empty after the flush");
});

test("smart_todo_start queues an async state-change flushed on agent_end", async (t) => {
  const calls = [];
  const { compat, frames } = makeCompat(t, {
    commands: {
      "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } },
    },
  });
  compat.handleInboundFrame({ type: "smart_todo_start", id: "s1" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "s1"), "start response");
  assert.deepEqual(calls, ["start"]);
  assert.ok(frames.some((frame) => frame.type === "smart-todo:state-changed" && frame.async === undefined && frame.phase === undefined));
  compat.handleOutboundFrame({ type: "agent_end" });
  const asyncFrames = frames.filter((frame) => frame.type === "smart-todo:state-changed" && frame.async === true);
  assert.equal(asyncFrames.length, 1);
  assert.equal(asyncFrames[0].phase, "start_complete");
  assert.equal(asyncFrames[0].decisionId, undefined);
});

test("smart_todo_complete_goal drains the journal payload once and refuses pre-ack / wrong goal", async (t) => {
  const payload = { goalId: "g1", completionId: "completion-2", completionVersion: 2, attemptId: "att-1", acknowledged: true, source: "smart-todo:completion-acked", idempotencyKey: "completeGoal:completion-2:att-1" };
  let completions = 0;
  const entries = [{ type: "custom", customType: "smart-todo-completion", data: { payload } }];
  const { compat, frames } = makeCompat(t, {
    goalState: { enabled: true, mode: "active", goal: { id: "g1", objective: "Ship", status: "active" } },
    goalRuntime: { completeGoalFromTool: async () => { completions++; return { id: "g1", status: "complete" }; } },
    entries,
  });
  // Pre-ack shape (acknowledged !== true) is refused even when explicit.
  compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c0", payload: { ...payload, acknowledged: false } });
  await until(() => frames.some((f) => f.type === "response" && f.id === "c0"), "pre-ack response");
  assert.equal(frames.find((f) => f.id === "c0").success, false);
  assert.equal(completions, 0);
  // Journal drain closes the goal exactly once; a retry dedupes.
  compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c1" });
  await until(() => frames.some((f) => f.type === "response" && f.id === "c1"), "drain response");
  assert.equal(frames.find((f) => f.id === "c1").data.completed, true);
  assert.equal(completions, 1);
  compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c2" });
  await until(() => frames.some((f) => f.type === "response" && f.id === "c2"), "retry response");
  assert.equal(frames.find((f) => f.id === "c2").data.deduped, true);
  assert.equal(completions, 1, "completeGoalFromTool must not run twice for one completionId");
  // A payload for a different goal never fires.
  const other = makeCompat(t, {
    goalState: { enabled: true, mode: "active", goal: { id: "g2", objective: "Other", status: "active" } },
    goalRuntime: { completeGoalFromTool: async () => { completions++; return { id: "g2" }; } },
  });
  other.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c3", payload });
  await until(() => other.frames.some((f) => f.type === "response" && f.id === "c3"), "wrong-goal response");
  assert.equal(other.frames.find((f) => f.id === "c3").success, false);
  assert.equal(completions, 1);
  // The successful close left a durable marker in the shared journal.
  assert.deepEqual(
    entries.filter((e) => e.customType === "smart-todo-native-goal-completed").map((e) => e.data),
    [{ completionId: "completion-2", goalId: "g1" }],
  );
});

test("smart_todo_complete_goal dedupes across a simulated host restart via the journal marker", async (t) => {
  const payload = { goalId: "g1", completionId: "completion-restart", completionVersion: 2, attemptId: "att-1", acknowledged: true, source: "smart-todo:completion-acked", idempotencyKey: "completeGoal:completion-restart:att-1" };
  const sharedEntries = [{ type: "custom", customType: "smart-todo-completion", data: { payload } }];
  let completions = 0;
  const first = makeCompat(t, {
    goalState: { enabled: true, mode: "active", goal: { id: "g1", objective: "Ship", status: "active" } },
    goalRuntime: { completeGoalFromTool: async () => { completions++; return { id: "g1", status: "complete" }; } },
    entries: sharedEntries,
  });
  first.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "r1" });
  await until(() => first.frames.some((f) => f.type === "response" && f.id === "r1"), "first drain response");
  assert.equal(completions, 1);
  // Restart: a fresh WebCompat with an empty in-memory set, reading the
  // same durable journal. The goal still reads active, as a re-drain
  // before the completion is re-applied would.
  const second = makeCompat(t, {
    goalState: { enabled: true, mode: "active", goal: { id: "g1", objective: "Ship", status: "active" } },
    goalRuntime: { completeGoalFromTool: async () => { completions++; return { id: "g1", status: "complete" }; } },
    entries: sharedEntries,
  });
  second.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "r2" });
  await until(() => second.frames.some((f) => f.type === "response" && f.id === "r2"), "restart drain response");
  assert.equal(second.frames.find((f) => f.id === "r2").data.deduped, true);
  assert.equal(completions, 1, "completeGoalFromTool must not re-fire after a host restart");
  // An explicit payload for the same completionId dedupes too.
  second.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "r3", payload });
  await until(() => second.frames.some((f) => f.type === "response" && f.id === "r3"), "restart explicit response");
  assert.equal(second.frames.find((f) => f.id === "r3").data.deduped, true);
  assert.equal(completions, 1);
});

test("get_state / agent_settled auto-drain an acked completion payload once", async (t) => {
  const payload = { goalId: "g1", completionId: "completion-auto", completionVersion: 2, attemptId: "att-1", acknowledged: true, source: "smart-todo:completion-acked", idempotencyKey: "completeGoal:completion-auto:att-1" };
  let completions = 0;
  const { compat, frames } = makeCompat(t, {
    goalState: { enabled: true, mode: "active", goal: { id: "g1", objective: "Ship", status: "active" } },
    goalRuntime: { completeGoalFromTool: async () => { completions++; return { id: "g1", status: "complete" }; } },
    entries: [{ type: "custom", customType: "smart-todo-completion", data: { payload } }],
  });
  compat.handleInboundFrame({ type: "get_state", id: "gs1" });
  await until(() => completions === 1, "auto drain on get_state");
  compat.handleOutboundFrame({ type: "agent_settled" });
  await Bun.sleep(20);
  assert.equal(completions, 1, "settle drain dedupes against the get_state drain");
  assert.equal(frames.some((f) => f.type === "smart-todo:state-changed"), true);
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

const stateEntry = (completion) => ({ type: "custom", customType: "smart-todo-state", data: { completion } });
const waitingAck = (over = {}) => ({ summaryState: "waiting_ack", completionId: "completion-1", attemptId: "att-1", runId: "run-1", attempts: 0, acknowledged: false, summaryFailed: false, ...over });
const finalMessage = (over = {}) => ({ type: "message", message: { role: "assistant", id: "m-final", runId: "run-1", stopReason: "stop", content: [{ type: "text", text: "All verified." }], ...over } });

const dispatchEntry = (attemptId = "att-1") => ({ type: "custom_message", customType: "smart-todo:complete", details: { smartTodoSummary: { attemptId, dispatchId: "dispatch-1" } } });
const acceptedReceipt = (attemptId = "att-1", hostRunId = "host-run-1") => ({ type: "custom", customType: "smart-todo-summary-receipt", data: { kind: "accepted", attemptId, hostRunId, dispatchId: "dispatch-1" } });
const completedReceipt = (attemptId = "att-1") => ({ type: "custom", customType: "smart-todo-summary-receipt", data: { kind: "completed", attemptId, hostRunId: "host-run-1", finalMessageId: "entry-final" } });

test("smartTodoAttemptStatusFromEntries: receipt/dispatch evidence, not requested state", () => {
  // A persisted binding with no dispatch evidence is a crash before
  // dispatch: not_found, so recovery resends instead of waiting forever.
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck())], "att-1"), "not_found");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck())], "att-1", "run-1"), "not_found");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck())], "other"), "not_found");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck({ summaryState: "acked", acknowledged: true }))], "att-1"), "completed");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck({ summaryState: "failed", attempts: 2, summaryFailed: true }))], "att-1"), "failed");
  assert.equal(smartTodoAttemptStatusFromEntries([], "att-1"), "unknown");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck())], "  "), "unknown");
  // A journalled dispatch proves the run started; an accepted receipt too.
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck()), dispatchEntry()], "att-1"), "running");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck()), acceptedReceipt()], "att-1"), "running");
  // A terminal receipt completes the attempt with its durable message id.
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck()), acceptedReceipt(), completedReceipt()], "att-1"), "completed");
  // A final text after the dispatch proves delivery only when it carries
  // the bound run id; tool-carrying or other-run texts do not.
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck()), dispatchEntry(), { id: "entry-final", ...finalMessage() }], "att-1", "run-1"), "completed");
  assert.equal(smartTodoAttemptStatusFromEntries([finalMessage(), stateEntry(waitingAck())], "att-1"), "not_found");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck()), dispatchEntry(), finalMessage({ content: [{ type: "toolCall", name: "bash" }] })], "att-1"), "running");
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck()), dispatchEntry(), finalMessage({ runId: "run-other" })], "att-1", "run-1"), "running");
  // A final message lacking a run id is never accepted.
  assert.equal(smartTodoAttemptStatusFromEntries([stateEntry(waitingAck()), dispatchEntry(), { id: "entry-norun", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } }], "att-1"), "running");
});

test("createSmartTodoAttemptQuery reads the live session journal", () => {
  const entries = [stateEntry(waitingAck())];
  const query = createSmartTodoAttemptQuery({ getEntries: () => entries });
  assert.equal(query("att-1", "run-1").status, "not_found");
  entries.push(dispatchEntry());
  assert.equal(query("att-1", "run-1").status, "running");
  entries.push({ id: "entry-final", ...finalMessage() });
  assert.deepEqual(query("att-1", "run-1"), { status: "completed", finalMessageId: "entry-final" }, "the callback must see entries appended after creation");
});

test("smart_todo_attempt_status wire command answers from the full journal", async (t) => {
  const { compat, frames } = makeCompat(t, { entries: [stateEntry(waitingAck()), dispatchEntry()] });
  compat.handleInboundFrame({ type: "smart_todo_attempt_status", id: "q1", attemptId: "att-1", runId: "run-1" });
  await until(() => frames.some((f) => f.type === "response" && f.id === "q1"), "attempt status response");
  assert.deepEqual(frames.find((f) => f.id === "q1").data, { attemptId: "att-1", status: "running", runId: "run-1" });

  const delivered = makeCompat(t, { entries: [stateEntry(waitingAck()), dispatchEntry(), { id: "entry-final", ...finalMessage() }] });
  delivered.compat.handleInboundFrame({ type: "smart_todo_attempt_status", id: "q2", attemptId: "att-1", runId: "run-1" });
  await until(() => delivered.frames.some((f) => f.type === "response" && f.id === "q2"), "delivered attempt status response");
  assert.equal(delivered.frames.find((f) => f.id === "q2").data.status, "completed");

  const missing = makeCompat(t, { entries: [] });
  missing.compat.handleInboundFrame({ type: "smart_todo_attempt_status", id: "q3", attemptId: "att-1" });
  await until(() => missing.frames.some((f) => f.type === "response" && f.id === "q3"), "unknown attempt status response");
  assert.equal(missing.frames.find((f) => f.id === "q3").data.status, "unknown");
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

test("wait generation: a stale end from a previous run does not delete the new entry (SHOULD-FIX 25)", async (t) => {
  const { compat, frames } = makeCompat(t);
  compat.handleOutboundType("agent_start");
  compat.handleOutboundFrame({ type: "tool_execution_start", toolCallId: "t1", toolName: "wait" });
  // New run generation reuses the same toolCallId.
  compat.handleOutboundType("agent_start");
  compat.handleOutboundFrame({ type: "tool_execution_start", toolCallId: "t1", toolName: "wait" });
  const waiting = frames.filter((f) => f.type === "host_wait_tool" && f.status === "waiting");
  assert.equal(waiting.length, 2);
  assert.equal(waiting[1].runId, waiting[0].runId + 1);
  // The SDK end frame carries no runId, so ends consume the OLDEST
  // pending start (FIFO) and the emitted frame preserves that start's
  // originating generation: a stale end clears its own wait and never
  // the new generation's.
  compat.handleOutboundFrame({ type: "tool_execution_end", toolCallId: "t1", toolName: "wait" });
  const firstEnded = frames.filter((f) => f.type === "host_wait_tool" && f.status === "ended");
  assert.equal(firstEnded.length, 1);
  assert.equal(firstEnded[0].runId, waiting[0].runId, "first end consumes the stale generation's start");
  compat.handleOutboundFrame({ type: "tool_execution_end", toolCallId: "t1", toolName: "wait" });
  const ended = frames.filter((f) => f.type === "host_wait_tool" && f.status === "ended");
  assert.equal(ended.length, 2);
  assert.equal(ended[1].runId, waiting[1].runId, "second end consumes the new generation's start");
  // A third end with nothing pending is reported without a start.
  compat.handleOutboundFrame({ type: "tool_execution_end", toolCallId: "t1", toolName: "wait" });
  const extra = frames.filter((f) => f.type === "host_wait_tool" && f.status === "ended");
  assert.equal(extra.length, 3);
  assert.equal(extra[2].runId, undefined);
  assert.equal(extra[2].elapsedMs, undefined);
});

test("smart_todo_complete_goal: paused/disabled goals rejected, explicit payload needs committed ack", async (t) => {
  const payload = { goalId: "g-1", completionId: "completion-1", completionVersion: 1, attemptId: "att-1", summaryMessageId: "m-1", acknowledged: true, source: "smart-todo:completion-acked", idempotencyKey: "completeGoal:completion-1:att-1" };
  const committed = { type: "custom", customType: "smart-todo-completion", data: { payload } };
  let calls = 0;
  const runtime = { completeGoalFromTool: async () => { calls++; return { id: "g-1" }; } };
  const paused = makeCompat(t, { goalState: { enabled: false, mode: "active", goal: { id: "g-1", status: "paused" } }, goalRuntime: runtime, entries: [committed] });
  paused.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c1", payload });
  await until(() => paused.frames.some((f) => f.type === "response" && f.id === "c1"), "paused response");
  assert.equal(calls, 0, "paused goal must not complete");
  // Explicit payload without a committed journal ack is shape-only: reject.
  const uncommitted = makeCompat(t, { goalState: { enabled: true, mode: "active", goal: { id: "g-1", status: "active" } }, goalRuntime: runtime, entries: [] });
  uncommitted.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c2", payload });
  await until(() => uncommitted.frames.some((f) => f.type === "response" && f.id === "c2"), "uncommitted response");
  assert.equal(calls, 0, "uncommitted explicit payload must not complete");
  // Committed + enabled active drains exactly once.
  const good = makeCompat(t, { goalState: { enabled: true, mode: "active", goal: { id: "g-1", status: "active" } }, goalRuntime: runtime, entries: [committed] });
  good.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c3", payload });
  await until(() => good.frames.some((f) => f.type === "response" && f.id === "c3"), "committed response");
  assert.equal(calls, 1);
  good.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "c4", payload });
  await until(() => good.frames.some((f) => f.type === "response" && f.id === "c4"), "second response");
  assert.equal(calls, 1, "second drain dedupes after success recorded");
});

test("smart_todo_complete_goal: concurrent drains serialize to one completeGoal call", async (t) => {
  const payload = { goalId: "g-2", completionId: "completion-2", completionVersion: 1, attemptId: "att-2", acknowledged: true, source: "smart-todo:completion-acked", idempotencyKey: "completeGoal:completion-2:att-2" };
  let calls = 0;
  const runtime = { completeGoalFromTool: async () => { calls++; await Bun.sleep(20); return { id: "g-2" }; } };
  const { compat, frames } = makeCompat(t, { goalState: { enabled: true, mode: "active", goal: { id: "g-2", status: "active" } }, goalRuntime: runtime, entries: [{ type: "custom", customType: "smart-todo-completion", data: { payload } }] });
  compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "d1", payload });
  compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "d2", payload });
  await until(() => frames.filter((f) => f.type === "response" && (f.id === "d1" || f.id === "d2")).length === 2, "both drains respond");
  assert.equal(calls, 1, "concurrent drains must not double-fire");
});

test("native continuation arbitration: a first-onboarding draft entry blocks without committed state", () => {
  const draft = { type: "custom", customType: "smart-todo-onboarding", data: { draft: { status: "draft_grounding" } } };
  assert.equal(smartTodoAllowsNativeContinuation([]), true);
  assert.equal(smartTodoAllowsNativeContinuation([draft]), false);
  assert.equal(smartTodoAllowsNativeContinuation([draft, { type: "custom", customType: "smart-todo-onboarding", data: { draft: { status: "draft_confirmed" } } }]), true);
});

test("native continuation arbitration: agent_end pauses goal when Smart TODO blocks execution", async (t) => {
  let pauses = 0;
  const runtime = { pauseGoal: async () => { pauses++; return {}; } };
  const blocked = makeCompat(t, { goalState: { enabled: true, mode: "active", goal: { id: "g-3", status: "active" } }, goalRuntime: runtime, entries: [{ type: "custom", customType: "smart-todo-state", data: { disabled: false, onboarding: { status: "draft_planning" }, control: { mode: "active" }, nodes: [{ id: "t0", status: "in_progress" }], completion: { summaryFailed: false } } }] });
  blocked.compat.handleOutboundType("agent_end");
  await until(() => pauses === 1, "goal paused by arbiter");
  const allowed = makeCompat(t, { goalState: { enabled: true, mode: "active", goal: { id: "g-3", status: "active" } }, goalRuntime: runtime, entries: [{ type: "custom", customType: "smart-todo-state", data: { disabled: false, onboarding: null, control: { mode: "active" }, nodes: [{ id: "t0", status: "in_progress" }], completion: { summaryFailed: false } } }] });
  allowed.compat.handleOutboundType("agent_end");
  await Bun.sleep(10);
  assert.equal(pauses, 1, "active Smart TODO state does not pause the goal");
});

test("summary receipts: shared marker runId, journal entry id, terminal failures scoped to generation", async (t) => {
  const entries = [];
  const { compat } = makeCompat(t, { entries });
  const marker = { attemptId: "att-shared", dispatchId: "dispatch-shared", completionId: "completion-1", runId: "run-shared" };
  compat.handleOutboundFrame({ type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: marker } } });
  const accepted = entries.find((e) => e.customType === "smart-todo-summary-receipt");
  assert.equal(accepted?.data.hostRunId, "run-shared", "host adopts the plugin-persisted runId instead of minting its own");
  // A tool-carrying message is mid-run: receipt stays open.
  compat.handleOutboundFrame({ type: "message_end", messageId: "msg-1", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash" }] } });
  assert.equal(entries.filter((e) => e.customType === "smart-todo-summary-receipt").length, 1, "toolUse ending does not terminate the receipt");
  // Real SDK ordering: message_end is emitted BEFORE persistence lands.
  // The frame arrives first; the durable entry only appears after, and
  // an older identical reply must not be misbound by text matching.
  entries.push({ type: "message", id: "entry-older-identical", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified." }] } });
  compat.handleOutboundFrame({ type: "message_end", messageId: "msg-2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified." }] } });
  assert.equal(entries.filter((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "completed").length, 0, "no completed receipt before persistence settles");
  entries.push({ type: "message", id: "entry-final-shared", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified." }] } });
  await until(() => entries.some((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "completed"), "completed receipt after persistence");
  const completed = entries.filter((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "completed").at(-1);
  assert.equal(completed?.data.finalMessageId, "entry-final-shared", "bound by journal position, not by text (older identical reply ignored)");
  assert.equal(completed?.data.hostRunId, "run-shared");
  // An abort ending fails the receipt against its generation.
  const entries2 = [];
  const second = makeCompat(t, { entries: entries2 });
  second.compat.handleOutboundFrame({ type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: { ...marker, attemptId: "att-abort" } } } });
  second.compat.handleOutboundFrame({ type: "message_end", messageId: "msg-3", message: { role: "assistant", stopReason: "abort", content: [{ type: "text", text: "partial" }] } });
  await until(() => entries2.some((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "failed" && e.data.attemptId === "att-abort"), "abort receipt");
  assert.equal(entries2.filter((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "failed" && e.data.attemptId === "att-abort").length, 1, "abort terminates the receipt");
  // A long summary (>1 KiB, transport-decoded as message_end) completes too.
  const entries3 = [];
  const thirdLong = makeCompat(t, { entries: entries3 });
  const longText = "Summary. ".repeat(200);
  thirdLong.compat.handleOutboundFrame({ type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: { ...marker, attemptId: "att-long" } } } });
  thirdLong.compat.handleOutboundFrame({ type: "message_end", messageId: "msg-long", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: longText }] } });
  entries3.push({ type: "message", id: "entry-long", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: longText }] } });
  await until(() => entries3.some((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "completed" && e.data.attemptId === "att-long"), "long summary receipt");
  assert.equal(entries3.filter((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "completed" && e.data.attemptId === "att-long").at(-1).data.finalMessageId, "entry-long");
  // agent_end with no terminal final also fails an open receipt.
  const entries4 = [];
  const third = makeCompat(t, { entries: entries4 });
  third.compat.handleOutboundFrame({ type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: { ...marker, attemptId: "att-open" } } } });
  third.compat.handleOutboundType("agent_end");
  assert.equal(entries4.filter((e) => e.customType === "smart-todo-summary-receipt" && e.data.kind === "failed" && e.data.attemptId === "att-open").length, 1, "agent_end terminates open receipts");
});

test("smart_todo_complete_goal: stale newest state no longer acknowledging refuses completion", async (t) => {
  const payload = { goalId: "g-4", completionId: "completion-4", completionVersion: 2, attemptId: "att-4", acknowledged: true, source: "smart-todo:completion-acked", idempotencyKey: "completeGoal:completion-4:att-4" };
  let calls = 0;
  const runtime = { completeGoalFromTool: async () => { calls++; return { id: "g-4" }; } };
  const staleState = { type: "custom", customType: "smart-todo-state", data: { goalId: "g-4", completion: { summaryState: "requested", completionId: "completion-4", completionVersion: 2, attemptId: "att-4", acknowledged: false } } };
  const { compat, frames } = makeCompat(t, { goalState: { enabled: true, mode: "active", goal: { id: "g-4", status: "active" } }, goalRuntime: runtime, entries: [{ type: "custom", customType: "smart-todo-completion", data: { payload } }, staleState] });
  compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "s1", payload });
  await until(() => frames.some((f) => f.type === "response" && f.id === "s1"), "stale state response");
  assert.equal(frames.find((f) => f.id === "s1").success, false, "historical ack must not authorize when newest state does not ack");
  assert.equal(calls, 0);
});

test("E3 queue: admission queueId survives the SDK response; removal by queueId forwards to SDK withdraw and is restorable", async (t) => {
  const { compat, frames, forwarded } = makeCompat(t);
  compat.handleInboundFrame({ type: "steer", id: "q1", message: "same text" });
  compat.handleInboundFrame({ type: "steer", id: "q2", message: "same text" });
  await until(() => forwarded.length === 2, "both steers forwarded");
  assert.notEqual(forwarded[0].queueId, forwarded[1].queueId, "identical texts get distinct queueIds");
  compat.handleOutboundFrame({ type: "response", id: "q1", command: "steer", success: true, data: null });
  compat.handleOutboundFrame({ type: "response", id: "q2", command: "steer", success: true, data: null });
  // Remove the SECOND admission by queueId only: text matching would hit the first.
  compat.handleInboundFrame({ type: "remove_queued_message", id: "rm1", message: "same text", queue: "steering", queueId: forwarded[1].queueId });
  await until(() => forwarded.length === 3, "removal forwarded to SDK withdraw");
  assert.equal(forwarded[2].type, "remove_queued_message");
  assert.equal(forwarded[2].queueId, forwarded[1].queueId);
  // No host response/status before the SDK answers (BLOCKER 17).
  assert.equal(frames.filter((f) => f.type === "response" && f.id === "rm1").length, 0, "host must not pre-respond to removal");
  assert.equal(frames.filter((f) => f.type === "queued_message_status" && f.status === "removed").length, 0, "no removal status before SDK proof");
  // SDK proves removal of the identified entry, with restorable attachments.
  compat.handleOutboundFrame({ type: "response", id: "rm1", command: "remove_queued_message", success: true, data: { removed: true, queueId: forwarded[1].queueId, text: "same text", images: [{ type: "image" }] } });
  const status = frames.filter((f) => f.type === "queued_message_status").at(-1);
  assert.equal(status.status, "removed");
  assert.equal(status.queueId, forwarded[1].queueId);
  assert.deepEqual(status.restorable, { queueId: forwarded[1].queueId, message: "same text", queue: "steering", images: [{ type: "image" }] });
  // A second removal of the same queueId is now not_found (admission consumed).
  compat.handleInboundFrame({ type: "remove_queued_message", id: "rm2", message: "same text", queue: "steering", queueId: forwarded[1].queueId });
  compat.handleOutboundFrame({ type: "response", id: "rm2", command: "remove_queued_message", success: true, data: { removed: false } });
  assert.equal(frames.filter((f) => f.type === "queued_message_status").at(-1).status, "not_found");
});

test("E3 queue: removal by queueId invokes the plugin withdrawal path", async (t) => {
  const calls = [];
  const { compat, forwarded } = makeCompat(t, {
    commands: { "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } } },
  });
  compat.handleInboundFrame({ type: "steer", id: "q1", message: "dup" });
  compat.handleInboundFrame({ type: "steer", id: "q2", message: "dup" });
  await until(() => forwarded.length === 2, "both steers forwarded");
  compat.handleOutboundFrame({ type: "response", id: "q1", command: "steer", success: true, data: null });
  compat.handleOutboundFrame({ type: "response", id: "q2", command: "steer", success: true, data: null });
  compat.handleInboundFrame({ type: "remove_queued_message", id: "rm1", message: "dup", queue: "steering", queueId: forwarded[1].queueId });
  await until(() => forwarded.length === 3, "removal forwarded");
  compat.handleOutboundFrame({ type: "response", id: "rm1", command: "remove_queued_message", success: true, data: { removed: true, queueId: forwarded[1].queueId, text: "dup" } });
  await until(() => calls.length === 1, "plugin withdrawal invoked");
  assert.deepEqual(calls, [`withdraw ${forwarded[1].queueId}`], "only the removed admission is withdrawn");
});

test("abort_and_restore_queue withdraws every restored admission through the plugin, by queueId and FIFO fallback", async (t) => {
  const calls = [];
  const { compat, frames, forwarded } = makeCompat(t, {
    commands: { "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } } },
  });
  compat.handleInboundFrame({ type: "steer", id: "a1", message: "same" });
  compat.handleInboundFrame({ type: "steer", id: "a2", message: "same" });
  compat.handleInboundFrame({ type: "follow_up", id: "a3", message: "later" });
  await until(() => forwarded.length === 3, "admissions forwarded");
  const [q1, q2, q3] = forwarded.map((f) => f.queueId);
  for (const id of ["a1", "a2", "a3"]) compat.handleOutboundFrame({ type: "response", id, command: id === "a3" ? "follow_up" : "steer", success: true, data: null });
  compat.handleInboundFrame({ type: "abort_and_restore_queue", id: "ar1" });
  await until(() => forwarded.some((f) => f.type === "abort_and_restore_queue"), "abort forwarded");
  // SDK restores both steering entries (second without a queueId: FIFO
  // fallback must pick the remaining admission, not the first again).
  compat.handleOutboundFrame({ type: "response", id: "ar1", command: "abort_and_restore_queue", success: true, data: {
    steering: [{ text: "same", queueId: q1 }, { text: "same" }],
    followUp: [{ text: "later", queueId: q3, images: [{ type: "image" }] }],
  } });
  await until(() => calls.length === 3, "all restored admissions withdrawn");
  assert.deepEqual(calls, [`withdraw ${q1}`, `withdraw ${q2}`, `withdraw ${q3}`], "steering then follow-up, identity preserved for identical texts");
  const restored = frames.filter((f) => f.type === "queued_message_status" && f.status === "restored");
  assert.deepEqual(restored.map((f) => [f.kind, f.queueId, f.restorable]), [
    ["steer", q1, { queueId: q1, message: "same", queue: "steering" }],
    ["steer", q2, { queueId: q2, message: "same", queue: "steering" }],
    ["follow_up", q3, { queueId: q3, message: "later", queue: "followUp", images: [{ type: "image" }] }],
  ]);
  // Admissions are consumed: a later removal of q1 is not_found, not withdrawn again.
  compat.handleInboundFrame({ type: "remove_queued_message", id: "rm9", message: "same", queue: "steering", queueId: q1 });
  compat.handleOutboundFrame({ type: "response", id: "rm9", command: "remove_queued_message", success: true, data: { removed: false } });
  await Bun.sleep(10);
  assert.equal(calls.length, 3, "no duplicate withdrawal after restore consumed the admission");
  // A failed abort response withdraws nothing.
  compat.handleInboundFrame({ type: "steer", id: "b1", message: "keep" });
  await until(() => forwarded.at(-1)?.type === "steer", "steer forwarded");
  compat.handleOutboundFrame({ type: "response", id: "b1", command: "steer", success: true, data: null });
  compat.handleInboundFrame({ type: "abort_and_restore_queue", id: "ar2" });
  compat.handleOutboundFrame({ type: "response", id: "ar2", command: "abort_and_restore_queue", success: false, error: "busy" });
  await Bun.sleep(10);
  assert.equal(calls.length, 3, "failed abort restores nothing and withdraws nothing");
});

// ---- Review6 BLOCKER 10/12: size-independent queue withdrawal + restart-unique ids ----

/** A REAL session transport whose outbound tap feeds a live web-compat:
 *  this is the exact size-gated decode path (TAP_PREFIX_BYTES /
 *  OUTBOUND_FULL_FRAME_TYPES / QUEUE_RESPONSE_COMMANDS) under test. The
 *  web-compat's own forwardToSdk stays a capture stub — the SDK side is
 *  simulated by writing response lines into the transport's stdout adapter. */
let tapCounter = 0;
async function makeTap(t, compat, onDecoded) {
  const { createSessionTransport } = await import("./transport.ts");
  const transport = await createSessionTransport({
    sessionId: `tap-review6-${Date.now()}-${++tapCounter}`,
    helloSessionId: `real-tap-review6-${Date.now()}-${tapCounter}`,
    sessionFile: "",
    cwd: process.env.OMP_WEB_HOST_RUN_DIR,
    onFrame: () => {},
    onOutboundFrame: (frame) => { onDecoded?.(frame); compat.handleOutboundFrame(frame); },
  });
  t.after(async () => { try { await transport.close(); } catch { /* run dir already gone */ } });
  return transport;
}

const sdkLine = (frame) => `${JSON.stringify(frame)}\n`;

test("BLOCKER 10: a >1KiB removal response through the real transport tap still withdraws the admission", async (t) => {
  const calls = [];
  const { compat, frames, forwarded } = makeCompat(t, {
    commands: { "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } } },
  });
  const decoded = [];
  const transport = await makeTap(t, compat, (frame) => decoded.push(frame));
  const bigText = "x".repeat(1200);
  compat.handleInboundFrame({ type: "steer", id: "q1", message: bigText });
  await until(() => forwarded.length === 1, "steer forwarded");
  const queueId = forwarded[0].queueId;
  assert.equal(transport.stdoutAdapter.write(sdkLine({ id: "q1", type: "response", command: "steer", success: true, data: null })), true);
  compat.handleInboundFrame({ type: "remove_queued_message", id: "rm1", message: bigText, queue: "steering", queueId });
  await until(() => forwarded.length === 2, "removal forwarded");
  // The SDK's fitted removal response for a >1KiB message exceeds the 1 KiB
  // tap prefix: before the QUEUE_RESPONSE_COMMANDS exemption the host never
  // observed it and the plugin withdrawal was skipped.
  const line = sdkLine({ id: "rm1", type: "response", command: "remove_queued_message", success: true, data: { removed: true, queueId, text: bigText } });
  assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
  assert.equal(transport.stdoutAdapter.write(line), true);
  await until(() => calls.length === 1, "plugin withdrawal invoked through the tap");
  assert.deepEqual(calls, [`withdraw ${queueId}`], "the exact admission is withdrawn");
  const status = frames.filter((f) => f.type === "queued_message_status").at(-1);
  assert.equal(status.status, "removed");
  assert.equal(status.queueId, queueId);
  // A large NON-queue response stays out of the decode path (narrow gate).
  const other = sdkLine({ id: "g1", type: "response", command: "get_state", success: true, data: { blob: "y".repeat(1200) } });
  assert.ok(Buffer.byteLength(other) > 1024);
  assert.equal(transport.stdoutAdapter.write(other), true);
  await Bun.sleep(10);
  assert.equal(decoded.filter((f) => f && f.command === "get_state").length, 0, "unrelated large responses stay undecoded");
  assert.equal(calls.length, 1, "no withdrawal from the unrelated response");
});

test("BLOCKER 10: a >1KiB abort_and_restore_queue response through the real tap withdraws every restored entry", async (t) => {
  const calls = [];
  const { compat, frames, forwarded } = makeCompat(t, {
    commands: { "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } } },
  });
  const transport = await makeTap(t, compat);
  const bigText = "z".repeat(1200);
  compat.handleInboundFrame({ type: "steer", id: "a1", message: bigText });
  compat.handleInboundFrame({ type: "follow_up", id: "a2", message: "later" });
  await until(() => forwarded.length === 2, "admissions forwarded");
  const [q1, q2] = forwarded.map((f) => f.queueId);
  assert.equal(transport.stdoutAdapter.write(sdkLine({ id: "a1", type: "response", command: "steer", success: true, data: null })), true);
  assert.equal(transport.stdoutAdapter.write(sdkLine({ id: "a2", type: "response", command: "follow_up", success: true, data: null })), true);
  compat.handleInboundFrame({ type: "abort_and_restore_queue", id: "ar1" });
  await until(() => forwarded.some((f) => f.type === "abort_and_restore_queue"), "abort forwarded");
  const line = sdkLine({ id: "ar1", type: "response", command: "abort_and_restore_queue", success: true, data: {
    steering: [{ text: bigText, queueId: q1 }],
    followUp: [{ text: "later", queueId: q2 }],
  } });
  assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
  assert.equal(transport.stdoutAdapter.write(line), true);
  await until(() => calls.length === 2, "both restored admissions withdrawn through the tap");
  assert.deepEqual(calls, [`withdraw ${q1}`, `withdraw ${q2}`], "steering then follow-up, by exact identity");
  const restored = frames.filter((f) => f.type === "queued_message_status" && f.status === "restored");
  assert.deepEqual(restored.map((f) => [f.kind, f.queueId]), [["steer", q1], ["follow_up", q2]]);
});

test("BLOCKER 12: queue ids are unique across host restarts and deterministic within one instance", async (t) => {
  const first = makeCompat(t);
  const restarted = makeCompat(t);
  first.compat.handleInboundFrame({ type: "steer", id: "s1", message: "same text" });
  restarted.compat.handleInboundFrame({ type: "steer", id: "s1", message: "same text" });
  await until(() => first.forwarded.length === 1 && restarted.forwarded.length === 1, "both steers forwarded");
  assert.notEqual(first.forwarded[0].queueId, restarted.forwarded[0].queueId,
    "a restarted host must never reuse the previous instance's queue id");
  assert.match(first.forwarded[0].queueId, /^host-queue-[0-9a-f]{10}-1$/, "instance-prefixed, deterministic serial");
  first.compat.handleInboundFrame({ type: "steer", id: "s2", message: "other" });
  await until(() => first.forwarded.length === 2, "second steer forwarded");
  assert.notEqual(first.forwarded[0].queueId, first.forwarded[1].queueId, "distinct admissions within one instance");
  assert.match(first.forwarded[1].queueId, /^host-queue-[0-9a-f]{10}-2$/, "serial increments within one instance");
});

test("interrupted attempt: accepted receipt with no live run and no terminal evidence is failed, not running", () => {
  const entries = [stateEntry(waitingAck()), dispatchEntry(), acceptedReceipt()];
  assert.equal(smartTodoAttemptStatusFromEntries(entries, "att-1", "run-1", true), "running");
  assert.equal(smartTodoAttemptStatusFromEntries(entries, "att-1", "run-1", false), "failed", "crash after acceptance must not wait forever");
  assert.equal(smartTodoAttemptStatusFromEntries(entries, "att-1", "run-1"), "running", "unknown live status keeps waiting");
  // A durable terminal failure after the dispatch settles it regardless of live state.
  const withAbort = [...entries, { type: "message", id: "e-abort", message: { role: "assistant", runId: "run-1", stopReason: "aborted", content: [{ type: "text", text: "cut" }] } }];
  assert.equal(smartTodoAttemptStatusFromEntries(withAbort, "att-1", "run-1", true), "failed");
  // A durable final after the dispatch completes it even when the host restarted.
  const withFinal = [...entries, { id: "e-final", ...finalMessage() }];
  assert.equal(smartTodoAttemptStatusFromEntries(withFinal, "att-1", "run-1", false), "completed");
});

test("reset boundary: pre-reset completion payload and state do not authorize a post-reset drain", async (t) => {
  const payload = { goalId: "g-5", completionId: "completion-5", completionVersion: 1, attemptId: "att-5", acknowledged: true, source: "smart-todo:completion-acked", idempotencyKey: "completeGoal:completion-5:att-5" };
  let calls = 0;
  const runtime = { completeGoalFromTool: async () => { calls++; return { id: "g-5" }; } };
  const ackedState = { type: "custom", customType: "smart-todo-state", data: { goalId: "g-5", completion: { summaryState: "acked", acknowledged: true, completionId: "completion-5", completionVersion: 1, attemptId: "att-5" } } };
  const { compat, frames } = makeCompat(t, {
    goalState: { enabled: true, mode: "active", goal: { id: "g-5", objective: "Ship", status: "active" } },
    goalRuntime: runtime,
    entries: [{ type: "custom", customType: "smart-todo-completion", data: { payload } }, ackedState, { type: "reset_boundary" }],
  });
  compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "rb1", payload });
  await until(() => frames.some((f) => f.type === "response" && f.id === "rb1"), "reset-boundary response");
  assert.equal(frames.find((f) => f.id === "rb1").success, false, "pre-reset ack must not drain after reset");
  assert.equal(calls, 0);
  // The same payload in the post-reset segment drains.
  const post = makeCompat(t, {
    goalState: { enabled: true, mode: "active", goal: { id: "g-5", objective: "Ship", status: "active" } },
    goalRuntime: runtime,
    entries: [{ type: "reset_boundary" }, { type: "custom", customType: "smart-todo-completion", data: { payload } }, ackedState],
  });
  post.compat.handleInboundFrame({ type: "smart_todo_complete_goal", id: "rb2", payload });
  await until(() => post.frames.some((f) => f.type === "response" && f.id === "rb2"), "post-reset response");
  assert.equal(post.frames.find((f) => f.id === "rb2").success, true);
  assert.equal(calls, 1);
});

test("wait orphan: stale end after settlement does not consume a new same-ID start", async (t) => {
  const { compat, frames } = makeCompat(t);
  compat.handleOutboundType("agent_start");
  compat.handleOutboundFrame({ type: "tool_execution_start", toolCallId: "w9", toolName: "wait" });
  compat.handleOutboundType("session_settled");
  compat.handleOutboundType("agent_start");
  compat.handleOutboundFrame({ type: "tool_execution_start", toolCallId: "w9", toolName: "wait" });
  const waiting = frames.filter((f) => f.type === "host_wait_tool" && f.status === "waiting");
  assert.equal(waiting.length, 2);
  compat.handleOutboundFrame({ type: "tool_execution_end", toolCallId: "w9", toolName: "wait" });
  const ended = frames.filter((f) => f.type === "host_wait_tool" && f.status === "ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].runId, waiting[0].runId, "stale end consumes the orphaned first generation");
  compat.handleOutboundFrame({ type: "tool_execution_end", toolCallId: "w9", toolName: "wait" });
  assert.equal(frames.filter((f) => f.type === "host_wait_tool" && f.status === "ended").at(-1).runId, waiting[1].runId);
});

test("E3 proposal delivery query reads details (SDK field), not data", () => {
  const query = createSmartTodoProposalDeliveryQuery({
    getEntries: () => [
      { type: "custom_message", customType: "smart-todo:goal-proposal", details: { proposalId: "prop-1", deliveredSeq: 42, deliveredAt: "2026-12-31T00:00:00Z" }, timestamp: "ignored" },
    ],
  });
  assert.deepEqual(query("prop-1"), { deliveredSeq: 42, deliveredAt: "2026-12-31T00:00:00Z" });
  assert.equal(query("prop-missing"), undefined);
});
