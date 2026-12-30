import assert from "node:assert/strict";
import test from "node:test";
import { buildJudgeRequest, parseJudgeOutput } from "../src/judge.ts";
import { threadMaterials } from "../src/render.ts";
import { mutate, syncGoal } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const agent = (state, params) => mutate(state, params, LIMITS, "agent");
const user = (state, params) => mutate(state, params, LIMITS, "user");

const materials = { goal: "Ship the Jetson port", docs: [{ label: "Latest owner reply", text: "owner said: use 24 fps" }] };

test("thread judge parses structured verdicts", () => {
	const parsed = parseJudgeOutput("thread", JSON.stringify({ reasoning: "owner asked a follow-up", verdict: "needs_agent", text: "Explain SERP" }), materials);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.output.verdict, "needs_agent");
	assert.equal(parsed.output.text, "Explain SERP");
	const resolved = parseJudgeOutput("thread", JSON.stringify({ reasoning: "evidence present", verdict: "resolved", text: "done", evidence: "owner said: use 24 fps", sourceOwnerMessageId: "m-1" }), materials);
	assert.equal(resolved.ok, true);
	assert.equal(resolved.output.sourceOwnerMessageId, "m-1");
	assert.equal(parseJudgeOutput("thread", JSON.stringify({ reasoning: "r", verdict: "bogus", text: "x" }), materials).ok, false);
	assert.equal(parseJudgeOutput("thread", JSON.stringify({ reasoning: "r", verdict: "authorization", text: "ship it" }), materials).ok, false, "authorization detection without a record id is rejected");
});

test("thread judge request carries the dedicated prompt and all material docs", () => {
	const req = buildJudgeRequest("thread", materials);
	assert.match(req.system, /classify the owner's latest reply on ONE owner thread/);
	assert.match(req.user, /Latest owner reply/);
	assert.match(req.user, /use 24 fps/);
});

test("threadMaterials includes question, latest owner reply, recent thread, state and authorizations", () => {
	let state = syncGoal(undefined, { id: "goal-1", objective: "Ship the Jetson port", status: "active" });
	state = agent(state, { op: "owner", question: "What is a SERP?", why: "Owner asked", options: ["Google", "Bing"], recommendation: "Google" });
	state = user(state, { op: "answer", id: "d1", answer: "What do you mean by SERP?", ownerMessageId: "m-42", inputEventId: "evt-42", deferResolution: true });
	const m = threadMaterials(state, "d1");
	assert.ok(m);
	const labels = m.docs.map((d) => d.label);
	assert.deepEqual(labels, ["Original question", "Latest owner reply", "Recent related thread messages", "Current state", "Authorization records"]);
	assert.match(m.docs[0].text, /What is a SERP\?/);
	assert.match(m.docs[0].text, /resolutionType=/);
	assert.match(m.docs[1].text, /What do you mean by SERP\?/);
	assert.match(m.docs[2].text, /owner.*What do you mean by SERP\?/);
	assert.match(m.docs[3].text, /Control: active/);
	assert.match(m.docs[4].text, /no authorization records/);
	assert.equal(threadMaterials(state, "d99"), undefined);
});
