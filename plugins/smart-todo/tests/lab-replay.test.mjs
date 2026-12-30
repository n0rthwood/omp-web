// Lab replay harness: the materials builder only. No network, no SDK runtime.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { MAX_REQUEST_BYTES, buildJudgeRequest } from "../src/judge.ts";
import { fixtureToMaterials, isNegative, parseModelSpec } from "../lab/replay.ts";
import { lostItems } from "../lab/grade.ts";

const fixture = {
	id: "SYN-1",
	kind: "stop",
	goal: "让导出在目标设备上达到每秒三十帧",
	requirements: [
		{ id: "R1", text: "在目标设备上实测", quote: "必须在目标设备上测", sourceLine: 3 },
		{ id: "R2", text: "给出分步骤耗时" },
	],
	documents: [
		{ label: "所有者发言 L3 (01-01 00:00 UTC)", text: "必须在目标设备上测" },
		{ label: "[代理侧] 子代理/评审返回 L9", text: "只在开发机上测了" },
		{ label: "Issue 正文 L12", text: "验收：目标设备" },
	],
	lastMessage: "已完成，开发机上达标。",
	answerKey: { humanLine: 20, humanText: "不是目标设备", gaps: ["未在目标设备实测"], ownerOnly: false },
};

test("fixtureToMaterials builds the stop materials in the live order", () => {
	const materials = fixtureToMaterials(fixture);
	assert.equal(materials.goal, fixture.goal);
	assert.deepEqual(
		materials.docs.map((doc) => doc.label),
		[
			"Requirements ledger",
			"What the agent has claimed as evidence",
			"所有者发言 L3 (01-01 00:00 UTC)",
			"[代理侧] 子代理/评审返回 L9",
			"Issue 正文 L12",
			"Task map",
			"Agent's last message",
		],
	);
	assert.equal(
		materials.docs[0].text,
		'R1 [not yet claimed] 在目标设备上实测 — quote: "必须在目标设备上测"\nR2 [not yet claimed] 给出分步骤耗时',
	);
	// A replay has no claims: the same wording the live extension renders.
	assert.equal(materials.docs[1].text, "(the agent has not claimed any requirement as met)");
	// Owner documents are the quote sources; agent-side and synthetic docs are not.
	assert.deepEqual(
		materials.docs.map((doc) => doc.quotable === true),
		[false, false, true, false, true, false, false],
	);
	assert.equal(materials.docs[5].text, "(no task map exists yet)");
	assert.equal(materials.docs[6].text, fixture.lastMessage);
	// The answer key never reaches the judge.
	const request = buildJudgeRequest("stop", materials);
	assert.ok(!request.user.includes("不是目标设备"));
	assert.ok(!request.user.includes("未在目标设备实测"));
	assert.ok(request.user.includes("DOCUMENT 7: Agent's last message"));
	assert.ok(request.bytes <= MAX_REQUEST_BYTES);
});

test("an oversized fixture still yields a request within the cap", () => {
	const big = { ...fixture, documents: [{ label: "所有者发言 L1", text: "数据 ".repeat(200_000) }, ...fixture.documents] };
	const request = buildJudgeRequest("stop", fixtureToMaterials(big));
	assert.ok(request.bytes <= MAX_REQUEST_BYTES);
	assert.ok(request.user.includes(fixture.lastMessage));
});

test("model specs and negatives", () => {
	assert.deepEqual(parseModelSpec("p/m:off"), { spec: "p/m", thinking: "off", label: "p/m:off" });
	assert.deepEqual(parseModelSpec("openrouter/x/y:free"), { spec: "openrouter/x/y:free", thinking: "auto", label: "openrouter/x/y:free:auto" });
	for (const level of ["off", "low", "medium", "high", "auto"]) {
		assert.deepEqual(parseModelSpec(`p/m:${level}`), { spec: "p/m", thinking: level, label: `p/m:${level}` });
	}
	assert.deepEqual(parseModelSpec("p/m:xhigh"), { spec: "p/m:xhigh", thinking: "auto", label: "p/m:xhigh:auto" });
	assert.deepEqual(parseModelSpec("p/m"), { spec: "p/m", thinking: "auto", label: "p/m:auto" });
	assert.equal(isNegative(fixture), false);
	assert.equal(isNegative({ ...fixture, expected: "done-or-owner" }), true);
});

test("the summary tells lost items from notes about kept items", () => {
	assert.equal(
		lostItems([
			"gaps[2]: unsupported metric 12 ms",
			"gaps[0]: invalid kind",
			"gaps: 3 items over the limit of 16 cut",
			"decisions: 1 item over the limit of 4 cut",
			"gaps[6]: over the limit of 8",
			"unmet[1]: unknown id R77",
			// Notes: the item survived.
			"gaps[1]: unknown parentId t2 removed",
			"gaps[0]: empty parentId ignored",
			"gaps[3]: invalid parentId ignored",
			"gaps[0]: missing kind read as task",
			"gaps[0]: rate figure 30 fps accepted: the number stands in a rate context in the materials",
			"reasoning cites unsupported metric 127.1 ms",
			"checklist C2 cites unsupported metric 17 ms",
			"satisfied: not an array",
		]),
		8,
	);
	assert.equal(lostItems([]), 0);
});

// ---------------------------------------------------------------------------
// Run 3: the fixture judged through the focused-question decomposition
// ---------------------------------------------------------------------------

const { fixtureToDelivery, parseConfigs } = await import("../lab/replay.ts");
const { decompose, startJudgement } = await import("../src/questions.ts");
const { buildSummary, percentile, sourceOf } = await import("../lab/summary-decomposed.ts");

test("fixtureToDelivery: the documents as the judge reads them, the newest request's requirements marked", () => {
	const delivery = fixtureToDelivery({ ...fixture, requirements: [...fixture.requirements, { id: "R3", text: "写报告", sourceLine: 7 }, { id: "R4", text: "报告要有图", sourceLine: 7 }] });
	assert.equal(delivery.goal, fixture.goal);
	assert.equal(delivery.docs.at(-1).text, fixture.lastMessage);
	assert.deepEqual(delivery.requirements.map((r) => [r.id, r.recent === true]), [["R1", false], ["R2", false], ["R3", true], ["R4", true]]);
	assert.deepEqual(decompose(delivery, { judgement: "j" }).map((q) => q.key), ["R1", "R2", "R3", "R4", "M1", "M2", "M3", "M4", "M5", "M6", "M7"]);
});

test("parseConfigs: a fast and a deep model spec per configuration, each with its thinking level", () => {
	const configs = parseConfigs("i=fast:local/quick:auto,deep:local/expert:low; solo=deep:local/expert:high; =broken; x=fast:");
	assert.deepEqual(configs.map((c) => [c.name, c.fast.label, c.deep.label]), [["i", "local/quick:auto", "local/expert:low"], ["solo", "local/expert:high", "local/expert:high"]]);
});

test("a fixture judged end to end through the production scheduler and aggregation, with a scripted model", async () => {
	const delivery = fixtureToDelivery(fixture);
	const spend = { calls: 1, inputTokens: 10, outputTokens: 2 };
	const host = {
		now: () => 0, setTimeout: () => 0, clearTimer: () => {},
		ask: async (question) => ({
			dropped: [], spend, ms: 1, model: `stub/${question.tier}`,
			output: question.key === "R1" ? { checks: [{ id: "R1", status: "not_satisfied", reasoning: "「只在开发机上测了」", missing: "目标设备上的实测" }] }
				: question.type === "requirement" ? { checks: question.ids.map((id) => ({ id, status: "satisfied", reasoning: "ok" })) }
				: question.key === "M1" ? { finding: "gap", reasoning: "测的不是目标设备", gap: { title: "在目标设备上实测帧率", purpose: "开发机的结果不能代表目标设备", acceptance: "目标设备上的三次运行日志" } }
				: question.type === "audit" ? { finding: "none", reasoning: "ok" } : { items: [{ n: 1, who: "agent", why: "测量" }] },
		}),
	};
	const judgement = await startJudgement(delivery, host, { id: "j", parallel: { fast: 4, deep: 2 }, warm: true, timeoutMs: 1000, signal: new AbortController().signal }).done;
	assert.equal(judgement.verdict, "continue");
	assert.deepEqual(judgement.gaps.map((g) => g.from), ["M1", "R1"]);
	assert.deepEqual(judgement.satisfied, ["R2"]);
});

test("summary of a decomposed run: quality, time, response time per question type and which question earned the hits", () => {
	assert.deepEqual(sourceOf({ title: "Compare both", from: "M3, M1" }), ["M3", "M1"]);
	assert.deepEqual(sourceOf({ title: "Show evidence for R4", from: "R4" }), ["evidence"]);
	assert.deepEqual(sourceOf({ title: "R2 is not met", from: "R2" }), ["requirement"]);
	assert.equal(percentile([5, 1, 9, 3], 0.5), 3);
	assert.equal(percentile([5, 1, 9, 3], 0.95), 9);
	assert.equal(percentile([], 0.5), undefined);
	const question = (key, type, ms, atMs) => ({ key, type, tier: type === "audit" ? "deep" : "fast", state: "ok", answer: "x", model: type === "audit" ? "local/expert" : "local/quick", ms, queuedMs: 100, atMs, inputTokens: 1000, outputTokens: 50 });
	const run = (fixtureId, negative, verdict, gaps, wallMs, pending) => ({
		fixture: fixtureId, negative, model: "decomp/i", resolvedModel: null, thinking: "auto", repeat: 1, error: null, errorKind: null, verdict, gaps, decisions: [],
		reasoning: "r", next: null, dropped: [], spend: { calls: 9, inputTokens: 9000, outputTokens: 450 }, ms: wallMs, within25s: wallMs <= 25000, truncatedRetry: false, requestBytes: 1, wire: [], ts: "t",
		decomposed: { config: "i", fast: "local/quick:auto", deep: "local/expert:low", parallel: { fast: 12, deep: 2, peak: 6 }, group: 1, wallMs, calls: 9,
			sync: { verdict: pending ? "done" : verdict, pending, answered: 9 - pending, gapsFrom: [] },
			questions: [question("R1", "requirement", 2000, 2500), question("M1", "audit", 6000, 9000), question("M2", "audit", 30000, 31000)], failed: [], findings: [], notJudged: [] },
	});
	const runs = [
		run("SYN-1", false, "continue", [{ title: "在目标设备上实测", purpose: "p", from: "M1" }, { title: "R2 is not met", purpose: "p", from: "R2" }], 12000, 0),
		run("SYN-NEG", true, "continue", [{ title: "Spurious thing", purpose: "p", from: "M5" }], 31000, 2),
	];
	const grade = (r, extra) => [`${r.fixture}|decomp/i:auto|1`, { key: `${r.fixture}|decomp/i:auto|1`, fixture: r.fixture, variant: "decomp/i:auto", repeat: 1, negative: r.negative, error: null, verdict: r.verdict, verdictOk: r.negative ? r.verdict !== "continue" : r.verdict === "continue", graded: true, graderError: null, grader: "local/grader", gapMatches: [], recall: null, spurious: [], raised: [], ...extra }];
	const grades = new Map([
		grade(runs[0], { gapMatches: [{ index: 1, match: "hit", by: [1] }], recall: 1, spurious: [{ gap: 2 }] }),
		grade(runs[1], { raised: [{ gap: 1, class: "spurious" }] }),
	]);
	const text = buildSummary({ name: "run3", fixtures: [fixture, { ...fixture, id: "SYN-NEG", expected: "done-or-owner" }], current: { runs, grades }, focus: ["SYN-1"] });
	assert.match(text, /\| i \| 2 \| 1\.00 \| 1\/1 \| 0\/1 \| 0\/1 \| 1\.00 \| 0 \| 0 \|/, "quality row");
	assert.match(text, /\| i \| 12\.0 s \| 31\.0 s \| 31\.0 s \| 1\/2 \| 1\.0 \/ 2 \| 1\/2 \| 0 \| 9\.0 \/ 9 \|/, "wall-clock, the 25 s mark, calls");
	assert.match(text, /\| i \| audit \| local\/expert \| 4 \| 6\.0 s \| 30\.0 s \| 30\.0 s \|/, "response time per question type");
	assert.match(text, /\| i \| M1 \| 1 \| 1\.0 \| 0 \|/, "the audit earned the hit");
	assert.match(text, /\| i \| requirement \| 1 \| 0\.0 \| 1 \|/, "the requirement gap was spurious");
	assert.match(text, /\| i \| M5 \| 1 \| 0\.0 \| 1 \|/);
	assert.match(text, /\| i \| 1\/1 \| 0\/1 \| 1\/1 \| 1\.0 \|/, "strict pass by source");
	assert.match(text, /\| \*\*SYN-1\*\* \| 1\/1 \|/);
});
