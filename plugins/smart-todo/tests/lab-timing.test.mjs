// Lab timing report: aggregation math, trace layouts and the session split.
// Synthetic data only. No network, no SDK runtime.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";

import {
	closingLine,
	loadSession,
	loadTrace,
	percentile,
	renderReport,
	splitSession,
	stats,
	summarizeTrace,
} from "../lab/timing.ts";

const call = (kind, ms, extra = {}) => ({
	ts: "2030-01-01T00:00:00.000Z",
	kind,
	model: "lab/model-a",
	ms,
	attempts: [{ ms }],
	spend: { calls: 1, inputTokens: 10, outputTokens: 5 },
	error: null,
	...extra,
});

test("percentile is nearest-rank and stats aggregate", () => {
	const values = [400, 100, 300, 200];
	assert.equal(percentile(values, 50), 200);
	assert.equal(percentile(values, 95), 400);
	assert.equal(percentile(values, 0), 100);
	assert.equal(percentile([], 50), undefined);
	assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
	assert.deepEqual(stats(values), { n: 4, total: 1000, mean: 250, p50: 200, p95: 400, max: 400 });
	assert.deepEqual(stats([]), { n: 0, total: 0, mean: undefined, p50: undefined, p95: undefined, max: undefined });
});

test("summarizeTrace groups by kind and model and counts errors", () => {
	const summary = summarizeTrace([
		call("triage", 1000),
		call("triage", 3000, { error: "truncated", attempts: [{ ms: 1 }, { ms: 2 }] }),
		call("acceptance", 2000, { model: "lab/model-b" }),
		call("ledger", 500, { model: null }),
	]);
	assert.equal(summary.calls, 4);
	assert.equal(summary.errors, 1);
	assert.equal(summary.modelMs, 6500);
	assert.equal(summary.attempts, 5);
	assert.equal(summary.inputTokens, 40);
	assert.equal(summary.outputTokens, 20);
	assert.deepEqual(
		summary.byKind.map((row) => [row.key, row.n, row.total, row.mean, row.max, row.errors]),
		[
			["triage", 2, 4000, 2000, 3000, 1],
			["acceptance", 1, 2000, 2000, 2000, 0],
			["ledger", 1, 500, 500, 500, 0],
		],
	);
	assert.deepEqual(
		summary.byModel.map((row) => [row.key, row.n, row.total]),
		[
			["lab/model-a", 2, 4000],
			["lab/model-b", 1, 2000],
			["(unresolved)", 1, 500],
		],
	);
	assert.deepEqual(summary.byTier, []);
});

test("blocking falls back to ledger and stop when no record carries the field", () => {
	const summary = summarizeTrace([call("ledger", 400), call("stop", 600), call("triage", 9000), call("acceptance", 8000)]);
	assert.deepEqual(summary.blocking, { ms: 1000, calls: 2, estimated: true });
	const report = renderReport({ trace: summary });
	assert.match(report, /blocked main \(ESTIMATE\) \| 1\.0s over 2 calls/);
	assert.match(report, /is an estimate/);
});

test("an explicit blocking field replaces the fallback", () => {
	const summary = summarizeTrace([
		call("ledger", 400, { blocking: false }),
		call("stop", 600), // field absent on this record: not blocking once any record is explicit
		call("triage", 9000, { blocking: true, queuedMs: 100, tier: "deep" }),
		call("audit", 1000, { blocking: true, queuedMs: 300, tier: "fast" }),
	]);
	assert.deepEqual(summary.blocking, { ms: 10000, calls: 2, estimated: false });
	assert.equal(summary.queue.n, 2);
	assert.equal(summary.queue.mean, 200);
	assert.equal(summary.queue.max, 300);
	assert.deepEqual(summary.byTier.map((row) => [row.key, row.total]), [["deep", 9000], ["fast", 1000]]);
	const report = renderReport({ trace: summary });
	assert.doesNotMatch(report, /ESTIMATE/);
	assert.match(report, /queue wait \| mean 0\.2s, max 0\.3s/);
});

test("applied records give async lag and decomposed judgements, and are not calls", () => {
	const applied = (lagMs, wallMs, calls, parallel) => ({ event: "applied", kind: "acceptance", lagMs, wallMs, calls, parallel, blocking: false });
	const summary = summarizeTrace([
		call("requirement", 1000, { judgement: "J1", question: "R1" }),
		call("requirement", 2000, { judgement: "J1", question: "R2" }),
		applied(4000, 2500, 2, 2),
		applied(6000, 5000, 4, 3),
		applied(20000, 8000, 6, 4),
		{ event: "applied", kind: "triage", lagMs: 2000 },
		{ event: "something-else" },
		"not a record",
	]);
	assert.equal(summary.calls, 2);
	assert.equal(summary.applied, 4);
	assert.equal(summary.skipped, 2);
	assert.deepEqual([summary.lag.n, summary.lag.mean, summary.lag.p95, summary.lag.max], [4, 8000, 20000, 20000]);
	assert.equal(summary.judgements.source, "applied");
	assert.equal(summary.judgements.n, 3);
	assert.equal(summary.judgements.wall.p50, 5000);
	assert.equal(summary.judgements.wall.p95, 8000);
	assert.equal(summary.judgements.callsPer.mean, 4);
	assert.equal(summary.judgements.parallel.max, 4);
	assert.equal(closingLine(summary), "judge 2 calls · model time 3.0s · blocked main 0.0s · async lag p95 20.0s");
});

test("judgements are rebuilt from calls sharing an id when no applied record has wallMs", () => {
	const summary = summarizeTrace([
		call("requirement", 4000, { judgement: "J1", question: "R1", ts: "2030-01-01T00:00:00.000Z" }),
		call("requirement", 4000, { judgement: "J1", question: "R2", ts: "2030-01-01T00:00:01.000Z" }),
		call("audit", 2000, { judgement: "J2", question: "M1", ts: "2030-01-01T00:01:00.000Z", queuedMs: 500 }),
		call("ledger", 100),
	]);
	assert.equal(summary.judgements.source, "calls");
	assert.equal(summary.judgements.n, 2);
	assert.deepEqual([...summary.judgements.wall.p50 === 2500 ? [2500] : [], summary.judgements.wall.max], [2500, 5000]);
	assert.equal(summary.judgements.callsPer.max, 2);
	assert.equal(summary.judgements.parallel.max, 1.6);
	assert.match(renderReport({ trace: summary }), /rebuilt from calls sharing a `judgement` id/);
});

test("absent optional fields render as n/a and never throw", () => {
	const summary = summarizeTrace([{ ts: "2030-01-01T00:00:00.000Z", kind: "triage", ms: 1500 }, { kind: "triage" }, null]);
	assert.equal(summary.calls, 1);
	assert.equal(summary.skipped, 2);
	assert.equal(summary.queue, undefined);
	assert.equal(summary.lag, undefined);
	assert.equal(summary.judgements, undefined);
	const report = renderReport({ trace: summary });
	assert.match(report, /queue wait \| n\/a/);
	assert.match(report, /async lag \| n\/a/);
	assert.match(report, /decomposed judgements \| n\/a/);
	assert.ok(report.trimEnd().endsWith("judge 1 calls · model time 1.5s · blocked main 0.0s · async lag p95 n/a"));
	assert.match(renderReport({}), /judge n\/a calls/);
	assert.equal(summarizeTrace([]).calls, 0);
});

test("loadTrace reads both layouts, narrows to a session and counts a doubled call once", () => {
	const dir = mkdtempSync(join(tmpdir(), "lab-timing-"));
	try {
		const shared = call("requirement", 700, { judgement: "J1", question: "R1" });
		writeFileSync(
			join(dir, "sess-a.jsonl"),
			`${[call("ledger", 100), shared, { event: "applied", kind: "requirement", lagMs: 50 }].map((r) => JSON.stringify(r)).join("\n")}\nnot json\n`,
		);
		writeFileSync(join(dir, "sess-b.jsonl"), `${JSON.stringify(call("stop", 900))}\n`);
		mkdirSync(join(dir, "sess-a", "J1"), { recursive: true });
		writeFileSync(join(dir, "sess-a", "J1", "R1.json"), JSON.stringify(shared));
		// ids come from the path when the record does not carry them
		writeFileSync(join(dir, "sess-a", "J1", "R2.json"), JSON.stringify(call("requirement", 800)));
		writeFileSync(join(dir, "sess-a", "J1", "broken.json"), "{");

		const one = loadTrace(dir, "sess-a");
		assert.equal(one.session, "sess-a");
		assert.equal(one.duplicates, 1);
		const summary = summarizeTrace(one.records);
		assert.equal(summary.calls, 3);
		assert.equal(summary.modelMs, 1600);
		assert.equal(summary.applied, 1);
		assert.equal(summary.skipped, 2);
		const fromPath = one.records.find((record) => record?.ms === 800);
		assert.deepEqual([fromPath.judgement, fromPath.question], ["J1", "R2"]);

		assert.equal(summarizeTrace(loadTrace(dir).records).calls, 4);
		assert.equal(loadTrace(dir, "no-such-session").session, undefined);
		assert.equal(summarizeTrace(loadTrace(join(dir, "sess-b.jsonl")).records).modelMs, 900);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// A synthetic export: timestamps in ms from T0.
const T0 = 1_900_000_000_000;
const assistant = (start, end, calls, how = "completedAt") => ({
	role: "assistant",
	timestamp: T0 + start,
	...(how === "completedAt" ? { completedAt: T0 + end } : how === "duration" ? { duration: end - start } : {}),
	content: [{ type: "text", text: "SECRET-BODY" }, ...calls.map(([id, name]) => ({ type: "toolCall", id, name, arguments: {} }))],
});
const result = (at, id, name) => ({ role: "toolResult", toolCallId: id, toolName: name, timestamp: T0 + at, content: [{ type: "text", text: "SECRET-BODY" }] });

const syntheticSession = {
	sessionId: "sess-a",
	totalActiveMs: 111000,
	context: {
		messages: [
			{ role: "user", content: "SECRET-BODY", timestamp: T0 },
			assistant(1000, 5000, [["c1", "smart_todo"], ["c2", "smart_todo"]]), // step 5s, bookkeeping
			result(5100, "c1", "smart_todo"),
			result(5200, "c2", "smart_todo"),
			assistant(5200, 8200, [["c3", "wait"], ["c4", "bash"]], "duration"), // step 3s
			result(10200, "c4", "bash"), // 2s, inside the wait
			result(68200, "c3", "wait"), // 60s
			// normalized block shape, mixed step
			{
				role: "assistant",
				timestamp: T0 + 68200,
				completedAt: T0 + 70200,
				content: [
					{ type: "toolCall", toolCallId: "c5", toolName: "smart_todo", input: {} },
					{ type: "toolCall", toolCallId: "c6", toolName: "read", input: {} },
				],
			},
			result(70300, "c5", "smart_todo"),
			result(71200, "c6", "read"), // 1s
			{ role: "developer", content: "SECRET-BODY", timestamp: T0 + 81200 }, // 10s idle
			assistant(81200, 91200, [["c7", "wait"]]), // step 10s, wait never returns
			{ role: "custom", content: "SECRET-BODY" }, // no timestamp
		],
	},
};

test("splitSession splits wall-clock into wait, smart_todo steps and other", () => {
	const split = splitSession(syntheticSession);
	assert.equal(split.totalMs, 91200);
	assert.equal(split.assistantSteps, 4);
	assert.equal(split.assistantMs, 5000 + 3000 + 2000 + 10000);
	assert.equal(split.preRequestMs, 1000);
	assert.equal(split.waitMs, 60000);
	assert.equal(split.waitCalls, 2);
	assert.deepEqual([split.waitSteps, split.waitStepMs], [1, 10000]);
	assert.deepEqual([split.smartTodoSteps, split.smartTodoStepMs, split.smartTodoCalls], [1, 5000, 3]);
	assert.equal(split.mixedSmartTodoSteps, 1);
	assert.equal(split.otherAssistantMs, 15000);
	assert.equal(split.otherToolMs, 1000); // bash ran inside the wait; read adds 1s
	assert.equal(split.smartTodoToolMs, 200);
	assert.equal(split.gapMs, 10000);
	assert.equal(split.otherMs, 91200 - 60000 - 5000);
	assert.equal(split.waitMs + split.smartTodoStepMs + split.otherAssistantMs + split.otherToolMs + split.smartTodoToolMs + split.gapMs, split.totalMs);
	assert.equal(split.unmatchedCalls, 1);
	assert.equal(split.untimedMessages, 1);
	assert.equal(split.reportedActiveMs, 111000);
	const tool = Object.fromEntries(split.tools.map((row) => [row.name, row]));
	assert.deepEqual([tool.wait.calls, tool.wait.timed, tool.wait.totalMs], [2, 1, 60000]);
	assert.deepEqual([tool.bash.totalMs, tool.read.totalMs, tool.smart_todo.totalMs], [2000, 1000, 400]);
});

test("the report carries numbers and tool names, never message text", () => {
	const report = renderReport({ trace: summarizeTrace([call("ledger", 100, { system: "SECRET-BODY", user: "SECRET-BODY" })]), session: splitSession(syntheticSession) });
	assert.doesNotMatch(report, /SECRET-BODY/);
	assert.match(report, /total session \| 91\.2s \| 1\.5 min \| 100\.0%/);
	assert.match(report, /inside `wait` \(2 calls\) \| 60\.0s/);
	assert.match(report, /only `smart_todo` \(1 steps, 3 `smart_todo` calls in all\) \| 5\.0s/);
	assert.match(report, /1 tool calls have no timed result/);
});

test("splitSession tolerates sparse exports", () => {
	const empty = splitSession({});
	assert.deepEqual([empty.totalMs, empty.assistantSteps, empty.tools.length], [0, 0, 0]);
	assert.doesNotThrow(() => renderReport({ session: empty }));
	// bare array, ISO timestamps, no completedAt/duration: the end is the timestamp
	const bare = splitSession([
		{ role: "user", timestamp: "2030-01-01T00:00:00.000Z" },
		{ role: "assistant", timestamp: "2030-01-01T00:00:04.000Z", content: [{ type: "toolCall", id: "x", name: "wait" }] },
		{ role: "toolResult", toolCallId: "x", timestamp: "2030-01-01T00:00:10.000Z" },
		{ role: "toolResult", toolCallId: "unknown", timestamp: "2030-01-01T00:00:10.000Z" },
	]);
	assert.deepEqual([bare.totalMs, bare.assistantMs, bare.waitMs, bare.assistantEndsEstimated, bare.preRequestMs], [10000, 4000, 6000, 1, undefined]);
	assert.match(renderReport({ session: bare }), /carry neither `completedAt` nor `duration`/);
});

test("loadSession accepts an export directory or the file", () => {
	const dir = mkdtempSync(join(tmpdir(), "lab-timing-"));
	try {
		writeFileSync(join(dir, "session.json"), JSON.stringify(syntheticSession));
		assert.equal(splitSession(loadSession(dir)).totalMs, 91200);
		assert.equal(splitSession(loadSession(join(dir, "session.json"))).totalMs, 91200);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
