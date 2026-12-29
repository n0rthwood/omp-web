// Real-AgentSession harness for Smart TODO v2 (#209). Runs in a child process
// whose HOME is a throwaway directory (see lifecycle.test.mjs); it refuses to
// run against an agent dir that is not marked as harness-owned, and pins the
// SDK's agent dir before the SDK is imported.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { assertIsolatedAgentDir } from "../../../lib/live-verification/harness-support.mjs";

const agentDir = join(process.env.HOME, ".omp", "agent");
assertIsolatedAgentDir(agentDir);
setAgentDir(agentDir);

const { createAssistantMessageEventStream } = await import("@oh-my-pi/pi-ai");
const { SessionManager, Settings, createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const { getAgentDir } = await import("@oh-my-pi/pi-utils");
const { createSmartTodo } = await import("../src/index.ts");
assert.equal(getAgentDir(), agentDir);

const cwd = process.cwd();
const errors = [], sends = [];
const GOAL = "Make the detector run on the Jetson";
const PROMPT = "Please get it going on the board, and keep x86 working while you do.";

// The judge: a scripted stand-in for the model call, nothing else is stubbed.
const judged = [];
const usage = { input: 40, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 49, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
async function complete(_model, context) {
  const system = context.systemPrompt.join("\n");
  const user = context.messages[0].content;
  const kind = system.includes("Maintain the requirements ledger") ? "ledger" : system.includes("about to stop") ? "stop" : "other";
  judged.push({ kind, user });
  let output = { reasoning: "nothing" };
  if (kind === "ledger") {
    const add = [];
    if (user.includes("Goal objective (the owner's words)")) add.push({ text: "The detector runs on the Jetson", quote: "run on the Jetson" });
    if (user.includes("keep x86 working")) add.push({ text: "x86 must keep working", quote: "keep x86 working" });
    output = { reasoning: "What the owner asked for.", add, modify: [], waive: [], answers: [] };
  }
  if (kind === "stop") {
    const first = judged.filter(j => j.kind === "stop").length === 1;
    output = first
      ? { verdict: "continue", reasoning: "Nothing was run on the board yet.", gaps: [], decisions: [], next: "Run the detector on the board." }
      : { verdict: "done", reasoning: "Nothing further can be established in this fixture.", gaps: [], decisions: [] };
  }
  return { role: "assistant", content: [{ type: "text", text: JSON.stringify(output) }], api: "stub", provider: "stub", model: "judge", usage, stopReason: "stop", timestamp: Date.now() };
}
const deps = { complete, resolveModel: spec => (spec === "@judge" ? { provider: "stub", id: "judge" } : undefined), getAuth: async () => ({ ok: true, apiKey: "test-only" }) };

async function start(options = {}, sessionManager = SessionManager.inMemory(cwd), extension = true) {
  const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
  const { session } = await createAgentSession({
    cwd, agentDir, settings, sessionManager, enableMCP: false, enableLsp: false,
    ...(extension ? { extensions: [createSmartTodo({ builtin: true, deps })] } : {}),
    ...options,
  });
  await initializeExtensions(session, {
    mode: "rpc", trackExtensionSend: s => sends.push(s),
    reportRuntimeError: e => errors.push(e), reportSendError: (_, e) => errors.push(String(e)),
  });
  assert.deepEqual(errors, []);
  return session;
}

const calls = [];
function offline(session) {
  session.modelRegistry.registerProvider("offline209", {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-only-key",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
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
  return session.setModelTemporary(session.modelRegistry.find("offline209", "fixture"));
}
const smartEntries = session => session.sessionManager.getBranch().filter(e => typeof e.customType === "string" && e.customType.startsWith("smart-todo"));
const latest = session => session.sessionManager.getBranch().filter(e => e.customType === "smart-todo-state").at(-1)?.data;
async function until(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// 1. Disabled (the built-in default): same tool roster as a session without
//    the extension, no entry, no judge call, a prompt settles after one turn.
const bare = await start({}, SessionManager.inMemory(cwd), false);
const bareTools = bare.getActiveToolNames();
await bare.dispose();
const off = await start();
assert.deepEqual(off.getActiveToolNames(), bareTools);
assert.equal(off.getActiveToolNames().includes("smart_todo"), false);
await offline(off);
await off.prompt("Hello there.");
await off.waitForIdle();
assert.equal(calls.length, 1);
assert.deepEqual(smartEntries(off), []);
assert.equal(judged.length, 0);
await off.dispose();
calls.length = 0;

// 2. Enabled through the user file under the agent dir.
writeFileSync(join(agentDir, "omp-web-smart-todo.json"), JSON.stringify({ enabled: true }));
const manager = SessionManager.create(cwd);
const session = await start({}, manager);
assert.equal(session.getActiveToolNames().includes("smart_todo"), true);
assert.ok(session.getEnabledToolNames().includes("todo"));
const runner = session.extensionRunner;
const action = runner.getCommand("smart-todo");
assert.ok(action);
await action.handler(`goal ${GOAL}`, runner.createContext());
// No owner message and no run yet: the ledger seed is held, so the goal
// objective and the first prompt are read in ONE ledger call (live#3).
await Bun.sleep(150);
assert.equal(judged.length, 0, "the goal-only seed is held");
assert.equal(latest(session).requirements.length, 0);

// 3. A prompt whose reply has no tool call reaches session_stop; the handler
//    continues once with context rendered from state, the judge then says
//    done and the session settles.
await offline(session);
let ends = 0;
session.subscribe(event => { if (event.type === "agent_end") ends++; });
await session.prompt(PROMPT);
await session.waitForIdle();
await Promise.all(sends);
await until(() => latest(session)?.requirements.length === 2, "the ledger seeded from the goal objective and the human prompt");
assert.equal(judged.filter(j => j.kind === "ledger").length, 1, "one ledger call for the goal objective and the first owner message");
assert.equal(calls.length, 2, `provider calls: ${calls.length}`);
assert.equal(calls[0].some(m => m.includes("Do not stop yet")), false);
const continued = calls[1].find(m => m.includes("Do not stop yet"));
assert.ok(continued, "the continuation context reached the model");
assert.match(continued, /Nothing was run on the board yet\./);
assert.match(continued, /Run the detector on the board\./);
assert.match(continued, /R1 \\+"The detector runs on the Jetson/);
assert.match(continued, /Delegate detail work with `task`/);
const state = latest(session);
assert.deepEqual(state.verdicts.filter(v => v.kind === "stop").map(v => v.conclusion.split(":")[0].split(" ")[0]), ["continue", "done"]);
assert.deepEqual(state.requirements.map(r => [r.id, r.quote, r.source.kind]), [["R1", "run on the Jetson", "goal"], ["R2", "keep x86 working", "owner_message"]]);
assert.equal(judged.filter(j => j.kind === "stop").length, 2);
assert.ok(judged.find(j => j.kind === "stop").user.includes(PROMPT), "the stop judge reads the owner's messages verbatim");
assert.ok(judged.find(j => j.kind === "stop").user.includes("Inspection noted."), "and the agent's last message");
assert.equal(session.sessionManager.getBranch().some(e => e.customType === "session-stop-continuation"), true);
assert.equal(session.isStreaming, false);
const spend = state.spend;
assert.equal(spend.calls, 3);

// 4. The trace: one JSON line per judge call, for this session.
const traceFile = join(process.env.SMART_TODO_TRACE_DIR, `${session.sessionId}.jsonl`);
assert.ok(existsSync(traceFile), traceFile);
const trace = readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
assert.deepEqual(trace.map(t => t.kind).sort(), ["ledger", "stop", "stop"]);
assert.ok(trace.every(t => t.model === "stub/judge" && typeof t.user === "string" && t.attempts.length === 1));

// 5. Reload: a new process-level session over the same journal rebuilds the
//    map, the ledger, the verdicts and the spend from the branch.
const file = session.sessionFile;
assert.ok(file && existsSync(file), "the session is journalled");
const { modelRegistry, authStorage } = session;
await session.dispose();
// The fixture provider lives in the first session's registry: share it so the journalled model restores.
const reopened = await start({ modelRegistry, ...(authStorage ? { authStorage } : {}) }, await SessionManager.open(file));
assert.equal(reopened.getActiveToolNames().includes("smart_todo"), true);
const view = await reopened.getToolByName("smart_todo").execute("view", { op: "view" });
assert.equal(view.isError, undefined, JSON.stringify(view.content));
assert.equal(view.details.goal.text, GOAL);
assert.deepEqual(view.details.requirements.map(r => r.id), ["R1", "R2"]);
// `details` is the compact UI snapshot (review#7): the newest verdict only. The full state is the journal entry.
assert.deepEqual(view.details.verdicts.map(v => v.id), [state.verdicts.at(-1).id]);
assert.deepEqual(reopened.sessionManager.getBranch().filter(e => e.customType === "smart-todo-state").at(-1).data.verdicts.map(v => v.id), state.verdicts.map(v => v.id));
assert.deepEqual(view.details.spend, spend);
const added = await reopened.getToolByName("smart_todo").execute("add", { op: "add", title: "Run the detector on the board", serves: ["R1"] });
assert.equal(added.isError, undefined, JSON.stringify(added.content));
assert.equal(added.details.nodes.at(-1).id, "t1");
await reopened.dispose();

// 6. No tools preset: the SDK loads no inline extension. Subagent: no tool, no entry.
const noTools = await start({ toolNames: [], restrictToolNames: true });
assert.equal(noTools.getEnabledToolNames().includes("smart_todo"), false);
assert.equal(noTools.extensionRunner?.getCommand("smart-todo"), undefined);
await noTools.dispose();
const child = await start({ taskDepth: 1, agentName: "inspect" });
assert.equal(child.getEnabledToolNames().includes("smart_todo"), false);
assert.equal(child.getActiveToolNames().includes("smart_todo"), false);
assert.deepEqual(smartEntries(child), []);
await child.dispose();
assert.deepEqual(errors, []);
writeFileSync(process.argv[2], JSON.stringify({ providerCalls: calls.length, ends, judged: judged.map(j => j.kind), traceLines: trace.length }));
