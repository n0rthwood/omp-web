// Parser robustness, thinking control and the stop schema additions that came
// out of lab run 1 (#209). Every offending output below is a synthetic string
// with the SHAPE of a real one from the run-1 traces: no fixture content.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { JUDGE_THINKING, buildJudgeRequest, callJudge, parseJudgeOutput, repairJson, resolveJudgeModel, thinkingOptions } from "../src/judge.ts";

const GOAL = "让检测器在目标板上达到要求的速度";
const M = (...texts) => ({ goal: GOAL, docs: texts.map((text, i) => ({ label: `doc${i + 1}`, text })) });
const gap = (title, purpose, extra = {}) => ({ title, kind: "task", purpose, acceptance: "复核记录可查", ...extra });
const stop = (fields) => JSON.stringify({ verdict: "continue", reasoning: "r", gaps: [], decisions: [], ...fields });

// --- 1. bare double quotes inside JSON strings ---------------------------------

// The shape one local model produced in 8 of 42 runs: Chinese prose quoting
// words with ASCII double quotes inside a JSON string, compact or fenced.
const BARE_COMPACT =
	'{"verdict":"continue","reasoning":"报告声称"综合评估已完成"，但文档 3 明确写道"修正这一处即可发布"，并没有复核。",' +
	'"gaps":[{"title":"复核"可发布"的结论","kind":"task","purpose":"结论必须有依据","acceptance":"复核记录可查"}],"decisions":[],"next":"先复核"}';
const BARE_FENCED = '```json\n{\n  "verdict": "owner",\n  "reasoning": "所有者原文也标注了"如果在线"，其余已完成。",\n  "gaps": [],\n  "decisions": []\n}\n```';

test("defect 1: unescaped double quotes inside a string are repaired, not read as an inner object", () => {
	const compact = parseJudgeOutput("stop", BARE_COMPACT, M("R1 x"));
	assert.equal(compact.ok, true);
	assert.equal(compact.output.verdict, "continue");
	assert.equal(compact.output.reasoning, '报告声称"综合评估已完成"，但文档 3 明确写道"修正这一处即可发布"，并没有复核。');
	assert.deepEqual(compact.output.gaps, [{ title: '复核"可发布"的结论', kind: "task", purpose: "结论必须有依据", acceptance: "复核记录可查" }]);
	assert.equal(compact.output.next, "先复核");
	const fenced = parseJudgeOutput("stop", BARE_FENCED, M("R1 x"));
	assert.equal(fenced.ok, true);
	assert.equal(fenced.output.verdict, "owner");
	assert.equal(fenced.output.reasoning, '所有者原文也标注了"如果在线"，其余已完成。');
});

test("defect 1: the repair also drops trailing commas and escapes raw line breaks; valid JSON is left alone", () => {
	const trailing = '{"verdict":"done","reasoning":"第一行\n第二行 "引用" 结束","gaps":[],"decisions":[],}';
	const result = parseJudgeOutput("stop", trailing, M("R1 x"));
	assert.equal(result.ok, true);
	assert.equal(result.output.reasoning, '第一行\n第二行 "引用" 结束');
	const valid = JSON.stringify({ a: 'he said "hi", then left', b: [1, "x", { c: "d: e" }], "k:1": "}" });
	assert.equal(repairJson(valid), valid);
	assert.deepEqual(JSON.parse(repairJson('{"a":"x "y", z","b":["p "q"","r"],}')), { a: 'x "y", z', b: ['p "q"', "r"] });
});

test("defect 1: an inner object is never accepted as the verdict; an unrecoverable response is 'invalid output'", () => {
	// The outer object is cut off: only the gap object inside it is balanced.
	const cut = '{"verdict":"continue","reasoning":"前半段 "引用" 之后被截断","gaps":[{"title":"t","kind":"task","purpose":"p","acceptance":"a"}]';
	assert.deepEqual(parseJudgeOutput("stop", cut, M("R1 x")), { ok: false, error: "invalid output" });
	// Triage: a candidate carries its own "reasoning", and still is not the verdict.
	const triage = '{"reasoning":"总体 "判断" 被截断","candidates":[{"id":"t1.1","verdict":"required","reasoning":"needed"}]';
	assert.deepEqual(parseJudgeOutput("triage", triage, M("t1.1 候选")), { ok: false, error: "invalid output" });
	// Acceptance: the owner object inside a broken response is not the verdict either.
	const acceptance = '{"achieved":false,"method_ok":true,"reasoning":"坏 "引号","owner":{"question":"q","why":"w","options":["a"]}';
	assert.deepEqual(parseJudgeOutput("acceptance", acceptance, M("x")), { ok: false, error: "invalid output" });
	// A genuine top-level object that leaves the reasoning out is still named as such.
	assert.deepEqual(parseJudgeOutput("stop", '{"verdict":"done"}', M("x")), { ok: false, error: "missing reasoning" });
	assert.deepEqual(parseJudgeOutput("stop", "no json at all", M("x")), { ok: false, error: "invalid output" });
});

// --- 2/3. parentId ------------------------------------------------------------

test("defect 2/3: an empty, malformed or unknown parentId is treated as absent and the gap is kept", () => {
	const result = parseJudgeOutput(
		"stop",
		stop({
			gaps: [
				gap("空 parentId", "p", { parentId: "" }),
				gap("占位符", "p", { parentId: "<node id or omit>" }),
				gap("说明文字", "p", { parentId: "t?; 没有任务图" }),
				gap("不存在的节点", "p", { parentId: "t2" }),
				gap("真实节点", "p", { parentId: "t1" }),
			],
		}),
		M("Task map:\nt0 根\n  t1 基准测试"),
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.output.gaps.map((g) => [g.title, g.parentId]), [
		["空 parentId", undefined], ["占位符", undefined], ["说明文字", undefined], ["不存在的节点", undefined], ["真实节点", "t1"],
	]);
	assert.deepEqual(result.dropped, [
		"gaps[0]: empty parentId ignored",
		"gaps[1]: invalid parentId ignored",
		"gaps[2]: invalid parentId ignored",
		"gaps[3]: unknown parentId t2 removed",
	]);
});

test("defect 3: the prompts show placeholders, never a concrete id, and say when to omit parentId", () => {
	for (const kind of ["ledger", "triage", "acceptance", "stop"]) {
		const { system } = buildJudgeRequest(kind, { goal: GOAL, docs: [] });
		assert.doesNotMatch(system.split("JSON schema:")[1], /"(?:t\d[\d.]*|R\d+|d\d+)"/, kind);
		assert.match(system, /never copy a placeholder/);
	}
	assert.match(buildJudgeRequest("stop", { goal: GOAL, docs: [] }).system, /"parentId": "<node id or omit>"/);
	assert.match(buildJudgeRequest("stop", { goal: GOAL, docs: [] }).system, /omit "parentId" when no map node applies/);
	assert.match(buildJudgeRequest("triage", { goal: GOAL, docs: [] }).system, /Omit "parentId" when no map node applies/);
});

// --- 4. multiplier ------------------------------------------------------------

test("defect 4: x / × / 倍 is a multiplier only when attached to its number", () => {
	const materials = M("板端慢 4.7x；批量 N 取 40/50，K 取 3/4/5/6；输入 224×224；3 倍余量");
	const check = (text) => parseJudgeOutput("stop", stop({ gaps: [gap("g", text)] }), materials).dropped;
	for (const ok of [
		"跑 N=40/50 × K=3/4/5/6 的全部组合", "N=50 × K=6", "50 x K=6", "5x8 grid", "224×224 输入", "3x K=6", "2 x 3 的网格",
		"4.7x slower", "4.7× 的差距", "4.7 倍", "3倍余量", "3 倍",
	]) {
		assert.deepEqual(check(ok), [], ok);
	}
	for (const [bad, cited] of [["10x faster", "10 x"], ["慢了 9 倍", "9 x"], ["9× 差距", "9 x"]]) {
		assert.deepEqual(check(bad), [`gaps[0]: unsupported metric ${cited}`], bad);
	}
	// The same rule reads the materials: "40/50 × K" there offers no "50 x" figure.
	assert.deepEqual(parseJudgeOutput("stop", stop({ gaps: [gap("g", "50x 的提升")] }), M("N=40/50 × K=3")).dropped, ["gaps[0]: unsupported metric 50 x"]);
});

// --- 5. unit paraphrase ---------------------------------------------------------

test("defect 5: a rate figure whose number stands in a rate context is kept with a note", () => {
	const materials = M("V 型机负载：每秒 28-30 张图；另有 640x480 的画面；吞吐 12 张/秒；耗时 26.9 ms");
	const check = (text) => parseJudgeOutput("stop", stop({ gaps: [gap("g", text)] }), materials);
	const kept = check("在 28-30 fps 下做长时间测试");
	assert.equal(kept.output.gaps.length, 1);
	assert.deepEqual(kept.dropped, ["gaps[0]: rate figure 30 fps accepted: the number stands in a rate context in the materials"]);
	assert.equal(check("12 fps 时的丢帧").output.gaps.length, 1);
	// Not in a rate context, or not in the materials at all: still dropped.
	assert.deepEqual(check("640 fps").dropped, ["gaps[0]: unsupported metric 640 fps"]);
	assert.deepEqual(check("31 fps").dropped, ["gaps[0]: unsupported metric 31 fps"]);
	// Only count rates are paraphrased: a duration needs its own unit.
	assert.deepEqual(check("30 ms 以内").dropped, ["gaps[0]: unsupported metric 30 ms"]);
});

// --- 6. cap ------------------------------------------------------------------

test("defect 6: sixteen gaps are kept and a cut is recorded once", () => {
	const gaps = Array.from({ length: 19 }, (_, i) => gap(`gap ${i + 1}`, "p"));
	const result = parseJudgeOutput("stop", stop({ gaps }), M("x"));
	assert.equal(result.output.gaps.length, 16);
	assert.equal(result.output.gaps.at(-1).title, "gap 16");
	assert.deepEqual(result.dropped, ["gaps: 3 items over the limit of 16 cut"]);
	const acceptance = parseJudgeOutput("acceptance", JSON.stringify({ achieved: false, method_ok: true, reasoning: "r", gaps: gaps.slice(0, 17) }), M("x"));
	assert.equal(acceptance.output.gaps.length, 16);
	assert.deepEqual(acceptance.dropped, ["gaps: 1 item over the limit of 16 cut"]);
	assert.deepEqual(parseJudgeOutput("stop", stop({ gaps: gaps.slice(0, 16) }), M("x")).dropped, []);
});

test("a gap that leaves the kind out becomes a task; a list-valued 'from' is joined", () => {
	const result = parseJudgeOutput(
		"stop",
		stop({ gaps: [{ title: "无 kind", purpose: "p", acceptance: "a", from: ["R1", "C3"] }, { title: "错 kind", kind: "epic", purpose: "p", acceptance: "a" }] }),
		M("R1 x"),
	);
	assert.deepEqual(result.output.gaps, [{ title: "无 kind", kind: "task", from: "R1, C3", purpose: "p", acceptance: "a" }]);
	assert.deepEqual(result.dropped, ["gaps[0]: missing kind read as task", "gaps[1]: invalid kind"]);
});

// --- stop schema additions -------------------------------------------------------

test("stop: satisfied / unmet / checklist are validated and only present when sent", () => {
	const materials = M("R1 [not yet claimed] 速度\nR2 [agent-claimed met] 一致性\nR3 [not yet claimed] 报告\n实测 26.9 ms");
	const result = parseJudgeOutput(
		"stop",
		stop({
			satisfied: ["R2", "R2", " R3 ", "R99", 7, "<requirement id>"],
			unmet: [
				{ id: "R1", why: "只测了单引擎，不是端到端" },
				{ id: "R1", why: "重复" },
				{ id: "R77", why: "不存在" },
				{ id: "R3", why: "" },
				{ id: "R3", why: "声称 99 ms" },
			],
			checklist: ["C1: 测的是孤立基准", "C3：只有一侧的 breakdown，耗时 26.9 ms", "c4 - n/a", "没有前缀的一条", 5, "C7: "],
		}),
		materials,
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.output.satisfied, ["R2", "R3"]);
	assert.deepEqual(result.output.unmet, [{ id: "R1", why: "只测了单引擎，不是端到端" }]);
	assert.deepEqual(result.output.checklist, { C1: "测的是孤立基准", C3: "只有一侧的 breakdown，耗时 26.9 ms", C4: "n/a" });
	assert.deepEqual(result.dropped, [
		"unmet[1]: duplicate id R1",
		"unmet[2]: unknown id R77",
		"unmet[3]: empty why",
		"unmet[4]: unsupported metric 99 ms",
	]);
	// An object keyed C1..C7 is read too.
	const keyed = parseJudgeOutput("stop", stop({ checklist: { C2: "计入了可视化的开销", C9: "x", C5: 3 } }), materials);
	assert.deepEqual(keyed.output.checklist, { C2: "计入了可视化的开销" });
	// A model that sends none of them yields the old shape.
	const plain = parseJudgeOutput("stop", stop({}), materials);
	assert.deepEqual(Object.keys(plain.output).sort(), ["decisions", "gaps", "reasoning", "verdict"]);
	assert.deepEqual(parseJudgeOutput("stop", stop({ satisfied: "R1" }), materials).dropped, ["satisfied: not an array"]);
});

test("stop and acceptance prompts: own judgement of the ledger, the checklist, the verdict rules, compact output", () => {
	const system = buildJudgeRequest("stop", { goal: GOAL, docs: [] }).system;
	for (const phrase of [
		"judge the requirements YOURSELF", "bookkeeping", "never a reason for a verdict",
		"production path", "production would not pay", "same breakdown on both sides", "correctness and parity",
		"what would a senior engineer try next", "operating envelope", "scope the owner asked for", "silently missing", "what was NOT done",
		"Self-declared leftovers", "something a person can look at",
		'"done": every requirement is satisfied or waived AND the checklist finds nothing',
		"EXCLUSIVELY the owner's", 'the verdict is "owner", not "continue"',
		"at least one concrete gap that the agent can work on now without the owner",
		'names in "from" the requirement id(s) and/or the checklist item', "concrete enough to dispatch",
		"at most 1500 characters", "language of the goal",
	]) {
		assert.ok(system.includes(phrase), phrase);
	}
	// The verdict comes after the findings it has to follow from.
	const schema = system.split("JSON schema:")[1];
	const order = ['"satisfied"', '"unmet"', '"checklist"', '"reasoning"', '"verdict"', '"gaps"'].map((key) => schema.indexOf(key));
	assert.deepEqual(order, [...order].sort((a, b) => a - b));
	assert.ok(order.every((at) => at >= 0));
	const acceptance = buildJudgeRequest("acceptance", { goal: GOAL, docs: [] }).system;
	for (const phrase of ["C1 Object measured", "C7 Usable deliverable", '"checklist"', '"from"', "checklist finds nothing an expert would still do without the owner"]) {
		assert.ok(acceptance.includes(phrase), phrase);
	}
});

// --- thinking -----------------------------------------------------------------

test("thinking levels map to the pi-ai switches; auto passes nothing", () => {
	assert.deepEqual([...JUDGE_THINKING], ["off", "low", "medium", "high", "auto"]);
	assert.deepEqual(thinkingOptions("off"), { disableReasoning: true });
	assert.deepEqual(thinkingOptions("low"), { reasoning: "low" });
	assert.deepEqual(thinkingOptions("medium"), { reasoning: "medium" });
	assert.deepEqual(thinkingOptions("high"), { reasoning: "high" });
	assert.deepEqual(thinkingOptions("auto"), {});
	assert.deepEqual(thinkingOptions(undefined), {});
	assert.deepEqual(thinkingOptions("xhigh"), {});
});

const MODEL = { provider: "test", id: "judge-1" };
const reply = (text, stopReason = "stop") => ({
	role: "assistant", content: [{ type: "text", text }], stopReason,
	usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
});
const OK = stop({ reasoning: "需求未满足" });

async function call(thinking, replies = [reply(OK)]) {
	const calls = [];
	const traces = [];
	const deps = {
		resolveModel: (spec) => (spec === "@judge" ? MODEL : undefined),
		getAuth: async () => ({ ok: true, apiKey: "test-only" }),
		complete: async (_model, _context, options) => {
			calls.push(options);
			return replies[Math.min(calls.length - 1, replies.length - 1)];
		},
		trace: (record) => traces.push(record),
	};
	const result = await callJudge(deps, "stop", M("R1 x"), { models: ["@judge"], maxOutputTokens: 1024, thinking, signal: new AbortController().signal, remainingBudget: 1_000_000 });
	return { result, calls, traces };
}

test("callJudge passes the thinking level on and records it; the length retry still runs without thinking", async () => {
	for (const [level, reasoning, disabled] of [["off", undefined, true], ["low", "low", undefined], ["medium", "medium", undefined], ["high", "high", undefined], ["auto", undefined, undefined], ["bogus", undefined, undefined]]) {
		const { result, calls, traces } = await call(level);
		assert.equal(result.error, undefined, level);
		assert.equal(calls[0].reasoning, reasoning, level);
		assert.equal(calls[0].disableReasoning, disabled, level);
		assert.equal("reasoning" in calls[0], reasoning !== undefined, level);
		assert.equal(traces[0].attempts[0].reasoning, reasoning ?? null, level);
		assert.equal(traces[0].attempts[0].disableReasoning, disabled === true, level);
	}
	const { result, calls, traces } = await call("high", [reply('{"verdict":"continue","reasoning":"cut', "length"), reply(OK)]);
	assert.equal(result.error, undefined);
	assert.equal(result.truncatedRetry, true);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].reasoning, "high");
	assert.equal(calls[1].maxTokens, 2048);
	assert.equal(calls[1].disableReasoning, true);
	assert.equal("reasoning" in calls[1], false);
	assert.deepEqual(traces[0].attempts.map((a) => [a.reasoning, a.disableReasoning]), [["high", false], [null, true]]);
});

test("resolveJudgeModel returns the first authenticated model of a list with its label", async () => {
	const deps = {
		resolveModel: (spec) => ({ "@a": { provider: "p", id: "a" }, "@b": { provider: "p", id: "b" }, "@boom": undefined }[spec]),
		getAuth: async (model) => ({ ok: model.id !== "a" }),
	};
	assert.equal((await resolveJudgeModel(deps, ["@boom", "", "@a", "@b"])).label, "p/b");
	assert.equal(await resolveJudgeModel(deps, ["@a"]), undefined);
	assert.equal(await resolveJudgeModel(deps, []), undefined);
	assert.equal(await resolveJudgeModel({ resolveModel: () => { throw new Error("x"); }, getAuth: async () => ({ ok: true }) }, ["@a"]), undefined);
});
