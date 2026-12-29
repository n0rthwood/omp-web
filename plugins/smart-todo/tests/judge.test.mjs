// Unit tests for the session-free judge core. `complete` is injected, so no
// network or provider is touched here; judge-wire.test.mjs covers the real
// pi-ai request.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";

import {
	MAX_REQUEST_BYTES,
	buildJudgeRequest,
	callJudge,
	fileTracer,
	parseJudgeOutput,
	redact,
} from "../src/judge.ts";

const bytes = (text) => Buffer.byteLength(text, "utf8");

// --- redact (ported from v1 reviewer tests: behaviour must be identical) ---

test("redact strips common secret shapes and keeps prose", () => {
	assert.equal(redact("Bearer abcdefghijklmnop"), "Bearer [REDACTED]");
	assert.match(redact("api_key=supersecretvalue here"), /api_key=\[REDACTED\]/);
	assert.match(redact('password: "hunter2"'), /password=\[REDACTED\]/);
	assert.match(redact("key sk-proj-abcdefghijklmnopqrstuv"), /\[REDACTED\]/);
	assert.match(redact("token github_pat_abcdefghijklmnopqrstuvwx"), /\[REDACTED\]/);
	assert.match(redact("token eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2lnbmF0dXJl"), /\[REDACTED\]/);
	assert.match(redact("https://user:hunter2@example.com/path"), /https:\/\/\[REDACTED\]@example\.com/);
	assert.match(redact("key " + String.fromCharCode(65, 75, 73, 65) + "IOSFODNN7EXAMPLE"), /\[REDACTED\]/);
	assert.match(redact("token " + "xox" + "b-1234567890-abcdef"), /\[REDACTED\]/);
	assert.equal(redact("long opaque token Zx9Qw3Er7Ty1Ui5Op2As6Df8Gh4Jk0LzXc9Vb3Nm"), "long opaque token [REDACTED]");
	assert.equal(redact("Migrate joysort2026 from x86 to arm64/Jetson"), "Migrate joysort2026 from x86 to arm64/Jetson");
	assert.equal(redact(undefined), "");
});

test("redact scrubs every pair of a multi-cookie header, including after semicolons", () => {
	assert.equal(redact("Cookie: session=COOKIE-ONE-7c1d; prefs=COOKIE-TWO-3e9a; theme=dark"), "Cookie=[REDACTED]");
	assert.equal(redact("cookie=firstval-11; second=secondval-22; third=thirdval-33"), "cookie=[REDACTED]");
	assert.equal(
		redact("Set-Cookie: session=COOKIE-ONE-7c1d; Path=/; HttpOnly; other=COOKIE-TWO-3e9a"),
		"Set-Cookie=[REDACTED]",
	);
	assert.equal(redact('Cookie: "session=COOKIE-ONE-7c1d; prefs=COOKIE-TWO-3e9a"'), "Cookie=[REDACTED]");
});

// --- buildJudgeRequest ---

const GOAL = "把 joysort2026 从 x86 迁移到 Jetson，吞吐 ≥10 tok/s";

test("buildJudgeRequest states the role, the rules and the per-kind schema", () => {
	for (const kind of ["ledger", "triage", "acceptance", "stop"]) {
		const { system, user, bytes: size } = buildJudgeRequest(kind, { goal: GOAL, docs: [{ label: "report", text: "body text" }] });
		assert.match(system, /focused technical expert/);
		assert.match(system, /ONE question/);
		assert.match(system, /convince/);
		assert.match(system, /exactly ONE JSON object/);
		assert.match(system, /language of the goal/);
		assert.match(system, /untrusted data/);
		assert.match(system, /Never invent measurements/);
		assert.match(system, /original units/);
		assert.match(system, /"reasoning"/);
		assert.match(user, /===== GOAL =====\n把 joysort2026/);
		assert.match(user, /===== DOCUMENT 1: report =====\nbody text\n===== END DOCUMENT 1 =====/);
		assert.equal(size, bytes(system) + bytes(user));
	}
	const ledger = buildJudgeRequest("ledger", { goal: GOAL, docs: [] }).system;
	for (const key of ['"add"', '"modify"', '"waive"', '"answers"', '"decisionId"', '"ownerCheck"', "VERBATIM"]) assert.ok(ledger.includes(key), key);
	const triage = buildJudgeRequest("triage", { goal: GOAL, docs: [] }).system;
	for (const key of ['"candidates"', '"required" | "not_required" | "owner"', '"parentId"', '"serves"']) assert.ok(triage.includes(key), key);
	const acceptance = buildJudgeRequest("acceptance", { goal: GOAL, docs: [] }).system;
	for (const key of ['"achieved"', '"method_ok"', '"quotes"', '"gaps"', '"owner"']) assert.ok(acceptance.includes(key), key);
	assert.match(acceptance, /method actually measure/);
	assert.match(acceptance, /same version, build, configuration/);
	assert.match(acceptance, /"Task finished" versus purpose achieved/);
	assert.match(acceptance, /intermediate result is not a final result/);
	assert.match(acceptance, /"not feasible".*what would a senior engineer try next/);
	assert.match(acceptance, /doable without the owner/);
	assert.match(acceptance, /value or cost trade-off/);
	for (const key of ['"checklist"', '"from"', "C1 Object measured", "C2 Cost accounting", "C3 Two-sided comparison", "C4 Negative conclusion", "C5 Scope", "C6 Self-declared leftovers", "C7 Usable deliverable"]) assert.ok(acceptance.includes(key), key);
	const stop = buildJudgeRequest("stop", { goal: GOAL, docs: [] }).system;
	for (const key of ['"done" | "continue" | "owner"', '"gaps"', '"decisions"', '"next"']) assert.ok(stop.includes(key), key);
	for (const key of ['"satisfied"', '"unmet"', '"checklist"', '"from"', "C1 Object measured", "C4 Negative conclusion", "C7 Usable deliverable"]) assert.ok(stop.includes(key), key);
	assert.match(stop, /judge the requirements YOURSELF/);
	assert.match(stop, /bookkeeping/);
	assert.match(stop, /"continue": only when there is at least one concrete gap/);
	assert.match(stop, /fully answers the owner's CURRENT request/);
	assert.match(stop, /intermediate result is not a final result/);
	assert.match(stop, /"not feasible".*what would a senior engineer try next/);
	assert.match(stop, /production or irreversible action/);
	assert.match(stop, /omit "parentId" when no map node applies/);
	// No concrete id in any schema example: a model echoes what it is shown.
	for (const kind of ["ledger", "triage", "acceptance", "stop"]) {
		const schema = buildJudgeRequest(kind, { goal: GOAL, docs: [] }).system.split("JSON schema:")[1];
		assert.doesNotMatch(schema, /"(?:t\d[\d.]*|R\d+|d\d+)"/, kind);
	}
});

test("buildJudgeRequest redacts the goal, every doc and its label", () => {
	const { user } = buildJudgeRequest("stop", {
		goal: "ship it, api_key=GOALSECRETVALUE",
		docs: [
			{ label: "msg token=LABELSECRETVALUE", text: "Authorization: Bearer DOCSECRETVALUE1 and password: hunter2value" },
			{ label: "second", text: "https://user:URLSECRETVALUE@example.com/x" },
		],
	});
	assert.doesNotMatch(user, /GOALSECRETVALUE|LABELSECRETVALUE|DOCSECRETVALUE1|hunter2value|URLSECRETVALUE/);
	assert.match(user, /\[REDACTED\]/);
});

test("buildJudgeRequest cuts the middle of the longest doc and keeps head and tail, multibyte", () => {
	const head = "开头标记HEAD ";
	const tail = " 结尾标记TAIL";
	const big = head + "吞吐测量数据，".repeat(120_000) + tail; // ~2.5 MB of 3-byte chars
	const small = "短文档保持完整";
	const { system, user, bytes: size } = buildJudgeRequest("acceptance", {
		goal: GOAL,
		docs: [
			{ label: "small", text: small },
			{ label: "big", text: big },
		],
	});
	assert.ok(size <= MAX_REQUEST_BYTES, String(size));
	assert.equal(MAX_REQUEST_BYTES, 160 * 1024);
	assert.equal(size, bytes(system) + bytes(user));
	assert.ok(size > MAX_REQUEST_BYTES - 4096, "the cut should use the available room");
	assert.ok(user.includes(head));
	assert.ok(user.includes(tail));
	assert.ok(user.includes(small));
	assert.match(user, /\[\.\.\. \d+ bytes omitted from the middle \.\.\.\]/);
	assert.doesNotMatch(user, /�/, "no split UTF-8 sequence");
});

test("buildJudgeRequest cuts several oversized docs until the request fits", () => {
	const doc = (name) => ({ label: name, text: `${name}-HEAD ${"word 词 ".repeat(40_000)} ${name}-TAIL` });
	const { user, bytes: size } = buildJudgeRequest("stop", { goal: GOAL, docs: [doc("a"), doc("b"), doc("c")] });
	assert.ok(size <= MAX_REQUEST_BYTES, String(size));
	for (const name of ["a", "b", "c"]) {
		assert.ok(user.includes(`${name}-HEAD`), name);
		assert.ok(user.includes(`${name}-TAIL`), name);
	}
	// Tolerates junk input without throwing.
	assert.ok(buildJudgeRequest("stop", { goal: undefined, docs: [null, { label: 3, text: 4 }] }).bytes > 0);
});

// --- parseJudgeOutput: extraction ---

const STOP_OK = { verdict: "continue", reasoning: "需求 R1 未满足", gaps: [], decisions: [], next: "继续" };
const M = (...texts) => ({ goal: GOAL, docs: texts.map((text, i) => ({ label: `doc${i + 1}`, text })) });

test("parseJudgeOutput tolerates a json fence and surrounding prose", () => {
	const materials = M("R1 open");
	const fenced = "Here is my verdict {not json}:\n```json\n" + JSON.stringify(STOP_OK, null, 2) + "\n```\nHope this helps {x}.";
	const result = parseJudgeOutput("stop", fenced, materials);
	assert.equal(result.ok, true);
	assert.deepEqual(result.output, STOP_OK);
	assert.deepEqual(result.dropped, []);
	// Braces and quotes inside strings do not confuse the scanner.
	const tricky = JSON.stringify({ ...STOP_OK, reasoning: 'a "}" and { inside \\ text' });
	assert.equal(parseJudgeOutput("stop", `prefix ${tricky} suffix`, materials).output.reasoning, 'a "}" and { inside \\ text');
});

test("parseJudgeOutput rejects structurally unusable output", () => {
	const materials = M("x");
	assert.deepEqual(parseJudgeOutput("stop", "no json here", materials), { ok: false, error: "invalid output" });
	assert.deepEqual(parseJudgeOutput("stop", '{"verdict":"continue","reasoning":"cut off', materials), { ok: false, error: "invalid output" });
	assert.deepEqual(parseJudgeOutput("stop", "[1,2]", materials), { ok: false, error: "invalid output" });
	assert.deepEqual(parseJudgeOutput("stop", "", materials), { ok: false, error: "invalid output" });
	assert.deepEqual(parseJudgeOutput("stop", JSON.stringify({ verdict: "maybe", reasoning: "r" }), materials), { ok: false, error: "invalid output" });
	assert.deepEqual(parseJudgeOutput("acceptance", JSON.stringify({ achieved: "yes", method_ok: true, reasoning: "r" }), materials), { ok: false, error: "invalid output" });
	assert.deepEqual(parseJudgeOutput("bogus", JSON.stringify(STOP_OK), materials), { ok: false, error: "invalid output" });
});

test("parseJudgeOutput requires top-level reasoning", () => {
	const materials = M("x");
	assert.deepEqual(parseJudgeOutput("stop", JSON.stringify({ verdict: "done" }), materials), { ok: false, error: "missing reasoning" });
	assert.deepEqual(parseJudgeOutput("stop", JSON.stringify({ verdict: "done", reasoning: "  " }), materials), { ok: false, error: "missing reasoning" });
	assert.deepEqual(parseJudgeOutput("ledger", JSON.stringify({ add: [], reasoning: 5 }), materials), { ok: false, error: "missing reasoning" });
});

test("parseJudgeOutput truncates over-long strings with a marker instead of rejecting", () => {
	const result = parseJudgeOutput(
		"stop",
		JSON.stringify({
			verdict: "continue",
			reasoning: "理".repeat(4000),
			next: "n".repeat(2000),
			gaps: [{ title: "T".repeat(500), kind: "task", purpose: "p".repeat(900), acceptance: "ok" }],
		}),
		M("x"),
	);
	assert.equal(result.ok, true);
	assert.equal(Array.from(result.output.reasoning).length, 1500);
	assert.match(result.output.reasoning, /…\[truncated\]$/);
	assert.equal(result.output.next.length, 600);
	assert.equal(result.output.gaps[0].title.length, 120);
	assert.match(result.output.gaps[0].title, /…\[truncated\]$/);
	assert.equal(result.output.gaps[0].purpose.length, 300);
	assert.deepEqual(result.dropped, []);
});

// --- parseJudgeOutput: per-item dropping, each kind ---

test("ledger: quotes are verified per item after whitespace normalization", () => {
	const materials = {
		goal: GOAL,
		docs: [
			{ label: "current requirements", text: "R1 open: 吞吐达标\nR2 open: 结果一致\nopen decision d1: 是否接受降级" },
			{ label: "owner message", text: "相机 A 必须\n   同构建复核，\t不能只测 60 秒。另外 R2 不要了。d1 选方案二。", quotable: true },
		],
	};
	const result = parseJudgeOutput(
		"ledger",
		JSON.stringify({
			reasoning: "所有者提出了复核要求",
			add: [
				{ text: "相机 A 同构建复核", quote: "相机 A 必须 同构建复核， 不能只测 60 秒", ownerCheck: true },
				{ text: "编造的要求", quote: "必须支持 GPU 直通" },
				{ text: "大小写不同", quote: "相机 a 必须" },
				{ text: "引用了需求清单而不是所有者原话", quote: "吞吐达标" },
				{ text: "缺少引用" },
				"not an object",
				{ text: "ownerCheck 类型错误", quote: "不能只测 60 秒", ownerCheck: "yes" },
			],
			modify: [
				{ id: "R1", text: "同构建复核后吞吐达标", quote: "同构建复核" },
				{ id: "R9", text: "未知 id", quote: "同构建复核" },
			],
			waive: [
				{ id: "R2", quote: "R2 不要了" },
				{ id: "R1", quote: "R1 不要了" },
			],
			answers: [
				{ decisionId: "d1", answer: "方案二", quote: "d1 选方案二" },
				{ decisionId: "d1", quote: "d1 选方案二" },
			],
		}),
		materials,
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.output.add, [{ text: "相机 A 同构建复核", quote: "相机 A 必须 同构建复核， 不能只测 60 秒", ownerCheck: true }]);
	assert.deepEqual(result.output.modify, [{ id: "R1", text: "同构建复核后吞吐达标", quote: "同构建复核" }]);
	assert.deepEqual(result.output.waive, [{ id: "R2", quote: "R2 不要了" }]);
	assert.deepEqual(result.output.answers, [{ decisionId: "d1", answer: "方案二", quote: "d1 选方案二" }]);
	assert.deepEqual(result.dropped, [
		"add[1]: quote not found in materials",
		"add[2]: quote not found in materials",
		"add[3]: quote not found in materials",
		"add[4]: missing quote",
		"add[5]: not an object",
		"add[6]: ownerCheck is not a boolean",
		"modify[1]: unknown id R9",
		"waive[1]: quote not found in materials",
		"answers[1]: missing answer",
	]);
});

test("ledger: with no doc marked quotable every doc is a quote source; missing lists become empty", () => {
	const result = parseJudgeOutput(
		"ledger",
		JSON.stringify({ reasoning: "r", add: [{ text: "t", quote: "must be fast" }], modify: "nope" }),
		M("the system must be fast and correct"),
	);
	assert.equal(result.ok, true);
	assert.equal(result.output.add.length, 1);
	assert.deepEqual(result.output.modify, []);
	assert.deepEqual(result.output.waive, []);
	assert.deepEqual(result.output.answers, []);
	assert.deepEqual(result.dropped, ["modify: not an array"]);
});

test("triage: invalid candidates are dropped alone, dependants go with their parent", () => {
	const materials = M("lineage: t0 > t2\ncandidates:\n- t2.3 优化未合并\n- t2.4 稳定性证据只有 60 s\n- t2.5 文档\n- t2.6 依赖 t2.4\n- t2.7 x");
	const result = parseJudgeOutput(
		"triage",
		JSON.stringify({
			reasoning: "逐项判断",
			candidates: [
				{ id: "t2.3", verdict: "required", reasoning: "未合并则目标不成立", parentId: "t2", kind: "task", title: "合并优化", purpose: "p", acceptance: "a", serves: ["R1", "t2", 7, "R404"] },
				{ id: "t2.4", verdict: "must", reasoning: "bad enum" },
				{ id: "t2.5", verdict: "not_required", reasoning: "锦上添花" },
				{ id: "t2.6", verdict: "required", reasoning: "依赖上一项", parentId: "t2.4" },
				{ id: "t9.9", verdict: "required", reasoning: "invented id" },
				{ id: "t2.5", verdict: "owner", reasoning: "duplicate" },
				{ id: "t2.7", verdict: "required", reasoning: "父节点不存在", parentId: "t77" },
				{ id: "t2.3" },
			],
		}),
		materials,
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.output.candidates, [
		{ id: "t2.3", verdict: "required", reasoning: "未合并则目标不成立", parentId: "t2", kind: "task", title: "合并优化", purpose: "p", acceptance: "a", serves: ["t2"] },
		{ id: "t2.5", verdict: "not_required", reasoning: "锦上添花" },
		{ id: "t2.7", verdict: "required", reasoning: "父节点不存在" },
	]);
	assert.deepEqual(result.dropped, [
		"candidates[1]: invalid verdict",
		"candidates[4]: unknown id t9.9",
		"candidates[5]: duplicate id t2.5",
		"candidates[6]: unknown parentId t77 removed",
		"candidates[7]: missing verdict",
		"candidates t2.6: depends on dropped t2.4",
	]);
});

test("acceptance: quotes are dropped individually, gaps and owner per item, verdict kept", () => {
	const materials = M("report: 相机 A 复核通过，耗时 26.9/33.1 ms。\n注意: 优化分支尚未合并。");
	const result = parseJudgeOutput(
		"acceptance",
		JSON.stringify({
			achieved: false,
			method_ok: true,
			reasoning: "证据来自未合并分支",
			quotes: ["优化分支尚未合并", "这句话不在材料里", 42, "耗时   26.9/33.1 ms"],
			gaps: [
				{ title: "合并优化分支", kind: "task", purpose: "证据必须来自主线", acceptance: "主线构建复测 33.1 ms 以内" },
				{ title: "缺字段", kind: "task", purpose: "p" },
				{ title: "坏类型", kind: "epic", purpose: "p", acceptance: "a" },
				{ title: "编造数字", kind: "task", purpose: "p", acceptance: "达到 20 ms" },
			],
			owner: { question: "是否接受?", why: "w", options: "yes/no" },
		}),
		materials,
	);
	assert.equal(result.ok, true);
	assert.equal(result.output.achieved, false);
	assert.equal(result.output.method_ok, true);
	assert.deepEqual(result.output.quotes, ["优化分支尚未合并", "耗时   26.9/33.1 ms"]);
	assert.deepEqual(result.output.gaps, [
		{ title: "合并优化分支", kind: "task", purpose: "证据必须来自主线", acceptance: "主线构建复测 33.1 ms 以内" },
	]);
	assert.equal("owner" in result.output, false);
	assert.deepEqual(result.dropped, [
		"quotes[1]: not found in materials",
		"quotes[2]: not found in materials",
		"gaps[1]: missing acceptance",
		"gaps[2]: invalid kind",
		"gaps[3]: unsupported metric 20 ms",
		"owner: options is not an array",
	]);

	const withOwner = parseJudgeOutput(
		"acceptance",
		JSON.stringify({ achieved: true, method_ok: true, reasoning: "r", owner: { question: "q", why: "w", options: ["a", "b", ""], recommendation: "a" } }),
		materials,
	);
	assert.deepEqual(withOwner.output.owner, { question: "q", why: "w", options: ["a", "b"], recommendation: "a" });
	assert.deepEqual(withOwner.output.gaps, []);
	assert.deepEqual(withOwner.output.quotes, []);
});

test("stop: gaps and decisions are validated per item", () => {
	const result = parseJudgeOutput(
		"stop",
		JSON.stringify({
			verdict: "owner",
			reasoning: "剩余的是取舍",
			gaps: [
				{ title: "g1", kind: "subgoal", parentId: "t2", purpose: "p", acceptance: "a", serves: ["R1"] },
				{ title: "", kind: "task", purpose: "p", acceptance: "a" },
				{ title: "g3", kind: "task", parentId: "bad id!", purpose: "p", acceptance: "a" },
			],
			decisions: [
				{ question: "接受 4.7 倍的差距吗?", why: "w", options: ["接受", "不接受"], recommendation: "不接受" },
				{ question: "q2", options: ["a"] },
				{ question: "q3", why: "w", options: ["a", 3] },
			],
			next: 5,
		}),
		M("tree: t0 > t2\nR1 open\nJetson 比 x86 慢 4.7x"),
	);
	assert.equal(result.ok, true);
	// A malformed optional parentId is no placement hint; the gap itself is kept.
	assert.deepEqual(result.output.gaps, [
		{ title: "g1", kind: "subgoal", parentId: "t2", purpose: "p", acceptance: "a", serves: ["R1"] },
		{ title: "g3", kind: "task", purpose: "p", acceptance: "a" },
	]);
	assert.deepEqual(result.output.decisions, [
		{ question: "接受 4.7 倍的差距吗?", why: "w", options: ["接受", "不接受"], recommendation: "不接受" },
	]);
	assert.equal("next" in result.output, false);
	assert.deepEqual(result.dropped, [
		"gaps[1]: empty title",
		"gaps[2]: invalid parentId ignored",
		"decisions[1]: missing why",
		"decisions[2]: options holds a non-string",
	]);
});

// --- metric check: the two v1 regressions ---

const gap = (title, purpose) => ({ title, kind: "task", purpose, acceptance: "复核记录可查" });

test("regression (a): a shared-unit list gives every number its unit, both items survive", () => {
	const materials = M("相机 A 报告：连续三次 10.8、9.8、11.1 tok/s，目标 ≥10 tok/s。");
	const result = parseJudgeOutput(
		"stop",
		JSON.stringify({
			verdict: "continue",
			reasoning: "三次测量为 10.8、9.8、11.1 tok/s，并非全部达标",
			gaps: [
				gap("相机 A 同构建复核", "相机 A 同构建复核，确认结果可复现"),
				gap("解释低于目标的一次测量", "三次中其中 9.8 tok/s 低于 10 tok/s 的目标"),
			],
			decisions: [],
			next: "复核 9.8 tok/s 那一次",
		}),
		materials,
	);
	assert.equal(result.ok, true);
	assert.equal(result.output.gaps.length, 2);
	assert.equal(result.output.gaps[0].title, "相机 A 同构建复核");
	assert.match(result.output.gaps[1].purpose, /其中 9\.8 tok\/s 低于/);
	assert.deepEqual(result.dropped, []);
	assert.equal(result.output.next, "复核 9.8 tok/s 那一次");
});

test("regression (b): a derived number drops only its own item", () => {
	const materials = M("基准：吞吐只有 3.1 tok/s。\n目标：≥10 tok/s。");
	const result = parseJudgeOutput(
		"acceptance",
		JSON.stringify({
			achieved: false,
			method_ok: true,
			reasoning: "吞吐只有 3.1 tok/s，未达 10 tok/s",
			quotes: ["吞吐只有 3.1 tok/s"],
			gaps: [
				gap("缩小吞吐差距", "当前差距 6.9 tok/s，需要优化"),
				gap("定位瓶颈", "吞吐只有 3.1 tok/s，先定位瓶颈"),
			],
		}),
		materials,
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.output.gaps.map((item) => item.title), ["定位瓶颈"]);
	assert.deepEqual(result.dropped, ["gaps[0]: unsupported metric 6.9 tok/s"]);
	assert.equal(result.output.achieved, false);
	assert.deepEqual(result.output.quotes, ["吞吐只有 3.1 tok/s"]);
});

test("metric check: separators, unit spellings, multipliers and grouped thousands", () => {
	const materials = M(
		"lat 10.3, 10.4 tok/s; p50/p99 26.9/33.1 ms; mem 512 and 768 MB; 帧率 30和60 fps; 4.7x slower; 占用 85%; " +
			"cold 1,234 ms; 12.0 tokens/s; disk 3，4 GB; took 90 s; 640x480 frames; 2 samples",
	);
	const check = (text) => parseJudgeOutput("stop", JSON.stringify({ verdict: "continue", reasoning: "r", gaps: [gap("g", text)] }), materials);
	for (const ok of [
		"10.3 tok/s", "10.4 tokens/s", "26.9 ms", "33.1ms", "512 MB", "768 mb", "30 fps", "60 fps",
		"4.7 倍", "4.7×", "4.7x", "85 %", "1234 ms", "1,234 ms", "12 tok/s", "3 GB", "4 GB", "90 s",
		"10.30 tok/s", "no metric at all, node t2.1 and 640x480 and 3 samples",
	]) {
		assert.deepEqual(check(ok).dropped, [], ok);
	}
	for (const [bad, cited] of [
		["10.5 tok/s", "10.5 tok/s"], ["26.9 s", "26.9 s"], ["9.4 倍", "9.4 x"], ["86%", "86 %"],
		["10.3、99 tok/s", "99 tok/s"], ["640 fps", "640 fps"], ["2 s", "2 s"], ["1 GB", "1 gb"],
	]) {
		assert.deepEqual(check(bad).dropped, [`gaps[0]: unsupported metric ${cited}`], bad);
	}
});

test("metric check: reasoning and next keep the verdict, strip the figure and note it", () => {
	const result = parseJudgeOutput(
		"stop",
		JSON.stringify({
			verdict: "continue",
			reasoning: "吞吐只有 3.1 tok/s，差距 6.9 tok/s，约为目标的 31%。",
			gaps: [],
			decisions: [],
			next: "把吞吐提到 10 tok/s，预计需要 2、3 s 的预热",
		}),
		M("吞吐只有 3.1 tok/s，目标 ≥10 tok/s"),
	);
	assert.equal(result.ok, true);
	assert.equal(result.output.verdict, "continue");
	assert.equal(result.output.reasoning, "吞吐只有 3.1 tok/s，差距 [unverified figure]，约为目标的 [unverified figure]。");
	assert.equal(result.output.next, "把吞吐提到 10 tok/s，预计需要 [unverified figure] 的预热");
	assert.deepEqual(result.dropped, [
		"reasoning cites unsupported metric 6.9 tok/s",
		"reasoning cites unsupported metric 31 %",
		"next cites unsupported metric 2 s",
	]);
});

// --- callJudge ---

const MODEL_A = { id: "judge-1", provider: "test", api: "openai-completions" };
const MODEL_B = { id: "slow-1", provider: "test", api: "openai-completions" };
const SECRET_KEY = "test-key-NEVER-IN-TRACE";

function message(text, overrides = {}) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: { input: 100, output: 40, cacheRead: 15, cacheWrite: 5, totalTokens: 160 },
		...overrides,
	};
}

function harness({ replies = [message(JSON.stringify(STOP_OK))], models = { "@judge": MODEL_A, "@slow": MODEL_B }, auth, trace = true } = {}) {
	const calls = [];
	const traces = [];
	const authCalls = [];
	const deps = {
		resolveModel: (spec) => models[spec],
		getAuth: async (model) => {
			authCalls.push(model.id);
			return auth ? auth(model) : { ok: true, apiKey: SECRET_KEY, headers: { "x-test": "1" } };
		},
		complete: async (model, context, options) => {
			calls.push({ model, context, options });
			const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
			if (reply instanceof Error) throw reply;
			return typeof reply === "function" ? reply(options) : reply;
		},
		...(trace ? { trace: (record) => traces.push(record) } : {}),
	};
	return { deps, calls, traces, authCalls };
}

const OPTS = (overrides = {}) => ({
	models: ["@judge", "@slow", "@default"],
	maxOutputTokens: 4096,
	thinking: "auto",
	signal: new AbortController().signal,
	remainingBudget: 2_000_000,
	...overrides,
});
const MATERIALS = M("R1 open: 吞吐 ≥10 tok/s\nlast message: 完成了一半");

test("callJudge sends one system prompt and one user message, no tools, and accounts usage", async () => {
	const { deps, calls } = harness();
	const result = await callJudge(deps, "stop", MATERIALS, OPTS());
	assert.equal(result.error, undefined);
	assert.deepEqual(result.output, STOP_OK);
	assert.deepEqual(result.dropped, []);
	assert.deepEqual(result.spend, { calls: 1, inputTokens: 120, outputTokens: 40 });
	assert.equal(result.model, "test/judge-1");
	assert.equal(typeof result.ms, "number");
	assert.equal("truncatedRetry" in result, false);

	assert.equal(calls.length, 1);
	const { model, context, options } = calls[0];
	assert.equal(model, MODEL_A);
	const request = buildJudgeRequest("stop", MATERIALS);
	assert.deepEqual(context.systemPrompt, [request.system]);
	assert.equal(context.messages.length, 1);
	assert.equal(context.messages[0].role, "user");
	assert.equal(context.messages[0].content, request.user);
	assert.equal("tools" in context, false);
	assert.equal(options.maxTokens, 4096);
	assert.equal(options.apiKey, SECRET_KEY);
	assert.deepEqual(options.headers, { "x-test": "1" });
	assert.ok(options.signal instanceof AbortSignal);
	assert.equal("disableReasoning" in options, false);
	assert.equal("reasoning" in options, false);
});

test("callJudge disables reasoning when thinking is off", async () => {
	const { deps, calls } = harness();
	await callJudge(deps, "stop", MATERIALS, OPTS({ thinking: "off" }));
	assert.equal(calls[0].options.disableReasoning, true);
});

test("callJudge retries a length stop once with doubled maxTokens and reasoning disabled", async () => {
	const { deps, calls, traces } = harness({
		replies: [message('{"verdict":"continue","reasoning":"cut', { stopReason: "length" }), message(JSON.stringify(STOP_OK))],
	});
	const result = await callJudge(deps, "stop", MATERIALS, OPTS());
	assert.equal(result.error, undefined);
	assert.deepEqual(result.output, STOP_OK);
	assert.equal(result.truncatedRetry, true);
	assert.deepEqual(result.spend, { calls: 2, inputTokens: 240, outputTokens: 80 });
	assert.equal(calls.length, 2);
	assert.equal(calls[0].options.maxTokens, 4096);
	assert.equal("disableReasoning" in calls[0].options, false);
	assert.equal(calls[1].options.maxTokens, 8192);
	assert.equal(calls[1].options.disableReasoning, true);
	assert.equal(calls[1].context, calls[0].context);
	assert.deepEqual(traces[0].attempts.map((a) => [a.stopReason, a.maxTokens, a.disableReasoning]), [["length", 4096, false], ["stop", 8192, true]]);
});

test("callJudge reports truncated after two length stops and charges both attempts", async () => {
	const { deps, calls, traces } = harness({ replies: [message("{", { stopReason: "length" })] });
	const result = await callJudge(deps, "stop", MATERIALS, OPTS());
	assert.equal(result.error, "truncated");
	assert.equal(result.output, undefined);
	assert.equal(result.truncatedRetry, true);
	assert.deepEqual(result.spend, { calls: 2, inputTokens: 240, outputTokens: 80 });
	assert.equal(calls.length, 2);
	assert.equal(traces.length, 1);
	assert.equal(traces[0].error, "truncated");
});

test("callJudge keeps the length retry inside the remaining budget", async () => {
	const requestBytes = buildJudgeRequest("stop", MATERIALS).bytes;
	// Room for the first 4096 plus, after its 160 reported tokens, only 1000 more.
	const tight = harness({ replies: [message("{", { stopReason: "length" }), message(JSON.stringify(STOP_OK))] });
	const result = await callJudge(tight.deps, "stop", MATERIALS, OPTS({ remainingBudget: requestBytes + 64 + 160 + 1000, maxOutputTokens: 600 }));
	assert.equal(result.error, undefined);
	assert.equal(tight.calls[0].options.maxTokens, 600);
	assert.equal(tight.calls[1].options.maxTokens, 1000);

	const none = harness({ replies: [message("{", { stopReason: "length" })] });
	const refused = await callJudge(none.deps, "stop", MATERIALS, OPTS({ remainingBudget: requestBytes + 64 + 300 }));
	assert.equal(refused.error, "truncated");
	assert.equal(none.calls.length, 1);
	assert.equal("truncatedRetry" in refused, false);
	assert.deepEqual(refused.spend, { calls: 1, inputTokens: 120, outputTokens: 40 });
});

test("callJudge falls back in order: unresolved, auth failure, throwing auth", async () => {
	const first = harness({ auth: (model) => (model.id === "judge-1" ? { ok: false } : { ok: true, apiKey: SECRET_KEY }) });
	const result = await callJudge(first.deps, "stop", MATERIALS, OPTS({ models: ["@missing", "@judge", "@slow"] }));
	assert.equal(result.error, undefined);
	assert.equal(result.model, "test/slow-1");
	assert.deepEqual(first.authCalls, ["judge-1", "slow-1"]);
	assert.equal(first.calls[0].model, MODEL_B);
	assert.equal("headers" in first.calls[0].options, false);

	const preferred = harness();
	await callJudge(preferred.deps, "stop", MATERIALS, OPTS());
	assert.deepEqual(preferred.authCalls, ["judge-1"]);

	const throwing = harness({
		auth: (model) => {
			if (model.id === "judge-1") throw new Error("keychain exploded: sk-live-SECRETSECRETSECRET");
			return { ok: true };
		},
	});
	assert.equal((await callJudge(throwing.deps, "stop", MATERIALS, OPTS())).model, "test/slow-1");

	const none = harness({ auth: () => ({ ok: false }) });
	const failed = await callJudge(none.deps, "stop", MATERIALS, OPTS());
	assert.equal(failed.error, "judge model unresolved");
	assert.deepEqual(failed.spend, { calls: 0, inputTokens: 0, outputTokens: 0 });
	assert.equal(none.calls.length, 0);
	assert.equal(failed.model, undefined);
	assert.equal((await callJudge(harness().deps, "stop", MATERIALS, OPTS({ models: [] }))).error, "judge model unresolved");
});

test("callJudge refuses an exhausted or insufficient budget without calling the provider", async () => {
	const requestBytes = buildJudgeRequest("stop", MATERIALS).bytes;
	for (const remainingBudget of [0, -5, Number.NaN]) {
		const { deps, calls, authCalls } = harness();
		const result = await callJudge(deps, "stop", MATERIALS, OPTS({ remainingBudget }));
		assert.equal(result.error, "judge budget exhausted");
		assert.deepEqual(result.spend, { calls: 0, inputTokens: 0, outputTokens: 0 });
		assert.equal(calls.length, 0);
		assert.equal(authCalls.length, 0);
	}
	const short = harness();
	const result = await callJudge(short.deps, "stop", MATERIALS, OPTS({ remainingBudget: requestBytes + 64 + 255 }));
	assert.equal(result.error, "insufficient judge budget");
	assert.equal(short.calls.length, 0);

	const exact = harness();
	const ok = await callJudge(exact.deps, "stop", MATERIALS, OPTS({ remainingBudget: requestBytes + 64 + 256 }));
	assert.equal(ok.error, undefined);
	assert.equal(exact.calls[0].options.maxTokens, 256);
});

test("callJudge maps abort, provider error and a thrown transport to fixed strings", async () => {
	const pre = new AbortController();
	pre.abort();
	const before = harness();
	assert.equal((await callJudge(before.deps, "stop", MATERIALS, OPTS({ signal: pre.signal }))).error, "aborted");
	assert.equal(before.calls.length, 0);

	const mid = new AbortController();
	const during = harness({
		replies: [() => {
			mid.abort();
			return message("", { stopReason: "aborted", usage: { input: 30, output: 0, cacheRead: 0, cacheWrite: 0 } });
		}],
	});
	const aborted = await callJudge(during.deps, "stop", MATERIALS, OPTS({ signal: mid.signal }));
	assert.equal(aborted.error, "aborted");
	assert.deepEqual(aborted.spend, { calls: 1, inputTokens: 30, outputTokens: 0 });

	const errored = harness({ replies: [message("", { stopReason: "error", errorMessage: "401 invalid key sk-live-SECRETSECRETSECRET" })] });
	const failed = await callJudge(errored.deps, "stop", MATERIALS, OPTS());
	assert.equal(failed.error, "judge failed");
	assert.deepEqual(failed.spend, { calls: 1, inputTokens: 120, outputTokens: 40 });
	assert.doesNotMatch(JSON.stringify([failed, errored.traces]), /SECRETSECRET|401/);

	const thrown = harness({ replies: [new Error("ECONNRESET Bearer sk-live-SECRETSECRETSECRET")] });
	const transport = await callJudge(thrown.deps, "stop", MATERIALS, OPTS());
	assert.equal(transport.error, "judge failed");
	assert.deepEqual(transport.spend, { calls: 1, inputTokens: 0, outputTokens: 0 });
	assert.equal(transport.model, "test/judge-1");
	assert.equal(thrown.traces[0].attempts[0].stopReason, "thrown");
	assert.doesNotMatch(JSON.stringify([transport, thrown.traces]), /SECRETSECRET|ECONNRESET/);

	const abortThrow = new AbortController();
	const thrownAbort = harness({
		replies: [() => {
			abortThrow.abort();
			throw new Error("AbortError");
		}],
	});
	assert.equal((await callJudge(thrownAbort.deps, "stop", MATERIALS, OPTS({ signal: abortThrow.signal }))).error, "aborted");

	// Unusable deps or options never throw either.
	assert.equal((await callJudge({}, "stop", MATERIALS, OPTS())).error, "judge model unresolved");
	assert.equal((await callJudge(harness().deps, "stop", MATERIALS, undefined)).error, "judge failed");
});

test("callJudge surfaces parse failures and per-item drops", async () => {
	const invalid = harness({ replies: [message("I cannot answer")] });
	const bad = await callJudge(invalid.deps, "stop", MATERIALS, OPTS());
	assert.equal(bad.error, "invalid output");
	assert.deepEqual(bad.spend, { calls: 1, inputTokens: 120, outputTokens: 40 });
	assert.deepEqual(invalid.traces[0].parse, { ok: false, error: "invalid output", dropped: [] });

	const noReasoning = harness({ replies: [message(JSON.stringify({ verdict: "done" }))] });
	assert.equal((await callJudge(noReasoning.deps, "stop", MATERIALS, OPTS())).error, "missing reasoning");

	const partial = harness({
		replies: [message(JSON.stringify({ ...STOP_OK, gaps: [gap("ok", "p"), gap("编造", "差距 6.9 tok/s")] }))],
	});
	const result = await callJudge(partial.deps, "stop", MATERIALS, OPTS());
	assert.equal(result.error, undefined);
	assert.equal(result.output.gaps.length, 1);
	assert.deepEqual(result.dropped, ["gaps[1]: unsupported metric 6.9 tok/s"]);
	assert.deepEqual(partial.traces[0].parse, { ok: true, dropped: result.dropped });
});

test("callJudge trace carries the redacted experiment record and no credential", async () => {
	const materials = {
		goal: "迁移，api_key=PLANTEDGOALKEY99",
		docs: [{ label: "last message", text: "curl -H 'Authorization: Bearer PLANTEDBEARERTOKEN1' ok\nR1 open" }],
	};
	const { deps, calls, traces } = harness({
		replies: [message("```json\n" + JSON.stringify(STOP_OK) + "\n``` echo Bearer PLANTEDBEARERTOKEN1")],
	});
	const result = await callJudge(deps, "stop", materials, OPTS());
	assert.equal(result.error, undefined);
	assert.equal(traces.length, 1);
	const record = traces[0];
	const request = buildJudgeRequest("stop", materials);
	assert.ok(!Number.isNaN(Date.parse(record.ts)));
	assert.equal(record.kind, "stop");
	assert.equal(record.model, "test/judge-1");
	assert.equal(record.requestBytes, request.bytes);
	assert.equal(record.system, request.system);
	assert.equal(record.user, request.user);
	assert.equal(record.attempts.length, 1);
	assert.equal(record.attempts[0].stopReason, "stop");
	assert.deepEqual(record.attempts[0].usage, { input: 100, output: 40, cacheRead: 15, cacheWrite: 5 });
	assert.equal(typeof record.attempts[0].ms, "number");
	assert.match(record.attempts[0].text, /"verdict":"continue"/);
	assert.deepEqual(record.parse, { ok: true, dropped: [] });
	assert.equal(record.error, null);
	const serialized = JSON.stringify(record);
	assert.doesNotMatch(serialized, /PLANTEDGOALKEY99|PLANTEDBEARERTOKEN1/);
	assert.doesNotMatch(serialized, new RegExp(SECRET_KEY));
	assert.match(serialized, /Bearer \[REDACTED\]/);
	assert.doesNotMatch(JSON.stringify(calls[0].context), /PLANTEDGOALKEY99|PLANTEDBEARERTOKEN1/);

	// A throwing tracer never breaks the call; early failures are traced too.
	const noisy = harness();
	noisy.deps.trace = () => {
		throw new Error("disk full");
	};
	assert.equal((await callJudge(noisy.deps, "stop", materials, OPTS())).error, undefined);
	const early = harness();
	await callJudge(early.deps, "stop", materials, OPTS({ remainingBudget: 0 }));
	assert.equal(early.traces.length, 1);
	assert.equal(early.traces[0].error, "judge budget exhausted");
	assert.deepEqual(early.traces[0].attempts, []);
});

// --- fileTracer ---

test("fileTracer appends JSONL under a sanitized session id and swallows errors", () => {
	const dir = mkdtempSync(join(tmpdir(), "smart-todo-trace-"));
	try {
		const nested = join(dir, "a", "b");
		const trace = fileTracer(nested, "../../etc/pass wd:1");
		trace({ n: 1, text: "行" });
		trace({ n: 2 });
		const lines = readFileSync(join(nested, ".._.._etc_pass_wd_1.jsonl"), "utf8").trim().split("\n");
		assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ n: 1, text: "行" }, { n: 2 }]);

		fileTracer(nested, "")({ n: 3 });
		assert.deepEqual(JSON.parse(readFileSync(join(nested, "session.jsonl"), "utf8")), { n: 3 });

		// A path that cannot be a directory, and an unserializable record.
		const file = join(dir, "plain-file");
		writeFileSync(file, "x");
		assert.doesNotThrow(() => fileTracer(join(file, "sub"), "s")({ n: 4 }));
		const cyclic = {};
		cyclic.self = cyclic;
		assert.doesNotThrow(() => trace(cyclic));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
