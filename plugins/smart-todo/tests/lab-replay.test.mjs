// Lab replay harness: the materials builder only. No network, no SDK runtime.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { MAX_REQUEST_BYTES, buildJudgeRequest } from "../src/judge.ts";
import { fixtureToMaterials, isNegative, parseModelSpec } from "../lab/replay.ts";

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
			"所有者发言 L3 (01-01 00:00 UTC)",
			"[代理侧] 子代理/评审返回 L9",
			"Issue 正文 L12",
			"Task map",
			"Agent's last message",
		],
	);
	assert.equal(
		materials.docs[0].text,
		'R1 [open] 在目标设备上实测 — quote: "必须在目标设备上测"\nR2 [open] 给出分步骤耗时',
	);
	// Owner documents are the quote sources; agent-side and synthetic docs are not.
	assert.deepEqual(
		materials.docs.map((doc) => doc.quotable === true),
		[false, true, false, true, false, false],
	);
	assert.equal(materials.docs[4].text, "(no task map exists yet)");
	assert.equal(materials.docs[5].text, fixture.lastMessage);
	// The answer key never reaches the judge.
	const request = buildJudgeRequest("stop", materials);
	assert.ok(!request.user.includes("不是目标设备"));
	assert.ok(!request.user.includes("未在目标设备实测"));
	assert.ok(request.user.includes("DOCUMENT 6: Agent's last message"));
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
	assert.equal(isNegative(fixture), false);
	assert.equal(isNegative({ ...fixture, expected: "done-or-owner" }), true);
});
