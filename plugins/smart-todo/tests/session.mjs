import assert from "node:assert/strict";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { SessionManager, Settings, createAgentSession } from "@oh-my-pi/pi-coding-agent";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { assertIsolatedAgentDir } from "../../../lib/live-verification/harness-support.mjs";
import { overrideOmpSetting } from "../../../lib/omp-setting-access.ts";

const agentDir = getAgentDir();
assertIsolatedAgentDir(agentDir);
const cwd = process.cwd();
const manager = new PluginManager(cwd);
const packageName = "omp-smart-todo";
const errors = [], sends = [];
async function start(options = {}) {
  const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
  const { session } = await createAgentSession({
    cwd, agentDir, settings, sessionManager: SessionManager.inMemory(cwd),
    enableMCP: false, enableLsp: false, ...options,
  });
  await initializeExtensions(session, {
    mode: "rpc", trackExtensionSend: s => sends.push(s),
    reportRuntimeError: e => errors.push(e), reportSendError: (_, e) => errors.push(String(e)),
  });
  assert.deepEqual(errors, []);
  return session;
}

if (process.argv[3] === "disabled") {
  const disabled = await start();
  assert.equal(disabled.getAllToolNames().includes("smart_todo"), false);
  assert.equal(disabled.extensionRunner?.getCommand("smart-todo"), undefined);
  await disabled.dispose();
  process.exit(0);
}
await manager.link(join(import.meta.dir, ".."));
await manager.setPluginSetting(packageName, "reviewTokenBudget", 0);
const session = await start();
assert.equal(session.getActiveToolNames().includes("smart_todo"), true);
assert.equal(session.getMountedToolCommandNames().includes("smart_todo"), false);
assert.ok(session.getEnabledToolNames().includes("todo"));
const runner = session.extensionRunner;
const action = runner.getCommand("smart-todo");
assert.ok(action);
let starts = 0;
const controller = new RpcGoalController(session);
const done = Promise.withResolvers();
session.subscribe(event => {
  if (event.type === "agent_start") starts++;
  if (event.type === "agent_end" && starts === 2) done.resolve();
  controller.observe(event);
});
const goal = await controller.handle({ op: "create", objective: "Move to Jetson", token_budget: 8000 });
assert.equal(goal.goal.status, "active");
await new Promise(setImmediate);
const tool = session.getToolByName("smart_todo");
const init = await tool.execute("init", { op: "init", items: [{ title: "Camera migration" }] });
assert.equal(init.isError, undefined, JSON.stringify(init.content));
assert.equal(init.details.goal.nativeGoalId, goal.goal.id);
const finish = { type: "tool_call", toolName: "goal", input: { op: "complete" }, toolCallId: "complete" };
assert.match((await runner.emitToolCall(finish)).reason, /t1/);
const result = await tool.execute("done", { op: "done", id: "t1", evidence: "Passed on ARM" });
assert.match(result.content[0].text, /Camera migration/);
assert.equal((await runner.emitToolCall(finish))?.block, undefined);
await action.handler("show", runner.createContext());
await Promise.all(sends);
const card = session.sessionManager.getBranch().find(e => e.customType === "smart-todo:reminder");
assert.equal(card.excludeFromContext, true);
assert.equal(card.details.nodes[1].status, "completed");
assert.equal(starts, 0);

session.modelRegistry.registerProvider("offline205", {
  api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-only-key",
  models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
});
await session.setModelTemporary(session.modelRegistry.find("offline205", "fixture"));
const calls = [];
session.agent.streamFn = (model, context) => {
  calls.push(context.messages.map(m => JSON.stringify(m.content)));
  const stream = createAssistantMessageEventStream();
  const message = {
    role: "assistant", content: [{ type: "text", text: "Inspection noted." }], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 8, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  };
  queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
  return stream;
};
// Only this throwaway host opts in. The RPC controller, not a plugin, must
// schedule the second turn. An idle card racing admission must never add one.
overrideOmpSetting(session.settings, "goal.continuationModes", ["rpc"]);
const racing = action.handler("show", runner.createContext());
await session.prompt("Review the work so far.");
await racing;
await Promise.race([done.promise, Bun.sleep(4000).then(() => { throw Error(`Missing continuation after ${starts} starts and ${calls.length} provider calls`); })]);
await session.waitForIdle();
await Promise.all(sends);
await new Promise(setImmediate);
assert.equal(calls.length, 2);
assert.equal(calls[0].filter(m => m.includes("Treat quoted map fields")).length, 1);
assert.ok(calls[1].filter(m => m.includes("Treat quoted map fields")).length > 1);
assert.equal(calls.flat().some(m => m.includes(`rev ${card.details.revision} ·`)), false);
const continuation = session.sessionManager.getBranch().some(e => e.customType === "goal-continuation");
assert.equal(continuation, true);
await controller.handle({ op: "drop" });
await session.resetSessionContext();
const afterClear = await tool.execute("after-clear", { op: "init", goal: "Independent map" });
assert.equal(afterClear.details.goal.source, "plugin");
assert.deepEqual(afterClear.details.nodes.map(n => n.title), ["Independent map"]);
await session.dispose();
const noTools = await start({ toolNames: [], restrictToolNames: true });
assert.equal(noTools.getEnabledToolNames().includes("smart_todo"), false);
assert.equal(noTools.extensionRunner?.getCommand("smart-todo"), undefined);
await noTools.dispose();
const child = await start({ taskDepth: 1, agentName: "inspect" });
assert.equal(child.getEnabledToolNames().includes("smart_todo"), false);
assert.equal(child.getMountedToolCommandNames().includes("smart_todo"), false);
assert.ok(!child.sessionManager.getBranch().some(e => e.customType === "smart-todo-state"));
await child.dispose();
await manager.setEnabled(packageName, false);
// Discovery is process-cached. A new web session host is a new Bun process.
const probe = Bun.spawn([process.execPath, import.meta.path, process.argv[2], "disabled"], { stderr: "inherit" });
assert.equal(await probe.exited, 0);
assert.deepEqual(errors, []);
await Bun.write(process.argv[2], JSON.stringify({ starts, continuation }));
