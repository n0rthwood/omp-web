// Real-AgentSession harness for Smart TODO v2 (#209). Runs in a child process
// whose HOME is a throwaway directory (see lifecycle.test.mjs); it refuses to
// run against an agent dir that is not marked as harness-owned, and pins the
// SDK's agent dir before the SDK is imported.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
const { legacyJudge, questionOf } = await import("./legacy-judge.mjs");
assert.equal(getAgentDir(), agentDir);

const cwd = process.cwd();
const errors = [], sends = [];
const GOAL = "Make the detector run on the Jetson";
const PROMPT = "Please get it going on the board, and keep x86 working while you do.";

// The judge: a scripted stand-in for the model call, nothing else is stubbed.
const judged = [];
const usage = { input: 40, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 49, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
// A stop judgement is a set of focused questions; the script says once per judgement what it comes to.
function script(kind, user) {
  judged.push({ kind, user });
  if (kind === "ledger") {
    const add = [];
    if (user.includes("Goal objective (the owner's words)")) add.push({ text: "The detector runs on the Jetson", quote: "run on the Jetson" });
    if (user.includes("keep x86 working")) add.push({ text: "x86 must keep working", quote: "keep x86 working" });
    return { reasoning: "What the owner asked for.", add, modify: [], waive: [], answers: [] };
  }
  if (kind === "stop") {
    const first = judged.filter(j => j.kind === "stop").length === 1;
    return first
      ? { verdict: "continue", reasoning: "Nothing was run on the board yet.", gaps: [], decisions: [], next: "Run the detector on the board." }
      : { verdict: "done", reasoning: "Nothing further can be established in this fixture.", gaps: [], decisions: [] };
  }
  return { reasoning: "nothing" };
}
const answer = legacyJudge(script);
const questions = [];
async function complete(_model, context) {
  const system = context.systemPrompt.join("\n");
  const user = context.messages[0].content;
  const question = questionOf(user);
  if (question) questions.push(question);
  const kind = system.includes("Maintain the requirements ledger") ? "ledger" : system.includes("review the initial plan") ? "plan" : question ? question.type : "other";
  const output = await answer(kind, user, {});
  return { role: "assistant", content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }], api: "stub", provider: "stub", model: "judge", usage, stopReason: "stop", timestamp: Date.now() };
}
// Default settings resolve the tiers via the omp roles @task (deep) / @smol (fast), then @default.
const deps = { complete, resolveModel: spec => (["@task", "@smol", "@default", "@judge"].includes(spec) ? { provider: "stub", id: "judge" } : undefined), getAuth: async () => ({ ok: true, apiKey: "test-only" }) };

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
// Dormant built-in: main tool inactive, but the restricted onboarding
// surface is the one real difference from a bare session (BLOCKER 14).
assert.deepEqual(off.getActiveToolNames().filter((n) => n !== "smart_todo_onboarding"), bareTools);
assert.equal(off.getActiveToolNames().includes("smart_todo"), false);
assert.equal(off.getActiveToolNames().includes("smart_todo_onboarding"), true);
assert.deepEqual(off.getToolByName("smart_todo_onboarding").parameters.properties.op.enum.includes("done"), false, "dormant surface is restricted to onboarding ops");
await offline(off);
await off.prompt("Hello there.");
await off.waitForIdle();
assert.equal(calls.length, 1);
// Dormant (disabled) built-in still journals owner inputs only (BLOCKER 14).
assert.deepEqual(smartEntries(off).filter(e => e.customType !== "smart-todo-owner-input"), []);
assert.equal(judged.length, 0);
// The dormant owner prompt is citable through the onboarding tool.
const dormantInputs = await off.getToolByName("smart_todo_onboarding").execute("probe", { op: "owner_inputs" });
assert.match(JSON.stringify(dormantInputs.content), /Hello there\./);
await off.dispose();
calls.length = 0;

// 2. Enabled through the user file under the agent dir.
// Two continuations at most: the judge's gap, then "the map still has open work" (see step 3).
writeFileSync(join(agentDir, "omp-web-smart-todo.json"), JSON.stringify({ enabled: true, maxStopContinues: 2 }));
const manager = SessionManager.create(cwd);
const session = await start({}, manager);
assert.equal(session.getActiveToolNames().includes("smart_todo"), true);
assert.ok(session.getEnabledToolNames().includes("todo"));
const runner = session.extensionRunner;
const action = runner.getCommand("smart-todo");
assert.ok(action);
await action.handler(`goal ${GOAL} --no-start`, runner.createContext());
// Plain goal is onboarding only: a draft, no state, no ledger seed.
assert.equal(latest(session), undefined, "plain goal must not init");
assert.equal(judged.filter(j => j.kind === "ledger").length, 0);
// Finish the draft through the real tool path (the slash already did
// goal_start). The plan requirement is the goal's R1; the first prompt
// then reads in one ledger call adding R2 (live#3).
const onboarding = session.getToolByName("smart_todo");
const runOnboarding = async (args) => {
  const out = await onboarding.execute("onboarding", args);
  assert.equal(out.isError, undefined, JSON.stringify(out.content));
  return out;
};
await runOnboarding({ op: "goal_ground", facts: [{ claim: GOAL, source: "document", locator: "fixture" }] });
await runOnboarding({
  op: "goal_plan",
  vision: { original: GOAL, successCriteria: ["The detector runs on the Jetson"], constraints: [] },
  phases: [{ title: "Inspect the board", purpose: "Know whether the board can run the detector", acceptance: "The detector runs on the Jetson" }],
  requirements: [{ text: "The detector runs on the Jetson", quote: "run on the Jetson" }],
});
await runOnboarding({ op: "goal_review", verdict: "accept", reasoning: "fixture plan is sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
await runOnboarding({ op: "goal_propose" });
await action.handler("confirm 确认，按这个计划开始", runner.createContext());
assert.equal(judged.filter(j => j.kind === "ledger").length, 0, "no goal-time ledger seed under onboarding");
assert.equal(latest(session).requirements.length, 1);

// 3. A prompt whose reply has no tool call reaches session_stop; the handler
//    continues once with context rendered from state, the judge then says
//    done and the session settles.
await offline(session);
let ends = 0;
session.subscribe(event => { if (event.type === "agent_end") ends++; });
await session.prompt(PROMPT);
await session.waitForIdle();
await Promise.all(sends);
await until(() => latest(session)?.requirements.length === 2, "the plan requirement plus the ledger addition from the human prompt");
assert.equal(judged.filter(j => j.kind === "ledger").length, 1, "one ledger call for the first owner message (R1 came from the plan)");
// A `continue` always names its work: the gap is a proposed node. The second judgement finds nothing
// more, but the node is still undecided, so the hook asks once more to decide it; then the cap settles.
assert.equal(calls.length, 3, `provider calls: ${calls.length}`);
assert.ok(calls[2].some(m => m.includes("the map still has open work")));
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
// One ledger call, and two stop judgements of nine questions each (two requirement checks, seven audits).
assert.equal(questions.length, 18);
assert.equal(spend.calls, 19);
assert.equal(spend.timing.judgement.n, 2);

// 4. The trace: one JSON line per judge call, for this session.
const traceFile = join(process.env.SMART_TODO_TRACE_DIR, `${session.sessionId}.jsonl`);
assert.ok(existsSync(traceFile), traceFile);
const trace = readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
// The single calls and the events (a judgement finished, a verdict applied) are lines;
// each focused question is its own file under the judgement's id.
assert.deepEqual(trace.filter(t => !t.event).map(t => t.kind), ["plan", "ledger"], "draft plan review (judge) runs before the first ledger call");
assert.ok(trace.filter(t => !t.event).every(t => t.model === "stub/judge" && typeof t.user === "string" && t.attempts.length === 1 && t.tier === "fast"), "the prompt ledger call runs on the fast tier");
assert.equal(trace.filter(t => t.event === "judgement").length, 2);
const judgementDirs = readdirSync(join(process.env.SMART_TODO_TRACE_DIR, session.sessionId));
assert.equal(judgementDirs.length, 2);
for (const dir of judgementDirs) {
  const files = readdirSync(join(process.env.SMART_TODO_TRACE_DIR, session.sessionId, dir)).sort();
  assert.deepEqual(files, ["M1.json", "M2.json", "M3.json", "M4.json", "M5.json", "M6.json", "M7.json", "R1.json", "R2.json"]);
  const one = JSON.parse(readFileSync(join(process.env.SMART_TODO_TRACE_DIR, session.sessionId, dir, "M1.json"), "utf8"));
  assert.equal(one.judgement, dir);
  assert.equal(one.question, "M1");
  assert.equal(one.of, "stop");
  assert.equal(one.blocking, true);
  assert.equal(typeof one.ms, "number");
  assert.equal(typeof one.queuedMs, "number");
}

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
// t1 is the onboarding phase; t2 is the gap the first stop judgement proposed.
assert.equal(added.details.nodes.at(-1).id, "t3");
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
