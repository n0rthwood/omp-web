import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildIsolatedHome } from "../../../lib/live-verification/harness-support.mjs";
import { confirmDraft, createSmartTodo, fixture, started, tick } from "./fixture.mjs";
import { syncGoal } from "../src/state.ts";

const smartTodo = (await import("../src/index.ts")).default;

// The SDK's SQLite stores need Bun >= 1.3.14 (see AGENTS.md "Everything runs
// on Bun"). Use the running binary when it is new enough, else the user's
// regular install, the way bin/omp-web.js looks for a usable Bun.
function sdkBun() {
  const newEnough = version => {
    const [major, minor, patch] = version.split(".").map(Number);
    return major > 1 || (major === 1 && (minor > 3 || (minor === 3 && patch >= 14)));
  };
  if (newEnough(Bun.version)) return process.execPath;
  for (const candidate of [process.env.BUN_INSTALL && join(process.env.BUN_INSTALL, "bin", "bun"), join(homedir(), ".bun", "bin", "bun")]) {
    if (!candidate || !existsSync(candidate)) continue;
    const probe = Bun.spawnSync([candidate, "--version"]);
    if (probe.exitCode === 0 && newEnough(probe.stdout.toString().trim())) return candidate;
  }
  return process.execPath;
}

test("real isolated AgentSession: disabled built-in is invisible; enabled, a tool-less reply reaches session_stop, is continued once with context, settles on done; state survives a reload; trace written", { timeout: 60000 }, async () => {
  const home = buildIsolatedHome("smart-todo");
  const resultFile = join(home.home, "result.json");
  try {
    const proc = Bun.spawn({
      cmd: [sdkBun(), "run", join(import.meta.dir, "session.mjs"), resultFile],
      cwd: home.cwd,
      env: { HOME: home.home, PATH: process.env.PATH ?? "", SMART_TODO_TRACE_DIR: join(home.home, "trace") },
      stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 50000);
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    assert.equal(exitCode, 0, stderr.slice(-4000));
    const result = JSON.parse(readFileSync(resultFile, "utf8"));
    assert.equal(result.providerCalls, 3, "the judge's gap, then the undecided node, then the cap");
    // The plan seeds R1; the first owner message updates the ledger (live#3).
    assert.deepEqual(result.judged, ["plan", "ledger", "stop", "stop"], "draft plan review (judge) precedes the ledger seed");
    assert.equal(result.traceLines, 4, "plan review plus one ledger call plus two judgement events");
  } finally {
    rmSync(home.home, { recursive: true, force: true });
    rmSync(home.cwd, { recursive: true, force: true });
  }
});

const HUMAN = "Port the detector so it can run on the Jetson, and keep x86 working.";
/** Establish an already-committed native goal (host-confirmed) via the
 *  journal, for ledger/mechanics tests that do not exercise adoption. */
async function seedNativeState(f, id, objective) {
  const prevSpend = f.state()?.spend;
  const data = syncGoal(undefined, { id, objective, status: "active" });
  f.entries.push({ type: "custom", customType: "smart-todo-state", data: prevSpend ? { ...data, spend: prevSpend } : data });
  await f.emit("session_switch");
}
/** A run that starts without an owner prompt (a native goal continuation): the held ledger seed goes out (live#3). */
async function seedRun(f) {
  await f.emit("agent_start");
  await tick(12);
  await f.emit("agent_end", { messages: [] });
}
const ledgerJudge = (kind, user) => {
  if (kind !== "ledger") return undefined;
  if (user.includes("keep x86 working")) {
    return { reasoning: "Two demands in the owner's message.", add: [
      { text: "x86 must keep working", quote: "keep x86 working" },
      { text: "Invented requirement", quote: "words the owner never said" },
    ], modify: [], waive: [], answers: [] };
  }
  return { reasoning: "The objective states the outcome.", add: [{ text: "The detector runs on the Jetson", quote: "run on the Jetson" }], modify: [], waive: [], answers: [] };
};

test("disabled (the built-in default) is a complete no-op: no tool, no entry, no card, no status, no model call", async () => {
  const f = fixture({ builtin: true, judge: ledgerJudge });
  await f.emit("session_start");
  assert.deepEqual(f.active(), ["todo", "smart_todo_onboarding"]);
  await f.emit("goal_updated", { goal: { id: "g", objective: "native goal", status: "active" } });
  assert.equal(await f.prompt(HUMAN), undefined);
  await f.emit("turn_start");
  const task = { agent: "task", task: "node:t1 do it", solutionSpace: "" };
  assert.equal(await f.emit("tool_call", { toolName: "task", toolCallId: "c", input: task }), undefined);
  assert.equal(await f.emit("tool_result", { toolName: "task", toolCallId: "c", input: task, isError: false, content: [], details: { results: [{ index: 0, id: "A", output: "## Result\nx" }] } }), undefined);
  assert.equal(await f.emit("tool_call", { toolName: "ask", toolCallId: "a", input: { html: "<form>q?</form>" } }), undefined);
  assert.equal(await f.emit("tool_call", { toolName: "goal", toolCallId: "g", input: { op: "complete" } }), undefined);
  assert.equal(await f.emit("session_stop", { messages: [], last_assistant_message: { role: "assistant", content: [{ type: "text", text: "done" }] } }), undefined);
  await f.emit("message_end", { message: { role: "custom", customType: "async-result", content: "<task-result id=\"A\"><output>x</output></task-result>" } });
  await f.emit("agent_end", { messages: [] });
  await f.emit("session_compact");
  await f.emit("session_branch");
  const refused = await f.tool({ op: "init", goal: "not allowed" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Smart TODO is off/);
  await f.slash("show");
  await f.slash("focus t1");
  await tick();
	// Dormant owner inputs are journalled (BLOCKER 14) so a later
	// goal_start can cite real evidence; no state/tool/card/model call.
	assert.deepEqual(f.entries.filter(e => e.type === "custom" && e.customType !== "smart-todo-owner-input"), []);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.widgets, []);
  assert.deepEqual(f.statuses, []);
  assert.equal(f.calls.length, 0);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.active(), ["todo", "smart_todo_onboarding"]);
  await f.emit("session_shutdown");
});

test("/smart-todo on switches one session on, the switch survives a reload, off silences it again", async () => {
  const f = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
  await f.emit("session_start");
  await f.slash("on");
  assert.deepEqual(f.active(), ["todo", "smart_todo_onboarding", "smart_todo"]);
  assert.deepEqual(f.entries.filter(e => e.customType === "smart-todo-switch").map(e => e.data), [{ on: true }]);
  await f.emit("goal_updated", { goal: { id: "g", objective: "native goal", status: "active" } });
  // A new native goal goes through onboarding first.
  assert.equal(f.state(), undefined);
  await confirmDraft(f, "native goal");
  assert.equal(f.state().goal.text, "native goal");
  // Reload: a fresh tool roster, the journal decides.
  f.setActiveTools(["todo"]);
  await f.emit("session_shutdown");
  await f.emit("session_start");
  assert.deepEqual(f.active(), ["todo", "smart_todo_onboarding", "smart_todo"]);
  assert.equal((await f.tool({ op: "view" })).details.goal.text, "native goal");
  await f.slash("off");
  assert.deepEqual(f.active(), ["todo", "smart_todo_onboarding"]);
  const writes = f.entries.length;
  await f.emit("goal_updated", { goal: { id: "g2", objective: "another", status: "active" } });
  assert.equal(await f.emit("before_agent_start", { reason: "prompt", prompt: "x", systemPrompt: [] }), undefined);
  assert.equal(f.entries.length, writes);
  assert.equal(f.statuses.at(-1)[1], undefined);
  f.setActiveTools(["todo"]);
  await f.emit("session_start");
  assert.deepEqual(f.active(), ["todo", "smart_todo_onboarding"], "off is remembered too");
  // `goal <objective>` switches on as well, but only opens a draft.
  const g = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
  await g.emit("session_start");
  await g.slash("goal Independent map");
  assert.deepEqual(g.active(), ["todo", "smart_todo_onboarding", "smart_todo"]);
  assert.equal(g.state(), undefined, "plain goal creates a draft only, no state");
  assert.equal(g.sent.some(s => s.payload.customType === "smart-todo:start"), false, "no mainline turn before confirm");
  await confirmDraft(g, "Independent map");
  assert.equal(g.state().goal.source, "plugin");
  // /smart-todo start (after confirm) starts the mainline turn and names
  // the session; the draft alone did neither.
  await g.slash("start");
  assert.equal(g.sent.at(-1).payload.customType, "smart-todo:start");
  assert.equal(g.sent.at(-1).options.triggerTurn, true);
  assert.equal(g.sessionName(), "Independent map", "start names an unnamed session");
});

test("double registration: the same API twice registers once; built-in and plugin copy on one session leave exactly one live instance", async () => {
  const first = fixture({ settings: { judgeTokenBudget: 0 } });
  const count = first.registrations();
  createSmartTodo()(first.pi);
  smartTodo(first.pi);
  assert.equal(first.registrations(), count, "the second factory call on the same API is inert");

  // Built-in first, plugin copy second.
  const builtin = fixture({ builtin: true, settings: { enabled: true, judgeTokenBudget: 0 }, sessionId: "shared-a" });
  const plugin = fixture({ settings: { judgeTokenBudget: 0 }, sessionId: "shared-a" });
  await builtin.emit("session_start");
  await plugin.emit("session_start");
  const goal = { goal: { id: "g", objective: "native goal", status: "active" } };
  await builtin.emit("goal_updated", goal);
  await plugin.emit("goal_updated", goal);
  // New native goal: onboarding draft on the live instance only.
  assert.equal(builtin.entries.filter(e => e.customType === "smart-todo-onboarding").length, 1);
  assert.deepEqual(plugin.entries, []);
  assert.deepEqual(plugin.active(), ["todo", "smart_todo_onboarding"]);
  assert.equal(await plugin.emit("session_stop", { messages: [] }), undefined);
  // The inert copy's tool reaches the live instance, not a second map.
  await confirmDraft(builtin, "native goal");
  assert.equal(builtin.state().nodes[0].title, "native goal");
  assert.deepEqual(plugin.entries, []);

  // Plugin copy first, built-in second: the built-in takes the session over.
  const early = fixture({ settings: { judgeTokenBudget: 0 }, sessionId: "shared-b" });
  const late = fixture({ builtin: true, settings: { enabled: true, judgeTokenBudget: 0 }, sessionId: "shared-b" });
  await early.emit("session_start");
  await late.emit("session_start");
  const before = early.entries.length;
  await early.emit("goal_updated", goal);
  await late.emit("goal_updated", goal);
  await early.emit("session_branch");
  assert.equal(early.entries.length, before, "the displaced copy stays out, also on later session events");
  assert.equal(late.entries.filter(e => e.customType === "smart-todo-onboarding").length, 1);
  for (const f of [builtin, plugin, early, late]) await f.emit("session_shutdown");
});

test("a subagent session sees no tool and runs no handler", async () => {
  const f = fixture({ kind: "sub", judge: ledgerJudge });
  f.setActiveTools(["todo", "smart_todo"]);
  await f.emit("session_start");
  assert.deepEqual(f.active(), ["todo"]);
  await f.emit("goal_updated", { goal: { id: "g", objective: "native", status: "active" } });
  await f.slash("goal Other");
  await f.slash("on");
  assert.equal((await f.tool({ op: "init", goal: "Other" })).isError, true);
  assert.equal(await f.prompt(HUMAN), undefined);
  assert.equal(await f.emit("tool_call", { toolName: "task", toolCallId: "c", input: { agent: "task", task: "x", solutionSpace: "" } }), undefined);
  assert.equal(await f.emit("session_stop", { messages: [] }), undefined);
  await tick();
	// Dormant owner inputs are journalled (BLOCKER 14) so a later
	// goal_start can cite real evidence; no state/tool/card/model call.
	assert.deepEqual(f.entries.filter(e => e.type === "custom" && e.customType !== "smart-todo-owner-input"), []);
  assert.deepEqual(f.sent, []);
  assert.equal(f.calls.length, 0);
  // The same extension instance then serves the main session normally.
  f.ctx.agent.kind = "main";
  await f.emit("session_start");
  await f.slash("goal Visible goal");
  assert.equal(f.state(), undefined, "plain goal creates a draft only");
  await confirmDraft(f, "Visible goal");
  assert.equal(f.state().goal.text, "Visible goal");
});

test("the ledger is seeded from the goal objective on first activation, and updated from a genuine human prompt with a verbatim quote", async () => {
  const f = fixture({ judge: ledgerJudge });
  await f.emit("session_start");
  await seedNativeState(f, "g", "Make the detector run on the Jetson");
  await tick(12);
  assert.equal(f.calls.length, 0, "no owner message and no run yet: the seed is held");
  await seedRun(f);
  let state = f.state();
  assert.deepEqual(state.requirements.map(r => [r.id, r.text, r.quote, r.source.kind, r.origin]), [["R1", "The detector runs on the Jetson", "run on the Jetson", "goal", "judge"]]);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].user, /Goal objective \(the owner's words\)/);
  // #218-13 (B2f): the judgment is dispatched from the message_end
  // receipt, fire-and-forget — THIS run's recap predates it (the
  // awaited-update ordering is intentionally dropped); the requirement
  // lands in state and in the next injection.
  const injected = await f.prompt(HUMAN);
  await tick(12);
  state = f.state();
  assert.deepEqual(state.requirements.map(r => [r.id, r.quote, r.source.kind]), [["R1", "run on the Jetson", "goal"], ["R2", "keep x86 working", "owner_message"]]);
  assert.equal(state.requirements.some(r => r.text === "Invented requirement"), false, "a quote the owner never wrote drops only its own item");
  assert.doesNotMatch(injected.message.content, /R2 open/, "the run start's recap predates the receipt judgment (#218-13)");
  assert.equal(injected.message.customType, "smart-todo:context");
  assert.equal(injected.message.display, false);
  assert.equal(f.calls.length, 2, "the prompt is judged once at its receipt");
  assert.match(f.calls[1].user, /DOCUMENT \d+: Owner message =====\nPort the detector so it can run on the Jetson, and keep x86 working\./);
  assert.equal(state.spend.calls, 2);
  // The next run start's recap carries the new requirement.
  const next = await f.emit("before_agent_start", { reason: "prompt", prompt: "", systemPrompt: [] });
  assert.match(next.message.content, /R2 open "x86 must keep working"/);
});

test("continuations, our own resume, background deliveries and synthetic messages never update the ledger", async () => {
  const f = fixture({ judge: ledgerJudge });
  await f.emit("session_start");
  await seedNativeState(f, "g", "Make the detector run on the Jetson");
  await seedRun(f);
  const base = f.calls.length;
  assert.equal(base, 1);
  // A native goal continuation and a background delivery start a run through
  // the very same hook, with their own text as `prompt`.
  for (const prompt of ["Continue working toward the active goal. keep x86 working", "[Smart TODO] Do not stop yet", "<system-notice>Background job A has completed. keep x86 working</system-notice>"]) {
    const injected = await f.emit("before_agent_start", { reason: "prompt", prompt, systemPrompt: [] });
    assert.equal(injected.message.customType, "smart-todo:context", "the goal stays anchored");
  }
  await f.emit("before_agent_start", { reason: "revive", prompt: HUMAN, systemPrompt: [] });
  await f.emit("message_end", { message: { role: "custom", customType: "goal-continuation", content: "keep x86 working" } });
  await f.emit("message_end", { message: { role: "custom", customType: "smart-todo:resume", content: "keep x86 working" } });
  await f.emit("message_end", { message: { role: "user", synthetic: true, content: "generated reminder: keep x86 working" } });
  await f.emit("message_end", { message: { role: "user", attribution: "agent", content: "agent-authored: keep x86 working" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "keep x86 working" }] } });
  // An extension-sourced input is not the owner typing either.
  await f.emit("input", { text: "keep x86 working", source: "extension" });
  await f.emit("before_agent_start", { reason: "prompt", prompt: "keep x86 working", systemPrompt: [] });
  await tick(12);
  assert.equal(f.calls.length, base);
  assert.equal(f.state().requirements.length, 1);
  // A human message the host did not announce (a steer, a direct prompt) is judged asynchronously.
  await f.emit("message_end", { message: { role: "user", content: "One more thing: keep x86 working." } });
  await tick(12);
  assert.equal(f.calls.length, base + 1);
  assert.equal(f.state().requirements.at(-1).quote, "keep x86 working");
});

test("a ledger update slower than 20 s does not hold the prompt; it is applied when it lands", async () => {
  const held = Promise.withResolvers();
  let n = 0;
  const f = fixture({ judge: kind => (kind === "ledger" ? (++n === 1 ? ledgerJudge("ledger", "") : held.promise) : undefined) });
  await f.emit("session_start");
  await seedNativeState(f, "g", "Make the detector run on the Jetson");
  await seedRun(f);
  // #218-13 (B2f): the run start no longer awaits the ledger judgment
  // at all — the old 20 s race timer is gone; the judgment is
  // dispatched from the message_end receipt fire-and-forget, so a slow
  // judgment cannot hold the prompt.
  const pending = f.prompt(HUMAN);
  await tick();
  assert.deepEqual([...f.timers.values()].map(t => t.delay).sort((a, b) => a - b), [120000]);
  const injected = await pending;
  assert.equal(f.state().requirements.length, 1, "the prompt is not held by the in-flight judgment");
  assert.equal(injected.message.customType, "smart-todo:context");
  held.resolve(ledgerJudge("ledger", HUMAN));
  await tick(12);
  assert.equal(f.state().requirements.length, 2);
});

test("the completion gate lists what is missing by id; a map mutation in the same step also blocks", async () => {
  const f = fixture({ settings: { judgeTokenBudget: 0 } });
  await f.emit("session_start");
  await seedNativeState(f, "g", "live");
  await f.tool({ op: "add", parentId: "t0", title: "Camera migration", kind: "task" });
  await f.tool({ op: "req_add", text: "Runs on ARM", quote: "run on ARM", source: { kind: "owner_message" } });
  await f.tool({ op: "owner", question: "Ship without the second camera", why: "A product call" });
  await f.tool({ op: "report", id: "t1", result: "moved", evidence: "log", method: "ran it", caveats: ["driver untested on ARM"] });
  const finish = { toolName: "goal", toolCallId: "done", input: { op: "complete" } };
  const blocked = await f.emit("tool_call", finish);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /requirement R1 is not met/);
  assert.match(blocked.reason, /node t1\.1 is candidate and undecided/);
  assert.match(blocked.reason, /node t1 is pending/);
  assert.match(blocked.reason, /owner decision d1 is unanswered/);
  // The agent can neither waive a requirement nor answer for the owner.
  assert.match((await f.tool({ op: "req_waive", id: "R1" })).content[0].text, /owner's call/);
  assert.match((await f.tool({ op: "answer", id: "d1", answer: "yes" })).content[0].text, /owner's call/);
  await f.slash("answer d1 Ship it without the second camera");
  await f.slash("waive R1 Not needed for the pilot");
  await f.tool({ op: "decide", decisions: [{ id: "t1.1", accept: false, reason: "covered by the pilot scope" }] });
  await f.tool({ op: "done", id: "t1", evidence: "Passed on ARM" });
  // The slash answer defers to the thread judge (disabled here), so the
  // decision stays open and the goal cannot complete yet.
  const stillBlocked = await f.emit("tool_call", finish);
  assert.equal(stillBlocked.block, true);
  assert.match(stillBlocked.reason, /owner decision|not acknowledged/);
  const state = f.state();
  assert.equal(state.requirements[0].status, "waived");
  assert.equal(state.decisions[0].answer, "Ship it without the second camera");
  await f.emit("assistant_message", { message: { content: [
    { type: "toolCall", name: "smart_todo", arguments: { op: "add" } },
    { type: "toolCall", name: "goal", arguments: { op: "complete" } },
  ] } });
  const sameStep = await f.emit("tool_call", finish);
  assert.equal(sameStep.block, true);
  assert.match(sameStep.reason, /separate step/);
  await f.slash("bogus");
  assert.match(f.notices.at(-1)[0], /show \| on \| off \| goal <objective> \[\--no-start\] \| start \| focus <id> \| waive <R#> <reason> \| answer <d#> <text>/);
});

test("restores the selected branch only, ignores v1 and broken snapshots, keeps the active goal after clear and bounds UI", async () => {
  const f = fixture({ settings: { judgeTokenBudget: 0 } });
  await f.emit("session_start");
  f.entries.push({ type: "message", message: { role: "user", content: "owner request" } },
    { type: "message", message: { role: "user", synthetic: true, content: "generated reminder" } });
  await f.emit("session_branch");
  await f.slash("goal A");
  await confirmDraft(f, "A", [{ title: "branch A" }]);
  assert.equal(f.state().goal.text, "A");
  const branch = f.entries.slice();
  await f.tool({ op: "add", title: "B" });
  const b = f.entries.slice();
  f.entries.splice(0, f.entries.length, ...branch,
    { type: "custom", customType: "smart-todo-state", data: { version: 1, nodes: [] } },
    { type: "custom", customType: "smart-todo-state", data: { version: 2 } });
  await f.emit("session_tree");
  assert.deepEqual((await f.tool({ op: "view" })).details.nodes.map(n => n.title), ["A", "branch A"]);
  f.entries.splice(0, f.entries.length, ...b);
  await f.emit("session_branch");
  await f.emit("session_compact");
  assert.match((await f.emit("before_agent_start", { reason: "prompt", prompt: "", systemPrompt: [] })).message.content, /branch A/);
  assert.equal(await f.emit("before_agent_start", { reason: "prompt", prompt: "", systemPrompt: [] }), undefined, "context is injected once per change");
  assert.equal((await f.tool({ op: "view" })).details.nodes[2].title, "B");
  const writes = f.widgets.length;
  await f.emit("turn_start");
  await f.emit("agent_end", { messages: [] });
  assert.equal(f.widgets.length, writes, "no redraw without a change");
  assert.ok(f.widgets.every(([, lines, opts]) => lines === undefined || (lines.length <= 6 && opts.placement === "belowEditor")));
  assert.match(f.statuses.at(-1)[1], /^Smart TODO 0\/2 · t0 · R 0\/1 · judge 0 calls \/ 0 tok · judge off$/);
  f.entries.push({ type: "reset_boundary" });
  await f.emit("session_clear");
  assert.equal(await f.emit("before_agent_start", { reason: "prompt", prompt: "", systemPrompt: [] }), undefined);
  assert.equal(f.widgets.at(-1)[1], undefined);
  assert.equal(f.statuses.at(-1)[1], undefined);
  const goal = { id: "g", objective: "native", status: "active" };
  f.entries.push({ type: "mode_change", mode: "goal", data: { goal } }, { type: "reset_boundary" });
  await f.emit("session_switch");
  // New native goal after clear: onboarding draft first (in-memory state
  // is cleared; the journal's last state entry is stale history).
  assert.equal(f.entries.filter(e => e.customType === "smart-todo-onboarding").at(-1)?.data.draft.goalText, "native");
  await confirmDraft(f, "native");
  const map = (await f.tool({ op: "view" })).details;
  assert.equal(map.goal.text, "native");
  assert.equal(map.nodes[0].title, "native");
});

test("judge spend is per session: a clear or a rewind does not buy a new budget", async () => {
  // Ledger seeding is exercised on the native-goal path (plain /smart-todo
  // goal now only opens an onboarding draft; see session.mjs for that flow).
  const f = fixture({ judge: ledgerJudge });
  await f.emit("session_start");
  await seedNativeState(f, "g1", "Make the detector run on the Jetson");
  await seedRun(f);
  const spent = f.state().spend;
  const { timing, ...tokens } = spent;
  assert.deepEqual(tokens, { calls: 1, inputTokens: 100, outputTokens: 20 });
  assert.equal(timing.byType.ledger.n, 1, "the response time is part of the account");
  f.entries.push({ type: "reset_boundary" });
  await f.emit("session_clear");
  await seedNativeState(f, "g2", "A new map after the clear");
  await seedRun(f);
  assert.equal(f.state().spend.calls, 2);
  assert.equal(f.state().spend.inputTokens, 200);
  // Rewind: exploratory mutations are discarded before the next tool batch.
  const boundary = f.entries.length;
  await f.tool({ op: "add", title: "Exploratory" });
  await f.emit("tool_result", { toolName: "rewind", toolCallId: "r", isError: false, input: {}, content: [] });
  f.entries.splice(boundary);
  await f.emit("turn_start");
  assert.deepEqual((await f.tool({ op: "view" })).details.nodes.map(n => n.title), ["A new map after the clear"]);
  // A budget that is used up turns the judge off; the tool keeps working.
  const g = fixture({ judge: ledgerJudge, settings: { judgeTokenBudget: 110 } });
  await g.emit("session_start");
  await seedNativeState(g, "g1", "Make the detector run on the Jetson");
  await tick(12);
  const calls = g.calls.length;
  await g.prompt(HUMAN);
  await tick(12);
  assert.equal(g.calls.length, calls);
  assert.match(g.statuses.at(-1)[1], /judge budget reached|insufficient judge budget|judge budget exhausted/);
  assert.equal((await g.tool({ op: "add", title: "Still works" })).isError, undefined);
});

test("with SMART_TODO_TRACE_DIR set every judge call is traced, redacted, to <dir>/<sessionId>.jsonl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "smart-todo-trace-"));
  const previous = process.env.SMART_TODO_TRACE_DIR;
  try {
    const quiet = fixture({ judge: ledgerJudge });
    delete process.env.SMART_TODO_TRACE_DIR;
    await quiet.emit("session_start");
    await seedNativeState(quiet, "g1", "Make the detector run on the Jetson");
    await tick(12);
    assert.equal(existsSync(join(dir, `${quiet.session}.jsonl`)), false);
    process.env.SMART_TODO_TRACE_DIR = dir;
    const f = fixture({ judge: ledgerJudge });
    await f.emit("session_start");
    await seedNativeState(f, "g1", "Make the detector run on the Jetson");
    await seedRun(f);
    await f.prompt(`${HUMAN} password=hunter2hunter2`);
    // #218-13 (B2f): the receipt's judgment is fire-and-forget — let it
    // run to completion so it is traced.
    await tick(12);
    const lines = readFileSync(join(dir, `${f.session}.jsonl`), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(lines.map(l => l.kind), ["ledger", "ledger"]);
    assert.equal(lines[1].model, "stub/judge");
    assert.match(lines[1].user, /keep x86 working/);
    assert.equal(JSON.stringify(lines).includes("hunter2"), false);
    assert.match(lines[1].user, /password=\[REDACTED\]/);
    assert.equal(lines[1].parse.ok, true);
  } finally {
    if (previous === undefined) delete process.env.SMART_TODO_TRACE_DIR;
    else process.env.SMART_TODO_TRACE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no handler throws, whatever the host hands it", async () => {
  const f = await started({ judge: () => { throw new Error("provider exploded: sk-secret"); } }, "Keep going", [{ title: "One" }]);
  f.ctx.ui.setStatus = () => { throw new Error("no ui"); };
  f.ctx.ui.setWidget = () => { throw new Error("no ui"); };
  for (const [type, event] of [
    ["tool_call", { toolName: "task", toolCallId: "x", input: null }],
    ["tool_call", { toolName: "task", toolCallId: "x", input: { tasks: [null, 7, { task: 3 }] } }],
    ["tool_call", { toolName: "ask", toolCallId: "y", input: 12 }],
    ["tool_call", { toolName: "goal", toolCallId: "z", input: undefined }],
    ["tool_result", { toolName: "task", toolCallId: "x", input: undefined, content: undefined, details: "garbage" }],
    ["tool_result", { toolName: "ask", toolCallId: "y", content: null }],
    ["message_end", { message: null }],
    ["message_end", { message: { role: "custom", customType: "async-result", content: [{ type: "image" }] } }],
    ["before_agent_start", { reason: "prompt" }],
    ["session_stop", {}],
    ["assistant_message", { message: {} }],
    ["goal_updated", { goal: { id: 1 } }],
    ["agent_end", {}],
    ["input", {}],
  ]) {
    await assert.doesNotReject(async () => f.emit(type, event), type);
  }
  f.ctx.sessionManager.getBranch = () => { throw new Error("journal gone"); };
  await assert.doesNotReject(async () => f.emit("session_branch"));
  await assert.doesNotReject(async () => f.slash("on"));
  assert.equal(JSON.stringify(f.sent).includes("sk-secret"), false);
});
