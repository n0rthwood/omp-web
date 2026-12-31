import assert from "node:assert/strict";
import test from "node:test";
import { started, tick } from "./fixture.mjs";

// One test per row of the stop-hook decision table (#209 spec, item 4).

const LEDGER = { reasoning: "The owner wants it running on the board.", add: [{ text: "Must run on the Jetson", quote: "run on the Jetson" }], modify: [], waive: [], answers: [] };
const GOAL = "Make the detector run on the Jetson";

function script(stop, extra = {}) {
  return (kind, user, call) => (kind === "stop" ? stop(user, call) : kind === "ledger" ? LEDGER : extra[kind]?.(user));
}

async function session(stop, { items = [{ title: "Benchmark on the board", purpose: "Know whether it is fast enough" }], settings = {} } = {}) {
  const f = await started({ judge: script(stop), settings }, GOAL, items);
  // Onboarding always commits at least one phase node; an empty item list
  // means "nothing open", so drop the fallback phase node.
  if (items.length === 0) await f.tool({ op: "drop", id: "t1", rationale: "fixture: no work nodes" });
  await tick(12);
  f.setIdle(false);
  // The ledger is seeded at the first run start (held until then, see live#3).
  await f.emit("agent_start");
  await tick(12);
  await f.emit("turn_start");
  return f;
}

const stopEvent = (text, extra = {}) => ({
  messages: [], turn_id: 0, session_id: "s", stop_hook_active: false, signal: new AbortController().signal,
  last_assistant_message: { role: "assistant", content: [{ type: "text", text }] }, ...extra,
});

test("continue: gaps become proposed nodes and the context is rendered from state", async () => {
  const f = await session(() => ({
    verdict: "continue",
    reasoning: "R1 is unmet: the 4.7x slowdown is an intermediate result, TensorRT was never tried.",
    gaps: [{ title: "Try a TensorRT export", kind: "task", parentId: "t1", purpose: "A domain expert would try TensorRT before giving up", acceptance: "fps with TensorRT measured on the board" }],
    decisions: [],
    next: "Dispatch the TensorRT export to a subagent and measure it.",
  }));
  await f.tool({ op: "focus", id: "t1" });
  await f.tool({ op: "start", id: "t1" });
  const out = await f.emit("session_stop", stopEvent("The Jetson is 4.7x slower, so it is not usable. We keep x86."));
  assert.equal(out.continue, true);
  const state = f.state();
  const gap = state.nodes.find(n => n.title === "Try a TensorRT export");
  assert.equal(gap.status, "proposed");
  assert.equal(gap.origin, "judge");
  assert.equal(state.verdicts.at(-1).kind, "stop");
  const context = out.additionalContext;
  assert.match(context, /Do not stop yet/);
  assert.match(context, /Position: t0 ".*" › t1 "Benchmark on the board"/, "where we are in the tree");
  assert.match(context, /Open nodes: t1 \(in_progress\)/);
  assert.match(context, new RegExp(`Undecided \\(accept or reject each with decide\\): ${gap.id.replace(".", "\\.")} \\(proposed\\)`));
  assert.match(context, /Unmet requirements:\n- R1 "Make the detector run on the Jetson"/);
  assert.match(context, /TensorRT was never tried/, "the judge's reasoning");
  // The next action is the first gap, mechanically: no model words the overall verdict.
  assert.match(context, /Next action: "Try a TensorRT export — done when: fps with TensorRT measured on the board"/);
  assert.match(context, /Delegate detail work with `task` and name the node in the assignment/);
  // The judge saw the full material for this one question.
  const call = f.calls.find(c => c.kind === "stop");
  for (const label of ["Requirements ledger", "What the agent has claimed as evidence", "Task map", "Open owner decisions", "Owner messages", "Agent's final message", "===== YOUR QUESTION ====="]) assert.ok(call.user.includes(label), label);
  // The ledger reaches the stop judge as claims, not as facts.
  assert.match(call.user, /R1 \[not yet claimed\] Make the detector run on the Jetson — quote: "Make the detector run on the Jetson"/);
  assert.match(call.user, /\(the agent has not claimed any requirement as met\)/);
  assert.doesNotMatch(call.user, /\[open\]/);
  assert.match(call.user, /The Jetson is 4\.7x slower, so it is not usable\. We keep x86\./);
});

test("owner: decisions are filed, the session settles and the human gets a display-only card", async () => {
  const f = await session(() => ({
    verdict: "owner", reasoning: "Everything doable is done; what remains is a cost trade-off.", gaps: [],
    decisions: [{ question: "Buy the faster Orin module?", why: "It doubles the unit cost.", options: ["Buy Orin", "Stay on x86"], recommendation: "Buy Orin" }],
    next: "Tell the owner the two options.",
  }));
  const before = f.sent.length;
  const out = await f.emit("session_stop", stopEvent("Here is where we are."));
  assert.equal(out, undefined);
  const state = f.state();
  assert.deepEqual(state.decisions.map(d => [d.question, d.status]), [["Buy the faster Orin module?", "waiting_owner"]]);
  const card = f.sent.slice(before).find(s => s.payload.customType === "smart-todo:owner");
  assert.equal(card.payload.display, true);
  assert.equal(card.payload.excludeFromContext, true);
  assert.equal(card.options, undefined, "never starts a turn");
  assert.match(card.payload.content, /d1: "Buy the faster Orin module\?"/);
});

test("done, but the map still has open work: continue and ask to close or drop it with reasons", async () => {
  const f = await session(() => ({ verdict: "done", reasoning: "The requirement is met with evidence.", gaps: [], decisions: [] }));
  const out = await f.emit("session_stop", stopEvent("All done."));
  assert.equal(out.continue, true);
  assert.match(out.additionalContext, /considers the goal done: "1 requirement check and 7 method audits, each asked as its own question: 1 satisfied.*No question found work/);
  assert.match(out.additionalContext, /Open nodes: t1 \(pending\)/);
  assert.match(out.additionalContext, /Close each open node with done \{id,evidence\} or drop \{id,rationale\}/);
});

test("done with nothing open: the session settles", async () => {
  const f = await session(() => ({ verdict: "done", reasoning: "Met.", gaps: [], decisions: [] }), { items: [] });
  assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined);
  assert.equal(f.state().verdicts.at(-1).conclusion, "done");
});

test("judge error with open work: deterministic continue", async () => {
  const f = await session(() => "this is not JSON");
  const out = await f.emit("session_stop", stopEvent("Stopping here."));
  assert.equal(out.continue, true);
  assert.match(out.additionalContext, /The judge was not available \(invalid output\); this is the deterministic check\./);
  assert.match(out.additionalContext, /Open nodes: t1 \(pending\)/);
  assert.match(out.additionalContext, /Delegate detail work with `task`/);
  assert.equal(f.spend().calls >= 2, true, "the failed call is still charged");
});

test("judge error without open work: the session settles", async () => {
  const f = await session(() => "this is not JSON", { items: [] });
  assert.equal(await f.emit("session_stop", stopEvent("Stopping here.")), undefined);
});

test("judge error with open work but the owner is pending: the session settles", async () => {
  const f = await session(() => "this is not JSON");
  await f.tool({ op: "owner", question: "Which board revision do we target", why: "Only the owner knows the fleet" });
  assert.equal(await f.emit("session_stop", stopEvent("I stop and wait.")), undefined);
});

async function timedOut(items) {
  const held = Promise.withResolvers();
  const f = await session(() => held.promise, { items });
  const pending = f.emit("session_stop", stopEvent("Stopping here."));
  await tick();
  // The hook's 25 s budget, the owner-need mark at 17 s, one timeout per question in flight (the
  // requirement check and the first audit, which warms the deep tier alone) and the judgement's own.
  assert.deepEqual([...f.timers.values()].map(t => t.delay).sort((a, b) => a - b), [17000, 25000, 120000, 120000, 480000]);
  assert.equal(f.fire(t => t.delay === 25000), 1);
  const out = await pending;
  const call = f.calls.find(c => c.kind === "stop");
  assert.equal(call.signal.aborted, false, "the call keeps running in the background");
  return { f, out, held };
}

const LATE_CONTINUE = { verdict: "continue", reasoning: "R1 is still unmet.", gaps: [{ title: "Profile the pipeline", kind: "task", purpose: "Find the slow stage", acceptance: "A per-stage timing table" }], decisions: [], next: "Profile first." };

test("timeout with open work: deterministic continue now, the late verdict is applied without a second resume", async () => {
  const { f, out, held } = await timedOut();
  assert.equal(out.continue, true);
  assert.match(out.additionalContext, /The judge was not available \(judge timed out\)/);
  const before = f.sent.length;
  held.resolve(LATE_CONTINUE);
  await tick(12);
  assert.equal(f.state().nodes.some(n => n.title === "Profile the pipeline" && n.status === "proposed"), true);
  assert.equal(f.sent.slice(before).some(s => s.options?.triggerTurn), false, "the run was already continued");
});

test("timeout without open work: settle, then resume ONCE when the late verdict says continue and the session is still idle", async () => {
  const { f, out, held } = await timedOut([]);
  assert.equal(out, undefined);
  await f.emit("agent_end", { messages: [] });
  f.setIdle(true);
  const before = f.sent.length;
  held.resolve(LATE_CONTINUE);
  await tick(12);
  const resumes = f.sent.slice(before).filter(s => s.payload.customType === "smart-todo:resume");
  assert.equal(resumes.length, 1);
  assert.deepEqual(resumes[0].options, { triggerTurn: true });
  assert.equal(resumes[0].payload.display, true);
  assert.match(resumes[0].payload.content, /Do not stop yet/);
  assert.match(resumes[0].payload.content, /R1 is still unmet\./);
  assert.match(resumes[0].payload.content, /Next action: "Profile the pipeline — done when: A per-stage timing table"/);
  assert.equal(f.state().nodes.some(n => n.title === "Profile the pipeline"), true);
  // Our own resume is a prompt of the SDK's, not of the owner: no ledger update.
  const ledgers = f.calls.filter(c => c.kind === "ledger").length;
  await f.emit("before_agent_start", { reason: "prompt", prompt: resumes[0].payload.content, systemPrompt: [] });
  await tick();
  assert.equal(f.calls.filter(c => c.kind === "ledger").length, ledgers);
});

test("no late resume after a newer human message, nor while a run is active", async () => {
  const a = await timedOut([]);
  await a.f.emit("agent_end", { messages: [] });
  a.f.setIdle(true);
  await a.f.emit("message_end", { message: { role: "user", content: "Actually, look at the camera first." } });
  const before = a.f.sent.length;
  a.held.resolve(LATE_CONTINUE);
  await tick(12);
  assert.equal(a.f.sent.slice(before).some(s => s.options?.triggerTurn), false);
  // BLOCKER 9: a late verdict superseded by newer owner input is
  // audit-only — it must not create the gap node on the map.
  assert.equal(a.f.state().nodes.some(n => n.title === "Profile the pipeline"), false, "stale late verdict creates no node");

  const b = await timedOut([]);
  // Still streaming (no agent_end, not idle): never start a second run.
  const sentBefore = b.f.sent.length;
  b.held.resolve(LATE_CONTINUE);
  await tick(12);
  assert.equal(b.f.sent.slice(sentBefore).some(s => s.options?.triggerTurn), false);
});

test("max continues reached: the hook lets the session stop without asking the judge", async () => {
  let asked = 0;
  const f = await session(() => { asked++; return { verdict: "continue", reasoning: "Not there yet.", gaps: [], decisions: [], next: "Keep going." }; }, { settings: { maxStopContinues: 2 } });
  assert.equal((await f.emit("session_stop", stopEvent("stop 1"))).continue, true);
  assert.equal((await f.emit("session_stop", stopEvent("stop 2"))).continue, true);
  assert.equal(await f.emit("session_stop", stopEvent("stop 3")), undefined);
  assert.equal(asked, 2);
  // A new human message opens a new chain.
  await f.emit("message_end", { message: { role: "user", content: "keep at it" } });
  await tick(12);
  assert.equal((await f.emit("session_stop", stopEvent("stop 4"))).continue, true);
});

test("an owner question is pending and the agent is asking: settle at once, never block the human", async () => {
  let asked = 0;
  const f = await session(() => { asked++; return { verdict: "continue", reasoning: "x", gaps: [], decisions: [], next: "y" }; });
  await f.tool({ op: "owner", question: "Which board revision do we target", why: "Only the owner knows the fleet" });
  assert.equal(await f.emit("session_stop", stopEvent("I need your call: which board revision do we target?")), undefined);
  assert.equal(asked, 0);
});

test("a v2 snapshot loads and migrates to v3 on session_start", async () => {
  const f = await session(() => "this is not JSON");
  await f.tool({ op: "owner", question: "Which board revision do we target", why: "Only the owner knows the fleet" });
  await f.slash("answer d1 Revision C");
  await f.tool({ op: "owner", question: "Ship without the second camera?", why: "cost" });
  // Slash answers defer to the thread judge (waiting_agent), never resolve
  // directly from free text.
  assert.deepEqual(f.state().decisions.map(d => d.status), ["waiting_agent", "waiting_owner"]);
  const v2 = JSON.parse(JSON.stringify(f.state()));
  for (const key of ["versions", "vision", "verifications", "authorizations", "control", "onboarding", "completion", "cycle", "obligations", "inputs", "reports", "goalId"]) delete v2[key];
  v2.version = 2;
  v2.decisions = v2.decisions.map(d => {
    const base = { id: d.id, question: d.question, why: d.why, options: d.options, seq: d.seq,
      ...(d.recommendation !== undefined ? { recommendation: d.recommendation } : {}),
      ...(d.nodeId !== undefined ? { nodeId: d.nodeId } : {}) };
    // v2 had no waiting_agent: an owner answer that the v3 thread judge
    // left with the agent serializes as v2's answered state.
    return d.status === "resolved" ? { ...base, status: "answered", answer: d.resolution.text } : d.answer ? { ...base, status: "answered", answer: d.answer } : { ...base, status: "open" };
  });
  f.pi.appendEntry("smart-todo-state", v2);
  await f.emit("session_start");
  const migrated = f.state();
  assert.equal(migrated.version, 3);
  assert.deepEqual(migrated.decisions.map(d => [d.id, d.status]), [["d1", "resolved"], ["d2", "waiting_owner"]]);
  assert.equal(migrated.decisions[0].resolution.by, "owner");
  assert.equal(migrated.decisions[0].thread.at(-1).text, "Revision C");
  assert.equal(migrated.decisions[1].whoMustAct, "owner");
  assert.ok(migrated.decisions[1].intentKey);
  assert.ok(migrated.versions);
  // The migrated waiting_owner decision still blocks the deterministic stop.
  assert.equal(await f.emit("session_stop", stopEvent("I stop and wait.")), undefined);
});

test("a waiting_agent decision does not block the deterministic stop; the agent's turn to act", async () => {
  const f = await session(() => "this is not JSON");
  await f.tool({ op: "owner", question: "Which board revision do we target", why: "Only the owner knows the fleet" });
  const clone = JSON.parse(JSON.stringify(f.state()));
  // The owner answered, but the thread judge left the follow-up to the agent.
  clone.decisions[0] = { ...clone.decisions[0], status: "waiting_agent", answer: "Revision C, but verify the pinout first",
    thread: [{ seq: clone.decisions[0].seq, role: "owner", text: "Revision C, but verify the pinout first", createdAt: "" }] };
  f.pi.appendEntry("smart-todo-state", clone);
  await f.emit("session_start");
  const out = await f.emit("session_stop", stopEvent("Stopping here."));
  assert.equal(out.continue, true, "waiting_agent is the agent's work, not an owner block");
});

test("paginated stop check is bounded per page: a hanging provider does not hold the stop hook (SHOULD-FIX 24)", async () => {
  const held = Promise.withResolvers();
  const f = await session(() => held.promise, { settings: { judgeTimeoutMs: 1000 } });
  // 25 due requirements exceed the 24-per-page cap, so the stop hook
  // pages; the first page's judge never settles.
  for (let i = 0; i < 25; i++) {
    const out = await f.tool({ op: "req_add", text: `Requirement ${i}`, quote: `req ${i}`, source: "goal" });
    assert.equal(out.isError, undefined, out.content[0].text);
  }
  const pending = f.emit("session_stop", stopEvent("Stopping here."));
  await tick();
  assert.ok(f.fire((t) => t.delay === 1000) >= 1, "the per-page timeout timer fires");
  const out = await pending;
  assert.equal(out, undefined, "hook returns on the page timeout instead of hanging");
  held.resolve({ verdict: "done", reasoning: "late", gaps: [], decisions: [] });
  await tick(4);
});

test("the hook is inert unless the root is in progress, and an aborted settle pass changes nothing", async () => {
  let asked = 0;
  const held = Promise.withResolvers();
  const f = await session(() => { asked++; return held.promise; });
  const abort = new AbortController();
  const pending = f.emit("session_stop", stopEvent("stop", { signal: abort.signal }));
  await tick();
  abort.abort();
  assert.equal(await pending, undefined);
  held.resolve({ verdict: "continue", reasoning: "late", gaps: [], decisions: [], next: "n" });
  await tick(12);
  assert.equal(f.state().verdicts.some(v => v.kind === "stop"), false);
  assert.equal(f.sent.filter(s => s.options?.triggerTurn).length <= 1, true, "no resume beyond the goal auto-start");
  await f.emit("goal_updated", { goal: { id: "g", objective: "native", status: "paused" } });
  asked = 0;
  assert.equal(await f.emit("session_stop", stopEvent("stop")), undefined);
  assert.equal(asked, 0);
});
