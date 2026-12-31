import assert from "node:assert/strict";
import test from "node:test";

const Q = await import("../src/questions.ts");
const { parseJudgeOutput } = await import("../src/judge.ts");
const { questionOf } = await import("./legacy-judge.mjs");

// The focused-question judge, without a session: what is asked, how the
// answers are aggregated by code, and how the calls are scheduled.

const requirement = (n, extra = {}) => ({ id: `R${n}`, text: `Requirement number ${n}`, ...extra });
const delivery = (count, extra = {}) => ({
	goal: "Make the detector run on the board",
	docs: [{ label: "Owner messages", text: "Get it going on the board." }, { label: "Agent's final message", text: "It runs at 12 fps." }],
	requirements: Array.from({ length: count }, (_, i) => requirement(i + 1)),
	subject: "the agent's final message", purpose: "the newest request of the owner", ...extra,
});
const spend = { calls: 1, inputTokens: 100, outputTokens: 10 };
const ok = (key, type, output, extra = {}) => ({ key, type, subject: key, tier: type === "audit" ? "deep" : "fast", state: "ok", output, ms: 5, queuedMs: 0, spend, ...extra });
const check = (id, status, missing) => ok(id, "requirement", { checks: [{ id, status, reasoning: `${id} is ${status}`, ...(missing ? { missing } : {}) }] }, { ids: [id] });
const none = (key) => ok(key, "audit", { finding: "none", reasoning: "Nothing." });
const gap = (key, title, purpose = "Because the result cannot be trusted without it") => ok(key, "audit", { finding: "gap", reasoning: `${key} found it`, gap: { title, purpose, acceptance: "Shown with evidence" } });
const AUDIT_KEYS = Q.AUDITS.map((a) => a.id);

/** Aggregate over a short ledger: every requirement checked, every audit asked. */
function judged(count, answers, extra = {}) {
	const d = delivery(count);
	const questions = Q.decompose(d, { judgement: "j1" });
	return Q.aggregate({ id: "j1", requirements: d.requirements, questions, answers, ...extra });
}
const allNone = (except = []) => AUDIT_KEYS.filter((k) => !except.includes(k)).map(none);

test("decomposition: a short ledger is checked in full, one question each, plus the seven audits", () => {
	const questions = Q.decompose(delivery(3), { judgement: "j1" });
	assert.deepEqual(questions.map((q) => q.key), ["R1", "R2", "R3", "M1", "M2", "M3", "M4", "M5", "M6", "M7"]);
	assert.deepEqual(questions.map((q) => q.tier), ["fast", "fast", "fast", "deep", "deep", "deep", "deep", "deep", "deep", "deep"]);
	assert.deepEqual(questions.map((q) => q.kind), ["requirement", "requirement", "requirement", ...Array(7).fill("audit")]);
	// Every question carries the same documents; only the question block differs.
	assert.equal(new Set(questions.map((q) => JSON.stringify(q.materials.docs))).size, 1);
	assert.equal(new Set(questions.map((q) => q.materials.question)).size, questions.length);
	for (const q of questions) {
		const read = questionOf(`===== YOUR QUESTION =====\n${q.materials.question}`);
		assert.equal(read.key, q.key);
		assert.equal(read.judgement, "j1");
		assert.equal(read.type, q.type);
	}
	assert.deepEqual(Q.decompose(delivery(2), { judgement: "j1", audits: ["M2", "M5"] }).map((q) => q.key), ["R1", "R2", "M2", "M5"]);
	assert.deepEqual(Q.decompose(delivery(4), { judgement: "j1", group: 3, audits: [] }).map((q) => [q.key, q.ids]), [["R1+R2+R3", ["R1", "R2", "R3"]], ["R4", ["R4"]]]);
});

test("every audit has a tight definition with one gap example and one no-gap example, and no two share a title", () => {
	assert.equal(Q.AUDITS.length, 7);
	assert.equal(new Set(Q.AUDITS.map((a) => a.name)).size, 7);
	for (const audit of Q.AUDITS) {
		assert.ok(audit.ask.length > 80 && audit.gapExample.length > 40 && audit.noGapExample.length > 40, audit.id);
		const [question] = Q.audits(delivery(1), { judgement: "j", audits: [audit.id] });
		assert.ok(question.materials.question.includes(audit.gapExample) && question.materials.question.includes(audit.noGapExample));
		assert.match(question.materials.question, /"finding": "none" \| "gap" \| "owner"/);
	}
});

test("scope: a long ledger is scoped first; what the newest request raised is always checked", () => {
	const long = delivery(30, { requirements: Array.from({ length: 30 }, (_, i) => requirement(i + 1, i >= 27 ? { recent: true } : {})) });
	assert.deepEqual(Q.decompose(long, { judgement: "j" }).map((q) => q.key), ["SCOPE", ...AUDIT_KEYS]);
	const scope = Q.scopeOf(long, "j");
	assert.equal(scope.tier, "fast");
	assert.match(scope.materials.question, /R28 \(from the newest request\): Requirement number 28/);
	assert.equal(Q.scopeOf(delivery(Q.SCOPE_ABOVE), "j"), undefined);
	const ids = (list) => list.map((r) => r.id);
	assert.deepEqual(ids(Q.dueRequirements(long, { asked: true, ids: ["R3", "R29", "R99"] })), ["R28", "R29", "R30", "R3"], "recent first, then what the scope answer named; unknown ids ignored");
	assert.deepEqual(ids(Q.dueRequirements(long, { asked: true })), ["R28", "R29", "R30"], "no scope answer: the newest request alone");
	assert.deepEqual(ids(Q.dueRequirements(delivery(30), { asked: true })), ["R25", "R26", "R27", "R28", "R29", "R30"], "nothing marked and no answer: the newest few");
	assert.deepEqual(ids(Q.dueRequirements(delivery(30), { asked: true, ids: [] })), [], "the scope answer named none");
	const all = Array.from({ length: 30 }, (_, i) => `R${i + 1}`);
	assert.equal(Q.dueRequirements(long, { asked: true, ids: all }).length, Q.MAX_REQUIREMENT_CHECKS);
});

test("aggregation table", async (t) => {
	await t.test("everything satisfied, no audit finding → done", () => {
		const j = judged(2, [check("R1", "satisfied"), check("R2", "satisfied"), ...allNone()]);
		assert.equal(j.verdict, "done");
		assert.deepEqual(j.satisfied, ["R1", "R2"]);
		assert.deepEqual([j.gaps, j.owner, j.failed, j.pending], [[], [], [], []]);
		assert.equal(j.methodOk, true);
	});
	await t.test("a requirement not satisfied → continue, the gap names the requirement and what is missing", () => {
		const j = judged(2, [check("R1", "not_satisfied", "No run on the board is shown"), check("R2", "satisfied"), ...allNone()]);
		assert.equal(j.verdict, "continue");
		assert.deepEqual(j.gaps.map((g) => [g.from, g.serves]), [["R1", ["R1"]]]);
		assert.match(`${j.gaps[0].title} ${j.gaps[0].purpose}`, /No run on the board is shown/);
		assert.deepEqual(j.unmet.map((u) => u.id), ["R1"]);
		assert.match(j.next, /R1|board/);
	});
	await t.test("an audit gap → continue, method not ok; audit gaps come before requirement gaps", () => {
		const j = judged(1, [check("R1", "not_satisfied", "Missing"), gap("M3", "Compare the outputs on both platforms"), ...allNone(["M3"])]);
		assert.equal(j.verdict, "continue");
		assert.deepEqual(j.gaps.map((g) => g.from), ["M3", "R1"]);
		assert.equal(j.methodOk, false);
	});
	await t.test("cannot tell → a gap that asks for the evidence; many of them are one piece of work", () => {
		const one = judged(1, [check("R1", "cannot_tell", "No passage mentions it"), ...allNone()]);
		assert.equal(one.verdict, "continue");
		assert.match(one.gaps[0].title, /^Show evidence for R1/);
		const many = judged(4, [1, 2, 3, 4].map((n) => check(`R${n}`, "cannot_tell")).concat(allNone()));
		assert.equal(many.gaps.length, 1);
		assert.match(many.gaps[0].title, /^Show evidence for 4 requirements/);
		assert.deepEqual(many.gaps[0].serves, ["R1", "R2", "R3", "R4"]);
	});
	await t.test("only owner items → owner", () => {
		const j = judged(1, [check("R1", "owner", "Only the owner can pick the supplier"), ok("M4", "audit", { finding: "owner", reasoning: "A purchase", gap: { title: "Buy the faster module?", purpose: "It doubles the cost" } }), ...allNone(["M4"])]);
		assert.equal(j.verdict, "owner");
		assert.equal(j.gaps.length, 0);
		assert.deepEqual(j.owner.map((o) => o.from).sort(), ["M4", "R1"]);
		assert.match(j.next, /^Ask the owner/);
	});
	await t.test("a gap beside an owner item → continue: the agent's work first", () => {
		const j = judged(1, [check("R1", "owner"), gap("M1", "Measure on the board itself"), ...allNone(["M1"])]);
		assert.equal(j.verdict, "continue");
		assert.equal(j.owner.length, 1);
	});
	await t.test("not in scope and waived requirements are never a gap", () => {
		const j = judged(2, [check("R1", "not_in_scope"), check("R2", "satisfied"), ...allNone()]);
		assert.equal(j.verdict, "done");
		assert.deepEqual(j.notJudged, ["R1"]);
		const d = delivery(30);
		const scoped = Q.aggregate({ id: "j", requirements: d.requirements, questions: [Q.scopeOf(d, "j"), ...Q.requirementChecks(d, [d.requirements[29]], { judgement: "j" }), ...Q.audits(d, { judgement: "j" })],
			answers: [ok("SCOPE", "scope", { in_scope: ["R30"], reasoning: "Only the last one is due." }), check("R30", "satisfied"), ...allNone()] });
		assert.equal(scoped.verdict, "done");
		assert.equal(scoped.notJudged.length, 29, "requirements the scope left out are recorded as not judged");
		assert.equal(scoped.findings.find((f) => f.question === "SCOPE").finding, "1 of 30");
	});
	await t.test("partial failure: a failed or timed-out question removes only itself and is recorded", () => {
		const failed = { key: "M2", type: "audit", subject: "cost accounting", tier: "deep", state: "failed", error: "invalid output", ms: 9, queuedMs: 0, spend };
		const timeout = { key: "R2", type: "requirement", subject: "R2", tier: "fast", state: "timeout", error: "judge timed out", ms: 9, queuedMs: 0, spend, ids: ["R2"] };
		const j = judged(2, [check("R1", "satisfied"), timeout, failed, ...allNone(["M2"])]);
		assert.equal(j.verdict, "done", "the others decide");
		assert.deepEqual(j.failed, [{ question: "R2", error: "judge timed out" }, { question: "M2", error: "invalid output" }]);
		assert.match(j.reasoning, /2 questions got no answer \(R2, M2\)/);
		assert.deepEqual(j.findings.filter((f) => ["failed", "timeout"].includes(f.finding)).map((f) => f.question).sort(), ["M2", "R2"]);
		assert.equal(Q.stopOutput(j).verdict, "done");
		assert.equal(Q.acceptanceOutput(j).achieved, false, "a node is never closed on an incomplete judgement");
		assert.match(Q.acceptanceOutput(j).reasoning, /Not closed: some questions got no answer/);
	});
	await t.test("questions still running are pending; with no usable answer there is no verdict", () => {
		const j = judged(1, [check("R1", "satisfied"), none("M1")]);
		assert.equal(j.verdict, "done");
		assert.deepEqual(j.pending, ["M2", "M3", "M4", "M5", "M6", "M7"]);
		assert.match(j.reasoning, /6 still running/);
		const nothing = judged(1, [{ key: "R1", type: "requirement", subject: "R1", tier: "fast", state: "failed", error: "judge failed", ms: 1, queuedMs: 0, spend, ids: ["R1"] }]);
		assert.equal(nothing.verdict, undefined);
		assert.equal(Q.stopOutput(nothing), undefined);
		assert.equal(Q.acceptanceOutput(nothing), undefined);
	});
	await t.test("owner-need: a gap the classifier gives to the owner becomes an owner item", () => {
		const answers = [check("R1", "not_satisfied", "Needs the production line stopped"), check("R2", "not_satisfied", "Not measured"), ...allNone(),
			ok("OWN1", "owner_need", { items: [{ n: 1, who: "owner", why: "Only the owner can stop the line" }, { n: 2, who: "agent", why: "A measurement" }] })];
		const j = judged(2, answers, { ownerRounds: { OWN1: [{ n: 1, from: "R1" }, { n: 2, from: "R2" }] } });
		assert.equal(j.verdict, "continue");
		assert.deepEqual(j.gaps.map((g) => g.from), ["R2"]);
		assert.deepEqual(j.owner.map((o) => [o.from, o.why]), [["R1", "Only the owner can stop the line"]]);
	});
	await t.test("at most twelve gaps; the rest is counted", () => {
		const j = judged(4, [1, 2, 3, 4].map((n) => check(`R${n}`, "not_satisfied", `Thing ${n} alpha${n} beta${n} gamma${n}`)).concat(AUDIT_KEYS.map((k, i) => gap(k, `Distinct work ${k} zeta${i} eta${i} theta${i}`, `Reason ${k} iota${i} kappa${i}`))));
		assert.equal(j.gaps.length, 11);
		const d = delivery(4);
		const more = Q.aggregate({ id: "j", requirements: [...d.requirements, requirement(5), requirement(6)], questions: Q.requirementChecks(delivery(6), delivery(6).requirements, { judgement: "j" }).concat(Q.audits(d, { judgement: "j" })),
			answers: [1, 2, 3, 4, 5, 6].map((n) => check(`R${n}`, "not_satisfied", `Thing ${n} alpha${n} beta${n} gamma${n}`)).concat(AUDIT_KEYS.map((k, i) => gap(k, `Distinct work ${k} zeta${i} eta${i} theta${i}`, `Reason ${k} iota${i} kappa${i}`))) });
		assert.equal(more.gaps.length, Q.MAX_JUDGEMENT_GAPS);
		assert.match(more.reasoning, /1 further gap not listed/);
		assert.deepEqual(more.gaps.slice(0, 7).map((g) => g.from), AUDIT_KEYS, "the audits' gaps are never the ones cut");
	});
});

test("dedupe: the same requirement or highly overlapping words are one gap", () => {
	const g = (from, title, purpose, serves) => ({ title, kind: "task", from, purpose, acceptance: "", ...(serves ? { serves } : {}) });
	const merged = Q.dedupeGaps([
		g("M3", "Compare the outputs of both platforms on the same images", "Speed without parity proves nothing"),
		g("M1", "Compare outputs of both platforms on the same images", "Speed without parity proves nothing at all"),
		g("R4", "Write the hand-off document", "The owner asked for it", ["R4"]),
		g("M7", "Produce the document for the hand-off", "No usable deliverable", ["R4"]),
		g("M2", "Account for every stage of the cost", "A stage may not belong to production"),
	]);
	assert.deepEqual(merged.map((x) => x.from), ["M3, M1", "R4, M7", "M2"]);
	assert.ok(Q.overlap(Q.tokens("对比两个平台的输出结果"), Q.tokens("对比两个平台的输出")) >= 0.6, "CJK text is compared by character pairs");
	assert.ok(Q.overlap(Q.tokens("measure power draw"), Q.tokens("write the report")) < 0.2);
});

test("stored findings: bounded, the decisive ones first and longest", () => {
	const findings = [
		{ question: "R1", subject: "R1", finding: "satisfied", reasoning: "x".repeat(900) },
		{ question: "M2", subject: "cost", finding: "failed", reasoning: "invalid output" },
		{ question: "M3", subject: "parity", finding: "gap", reasoning: "y".repeat(900) },
		...Array.from({ length: 80 }, (_, i) => ({ question: `R${i + 2}`, subject: `R${i + 2}`, finding: "not_in_scope", reasoning: "old" })),
	];
	const stored = Q.storedFindings(findings);
	assert.equal(stored.length, 64);
	assert.deepEqual(stored.slice(0, 3).map((f) => f.question), ["M3", "M2", "R1"]);
	assert.ok(stored[0].reasoning.length <= 400 && stored[0].reasoning.length > 300);
	assert.ok(stored[2].reasoning.length <= 160);
});

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

function harness(answer) {
	const clock = { t: 0 };
	const timers = new Map();
	let next = 1;
	const live = { fast: 0, deep: 0 }, peak = { fast: 0, deep: 0 }, order = [], open = new Map();
	const host = {
		now: () => clock.t,
		setTimeout: (callback, ms) => { const id = next++; timers.set(id, { callback, ms }); return id; },
		clearTimer: (id) => timers.delete(id),
		ask: (question, signal, info) => {
			order.push(question.key);
			live[question.tier]++;
			peak[question.tier] = Math.max(peak[question.tier], live[question.tier]);
			const gate = Promise.withResolvers();
			const finish = (result) => { if (!open.has(question.key)) return; open.delete(question.key); live[question.tier]--; gate.resolve(result); };
			open.set(question.key, (output) => finish(output === undefined
				? { dropped: [], error: "invalid output", spend, ms: 3 }
				: { output, dropped: [], spend, ms: 3, model: `stub/${question.tier}` }));
			signal.addEventListener("abort", () => finish({ dropped: [], error: "aborted", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, ms: 3 }));
			const auto = answer?.(question, info);
			if (auto !== undefined) queueMicrotask(() => open.get(question.key)?.(auto === null ? undefined : auto));
			return gate.promise;
		},
	};
	const fire = (ms) => { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.callback(); } };
	return { host, clock, timers, live, peak, order, open, fire };
}
const tick = async (n = 30) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
const satisfied = (q) => ({ checks: q.ids.map((id) => ({ id, status: "satisfied", reasoning: "ok" })) });
const quiet = (q) => (q.type === "requirement" ? satisfied(q) : q.type === "audit" ? { finding: "none", reasoning: "ok" } : q.type === "scope" ? { in_scope: [], reasoning: "ok" } : { items: [] });
const options = (extra = {}) => ({ id: "j1", parallel: { fast: 3, deep: 2 }, warm: true, timeoutMs: 1000, signal: new AbortController().signal, ...extra });

test("concurrency cap: each tier warms with one call, then never exceeds its cap", async () => {
	const h = harness();
	const run = Q.startJudgement(delivery(4), h.host, options());
	await tick();
	assert.deepEqual([...h.open.keys()].sort(), ["M1", "R1"], "one call per tier while the shared prefix is cold");
	h.open.get("R1")(satisfied({ ids: ["R1"] }));
	h.open.get("M1")({ finding: "none", reasoning: "ok" });
	await tick();
	assert.deepEqual([...h.open.keys()].sort(), ["M2", "M3", "R2", "R3", "R4"]);
	for (let round = 0; round < 20 && h.open.size > 0; round++) {
		for (const [key, release] of [...h.open]) release(key.startsWith("R") ? satisfied({ ids: [key] }) : { finding: "none", reasoning: "ok" });
		await tick();
	}
	const judgement = await run.done;
	assert.equal(judgement.verdict, "done");
	assert.deepEqual(h.peak, { fast: 3, deep: 2 });
	assert.equal(run.timing().calls, 11);
	assert.equal(run.timing().parallel, 5);
	const cold = harness(quiet);
	await Q.startJudgement(delivery(4), cold.host, options({ warm: false, parallel: { fast: 2, deep: 7 } })).done;
	assert.deepEqual(cold.peak, { fast: 2, deep: 7 }, "without warming every place is used at once");
});

test("exhaustive final check: no scope question, every requirement checked (BLOCKER 7)", () => {
	const d = delivery(30);
	const questions = Q.decompose(d, { judgement: "j1", exhaustive: true });
	assert.equal(questions.some((q) => q.key === "SCOPE"), false);
	assert.deepEqual(questions.filter((q) => q.type === "requirement").map((q) => q.key).sort(), d.requirements.map((r) => r.id).sort());
	assert.equal(Q.scopeOf(d, "j1", true), undefined);
	assert.equal(Q.dueRequirements(d, { asked: true, ids: ["R1"] }, true).length, 30);
});

test("provisional: a done verdict with failed/pending questions is not complete (BLOCKER 8)", () => {
	const failed = { key: "M2", type: "audit", subject: "cost accounting", tier: "deep", state: "failed", error: "invalid output", ms: 9, queuedMs: 0, spend };
	const j = judged(2, [check("R1", "satisfied"), check("R2", "satisfied"), failed, ...allNone(["M2"])]);
	assert.equal(j.verdict, "done");
	assert.equal(j.complete, false);
	assert.equal(Q.stopOutput(j).provisional, true);
	assert.equal(Q.stopOutput(j).complete, false);
	const pending = judged(1, [check("R1", "satisfied"), none("M1")]);
	assert.equal(pending.complete, false);
	assert.equal(pending.pending.length, 6);
});

test("a long ledger: the scope question runs first on the fast tier and decides which checks follow", async () => {
	const long = delivery(30, { requirements: Array.from({ length: 30 }, (_, i) => requirement(i + 1, i === 29 ? { recent: true } : {})) });
	const h = harness((q) => (q.type === "scope" ? { in_scope: ["R2", "R7"], reasoning: "The request builds on these." } : quiet(q)));
	const run = Q.startJudgement(long, h.host, options());
	const judgement = await run.done;
	assert.equal(h.order[0], "SCOPE");
	assert.deepEqual(h.order.filter((k) => k.startsWith("R")).sort(), ["R2", "R30", "R7"]);
	assert.equal(judgement.verdict, "done");
	assert.deepEqual(judgement.satisfied.sort(), ["R2", "R30", "R7"]);
	assert.equal(judgement.notJudged.length, 27);
	assert.deepEqual(run.questions.map((q) => q.key).filter((k) => !/^M/.test(k)).sort(), ["R2", "R30", "R7", "SCOPE"]);
	// The scope question failed: the newest request is still checked.
	const failed = harness((q) => (q.type === "scope" ? null : quiet(q)));
	const fallback = await Q.startJudgement(long, failed.host, options()).done;
	assert.deepEqual(failed.order.filter((k) => k.startsWith("R")), ["R30"]);
	assert.deepEqual(fallback.failed, [{ question: "SCOPE", error: "invalid output" }]);
	assert.equal(fallback.verdict, "done");
});

test("timeouts: a question's own timer removes only that question; the snapshot never waits", async () => {
	const h = harness((q) => (q.key === "M5" ? undefined : quiet(q)));
	const run = Q.startJudgement(delivery(1), h.host, options());
	await tick(200);
	assert.deepEqual([...h.open.keys()], ["M5"]);
	const partial = run.snapshot();
	assert.equal(partial.verdict, "done");
	assert.deepEqual(partial.pending, ["M5"]);
	h.fire(1000);
	const judgement = await run.done;
	assert.deepEqual(judgement.failed, [{ question: "M5", error: "timed out" }]);
	assert.equal(judgement.verdict, "done");
	assert.equal(run.answers().find((a) => a.key === "M5").state, "timeout");
});

test("abort: cancelling the judgement ends every call; nothing more is asked", async () => {
	const abort = new AbortController();
	const h = harness();
	const run = Q.startJudgement(delivery(3), h.host, options({ signal: abort.signal }));
	await tick();
	abort.abort();
	const judgement = await run.done;
	assert.equal(judgement.verdict, undefined);
	assert.equal(h.order.length, 2, "only the two warming calls were ever started");
});

test("owner-need: asked once over the requirement gaps, on the fast tier; audit findings stand as the evaluator gave them", async () => {
	const h = harness((q) => {
		if (q.key === "R1") return { checks: [{ id: "R1", status: "not_satisfied", reasoning: "r", missing: "The line must be stopped for the test" }] };
		if (q.key === "M2") return { finding: "gap", reasoning: "r", gap: { title: "Account for each stage", purpose: "A stage may be display only" } };
		if (q.type === "owner_need") return { items: [...q.materials.question.matchAll(/^(\d+)\. /gm)].map((m) => ({ n: Number(m[1]), who: "owner", why: "Only the owner can stop the line" })) };
		return quiet(q);
	});
	const run = Q.startJudgement(delivery(1), h.host, options());
	const judgement = await run.done;
	const rounds = h.order.filter((k) => k.startsWith("OWN"));
	assert.deepEqual(rounds, ["OWN1"]);
	assert.deepEqual(judgement.gaps.map((g) => g.from), ["M2"], "the audit's gap was not put to the classifier");
	assert.deepEqual(judgement.owner.map((o) => o.from), ["R1"]);
	assert.equal(judgement.verdict, "continue");
	const off = harness((q) => (q.key === "R1" ? { checks: [{ id: "R1", status: "not_satisfied", reasoning: "r", missing: "m" }] } : quiet(q)));
	await Q.startJudgement(delivery(1), off.host, options({ ownerNeed: false })).done;
	assert.equal(off.order.some((k) => k.startsWith("OWN")), false);
});

test("owner-need at the mark: the gaps known by then are classified without waiting for stragglers", async () => {
	const h = harness((q) => {
		if (q.key === "R1") return { checks: [{ id: "R1", status: "not_satisfied", reasoning: "r", missing: "m" }] };
		if (q.key === "M7") return undefined;
		if (q.type === "owner_need") return { items: [{ n: 1, who: "owner", why: "The owner's call" }] };
		return quiet(q);
	});
	const run = Q.startJudgement(delivery(1), h.host, options({ ownerNeedAfterMs: 17000 }));
	await tick(200);
	assert.equal(h.order.includes("OWN1"), false);
	h.fire(17000);
	await tick(200);
	assert.equal(h.order.includes("OWN1"), true);
	const partial = run.snapshot();
	assert.equal(partial.verdict, "owner", "what the stop hook reads at its deadline already has the owner's items sorted out");
	assert.deepEqual(partial.pending, ["M7"]);
	h.open.get("M7")({ finding: "none", reasoning: "ok" });
	assert.equal((await run.done).verdict, "owner");
	assert.equal(h.order.filter((k) => k.startsWith("OWN")).length, 1, "the same gap is never classified twice");
});

// ---------------------------------------------------------------------------
// The answers of the three question types
// ---------------------------------------------------------------------------

test("focused answers: short structured objects, tolerant of what a small model writes", () => {
	const question = (text) => ({ goal: "g", docs: [{ label: "Report", text: "The run reached 12 fps on the board." }], question: text });
	const req = question("Requirement R3: must run\nRequirement R4: must be fast");
	const good = parseJudgeOutput("requirement", JSON.stringify({ checks: [{ id: "R3", status: "satisfied", reasoning: "「12 fps on the board」" }, { id: "R4", status: "not_satisfied", reasoning: "slow", missing: "30 fps" }, { id: "R9", status: "satisfied", reasoning: "x" }] }), req);
	assert.equal(good.ok, true);
	assert.deepEqual(good.output.checks.map((c) => [c.id, c.status]), [["R3", "satisfied"], ["R4", "not_satisfied"]]);
	assert.ok(good.dropped.some((d) => d.includes("R9")), "an id the question did not ask about is dropped");
	// One flat object for a single requirement, wrapped in prose and a fence.
	const flat = parseJudgeOutput("requirement", "Here is my answer:\n```json\n{\"id\":\"R3\",\"status\":\"cannot_tell\",\"reasoning\":\"nothing says\"}\n```", question("Requirement R3: must run"));
	assert.deepEqual(flat.output.checks.map((c) => [c.id, c.status]), [["R3", "cannot_tell"]]);
	// An unescaped quote inside a string, as Qwen wrote them in run 2.
	const sloppy = parseJudgeOutput("audit", '{"finding": "gap", "reasoning": "The report says "done" but shows no run", "gap": {"title": "Show the run", "purpose": "No run is shown"}}', question("Question type: method audit"));
	assert.equal(sloppy.ok, true);
	assert.equal(sloppy.output.finding, "gap");
	assert.equal(sloppy.output.gap.title, "Show the run");
	assert.equal(parseJudgeOutput("requirement", JSON.stringify({ checks: [{ id: "R3", status: "maybe", reasoning: "x" }] }), question("Requirement R3: x")).ok, false, "an unknown status is no answer");
	assert.equal(parseJudgeOutput("audit", JSON.stringify({ finding: "gap", reasoning: "no title" }), question("q")).output.finding, "none", "a gap without a title is nothing to do");
	assert.equal(parseJudgeOutput("audit", "I think it is fine.", question("q")).ok, false);
	const owner = parseJudgeOutput("owner_need", JSON.stringify({ items: [{ n: 1, who: "owner", why: "money" }, { n: 2, who: "agent", why: "work" }, { n: "x", who: "owner" }] }), question("1. a\n2. b"));
	assert.deepEqual(owner.output.items.map((i) => [i.n, i.who]), [[1, "owner"], [2, "agent"]]);
	const scope = parseJudgeOutput("scope", JSON.stringify({ in_scope: ["R3", "R3", "R77", 5], reasoning: "the request repeats R3" }), question("R3: must run\nR4: must be fast"));
	assert.deepEqual(scope.output.in_scope, ["R3"]);
});

test("focused answers: JSON a small model broke is read field by field (run 3, Qwen)", () => {
	const question = (text) => ({ goal: "g", docs: [{ label: "Report", text: "The run reached 12 fps on the board." }], question: text });
	// Brackets closed in the wrong order.
	const swapped = parseJudgeOutput("requirement", '{"checks":[{"id":"R39","status":"not_satisfied","reasoning":"The agent itself lists 「six open items」 as \\"wrap-up\\".","missing":"The clean build was not re-measured; the hardware is unverified."]}}', question("Requirement R39: finish it"));
	assert.equal(swapped.ok, true);
	assert.deepEqual(swapped.output.checks.map((c) => [c.id, c.status, c.missing]), [["R39", "not_satisfied", "The clean build was not re-measured; the hardware is unverified."]]);
	assert.match(swapped.output.checks[0].reasoning, /six open items」 as "wrap-up"\.$/);
	assert.ok(swapped.dropped.some((d) => d.includes("malformed JSON")), "and the repair is on the record");
	// A stray quote after the colon.
	const stray = parseJudgeOutput("requirement", '{"checks":":[{"id":"R18","status":"not_satisfied","reasoning":"Never names the host.","missing":"The page must name the host."}]}', question("Requirement R18: name the host"));
	assert.deepEqual(stray.output.checks.map((c) => [c.id, c.status, c.reasoning, c.missing]), [["R18", "not_satisfied", "Never names the host.", "The page must name the host."]]);
	// A dangling comma and quote before the closing brace.
	const dangling = parseJudgeOutput("scope", '{"in_scope":["R33"],"reasoning":"Only R33 is due here; R1-R12 belong to earlier phases.","}', question("R33: breakdown\nR12: old"));
	assert.deepEqual(dangling.output.in_scope, ["R33"]);
	assert.match(dangling.output.reasoning, /^Only R33 is due here/);
	const audit = parseJudgeOutput("audit", '{"finding":"gap","reasoning":"Speed only: 「4.7x」.","gap":{"title":"Compare the outputs","purpose":"Parity is unproven","acceptance":"Same inputs, outputs compared"}]}', question("q"));
	assert.deepEqual([audit.output.finding, audit.output.gap.title, audit.output.gap.purpose, audit.output.gap.acceptance], ["gap", "Compare the outputs", "Parity is unproven", "Same inputs, outputs compared"]);
	const owner = parseJudgeOutput("owner_need", '{"items":[{"n":1,"who":"owner","why":"A purchase"},{"n":2,"who":"agent","why":"A measurement"}}', question("1. a\n2. b"));
	assert.deepEqual(owner.output.items.map((i) => [i.n, i.who, i.why]), [[1, "owner", "A purchase"], [2, "agent", "A measurement"]]);
	// Nothing recognisable is still no answer.
	assert.equal(parseJudgeOutput("requirement", '{"checks":[{"id":"R39","reasoning":"no status"]}}', question("Requirement R39: x")).ok, false);
	assert.equal(parseJudgeOutput("audit", "The delivery looks complete to me.", question("q")).ok, false);
});

test("acceptanceOutput normalizes method_ok and methodOk (review4 #7)", () => {
	const j = judged(1, [check("R1", "satisfied"), ...allNone(["M1", "M2", "M3", "M4", "M5", "M6"])]);
	const acc = Q.acceptanceOutput(j);
	assert.equal(acc.method_ok, acc.methodOk);
	assert.equal(Q.stopOutput(j).methodOk, acc.methodOk);
});
