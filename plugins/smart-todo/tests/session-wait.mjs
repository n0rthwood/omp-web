// Real-AgentSession harness for background dispatch (#209 live run, defect 1).
// A child process with a throwaway HOME (see live.test.mjs). The only stand-ins
// are the model endpoints: a loopback OpenAI-compatible server scripts the main
// agent and its subagents, and the judge is a scripted `complete`. The task
// tool, the async job manager, `wait`, `read agent://` and the async-result
// delivery are the SDK's own.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { assertIsolatedAgentDir } from "../../../lib/live-verification/harness-support.mjs";

const agentDir = join(process.env.HOME, ".omp", "agent");
assertIsolatedAgentDir(agentDir);
setAgentDir(agentDir);

const { SessionManager, Settings, createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const { createSmartTodo } = await import("../src/index.ts");
const { legacyJudge, questionOf } = await import("./legacy-judge.mjs");

const cwd = process.cwd();
const errors = [], sends = [];
const DEBUG = process.env.SMART_TODO_TEST_DEBUG === "1";

const REPORT = (name, discovery) => [
  "## Result", `${name}: the probe ran to the end.`,
  "## Evidence", "probe.log line 12, exit code 0",
  "## Method", "Ran the probe once on the fixture.",
  "## Caveats and unverified", "none",
  "## Discovered must-do work", `- ${discovery}`,
  "## Details", "nothing further",
].join("\n");

// ---------------------------------------------------------------------------
// Scripted provider
// ---------------------------------------------------------------------------

/** Per scenario: what the main agent does after each tool result. */
let mainScript = () => ({ text: "Nothing to do." });
/** Per scenario: what a subagent answers, by its assignment text. */
let childScript = () => ({ text: "no script" });
const requests = [];

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => (typeof part?.text === "string" ? part.text : "")).join("");
}

const server = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    const body = await req.json();
    const messages = body.messages ?? [];
    const flat = messages.map(m => ({ role: m.role, text: textOf(m.content), calls: (m.tool_calls ?? []).map(c => c.function?.name) }));
    const child = flat.some(m => m.role !== "system" && m.text.includes("CHILD-ASSIGNMENT"));
    const turn = { child, messages: flat, tools: (body.tools ?? []).map(t => t.function?.name) };
    requests.push(turn);
    const step = await (child ? childScript(turn) : mainScript(turn));
    const id = `cmpl-${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const chunk = (choices, extra = {}) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices, ...extra })}\n\n`;
    let sse = chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
    if (step.text) sse += chunk([{ index: 0, delta: { content: step.text }, finish_reason: null }]);
    (step.calls ?? []).forEach((call, index) => {
      sse += chunk([{ index: 0, delta: { tool_calls: [{ index, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] }, finish_reason: null }]);
    });
    sse += chunk([{ index: 0, delta: {}, finish_reason: step.calls?.length ? "tool_calls" : "stop" }], { usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } });
    sse += "data: [DONE]\n\n";
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  },
});

// ---------------------------------------------------------------------------
// Judge
// ---------------------------------------------------------------------------

const judged = [];
/** The session of the running scenario, for what the judge could see at each call. */
let current;
const usage = { input: 40, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 49, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
// An acceptance or stop judgement is a set of focused questions; the script says once per judgement what it comes to.
function script(kind, user) {
  judged.push({ kind, user, reports: current ? (latest(current)?.nodes.filter(n => n.report).length ?? 0) : 0, streaming: current?.isStreaming === true });
  if (kind === "ledger") return { reasoning: "The objective states the outcome.", add: [{ text: "The probe runs", quote: "probe" }], modify: [], waive: [], answers: [] };
  if (kind === "triage") {
    const ids = [...user.matchAll(/^(t\d+(?:\.\d+)*): /gm)].map(m => m[1]);
    return { reasoning: "The discovery blocks the goal.", candidates: ids.map(id => ({
      id, verdict: "required", reasoning: "The goal cannot be trusted without it.", kind: "task",
      title: `Calibration for ${id}`, purpose: "The probe result cannot be trusted uncalibrated", acceptance: "Calibration run recorded",
    })) };
  }
  // As before the decomposition: an answer no question can use, so the acceptance judgement fails and nothing is applied.
  if (kind === "acceptance") return JSON.stringify({ verdict: "not_achieved", reasoning: "The probe ran but the purpose needs the follow-up.", gaps: [], decisions: [] });
  if (kind === "stop") return { verdict: "done", reasoning: "Fixture end.", gaps: [], decisions: [] };
  return { reasoning: "nothing" };
}
const answer = legacyJudge(script);
async function complete(_model, context) {
  const system = context.systemPrompt.join("\n");
  const user = context.messages[0].content;
  const question = questionOf(user);
  const kind = system.includes("Maintain the requirements ledger") ? "ledger"
    : system.includes("for each candidate surfaced") ? "triage"
    : question ? question.type : "other";
  const output = await answer(kind, user, {});
  return { role: "assistant", content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }], api: "stub", provider: "stub", model: "judge", usage, stopReason: "stop", timestamp: Date.now() };
}
// Default settings resolve the tiers via the omp roles @task (deep) / @smol (fast), then @default.
const deps = { complete, resolveModel: spec => (["@task", "@smol", "@default", "@judge"].includes(spec) ? { provider: "stub", id: "judge" } : undefined), getAuth: async () => ({ ok: true, apiKey: "test-only" }) };

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

writeFileSync(join(agentDir, "omp-web-smart-todo.json"), JSON.stringify({ enabled: true, maxStopContinues: 2 }));

async function start() {
  const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
  const { session } = await createAgentSession({
    cwd, agentDir, settings, sessionManager: SessionManager.create(cwd), enableMCP: false, enableLsp: false,
    extensions: [createSmartTodo({ builtin: true, deps })],
  });
  await initializeExtensions(session, {
    mode: "rpc", trackExtensionSend: s => sends.push(s),
    reportRuntimeError: e => errors.push(e), reportSendError: (_, e) => errors.push(String(e)),
  });
  session.modelRegistry.registerProvider("scripted209", {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "test-only-key",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
  await session.setModelTemporary(session.modelRegistry.find("scripted209", "fixture"));
  // Onboarding only: draft -> ground -> plan -> review -> propose ->
  // owner confirm -> atomic init. No direct `init`, no execution turn.
  const tool = session.getToolByName("smart_todo");
  const run = async (args) => {
    const out = await tool.execute("onboarding", args);
    assert.equal(out.isError, undefined, JSON.stringify(out.content));
    return out;
  };
  // Slash goal records a real owner input, then the draft is finished
  // through the tool path and confirmed via the slash path.
  const action = session.extensionRunner.getCommand("smart-todo");
  await action.handler("goal Make the probe run --no-start", session.extensionRunner.createContext());
  await run({ op: "goal_ground", facts: [{ claim: "Make the probe run", source: "document", locator: "fixture" }] });
  await run({
    op: "goal_plan",
    vision: { original: "Make the probe run", successCriteria: ["Make the probe run"], constraints: [] },
    phases: [
      { title: "Run probe A", purpose: "Know whether probe A works", acceptance: "Make the probe run" },
      { title: "Run probe B", purpose: "Know whether probe B works", acceptance: "Make the probe run" },
    ],
    requirements: [{ text: "Make the probe run", quote: "Make the probe run" }],
  });
  await run({ op: "goal_review", verdict: "accept", reasoning: "fixture plan is sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
  await run({ op: "goal_propose" });
  // Real SDK ordering: sendMessage is asynchronous — the proposal is
  // journalled as a custom_message and only a later reconcile
  // acknowledges it from the host journal. Re-invoking goal_propose
  // takes the reconcile path (never re-send) until draft_proposed.
  for (let i = 0; i < 100; i++) {
    const draft = session.sessionManager.getBranch().filter(e => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
    if (draft?.status === "draft_proposed") break;
    await Bun.sleep(20);
    await run({ op: "goal_propose" });
  }
  await action.handler("confirm 确认，按这个计划开始", session.extensionRunner.createContext());
  current = session;
  judged.length = 0;
  requests.length = 0;
  return session;
}

const latest = session => session.sessionManager.getBranch().filter(e => e.customType === "smart-todo-state").at(-1)?.data;
const toolResults = session => session.sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "toolResult").map(e => e.message);
async function until(check, label, rounds = 600) {
  for (let i = 0; i < rounds; i++) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const lastTool = turn => turn.messages.filter(m => m.role === "tool").at(-1)?.text ?? "";
const spawn = (name, node) => ({ name, agent: "task", task: `CHILD-ASSIGNMENT node:${node} run the probe ${name}`, solutionSpace: "run it once" });
const assignment = turn => turn.messages.map(m => m.text).find(t => t.includes("CHILD-ASSIGNMENT")) ?? "";

const result = {};
const debug = (session, label) => {
  if (!DEBUG) return;
  console.error(`--- ${label}`);
  for (const r of toolResults(session)) console.error("TOOL", r.toolName, JSON.stringify(r.details)?.slice(0, 500), "\n  TEXT", textOf(r.content).slice(0, 700));
  console.error("STATE", JSON.stringify(latest(session).nodes.map(n => [n.id, n.status, n.title, n.report?.result, n.report?.agentId, n.report?.failed])));
  console.error("JUDGED", judged.map(j => `${j.kind}:${j.reports}`));
  console.error("CUSTOM", session.sessionManager.getBranch().filter(e => e.type === "custom_message").map(e => e.customType));
};
const dispatchEntry = session => session.sessionManager.getBranch().filter(e => e.customType === "smart-todo-dispatch").at(-1)?.data;
const customMessages = (session, type) => session.sessionManager.getBranch().filter(e => e.type === "custom_message" && e.customType === type);
const mainSaw = needle => requests.filter(r => !r.child).some(r => r.messages.some(m => m.text.includes(needle)));
const called = turn => turn.messages.filter(m => m.role === "assistant").flatMap(m => m.calls);
const childName = turn => /run the probe (\w+)/.exec(assignment(turn))?.[1] ?? "x";
async function settle(session) {
  await session.waitForIdle();
  await Promise.all(sends);
  await until(() => !session.isStreaming && session.wakeSources === undefined, "the session settling");
}

// --- Scenario 1: two background children, consumed through `wait` -----------
{
  const session = await start();
  const release = Promise.withResolvers();
  childScript = async turn => {
    await release.promise;
    return { text: REPORT(childName(turn), `Calibrate the ${childName(turn)} sensor before shipping`) };
  };
  let waits = 0;
  mainScript = turn => {
    if (!called(turn).includes("task")) return { calls: [{ name: "task", args: { context: "Shared background: the probe fixture.", tasks: [spawn("ProbeA", "t1"), spawn("ProbeB", "t2")] } }] };
    const delivered = turn.messages.filter(m => m.role === "tool" && m.text.includes("<task-result")).length;
    if (delivered < 2 && waits < 8) {
      if (++waits === 1) setTimeout(() => release.resolve(), 150);
      return { calls: [{ name: "wait", args: {} }] };
    }
    return { text: "Both probes reported." };
  };
  await session.prompt("Run both probes in the background and collect them.");
  await until(() => judged.filter(j => j.kind === "triage").length === 2 && judged.filter(j => j.kind === "acceptance").length === 2, "triage and acceptance for both reports");
  await settle(session);
  debug(session, "wait");
  const state = latest(session);
  const waits1 = toolResults(session).filter(r => r.toolName === "wait");
  result.wait = {
    asyncSpawn: toolResults(session).filter(r => r.toolName === "task").map(r => typeof r.details?.async === "object"),
    deliveredByWait: waits1.filter(r => textOf(r.content).includes("<task-result")).length,
    asyncResultMessages: customMessages(session, "async-result").length,
    reports: state.nodes.filter(n => n.report).map(n => [n.id, n.report.agentId, n.report.result, n.report.incomplete === true]).sort(),
    // Each discovery became a candidate under its source node's report, and the triage judge turned it into proposed work.
    harvested: state.nodes.filter(n => n.origin === "report").map(n => [n.sourceNodeId, n.status]).sort(),
    judged: judged.map(j => j.kind).filter(k => k !== "stop").sort(),
    triageSawReport: judged.filter(j => j.kind === "triage").every(j => j.user.includes("probe.log line 12")),
    noteToModel: mainSaw("[Smart TODO] Report from ProbeA stored on t1.") && mainSaw("[Smart TODO] Report from ProbeB stored on t2."),
    dispatch: dispatchEntry(session),
  };
  await session.dispose();
}

// --- Scenario 2: the turn ends while the child runs; the SDK delivers it ----
{
  const session = await start();
  const release = Promise.withResolvers();
  childScript = async turn => {
    await release.promise;
    return { text: REPORT(childName(turn), "Rerun the probe on the second board") };
  };
  let ends = 0, pauses = 0;
  session.subscribe(event => {
    if (event.type === "agent_end") ends++;
    if (event.type === "agent_pause") pauses++;
  });
  mainScript = turn => {
    if (!called(turn).includes("task")) return { calls: [{ name: "task", args: { context: "Shared background: the probe fixture.", tasks: [spawn("ProbeC", "t1")] } }] };
    return { text: turn.messages.some(m => m.text.includes("<task-result")) ? "The probe reported." : "The probe is running; I will pick its result up when it arrives." };
  };
  await session.prompt("Run the probe in the background.");
  // The model has ended its turn; the child still runs.
  await until(() => requests.filter(r => !r.child).length >= 2, "the main agent ending its turn");
  await Bun.sleep(400);
  const whileRunning = { stopCalls: judged.filter(j => j.kind === "stop").length, wake: session.wakeSources?.jobs?.length ?? 0, pauses, ends, continuations: session.sessionManager.getBranch().filter(e => e.customType === "session-stop-continuation").length };
  release.resolve();
  await until(() => judged.some(j => j.kind === "triage"), "the triage judge call");
  await until(() => judged.some(j => j.kind === "stop"), "the stop judge once the child was delivered");
  await settle(session);
  debug(session, "async-result");
  const state = latest(session);
  result.delivered = {
    whileRunning,
    asyncResultMessages: customMessages(session, "async-result").length,
    waitCalls: toolResults(session).filter(r => r.toolName === "wait").length,
    reports: state.nodes.filter(n => n.report).map(n => [n.id, n.report.agentId, n.report.result]),
    harvested: state.nodes.filter(n => n.origin === "report").map(n => [n.sourceNodeId, n.status]),
    stopSawReports: judged.filter(j => j.kind === "stop").map(j => j.reports),
    dispatch: dispatchEntry(session),
  };
  await session.dispose();
}

// --- Scenario 3: `read agent://` first, then the same result again; a cancelled child ---
{
  const session = await start();
  const hold = Promise.withResolvers();
  childScript = async turn => {
    if (childName(turn) === "ProbeE") await hold.promise;
    return { text: REPORT(childName(turn), "Document the probe wiring") };
  };
  let reads = 0;
  mainScript = async turn => {
    const tools = called(turn);
    if (!tools.includes("task")) return { calls: [{ name: "task", args: { context: "Shared background: the probe fixture.", tasks: [spawn("ProbeD", "t1"), spawn("ProbeE", "t2")] } }] };
    const last = lastTool(turn);
    if (!tools.includes("write")) {
      // Read ProbeD's published output until it is there, then cancel ProbeE.
      if (reads > 0 && last.includes("## Result") && !last.includes("<task-result")) return { calls: [{ name: "write", args: { path: "proc://ProbeE/kill", content: "" } }] };
      if (++reads > 40) return { text: "Giving up." };
      await Bun.sleep(50);
      return { calls: [{ name: "read", args: { path: "agent://ProbeD" } }] };
    }
    if (!tools.includes("wait")) return { calls: [{ name: "wait", args: {} }] };
    return { text: "ProbeD reported; ProbeE was cancelled." };
  };
  await session.prompt("Run both probes; cancel the second one.");
  await until(() => judged.some(j => j.kind === "triage"), "the triage judge call");
  await until(() => latest(session)?.nodes.find(n => n.id === "t2")?.report !== undefined, "the cancelled child on its node");
  hold.resolve();
  await settle(session);
  debug(session, "read + cancel");
  const state = latest(session);
  const kill = toolResults(session).find(r => r.toolName === "write");
  result.read = {
    readDelivered: toolResults(session).filter(r => r.toolName === "read" && textOf(r.content).includes("## Result")).length,
    // The same result reached the parent again afterwards (wait and/or the async delivery).
    laterCopies: toolResults(session).filter(r => r.toolName === "wait" && textOf(r.content).includes('<task-result id="ProbeD"')).length + customMessages(session, "async-result").filter(e => JSON.stringify(e.content).includes("ProbeD")).length,
    storedOnce: judged.filter(j => j.kind === "triage").length,
    acceptanceCalls: judged.filter(j => j.kind === "acceptance").length,
    t1: [state.nodes.find(n => n.id === "t1").report.agentId, state.nodes.find(n => n.id === "t1").report.incomplete === true],
    t2: { failed: state.nodes.find(n => n.id === "t2").report.failed === true, status: state.nodes.find(n => n.id === "t2").status, result: state.nodes.find(n => n.id === "t2").report.result },
    killStatus: kill?.details?.proc?.cancelled?.[0]?.status,
    harvested: state.nodes.filter(n => n.origin === "report").map(n => n.sourceNodeId),
    failNote: mainSaw("[Smart TODO] The subagent from ProbeE bound to t2 was CANCELLED"),
    dispatch: dispatchEntry(session),
  };
  await session.dispose();
}

assert.deepEqual(errors, []);
writeFileSync(process.argv[2], JSON.stringify(result, null, 1));
server.stop(true);
process.exit(0);
