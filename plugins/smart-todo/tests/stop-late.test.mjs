import assert from "node:assert/strict";
import test from "node:test";
import { started, tick } from "./fixture.mjs";
import { questionOf, scripted } from "./legacy-judge.mjs";

// The stop check as focused questions (#209, lab run 3): requirement checks on
// the fast tier, method audits on the deep tier, all in parallel inside the
// hook's 25 s. What is answered by then decides the stop MECHANICALLY; a
// question still running removes only itself and its late answer may resume
// the session ONCE, and never when the session settled to wait for the owner.

const LEDGER = { reasoning: "The owner wants it running on the board.", add: [{ text: "Must run on the Jetson", quote: "run on the Jetson" }], modify: [], waive: [], answers: [] };
const GOAL = "Make the detector run on the Jetson";
const FAST = { provider: "stub", id: "fast" };
const DEEP = { provider: "stub", id: "deep" };
// The default settings resolve the deep tier via @task and the fast tier via @smol.
const TWO_TIERS = { "@smol": FAST, "@task": DEEP };

const GAP = { finding: "gap", reasoning: "Only speed was compared: 「4.7x slower」, the results were never checked for parity.", gap: { title: "Compare the results on both boards", purpose: "Speed without parity proves nothing", acceptance: "Same images, labels and scores compared" } };
const OWNER = { finding: "owner", reasoning: "It doubles the unit cost.", gap: { title: "Buy the faster module?", purpose: "It doubles the unit cost." } };

async function session({ answers = {}, items = [], settings = {}, models = TWO_TIERS } = {}) {
	const f = await started({ raw: true, judge: scripted(answers, (kind) => (kind === "ledger" ? LEDGER : undefined)), settings, models }, GOAL, items);
	// Onboarding always commits at least one phase node; an empty item list
	// means "nothing open", so drop the fallback phase node.
	if (items.length === 0) await f.tool({ op: "drop", id: "t1", rationale: "fixture: no work nodes" });
	await tick(12);
	f.setIdle(false);
	await f.emit("agent_start");
	await tick(12);
	await f.emit("turn_start");
	return f;
}

const stopEvent = (text) => ({
	messages: [], turn_id: 0, session_id: "s", stop_hook_active: false, signal: new AbortController().signal,
	last_assistant_message: { role: "assistant", content: [{ type: "text", text }] },
});
const asked = (f) => f.calls.map((c) => ({ ...c, q: questionOf(c.user) })).filter((c) => c.q);
const resumes = (f, from = 0) => f.sent.slice(from).filter((s) => s.payload.customType === "smart-todo:resume");
const stopVerdicts = (f) => f.state().verdicts.filter((v) => v.kind === "stop");

async function settle(f) {
	await f.emit("agent_end", { messages: [] });
	f.setIdle(true);
}

/** Stop with the questions in `held` unanswered when the hook's 25 s run out. */
async function budgetOut(f, text = "All done.") {
	const pending = f.emit("session_stop", stopEvent(text));
	await tick(40);
	assert.equal(f.fire((t) => t.delay === 25000), 1, "the hook's budget");
	return pending;
}

test("tiers: requirement checks and the ledger on the fast list, method audits on the deep list; every question reads the same documents", async () => {
	const f = await session({ settings: { judgeThinkingFast: "low", judgeThinking: "high" } });
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined, "nothing found: the session settles");
	const calls = asked(f);
	assert.deepEqual(calls.map((c) => c.q.key).sort(), ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "R1"]);
	for (const call of calls) {
		const deep = call.q.type === "audit";
		assert.equal(call.model.id, deep ? "deep" : "fast", call.q.key);
		assert.equal(call.options.reasoning, deep ? "high" : "low", call.q.key);
	}
	const prefix = (c) => c.user.slice(0, c.user.lastIndexOf("===== YOUR QUESTION ====="));
	assert.equal(new Set(calls.map(prefix)).size, 1, "one shared, cacheable prefix");
	assert.equal(new Set(calls.map((c) => c.system)).size, 1, "and one system prompt");
	assert.equal(new Set(calls.map((c) => c.q.judgement)).size, 1, "one judgement id");
	// The confirmed plan already seeded R1, so no separate ledger-seed call
	// runs; the R1 requirement check itself is on the fast tier (loop above).
	assert.equal(f.calls.find((c) => c.kind === "ledger"), undefined, "plan requirement supersedes ledger seeding");
	// The verdict is computed, and says which question said what.
	const [verdict] = stopVerdicts(f);
	assert.match(verdict.conclusion, /^done/);
	assert.deepEqual(verdict.findings.map((x) => x.question).sort(), ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "R1"]);
	const r1 = verdict.findings.find((x) => x.question === "R1");
	assert.deepEqual({ question: r1.question, subject: r1.subject, finding: r1.finding, reasoning: r1.reasoning, type: r1.type }, { question: "R1", subject: "R1", finding: "satisfied", reasoning: "Nothing found.", type: "requirement" });
	assert.equal(typeof r1.ms, "number");
});

test("concurrency: each tier warms its prefix with one call, then fans out up to its cap", async () => {
	const open = new Map();
	let peak = { fast: 0, deep: 0 }, live = { fast: 0, deep: 0 };
	const first = { fast: undefined, deep: undefined };
	const hold = (q, call) => {
		const tier = call.model.id;
		live[tier]++;
		first[tier] ??= live[tier];
		peak[tier] = Math.max(peak[tier], live[tier]);
		const gate = Promise.withResolvers();
		open.set(q.key, () => { live[tier]--; gate.resolve(q.type === "audit" ? { finding: "none", reasoning: "ok" } : { checks: q.ids.map((id) => ({ id, status: "satisfied", reasoning: "ok" })) }); });
		return gate.promise;
	};
	const f = await session({ answers: { audit: hold, requirement: hold }, settings: { judgeParallel: 3 } });
	const pending = f.emit("session_stop", stopEvent("All done."));
	await tick(20);
	assert.deepEqual([...open.keys()].sort(), ["M1", "R1"], "one call per tier while its prefix is cold");
	const release = (key) => { const go = open.get(key); open.delete(key); go(); };
	release("M1");
	await tick(20);
	assert.deepEqual([...open.keys()].sort(), ["M2", "M3", "M4", "R1"], "then up to the cap of the deep tier");
	release("M2");
	await tick(20);
	assert.deepEqual([...open.keys()].sort(), ["M3", "M4", "M5", "R1"], "a finished call frees one place");
	for (let round = 0; round < 12 && open.size > 0; round++) {
		for (const key of [...open.keys()]) release(key);
		await tick(20);
	}
	assert.equal(await pending, undefined);
	assert.deepEqual(peak, { fast: 1, deep: 3 });
	assert.deepEqual(first, { fast: 1, deep: 1 });
	assert.equal(f.spend().timing.maxParallel, 4, "three audits and the requirement check at once");
});

test("a question that fails removes only itself: the others decide, and the failure is on the record", async () => {
	const f = await session({ answers: { M3: "this is not JSON", M4: GAP } });
	const out = await f.emit("session_stop", stopEvent("All done."));
	assert.equal(out.continue, true);
	assert.match(out.additionalContext, /1 question got no answer \(M3\)/);
	assert.match(out.additionalContext, /Next action: "Compare the results on both boards — done when: Same images, labels and scores compared"/);
	const [verdict] = stopVerdicts(f);
	assert.equal(verdict.findings.find((x) => x.question === "M3").finding, "failed");
	assert.equal(verdict.findings[0].question, "M4", "the decisive finding first");
	// `/smart-todo show` says which question said what, and the response times.
	const before = f.sent.length;
	await f.slash("show");
	const shown = f.sent.slice(before).map((x) => x.payload.content).join("\n");
	assert.match(shown, /v\d+ \(stop\) by question:\n {2}M4 gap — Only speed was compared/);
	assert.match(shown, / {2}M3 failed/);
	assert.match(shown, /judge \d+ calls · model/);
	assert.match(shown, /by question type:/);
	// Incomplete (M3 failed): the gap stays provisional, no authoritative node.
	assert.equal(f.state().nodes.some((n) => n.title === "Compare the results on both boards"), false);
	assert.equal(f.state().provisionalFindings.some((x) => x.type === "gap" && x.raw.title === "Compare the results on both boards"), true);
});

test("every question failed: the deterministic check decides", async () => {
	const f = await session({ answers: { audit: "no", requirement: "no" }, items: [{ title: "Benchmark on the board" }] });
	const out = await f.emit("session_stop", stopEvent("Stopping here."));
	assert.equal(out.continue, true);
	assert.match(out.additionalContext, /The judge was not available/);
});

test("budget: answered questions say done at 25 s → the session settles; a late gap resumes it ONCE", async () => {
	const held = Promise.withResolvers();
	const f = await session({ answers: { M7: () => held.promise } });
	assert.equal(await budgetOut(f), undefined, "decided on what was answered");
	assert.match(stopVerdicts(f)[0].conclusion, /^provisional done/);
	assert.match(f.state().verdicts.at(-1).reasoning, /1 still running \(M7\)/);
	await settle(f);
	const before = f.sent.length;
	held.resolve(GAP);
	await tick(20);
	const sent = resumes(f, before);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { triggerTurn: true });
	assert.match(sent[0].payload.content, /Do not stop yet/);
	assert.match(sent[0].payload.content, /never checked for parity/);
	assert.equal(f.state().nodes.some((n) => n.title === "Compare the results on both boards" && n.status === "proposed"), true);
	assert.deepEqual(stopVerdicts(f).map((v) => v.conclusion.split(/[: ]/)[0]), ["provisional", "continue"]);
	assert.equal(f.spend().timing.judgement.n, 1, "one judgement, timed as a whole");
});

test("budget: the late answers add nothing → final still lands through the reducer, no duplicate message", async () => {
	const held = Promise.withResolvers();
	const f = await session({ answers: { M7: () => held.promise } });
	assert.equal(await budgetOut(f), undefined);
	await settle(f);
	const before = f.sent.length;
	held.resolve({ finding: "none", reasoning: "A usable deliverable is there." });
	await tick(20);
	assert.deepEqual(f.sent.slice(before), [], "duplicate notification suppressed");
	// BLOCKER 8: an unchanged COMPLETE final must go through the final
	// reducer (shared judgementId) instead of being discarded: a second
	// verdict lands and any provisional findings are cleared.
	assert.equal(stopVerdicts(f).length, 2);
	assert.match(stopVerdicts(f)[1].conclusion, /^done/);
	assert.equal(f.state().provisionalFindings.length, 0);
	assert.equal(f.spend().calls >= 8, true, "the late call is still charged (8 stop questions, no separate ledger seed)");
});

test("budget: settled for the owner → a late gap is shown and stored, never resumed", async () => {
	const held = Promise.withResolvers();
	const f = await session({ answers: { M1: OWNER, M7: () => held.promise } });
	const start = f.sent.length;
	assert.equal(await budgetOut(f, "Here is where we are."), undefined);
	assert.equal(f.sent.slice(start).filter((s) => s.payload.customType === "smart-todo:owner").length, 1);
	await settle(f);
	const shown = f.sent.length;
	held.resolve(GAP);
	await tick(20);
	assert.equal(resumes(f, start).length, 0, "a late `continue` never overrides an owner hand-off");
	const cards = f.sent.slice(shown);
	assert.deepEqual(cards.map((s) => s.payload.customType), ["smart-todo:second-opinion"]);
	assert.equal(cards[0].payload.excludeFromContext, true);
	assert.equal(cards[0].options, undefined, "never starts a turn");
	assert.match(cards[0].payload.content, /Late findings: .*not started — waiting for the owner/);
	assert.match(cards[0].payload.content, /"Compare the results on both boards"/);
	assert.equal(f.state().nodes.find((n) => n.title === "Compare the results on both boards").status, "proposed");
	assert.deepEqual(f.state().decisions.map((d) => d.status), ["waiting_owner"]);
});

test("budget: stale late results are audit-only — no resume, no node, no decision", async () => {
	for (const interrupt of ["human", "run"]) {
		const held = Promise.withResolvers();
		const f = await session({ answers: { M7: () => held.promise } });
		assert.equal(await budgetOut(f), undefined);
		await settle(f);
		const verdictsBefore = stopVerdicts(f).length;
		if (interrupt === "human") await f.emit("message_end", { message: { role: "user", content: "Actually, look at the camera first." } });
		else { f.setIdle(false); await f.emit("agent_start"); }
		const before = f.sent.length;
		held.resolve(GAP);
		await tick(20);
		assert.equal(resumes(f, before).length, 0, interrupt);
		// BLOCKER 9: a late result superseded by newer input / a new run is
		// audit-only — it must not create gaps or decisions on the map.
		assert.equal(f.state().nodes.some((n) => n.title === "Compare the results on both boards"), false, interrupt);
		assert.equal(stopVerdicts(f).length, verdictsBefore, interrupt);
	}
});

test("budget: a gap known at 25 s continues at once; the late rest never resumes a second time", async () => {
	const held = Promise.withResolvers();
	const f = await session({ answers: { M2: GAP, M7: () => held.promise } });
	const out = await budgetOut(f);
	assert.equal(out.continue, true);
	const before = f.sent.length;
	held.resolve({ finding: "gap", reasoning: "No report.", gap: { title: "Write the report", purpose: "The owner asked for one", acceptance: "A report exists" } });
	await tick(20);
	assert.equal(resumes(f, before).length, 0);
	assert.equal(f.state().nodes.some((n) => n.title === "Write the report" && n.status === "proposed"), true);
});

test("a session switch cancels the questions still running; nothing is applied", async () => {
	const held = Promise.withResolvers();
	const f = await session({ answers: { M7: () => held.promise } });
	assert.equal(await budgetOut(f), undefined);
	const call = asked(f).find((c) => c.q.key === "M7");
	assert.equal(call.signal.aborted, false, "still running in the background");
	await f.emit("session_shutdown");
	assert.equal(call.signal.aborted, true);
	const verdicts = stopVerdicts(f).length;
	held.resolve(GAP);
	await tick(20);
	assert.equal(stopVerdicts(f).length, verdicts);
});

test("the removed second-opinion switch changes nothing", async () => {
	const f = await session({ settings: { stopSecondOpinion: true } });
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined);
	await tick(20);
	assert.equal(asked(f).length, 8, "one pass of questions, no second run on another tier");
});

test("response time: what the main agent waited for is booked as blocking, per question type and model", async () => {
	let clock;
	const slow = (q) => { clock.t += 300; return q.type === "audit" ? (q.key === "M4" ? GAP : { finding: "none", reasoning: "ok" }) : { checks: q.ids.map((id) => ({ id, status: "satisfied", reasoning: "ok" })) }; };
	const f = await session({ answers: { audit: (q) => slow(q), requirement: (q) => slow(q) } });
	clock = f.clock;
	const waited = f.spend().timing?.blockingMs ?? 0;
	await f.emit("session_stop", stopEvent("All done."));
	const timing = f.spend().timing;
	assert.equal(timing.blockingMs - waited, 2400, "eight questions of 300 ms on the stub clock, all inside the hook");
	assert.equal(timing.byType.audit.n, 7);
	assert.equal(timing.byType.requirement.n, 1);
	assert.equal(timing.byModel["stub/deep"].n, 7);
	assert.equal(timing.blockingN >= 1, true);
	assert.match(String(f.statuses.at(-1)?.[1] ?? ""), /judge \d+ calls · .*blocked main \d/);
	assert.equal(timing.judgement.n, 1);
});

test("a long ledger: the final check is exhaustive — every due requirement is checked, no scope selection", async () => {
	const texts = ["Run on the board", "Keep x86 working", "Reach thirty fps", "Report per-stage timings", "Use the release build", "Write the hand-off note"];
	const later = { reasoning: "A new request.", add: [{ text: "Add a power measurement", quote: "measure the power" }], modify: [], waive: [], answers: [] };
	const f = await started({
		raw: true, models: TWO_TIERS,
		judge: scripted({ scope: (q) => ({ in_scope: ["R3"], reasoning: `asked about ${q.ids.length}` }) }, (kind) => (kind === "ledger" ? later : undefined)),
	}, GOAL, []);
	// Onboarding already seeded R1 (the goal); the six ledger requirements
	// become R2..R7, and the prompt below adds R8 via the ledger judge.
	await f.tool({ op: "drop", id: "t1", rationale: "fixture: no work nodes" });
	for (const text of texts) await f.tool({ op: "req_add", text, quote: text, source: "goal" });
	await tick(12);
	f.setIdle(false);
	await f.emit("agent_start");
	await tick(12);
	await f.emit("message_end", { message: { role: "user", content: "Also measure the power draw, please measure the power." } });
	await f.emit("before_agent_start", { reason: "prompt", prompt: "Also measure the power draw, please measure the power.", systemPrompt: [] });
	await tick(20);
	const open = f.state().requirements.filter((r) => r.status === "open").map((r) => r.id);
	assert.ok(open.length > 4 && open.includes("R8"), `open requirements: ${open.join(",")}`);
	await f.emit("turn_start");
	assert.equal(await f.emit("session_stop", stopEvent("All done.")), undefined);
	const calls = asked(f);
	// Exhaustive final check (BLOCKER 7): no scope question may omit older
	// requirements — every open requirement gets its own check.
	assert.equal(calls.some((c) => c.q.key === "SCOPE"), false);
	assert.deepEqual(calls.filter((c) => c.q.type === "requirement").map((c) => c.q.key).sort(), open.sort(), "every due requirement is checked");
	const verdict = stopVerdicts(f).at(-1);
	assert.equal(verdict.findings.some((x) => x.question === "SCOPE"), false);
});
