// Shared in-process fixture for the Smart TODO v2 wiring tests (#209).
//
// The extension itself imports only types from the coding-agent SDK, but its
// settings module resolves the agent dir. Point it at a throwaway directory
// BEFORE anything is imported, so no test can read or write the real
// ~/.omp/agent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";

export const agentDir = mkdtempSync(join(tmpdir(), "smart-todo-agent-"));
setAgentDir(agentDir);

const { createSmartTodo } = await import("../src/index.ts");
const { legacyJudge, questionOf } = await import("./legacy-judge.mjs");
const { settingsFor } = await import("../src/settings.ts");
export { createSmartTodo, settingsFor };

let serial = 0;

export function kindOf(context) {
  const system = context.systemPrompt.join("\n");
  if (system.includes("Maintain the requirements ledger")) return "ledger";
  if (system.includes("for each candidate surfaced")) return "triage";
  if (system.includes("is the PURPOSE of this node achieved")) return "acceptance";
  if (system.includes("about to stop")) return "stop";
  if (system.includes("review the initial plan")) return "plan";
  if (system.includes("classify the owner's latest reply on ONE owner thread")) return "thread";
  if (system.includes("answer ONE side-track (BTW) question")) return "btw";
  const question = questionOf(context.messages[0].content);
  if (question) return question.type;
  return "unknown";
}

export function reply(output, extra = {}) {
  return {
    role: "assistant", api: "stub", provider: "stub", model: "judge", stopReason: "stop", timestamp: 0,
    content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }],
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    ...extra,
  };
}

export const tick = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await new Promise(setImmediate);
};

/**
 * `judge(kind, userText, call)` returns the JSON object the stub model answers
 * with (or a Promise of it, to hold a call open). Undefined answers "{}",
 * which the parser rejects: a judge error.
 *
 * `kind` is ledger | triage | acceptance | stop. A stop or acceptance
 * judgement is decomposed into focused questions; the scripted judge is asked
 * ONCE per judgement for the old one-object verdict and `legacy-judge.mjs`
 * answers each question accordingly. `calls` holds one entry per ledger /
 * triage call and one per judgement; `questions` holds every focused call.
 * `raw: true` hands every model call to `judge` unbridged (kind = the focused type).
 */
/** `models`: spec → stub model, for tests that need two tiers (default: the role aliases used by the default settings — "@task" for the deep tier, "@smol" for the fast tier, plus "@default" and the legacy "@judge" — all resolve to one stub model, so both tiers share it unless a test supplies its own map). */
export function fixture({ builtin = false, settings = {}, judge = () => undefined, raw = false, sessionId, kind = "main", pi: reuse, querySummaryAttempt, loadSettings, models = { "@task": { provider: "stub", id: "judge" }, "@smol": { provider: "stub", id: "judge" }, "@default": { provider: "stub", id: "judge" }, "@judge": { provider: "stub", id: "judge" } } } = {}) {
  const entries = [], events = {}, sent = [], widgets = [], statuses = [], notices = [], timers = new Map(), calls = [], questions = [];
  const answer = raw ? judge : legacyJudge(judge, { onJudgement: call => calls.push(call), onQuestion: q => questions.push(q) });
  const clock = { t: 1_000_000 };
  const toolsByName = new Map(); let command, id = 0, active = ["todo"], idle = true, registrations = 0;
  const session = sessionId ?? `fixture-${++serial}`;
  let sessionName;
  const ctx = {
    cwd: agentDir, agent: { kind },
    sessionManager: {
      getSessionId: () => session, getBranch: () => entries, getEntries: () => entries,
      getSessionName: () => sessionName,
      setSessionName: async (name) => { sessionName = name; return true; },
    },
    ui: {
      setWidget: (...args) => widgets.push(args), setStatus: (...args) => statuses.push(args),
      notify: (...args) => notices.push(args),
    },
    isIdle: () => idle,
    setTimeout: (fn, delay) => { timers.set(++id, { fn, delay }); return id; },
    clearTimer: key => timers.delete(key),
    models: { resolve: () => undefined, current: () => undefined },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false }) },
  };
  const pi = reuse ?? {
    on(name, fn) { registrations++; events[name] = fn; },
    registerTool(t) { registrations++; toolsByName.set(t.name, t); if (!t.defaultInactive && !active.includes(t.name)) active.push(t.name); }, registerCommand(_, c) { registrations++; command = c; },
    getActiveTools: () => active, setActiveTools: async names => { active = names; },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    // Host acceptance simulation: a goal-proposal send is journalled as
    // a custom_message once the host accepts it (BLOCKER 16), so the
    // plugin's delivery acknowledgment can observe it.
    sendMessage: (payload, options) => { sent.push({ payload, options }); if (payload?.customType === "smart-todo:goal-proposal") entries.push({ type: "custom_message", customType: payload.customType, content: payload.content, display: true, ...(payload.details !== undefined ? { details: payload.details } : {}) }); },
    events: { on: () => () => {} },
  };
  const complete = async (model, context, options) => {
    const call = { kind: kindOf(context), user: context.messages[0].content, system: context.systemPrompt.join("\n"), signal: options.signal, model, options };
    if (raw || !questionOf(call.user)) calls.push(call);
    const output = await answer(call.kind, call.user, call);
    if (output && output.role === "assistant") return output;
    return reply(output ?? "{}");
  };
  createSmartTodo({
    builtin,
    deps: {
      complete,
      resolveModel: spec => models[spec],
      getAuth: async () => ({ ok: true, apiKey: "test-only" }),
      // Round-6 (#218): a test may replace the settings loader to CONTROL
      // the await ordering inside rebuild (the cancel-boundary race pins
      // need a settle to land between queue.cancel() and the snapshot
      // restore). The default reads `settings` at call time, so a test
      // that mutates its settings object changes what the next rebuild
      // loads without any hook.
      loadSettings: loadSettings ?? (async (_cwd, isBuiltin) => settingsFor({ builtin: isBuiltin, user: settings })),
      now: () => clock.t,
      ...(querySummaryAttempt ? { querySummaryAttempt } : {}),
    },
  })(pi);
  const stateEntries = () => entries.filter(e => e.customType === "smart-todo-state");
  return {
    ctx, pi, entries, timers, sent, widgets, statuses, notices, calls, questions, clock, session,
    sessionName: () => sessionName,
    registrations: () => registrations,
    active: () => active, setActiveTools: names => { active = names; },
    setIdle: value => { idle = value; },
    state: () => stateEntries().at(-1)?.data,
    /** Judge usage as a reload would restore it: the newest account entry or state entry. */
    spend: () => entries.filter(e => e.customType === "smart-todo-spend" || e.customType === "smart-todo-state").map(e => (e.customType === "smart-todo-spend" ? e.data : e.data.spend)).at(-1),
    emit: (type, event = {}) => events[type]?.({ type, ...event }, ctx),
    has: type => typeof events[type] === "function",
    tool: input => toolsByName.get("smart_todo").execute("id", input, undefined, undefined, ctx),
    onboardingTool: input => toolsByName.get("smart_todo_onboarding").execute("id", input, undefined, undefined, ctx),
    toolBy: (name, input) => toolsByName.get(name).execute("id", input, undefined, undefined, ctx),
    toolNames: () => [...toolsByName.keys()],
    slash: args => command.handler(args, ctx),
    /** Fire (and remove) the timers matching `pick`; returns how many fired. */
    fire(pick = () => true) {
      let fired = 0;
      for (const [key, timer] of [...timers]) {
        if (!pick(timer)) continue;
        timers.delete(key);
        timer.fn();
        fired++;
      }
      return fired;
    },
    /** A genuine human prompt as the web host delivers it: input → before_agent_start → message_end. */
    async prompt(text) {
      await events.input({ type: "input", text, source: "rpc" }, ctx);
      const injected = await events.before_agent_start({ type: "before_agent_start", reason: "prompt", prompt: text, systemPrompt: [] }, ctx);
      const message = { role: "user", content: text };
      entries.push({ type: "message", message });
      await events.agent_start({ type: "agent_start" }, ctx);
      await events.message_end({ type: "message_end", message }, ctx);
      return injected;
    },
  };
}

/**
 * Drive the real onboarding path to a committed goal: goal_start (owner
 * evidence) -> ground -> plan -> review -> propose -> owner confirm.
 * `items` map onto the draft plan: top-level items become phases, items
 * whose `parentId` names an earlier `ref` become that phase's tasks, so
 * the atomic confirm creates the same t1/t1.1 tree the old direct `init`
 * did. The plan seeds exactly one requirement (the goal itself); tests
 * that need a judge-seeded ledger use the native-goal path instead.
 * Assumes `session_start` has already been emitted.
 */
/**
 * Finish an already-started draft (from `goal_start` or a plain
 * `/smart-todo goal` slash) through ground -> plan -> review -> propose
 * -> owner confirm, creating the committed tree from `items`.
 */
/** Last host-recorded applied owner input id in the journal. */
export function lastOwnerInputId(f) {
  return f.entries.filter((e) => e.customType === "smart-todo-owner-input").at(-1)?.data.event.inputEventId;
}
/** Prompt the owner (real input -> before_agent_start -> message_end) and
 *  return the recorded inputEventId a goal op may cite. */
export async function ownerInput(f, text) {
  await f.prompt(text);
  const id = lastOwnerInputId(f);
  if (!id) throw new Error(`ownerInput did not record an event for: ${text}`);
  return id;
}

export async function confirmDraft(f, goal = "Ship the Jetson port", items) {
  const must = async (input, label) => {
    const out = await f.tool(input);
    if (out.isError) throw new Error(`${label}: ${out.content[0].text}`);
    return out;
  };
  await must({ op: "goal_ground", facts: [{ claim: goal, source: "document", locator: "fixture" }] }, "goal_ground");
  const byRef = new Map(items?.filter((item) => item.ref).map((item) => [item.ref, item]) ?? []);
  const tops = (items ?? []).filter((item) => !item.parentId || item.parentId === "t0" || !byRef.has(item.parentId));
  const phases = tops.length > 0 ? tops.map((item) => ({
    title: item.title,
    purpose: item.purpose ?? item.title,
    acceptance: item.acceptance ?? goal,
    tasks: (items ?? []).filter((child) => child.parentId && byRef.get(child.parentId) === item).map((child) => child.title),
  })) : [{ title: goal, purpose: goal, acceptance: goal }];
  await must({
    op: "goal_plan",
    vision: { original: goal, successCriteria: [goal], constraints: [] },
    phases,
    requirements: [{ text: goal, quote: goal }],
  }, "goal_plan");
  await must({ op: "goal_review", verdict: "accept", reasoning: "fixture plan is sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" }, "goal_review");
  await must({ op: "goal_propose" }, "goal_propose");
  const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
  if (!draft?.proposal) throw new Error("goal_propose did not deliver a proposal");
  // Owner confirmation is owner-only: via the slash path, which records
  // a real applied owner input before the goal_confirm op runs.
  const confirmOut = await f.slash("confirm 确认，按这个计划开始");
  const confirmNotice = f.notices.at(-1)?.[0] ?? "";
  if (/failed|rejected|error/i.test(confirmNotice)) throw new Error(`goal_confirm (slash): ${confirmNotice}`);
  void confirmOut;
  await tick();
  return f;
}

export async function confirmedGoal(f, goal = "Ship the Jetson port", items) {
  const inputEventId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${goal}`);
  const start = await f.tool({ op: "goal_start", goalText: goal, ownerMessageId: inputEventId, inputEventId });
  if (start.isError) throw new Error(`goal_start: ${start.content[0].text}`);
  return confirmDraft(f, goal, items);
}

/** A started session with a committed plugin goal and an optional tree. */
export async function started(options = {}, goal = "Ship the Jetson port", items) {
  const f = fixture(options);
  await f.emit("session_start");
  await confirmedGoal(f, goal, items);
  return f;
}
