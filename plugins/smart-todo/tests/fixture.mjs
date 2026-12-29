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
const { settingsFor } = await import("../src/settings.ts");
export { createSmartTodo, settingsFor };

let serial = 0;

export function kindOf(context) {
  const system = context.systemPrompt.join("\n");
  if (system.includes("Maintain the requirements ledger")) return "ledger";
  if (system.includes("for each candidate surfaced")) return "triage";
  if (system.includes("is the PURPOSE of this node achieved")) return "acceptance";
  if (system.includes("about to stop")) return "stop";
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
 */
/** `models`: spec → stub model, for tests that need two tiers (default: only "@judge" resolves, so both tiers share it). */
export function fixture({ builtin = false, settings = {}, judge = () => undefined, sessionId, kind = "main", pi: reuse, models = { "@judge": { provider: "stub", id: "judge" } } } = {}) {
  const entries = [], events = {}, sent = [], widgets = [], statuses = [], notices = [], timers = new Map(), calls = [];
  const clock = { t: 1_000_000 };
  let tool, command, id = 0, active = ["todo"], idle = true, registrations = 0;
  const session = sessionId ?? `fixture-${++serial}`;
  const ctx = {
    cwd: agentDir, agent: { kind },
    sessionManager: { getSessionId: () => session, getBranch: () => entries, getEntries: () => entries },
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
    registerTool(t) { registrations++; tool = t; }, registerCommand(_, c) { registrations++; command = c; },
    getActiveTools: () => active, setActiveTools: async names => { active = names; },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    sendMessage: (payload, options) => sent.push({ payload, options }),
    events: { on: () => () => {} },
  };
  const complete = async (model, context, options) => {
    const call = { kind: kindOf(context), user: context.messages[0].content, system: context.systemPrompt.join("\n"), signal: options.signal, model, options };
    calls.push(call);
    const output = await judge(call.kind, call.user, call);
    if (output && output.role === "assistant") return output;
    return reply(output ?? "{}");
  };
  createSmartTodo({
    builtin,
    deps: {
      complete,
      resolveModel: spec => models[spec],
      getAuth: async () => ({ ok: true, apiKey: "test-only" }),
      loadSettings: async (_cwd, isBuiltin) => settingsFor({ builtin: isBuiltin, user: settings }),
      now: () => clock.t,
    },
  })(pi);
  const stateEntries = () => entries.filter(e => e.customType === "smart-todo-state");
  return {
    ctx, pi, entries, timers, sent, widgets, statuses, notices, calls, clock, session,
    registrations: () => registrations,
    active: () => active, setActiveTools: names => { active = names; },
    setIdle: value => { idle = value; },
    state: () => stateEntries().at(-1)?.data,
    /** Judge usage as a reload would restore it: the newest account entry or state entry. */
    spend: () => entries.filter(e => e.customType === "smart-todo-spend" || e.customType === "smart-todo-state").map(e => (e.customType === "smart-todo-spend" ? e.data : e.data.spend)).at(-1),
    emit: (type, event = {}) => events[type]?.({ type, ...event }, ctx),
    has: type => typeof events[type] === "function",
    tool: input => tool.execute("id", input, undefined, undefined, ctx),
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

/** A started session with a plugin goal and an optional tree. */
export async function started(options = {}, goal = "Ship the Jetson port", items) {
  const f = fixture(options);
  await f.emit("session_start");
  await f.slash(`goal ${goal}`);
  if (items) {
    const out = await f.tool({ op: "init", items });
    if (out.isError) throw new Error(out.content[0].text);
  }
  await tick();
  return f;
}
