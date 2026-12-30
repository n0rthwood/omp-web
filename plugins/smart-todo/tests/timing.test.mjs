import assert from "node:assert/strict";
import test from "node:test";

const T = await import("../src/timing.ts");

// Judge response-time accounting: bounded histograms per question type and
// per model, what the main agent was held up for, and the lag of async verdicts.

test("calls are booked per question type and per model; blocking time is wall-clock, not the sum", () => {
	let t = T.addCalls(undefined, [{ type: "ledger", model: "local/fast", ms: 900 }], 900);
	t = T.addCalls(t, [
		{ type: "requirement", model: "local/fast", ms: 3000 }, { type: "requirement", model: "local/fast", ms: 5000 },
		{ type: "audit", model: "local/deep", ms: 7000 }, { type: "audit", model: "local/deep", ms: 30000 },
	]);
	t = T.addCalls(t, [], 12000); // the stop check held the main agent for 12 s while 45 s of model time ran in parallel
	assert.equal(t.modelMs, 45900);
	assert.equal(t.blockingMs, 12900);
	assert.equal(t.blockingN, 2);
	assert.deepEqual(Object.keys(t.byType).sort(), ["audit", "ledger", "requirement"]);
	assert.deepEqual([t.byType.audit.n, t.byType.audit.totalMs, t.byType.audit.maxMs], [2, 37000, 30000]);
	assert.deepEqual([t.byModel["local/fast"].n, t.byModel["local/deep"].n], [3, 2]);
	assert.equal(T.isTiming(t), true);
	assert.equal(T.isTiming(JSON.parse(JSON.stringify(t))), true, "survives the journal");
});

test("percentiles come from a fixed log-scale histogram and never exceed the maximum", () => {
	let t;
	for (const ms of [300, 400, 450, 900, 1500, 1800, 3000, 3500, 7000, 20000]) t = T.addCalls(t, [{ type: "audit", ms }]);
	const b = t.byType.audit;
	assert.equal(b.hist.length, T.TIMING_BOUNDS_MS.length + 1);
	assert.equal(b.hist.reduce((a, c) => a + c, 0), 10);
	assert.equal(T.percentile(b, 0.5), 2000, "the upper bound of the slot holding the 5th of 10");
	assert.equal(T.percentile(b, 0.95), 20000, "capped at the recorded maximum, not the slot's 32 s bound");
	assert.equal(T.percentile(b, 1), 20000);
	assert.equal(T.percentile(T.emptyTiming().lag, 0.5), undefined);
	const [row] = T.timingRows(t.byType);
	assert.deepEqual(row, { key: "audit", n: 10, meanMs: 3885, p50Ms: 2000, p95Ms: 20000, maxMs: 20000, totalMs: 38850 });
	const huge = T.addCalls(undefined, [{ type: "audit", ms: 900000 }]);
	assert.equal(huge.byType.audit.hist.at(-1), 1, "beyond the last bound: the open-ended slot");
	assert.equal(T.percentile(huge.byType.audit, 0.95), 900000);
});

test("bounded: unknown keys beyond the table go to one overflow row; bad values count as zero", () => {
	let t;
	for (let i = 0; i < 40; i++) t = T.addCalls(t, [{ type: `kind${i}`, model: `provider/model-${i}`, ms: 10 }]);
	assert.equal(Object.keys(t.byType).length, T.MAX_TIMING_KEYS);
	assert.equal(Object.keys(t.byModel).length, T.MAX_TIMING_KEYS);
	assert.equal(t.byType["(other)"].n, 40 - (T.MAX_TIMING_KEYS - 1));
	assert.equal(T.isTiming(t), true);
	const odd = T.addCalls(undefined, [{ type: "stop", ms: Number.NaN }, { type: "stop", ms: -5 }, { type: "stop", ms: 1e12 }], Number.NaN);
	assert.deepEqual([odd.byType.stop.n, odd.modelMs, odd.blockingN], [3, 86_400_000, 0]);
	assert.ok(JSON.stringify(t).length < 4000, "a full table stays small in a state entry");
});

test("lag of async verdicts and whole judgements", () => {
	let t = T.addLag(undefined, 4000);
	t = T.addLag(t, 12000);
	t = T.addJudgement(t, 14000, 5);
	t = T.addJudgement(t, 31000, 14);
	assert.deepEqual([t.lag.n, t.lag.totalMs, t.lag.maxMs], [2, 16000, 12000]);
	assert.deepEqual([t.judgement.n, t.judgement.maxMs, t.maxParallel], [2, 31000, 14]);
	assert.equal(T.timingLine(42, T.addCalls(t, [{ type: "audit", ms: 31000 }], 31000)), "judge 42 calls · model 31s · blocked main 31s total · async lag p95 12s");
	assert.equal(T.timingLine(1, undefined), "judge 1 call");
	assert.equal(T.timingLine(3, T.addCalls(undefined, [{ type: "ledger", ms: 2400 }], 2400)), "judge 3 calls · model 2.4s · blocked main 2.4s total", "no lag part before the first async verdict");
	const report = T.timingReport(42, T.addCalls(t, [{ type: "audit", model: "local/deep", ms: 31000 }], 31000));
	assert.match(report.join("\n"), /by question type:\n {2}audit: n 1 · p50 31s · p95 31s · max 31s · total 31s/);
	assert.match(report.join("\n"), /by model:\n {2}local\/deep: n 1/);
	assert.match(report.join("\n"), /async lag \(report captured → verdict applied\): n 2 · mean 8\.0s · max 12s/);
	// A percentile is the upper bound of its histogram slot (14 s falls into the 8–16 s slot).
	assert.match(report.join("\n"), /decomposed judgements: n 2 · wall-clock p50 16s · p95 31s · max 31s · up to 14 calls in parallel/);
});

test("validation: a malformed timing is refused", () => {
	const good = T.addCalls(undefined, [{ type: "ledger", model: "a/b", ms: 5 }], 5);
	assert.equal(T.isTiming(good), true);
	for (const bad of [null, [], { ...good, modelMs: -1 }, { ...good, lag: { ...good.lag, hist: [1] } }, { ...good, byType: { ledger: { n: 1 } } }, { ...good, maxParallel: 1.5 },
		{ ...good, byModel: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`m${i}`, good.lag])) }]) assert.equal(T.isTiming(bad), false);
});
