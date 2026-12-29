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
