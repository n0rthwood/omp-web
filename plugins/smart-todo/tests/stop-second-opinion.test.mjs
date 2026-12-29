import assert from "node:assert/strict";
import test from "node:test";
import { started, tick } from "./fixture.mjs";

// The two-tier judge and the stop second opinion (#209, lab run 2): the fast
// judge answers inside the hook; whenever it does not say `continue`, the deep
// judge gets the same materials in the background and may resume ONCE.

const LEDGER = { reasoning: "The owner wants it running on the board.", add: [{ text: "Must run on the Jetson", quote: "run on the Jetson" }], modify: [], waive: [], answers: [] };
const GOAL = "Make the detector run on the Jetson";
const FAST = { provider: "stub", id: "fast" };
const DEEP = { provider: "stub", id: "deep" };
const TWO_TIERS = { "@smol": FAST, "@judge": DEEP };

const DONE = { verdict: "done", reasoning: "Fast: everything asked for is delivered.", gaps: [], decisions: [] };
const OWNER = {
	verdict: "owner", reasoning: "Fast: only a cost trade-off is left.", gaps: [],
	decisions: [{ question: "Buy the faster module?", why: "It doubles the unit cost.", options: ["Buy", "Stay"], recommendation: "Buy" }],
};
const CONTINUE = {
	verdict: "continue", reasoning: "Deep: only speed was compared, the results were never checked for parity.",
	gaps: [{ title: "Compare the results on both boards", kind: "task", from: "R1, C3", purpose: "Speed without parity proves nothing", acceptance: "Same images, labels and scores compared" }],
	decisions: [], next: "Dispatch the parity comparison.",
};

/** `fast` / `deep`: what each tier's stop judge answers (a value, or a function returning a value or a promise). */
async function session({ fast, deep, items = [], settings = {}, models = TWO_TIERS } = {}) {
	const answer = (source, user, call) => (typeof source === "function" ? source(user, call) : source);
	const judge = (kind, user, call) => {
		if (kind === "ledger") return LEDGER;
		if (kind !== "stop") return undefined;
		return call.model.id === "fast" ? answer(fast, user, call) : answer(deep, user, call);
	};
	const f = await started({ judge, settings, models }, GOAL, items);
	await tick(12);
	f.setIdle(false);
	// The ledger is seeded at the first run start (held until then, see live#3).
	await f.emit("agent_start");
	await tick(12);
	await f.emit("turn_start");
	return f;
}

const stopEvent = (text) => ({
	messages: [], turn_id: 0, session_id: "s", stop_hook_active: false, signal: new AbortController().signal,
	last_assistant_message: { role: "assistant", content: [{ type: "text", text }] },
});

const stops = (f, id) => f.calls.filter((c) => c.kind === "stop" && (id === undefined || c.model.id === id));
const resumes = (f, from = 0) => f.sent.slice(from).filter((s) => s.payload.customType === "smart-todo:resume");

/** The run ends and the session goes idle, as after a settled stop. */
async function settle(f) {
	await f.emit("agent_end", { messages: [] });
	f.setIdle(true);
}

test("tiers: the stop check and the ledger run on the fast list with its thinking level, the second opinion on the deep list", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: DONE, deep: () => held.promise, settings: { judgeThinkingFast: "low", judgeThinking: "high" } });
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined, "the fast verdict decides the hook");
	await tick(12);
	const [fast] = stops(f, "fast");
	const [deep] = stops(f, "deep");
	assert.ok(fast && deep);
	assert.equal(fast.options.reasoning, "low");
	assert.equal(deep.options.reasoning, "high");
	assert.equal(deep.user, fast.user, "the same materials");
	assert.deepEqual(f.calls.filter((c) => c.kind === "ledger").map((c) => c.model.id), ["fast"], "the ledger is a fast question");
	assert.equal(f.calls.find((c) => c.kind === "ledger").options.reasoning, "low");
	held.resolve(DONE);
	await tick(12);
});

test("fast done → deep continue: resume ONCE when the session is idle", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: DONE, deep: () => held.promise });
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(f);
	await tick(12);
	assert.equal(stops(f, "deep").length, 1);
	const before = f.sent.length;
	held.resolve(CONTINUE);
	await tick(12);
	const sent = resumes(f, before);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { triggerTurn: true });
	assert.match(sent[0].payload.content, /Do not stop yet/);
	assert.match(sent[0].payload.content, /only speed was compared/);
	assert.match(sent[0].payload.content, /Next action: "Dispatch the parity comparison\."/);
	const state = f.state();
	assert.equal(state.nodes.some((n) => n.title === "Compare the results on both boards" && n.status === "proposed"), true);
	assert.deepEqual(state.verdicts.filter((v) => v.kind === "stop").map((v) => v.conclusion.split(":")[0].split(" ")[0]), ["done", "continue"]);
});

test("fast done → deep done: nothing happens", async () => {
	const f = await session({ fast: DONE, deep: { ...DONE, reasoning: "Deep: agreed." } });
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(f);
	const before = f.sent.length;
	await tick(12);
	assert.equal(stops(f, "deep").length, 1);
	assert.deepEqual(f.sent.slice(before), [], "no resume, no card");
	assert.equal(f.state().verdicts.filter((v) => v.kind === "stop").length, 2, "the second opinion is on the record");
	assert.equal(f.spend().calls >= 3, true, "and charged");
});

test("live#2 fast owner → deep continue: the session keeps waiting for the owner; the gaps are shown and stored as proposed nodes, no resume", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: OWNER, deep: () => held.promise });
	const before = f.sent.length;
	assert.equal(await f.emit("session_stop", stopEvent("Here is where we are.")), undefined);
	assert.equal(f.sent.slice(before).filter((s) => s.payload.customType === "smart-todo:owner").length, 1);
	await settle(f);
	await tick(12);
	const shown = f.sent.length;
	held.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f, before).length, 0, "a deep `continue` never overrides an owner hand-off");
	const cards = f.sent.slice(shown);
	assert.deepEqual(cards.map((s) => s.payload.customType), ["smart-todo:second-opinion"]);
	assert.equal(cards[0].payload.display, true);
	assert.equal(cards[0].payload.excludeFromContext, true);
	assert.equal(cards[0].options, undefined, "never starts a turn");
	assert.match(cards[0].payload.content, /Second opinion: the expert would also still do the following \(not started — waiting for the owner\)/);
	assert.match(cards[0].payload.content, /t1 "Compare the results on both boards"/);
	const gap = f.state().nodes.find((n) => n.title === "Compare the results on both boards");
	assert.equal(gap.status, "proposed", "picked up after the owner answers");
	assert.deepEqual(f.state().decisions.map((d) => d.status), ["open"], "the owner decision stays open");
	assert.equal(f.state().verdicts.filter((v) => v.kind === "stop").length, 2, "the second opinion is on the record");
});

test("live#2 fast call failed and the fallback settled on an owner question → deep continue does not resume", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: "this is not JSON", deep: () => held.promise, items: [{ title: "Benchmark on the board", purpose: "Know whether it is fast enough" }] });
	const before = f.sent.length;
	assert.equal(await f.emit("session_stop", stopEvent("I measured it. Which board revision do you want me to target?")), undefined);
	assert.deepEqual(f.state().decisions.map((d) => d.status), ["open"], "the fallback put the question on the record");
	await settle(f);
	await tick(12);
	held.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f, before).length, 0);
	assert.equal(f.sent.slice(before).filter((s) => s.payload.customType === "smart-todo:second-opinion").length, 1);
	assert.equal(f.state().nodes.find((n) => n.title === "Compare the results on both boards").status, "proposed");
});

test("live#2 fast call failed and the fallback found no owner question → deep continue may resume once", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: "this is not JSON", deep: () => held.promise });
	const before = f.sent.length;
	assert.equal(await f.emit("session_stop", stopEvent("Stopping here.")), undefined, "no open work: the fallback settles");
	await settle(f);
	await tick(12);
	held.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f, before).length, 1);
	assert.equal(f.sent.slice(before).filter((s) => s.payload.customType === "smart-todo:second-opinion").length, 0);
});

test("live#2 an owner question after the human answered: a stale second opinion shows nothing", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: OWNER, deep: () => held.promise });
	assert.equal(await f.emit("session_stop", stopEvent("Here is where we are.")), undefined);
	await settle(f);
	await tick(12);
	await f.prompt("Buy the faster module.");
	await tick(12);
	const before = f.sent.length;
	held.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f, before).length, 0);
	assert.equal(f.sent.slice(before).filter((s) => s.payload.customType === "smart-todo:second-opinion").length, 0);
});

test("fast done → deep owner: the decisions are filed and the owner card is shown, no resume", async () => {
	const f = await session({ fast: DONE, deep: { ...OWNER, reasoning: "Deep: the owner has to choose." } });
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(f);
	const before = f.sent.length;
	await tick(12);
	assert.deepEqual(f.state().decisions.map((d) => [d.question, d.status]), [["Buy the faster module?", "open"]]);
	const cards = f.sent.slice(before).filter((s) => s.payload.customType === "smart-todo:owner");
	assert.equal(cards.length, 1);
	assert.equal(cards[0].payload.excludeFromContext, true);
	assert.match(cards[0].payload.content, /d1: "Buy the faster module\?"/);
	assert.equal(resumes(f, before).length, 0);
});

test("fast owner → deep owner with the same question: one card, not two", async () => {
	const f = await session({ fast: OWNER, deep: { ...OWNER, reasoning: "Deep: agreed, it is the owner's call." } });
	const before = f.sent.length;
	assert.equal(await f.emit("session_stop", stopEvent("Here is where we are.")), undefined);
	await settle(f);
	await tick(12);
	assert.equal(stops(f, "deep").length, 1);
	assert.equal(f.sent.slice(before).filter((s) => s.payload.customType === "smart-todo:owner").length, 1);
	assert.equal(f.state().decisions.length, 1);
});

test("no resume when a newer human message arrived, nor while a run is active", async () => {
	const a = Promise.withResolvers();
	const fa = await session({ fast: DONE, deep: () => a.promise });
	assert.equal(await fa.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(fa);
	await tick(12);
	await fa.emit("message_end", { message: { role: "user", content: "Actually, look at the camera first." } });
	const before = fa.sent.length;
	a.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(fa, before).length, 0);
	assert.equal(fa.state().nodes.some((n) => n.title === "Compare the results on both boards"), true, "the verdict itself is still applied");

	const b = Promise.withResolvers();
	const fb = await session({ fast: DONE, deep: () => b.promise });
	assert.equal(await fb.emit("session_stop", stopEvent("All done.")), undefined);
	await tick(12);
	// No agent_end, not idle: a run is still streaming.
	const sent = fb.sent.length;
	b.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(fb, sent).length, 0);
});

test("fast done with open work: the hook continues at once, the deep verdict is applied without a second resume", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: DONE, deep: () => held.promise, items: [{ title: "Benchmark on the board", purpose: "Know whether it is fast enough" }] });
	const out = await f.emit("session_stop", stopEvent("All done."));
	assert.equal(out.continue, true);
	assert.match(out.additionalContext, /considers the goal done/);
	await settle(f);
	await tick(12);
	const before = f.sent.length;
	held.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f, before).length, 0, "this stop was already continued");
	assert.equal(f.state().nodes.some((n) => n.title === "Compare the results on both boards"), true);
});

test("skipped when both tiers resolve to the same model, when switched off, and when the fast judge says continue", async () => {
	// Only the deep list resolves: the fast tier falls back to it.
	const same = await session({ fast: DONE, deep: DONE, models: { "@judge": DEEP } });
	assert.equal(await same.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(same);
	await tick(12);
	assert.equal(stops(same).length, 1);
	assert.equal(stops(same)[0].model.id, "deep");

	// Two specs, one model.
	const alias = await session({ fast: DONE, deep: DONE, models: { "@smol": DEEP, "@judge": DEEP } });
	assert.equal(await alias.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(alias);
	await tick(12);
	assert.equal(stops(alias).length, 1);

	const off = await session({ fast: DONE, deep: CONTINUE, settings: { stopSecondOpinion: false } });
	assert.equal(await off.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(off);
	await tick(12);
	assert.equal(stops(off, "deep").length, 0);
	assert.equal(resumes(off).length, 0);

	const go = await session({ fast: { ...CONTINUE, reasoning: "Fast: not there yet." }, deep: DONE });
	assert.equal((await go.emit("session_stop", stopEvent("Stopping."))).continue, true);
	await tick(12);
	assert.equal(stops(go, "deep").length, 0);
});

test("maxStopContinues bounds the second-opinion chain", async () => {
	const f = await session({ fast: DONE, deep: CONTINUE, settings: { maxStopContinues: 1 } });
	assert.equal(await f.emit("session_stop", stopEvent("stop 1")), undefined);
	await settle(f);
	await tick(12);
	assert.equal(resumes(f).length, 1, "the deep judge resumed the session once");
	// The resumed run stops again: the chain is spent, nobody is asked.
	f.setIdle(false);
	await f.emit("agent_start");
	const asked = stops(f).length;
	assert.equal(await f.emit("session_stop", stopEvent("stop 2")), undefined);
	await settle(f);
	await tick(12);
	assert.equal(stops(f).length, asked);
	assert.equal(resumes(f).length, 1);
});

test("cancelled on a session switch: the deep call is aborted and its verdict never applied", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: DONE, deep: () => held.promise });
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined);
	await settle(f);
	await tick(12);
	const [deep] = stops(f, "deep");
	assert.equal(deep.signal.aborted, false);
	await f.emit("session_switch");
	assert.equal(deep.signal.aborted, true);
	const before = f.sent.length;
	held.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f, before).length, 0);
	assert.equal(f.state().nodes.some((n) => n.title === "Compare the results on both boards"), false);
	assert.equal(f.state().verdicts.filter((v) => v.kind === "stop").length, 1, "only the fast verdict is on the record");
});

test("fast judge failed: the deep judge is asked and may resume", async () => {
	const held = Promise.withResolvers();
	const f = await session({ fast: "this is not JSON", deep: () => held.promise });
	assert.equal(await f.emit("session_stop", stopEvent("Stopping here.")), undefined, "no open work: the deterministic check settles");
	await settle(f);
	await tick(12);
	assert.equal(stops(f, "deep").length, 1);
	held.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f).length, 1);
});

test("fast judge timed out: the deep judge is asked too, and two late continues resume only once", async () => {
	const fastHeld = Promise.withResolvers();
	const deepHeld = Promise.withResolvers();
	const f = await session({ fast: () => fastHeld.promise, deep: () => deepHeld.promise });
	const pending = f.emit("session_stop", stopEvent("Stopping here."));
	await tick();
	assert.equal(f.fire((t) => t.delay === 25000), 1);
	assert.equal(await pending, undefined);
	await settle(f);
	await tick(12);
	assert.equal(stops(f, "deep").length, 1);
	const before = f.sent.length;
	deepHeld.resolve(CONTINUE);
	await tick(12);
	assert.equal(resumes(f, before).length, 1);
	// The fast call lands after the resume: applied, never a second resume.
	fastHeld.resolve({ ...CONTINUE, reasoning: "Fast, late: not there yet.", gaps: [] });
	await tick(12);
	assert.equal(resumes(f, before).length, 1);
});

test("what the judge considers satisfied is shown, never applied; the judge sees claims, not ledger facts", async () => {
	const verdict = {
		...CONTINUE,
		satisfied: ["R1", "R9"],
		unmet: [{ id: "R1", why: "contradicts itself on purpose" }],
	};
	const f = await session({ fast: verdict, deep: DONE });
	const out = await f.emit("session_stop", stopEvent("It runs on the Jetson now, measured on the board."));
	assert.equal(out.continue, true);
	assert.match(out.additionalContext, /Judge considers satisfied: R1 — not yet claimed\. If you agree, claim each with req_met \{id,evidence\}/);
	assert.doesNotMatch(out.additionalContext, /R9/, "an id that is not in the ledger is ignored");
	assert.match(out.additionalContext, /Judge considers unmet:\n- R1: "contradicts itself on purpose"/);
	assert.equal(f.state().requirements.find((r) => r.id === "R1").status, "open", "the agent must claim it with req_met");

	// Once the agent claims it, the stop judge sees the claim and its evidence — and no longer a suggestion to claim it.
	const met = await f.tool({ op: "req_met", id: "R1", evidence: "ran 500 frames on the board" });
	assert.equal(met.isError, undefined, met.content?.[0]?.text);
	const again = await f.emit("session_stop", stopEvent("Claimed."));
	const call = stops(f, "fast").at(-1);
	assert.match(call.user, /R1 \[agent-claimed met\] Must run on the Jetson/);
	assert.match(call.user, /===== DOCUMENT 2: What the agent has claimed as evidence =====\nR1: ran 500 frames on the board/);
	assert.doesNotMatch(call.user, /\[met\]|\[open\]/);
	assert.doesNotMatch(again.additionalContext, /Judge considers satisfied/);
});
