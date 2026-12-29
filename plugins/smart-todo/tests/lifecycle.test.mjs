import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildIsolatedHome, runHarness } from "../../../lib/live-verification/harness-support.mjs";
import smartTodo from "../src/index.ts";
import { reviewQueue } from "../src/review-queue.ts";
import { settingsFor } from "../src/settings.ts";
import { mutate } from "../src/state.ts";

test("linked Pi package in a real isolated session: tool roster, idle cards, native goal, continuation and clear", { timeout: 35000 }, async () => {
  const home = buildIsolatedHome("smart-todo");
  try {
    const { exitCode, stderr, result } = await runHarness(join(import.meta.dir, "session.mjs"), {
      ...home, resultFile: join(home.home, "result.json"),
    });
    assert.equal(exitCode, 0, stderr);
    assert.equal(result.continuation, true);
    assert.equal(result.starts, 2);
  } finally {
    rmSync(home.home, { recursive: true, force: true });
    rmSync(home.cwd, { recursive: true, force: true });
  }
});

test("a project cannot raise ceilings, shorten cadence, change reviewer or authorize the primary model", () => {
  const settings = settingsFor({ reviewModel: "local/small", reviewTokenBudget: 500, reviewEveryTurns: 3, maxNodes: 16, reminders: false }, {
    reviewModel: "external/large", reviewTokenBudget: 200000, reviewEveryTurns: 1, maxDepth: 8, maxNodes: 64, reminders: true, allowSameModel: true,
  });
  assert.deepEqual(settings, { reviewModel: "local/small", allowSameModel: false, reviewTokenBudget: 500, reviewEveryTurns: 3, maxDepth: 4, maxNodes: 16, reminders: false });
  assert.equal(settingsFor({}, { reviewTokenBudget: 0 }).reviewTokenBudget, 0);
  assert.equal(settingsFor({ reviewTokenBudget: 1.5 }).reviewTokenBudget, 0);
});

function fixture() {
  const entries = [], events = {}, sent = [], widgets = [], statuses = [], timers = new Map();
  let tool, command, id = 0, active = ["todo"];
  const ctx = {
    cwd: import.meta.dir, agent: { kind: "main" },
    sessionManager: { getSessionId: () => "fixture", getBranch: () => entries, getEntries: () => entries },
    ui: {
      setWidget: (...args) => widgets.push(args), setStatus: (...args) => statuses.push(args), notify: () => {},
    },
    isIdle: () => true,
    setTimeout: (fn, delay) => { timers.set(++id, { fn, delay }); return id; },
    clearTimer: key => timers.delete(key),
  };
  smartTodo({
    on(name, fn) { events[name] = fn; },
    registerTool(t) { tool = t; }, registerCommand(_, c) { command = c; },
    getActiveTools: () => active, setActiveTools: async names => { active = names; },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    sendMessage: (payload, options) => sent.push({ payload, options }),
  });
  return { ctx, entries, timers, sent, widgets, statuses, active: () => active, disableTools: () => { active = []; },
    emit: (type, event = {}) => events[type]({ type, ...event }, ctx),
    tool: input => tool.execute("id", input, undefined, undefined, ctx),
    slash: args => command.handler(args, ctx),
  };
}

test("restores the selected branch only, ignores broken snapshots, keeps the active goal after clear and bounds UI", async () => {
  const f = fixture();
  await f.emit("session_start");
  f.entries.push({ type: "message", message: { role: "user", content: "owner request" } },
    { type: "message", message: { role: "user", synthetic: true, content: "generated reminder" } });
  const initial = await f.tool({ op: "init", goal: "A", items: [{ title: "branch A" }] });
  assert.equal(initial.details.goal.requestExcerpt, "owner request");
  const branch = f.entries.slice();
  await f.tool({ op: "add", title: "B" });
  const b = f.entries.slice();
  f.entries.splice(0, f.entries.length, ...branch, { type: "custom", customType: "smart-todo-state", data: { version: 1 } });
  await f.emit("session_tree");
  assert.deepEqual((await f.tool({ op: "view" })).details.nodes.map(n => n.title), ["A", "branch A"]);
  f.entries.splice(0, f.entries.length, ...b);
  await f.emit("session_branch");
  await f.emit("session_compact");
  assert.match((await f.emit("before_agent_start")).message.content, /branch A/);
  assert.equal((await f.tool({ op: "view" })).details.nodes[2].title, "B");
  const writes = f.widgets.length;
  await f.emit("turn_end");
  assert.equal(f.widgets.length, writes);
  assert.ok(f.widgets.every(([, lines, opts]) => lines.length <= 6 && opts.placement === "belowEditor"));
  f.entries.push({ type: "reset_boundary" });
  await f.emit("session_clear");
  assert.equal(await f.emit("before_agent_start"), undefined);
  assert.equal(f.widgets.at(-1)[1], undefined);
  assert.equal(f.statuses.at(-1)[1], undefined);
  const goal = { id: "g", objective: "native", status: "active" };
  f.entries.push({ type: "mode_change", mode: "goal", data: { goal } }, { type: "reset_boundary" });
  await f.emit("session_switch");
  const map = (await f.tool({ op: "view" })).details;
  assert.equal(map.goal.nativeGoalId, "g");
  assert.deepEqual(map.nodes.map(n => n.title), ["native"]);
});

test("subagents and native reminders cannot create a competing task map or extra reminders", async () => {
  const f = fixture();
  f.ctx.agent.kind = "sub";
  await f.emit("session_start");
  await f.emit("goal_updated", { goal: { id: "g", objective: "native", status: "active" } });
  await f.slash("goal Other");
  await f.tool({ op: "init", goal: "Other" });
  assert.deepEqual(f.active(), ["todo"]);
  assert.deepEqual(f.entries, []);
  assert.equal(await f.emit("before_agent_start"), undefined);
  f.ctx.agent.kind = "main";
  await f.emit("session_start");
  await f.slash("goal Visible goal");
  assert.equal(f.sent[0].payload.excludeFromContext, true);
  assert.equal(f.sent[0].options, undefined);
  await f.emit("agent_start");
  await f.emit("turn_start");
  await f.emit("session_compact");
  await f.emit("todo_reminder");
  await f.emit("agent_end", { willContinue: true });
  await f.emit("agent_end");
  assert.equal(f.sent.length, 1);
  await f.slash("off");
  await f.emit("session_start");
  assert.equal(await f.emit("before_agent_start"), undefined);
});

test("a live compaction reminder is delivered as one aside; idle delivery never uses aside", async () => {
  const f = fixture();
  await f.emit("session_start");
  await f.slash("goal Keep two branches");
  await f.emit("before_agent_start");
  assert.equal(await f.emit("before_agent_start"), undefined);
  f.ctx.isIdle = () => false;
  await f.emit("agent_start");
  await f.emit("turn_start");
  await f.emit("session_compact");
  await f.emit("tool_call", { toolName: "read", input: {} });
  await f.emit("tool_call", { toolName: "read", input: {} });
  assert.deepEqual(f.sent.map(s => s.options?.deliverAs), [undefined, "aside"]);
  await f.emit("session_compact");
  f.ctx.isIdle = () => true;
  await f.emit("agent_end");
  assert.equal(f.sent.length, 2, "a second compaction in the same step is not another reminder");
  await f.emit("agent_start");
  await f.emit("turn_start");
  await f.emit("session_compact");
  await f.emit("agent_end");
  assert.equal(f.sent.at(-1).payload.excludeFromContext, true);
});

test("rewind discards exploratory mutations before the next tool batch", async () => {
  const f = fixture();
  await f.emit("session_start");
  await f.slash("goal Initial");
  const boundary = f.entries.length;
  await f.tool({ op: "add", title: "Exploratory" });
  await f.emit("tool_result", { toolName: "rewind", isError: false });
  f.entries.splice(boundary);
  await f.emit("turn_start");
  const restored = (await f.tool({ op: "view" })).details;
  assert.deepEqual(restored.nodes.map(n => n.title), ["Initial"]);
});

test("off before initialization survives a reload and does not accrue state or reviews", async () => {
  const f = fixture();
  await f.emit("session_start");
  await f.slash("off");
  await f.emit("session_start");
  await f.emit("goal_updated", { goal: { id: "g", objective: "native", status: "active" } });
  assert.equal(await f.emit("before_agent_start"), undefined);
  assert.equal((await f.tool({ op: "init", goal: "not allowed" })).isError, true);
  assert.equal(f.timers.size, 0);
});

test("runtime preset, dropped goal while off and mixed tool batches respect the host", async () => {
  const f = fixture();
  await f.emit("session_start");
  await f.emit("goal_updated", { goal: { id: "g", objective: "live", status: "active" } });
  await f.emit("assistant_message", { message: { content: [
    { type: "toolCall", name: "smart_todo", arguments: { op: "add" } },
    { type: "toolCall", name: "goal", arguments: { op: "complete" } },
  ] } });
  assert.equal(f.emit("tool_call", { toolName: "goal", input: { op: "complete" } }).block, true);
  await f.slash("off");
  f.entries.push({ type: "mode_change", mode: "none" });
  await f.slash("goal A different task");
  assert.equal((await f.tool({ op: "view" })).details.goal.text, "A different task");
  f.disableTools();
  assert.equal(await f.emit("before_agent_start"), undefined);
  await f.emit("message_end", { message: { role: "user", content: "do not review" } });
  await f.emit("turn_end");
  assert.equal(f.timers.size, 0);
});

test("waiting for a child without new evidence does not spend a review", async () => {
  const f = fixture();
  await f.emit("session_start");
  await f.emit("goal_updated", { goal: { id: "g", objective: "Measure throughput", status: "active" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall", name: "wait" }] } });
  await f.emit("message_end", { message: { role: "toolResult", toolName: "wait", content: 'duration="9.7s"' } });
  await f.emit("turn_end");
  await f.emit("agent_end");
  assert.equal(f.timers.size, 0);
  await f.emit("message_end", { message: { role: "assistant", content: "Measured 3.1 tok/s" } });
  await f.emit("turn_end");
  assert.equal(f.timers.size, 1);
});

test("a stale decision is discarded, actual spend retained, and a later lifecycle transition aborts the trailing review", async () => {
  const f = fixture();
  const settings = settingsFor();
  let state = mutate(undefined, { op: "init", goal: "Original" }, settings, "agent");
  const attempts = [];
  let charged;
  const reviews = reviewQueue({ current: () => state, enabled: () => true, charge(_, delta) { charged = delta; },
    settings: () => settings, publish(_, next) { state = next; } },
    async (_ctx, _state, _lines, _settings, signal) => {
      const pending = Promise.withResolvers();
      attempts.push({ ...pending, signal });
      return pending.promise;
    });
  const fire = () => {
    const [key, timer] = [...f.timers].find(([, value]) => value.delay < 1000);
    f.timers.delete(key);
    timer.fn();
  };
  const response = { output: { progress: "on_track", focus: "t0", apply: [{ op: "add", title: "Obsolete", parentId: "t0", kind: "task" }], propose: [], flag: { kind: "none", note: "" } }, summary: "old", spend: { reviews: 1, inputTokens: 11, outputTokens: 9 } };
  reviews.observe({ role: "assistant", content: [{ type: "text", text: "progress" }] });
  reviews.endTurn(f.ctx);
  fire();
  state = mutate(state, { op: "add", title: "Keep" }, settings, "agent");
  reviews.observe({ role: "user", content: "more" });
  reviews.endTurn(f.ctx);
  assert.equal(attempts.length, 1);
  attempts[0].resolve(response);
  await new Promise(setImmediate);
  assert.equal(state.spend.reviews, 1);
  assert.deepEqual(state.nodes.map(n => n.title), ["Original", "Keep"]);
  fire();
  reviews.cancel(f.ctx);
  assert.equal(attempts[1].signal.aborted, true);
  attempts[1].resolve(response);
  await new Promise(setImmediate);
  assert.equal(state.spend.reviews, 1);
  assert.deepEqual(charged, response.spend);
  assert.equal(f.timers.size, 0);
});
