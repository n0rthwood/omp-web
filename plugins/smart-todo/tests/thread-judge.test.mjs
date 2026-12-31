import assert from "node:assert/strict";
import test from "node:test";
import { buildJudgeRequest, parseJudgeOutput } from "../src/judge.ts";
import { threadMaterials } from "../src/render.ts";
import { mutate, mutateInternal, syncGoal } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "judge") : mutate(state, params, LIMITS, "agent");
const user = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "user") : mutate(state, params, LIMITS, "user");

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

test("threadMaterials hydrates full owner answers from the archive by fullTextRef (BLOCKER 21)", () => {
	let state = syncGoal(undefined, { id: "goal-1", objective: "Ship", status: "active" });
	state = agent(state, { op: "owner", question: "Which?", why: "w" });
	const full = "x".repeat(5000) + " FULL-TAIL";
	state = user(state, { op: "answer", id: "d1", answer: full, ownerMessageId: "m-1", inputEventId: "evt-full", deferResolution: true });
	assert.equal(state.decisions[0].thread.at(-1).truncated, true);
	const clipped = threadMaterials(state, "d1");
	assert.match(clipped.docs[1].text, /truncated: full text archived under evt-full/);
	assert.doesNotMatch(clipped.docs[1].text, /FULL-TAIL/);
	const hydrated = threadMaterials(state, "d1", new Map([["evt-full", full]]));
	assert.match(hydrated.docs[1].text, /FULL-TAIL/);
});

test("judge queue timeout releases the slot and ignores a provider that never settles on abort", async () => {
	const { judgeQueue } = await import("../src/judge-queue.ts");
	const timers = new Map();
	let id = 0;
	const asks = [];
	const queue = judgeQueue({
		ask: (_kind, _materials, signal) => { const p = Promise.withResolvers(); asks.push({ signal, ...p }); return p.promise; },
		charge: () => {},
		setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
		clearTimer: (key) => timers.delete(key),
	});
	const job = (kind) => ({ kind, timeoutMs: 5000, materials: () => ({ goal: "g", docs: [] }), fresh: () => true });
	const first = queue.enqueue(job("triage"));
	const second = queue.enqueue(job("ledger"));
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(asks.length, 1);
	assert.equal(queue.size(), 2);
	// Fire the timeout without settling the provider: the slot must free at once.
	[...timers.values()][0].fn();
	assert.equal(asks[0].signal.aborted, true);
	const timedOut = await first;
	assert.equal(timedOut.status, "timeout");
	assert.equal(timedOut.result.error, "judge timed out");
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(asks.length, 2, "next job started without waiting for the aborted provider");
	assert.equal(queue.size(), 1);
	// A late provider result is ignored and does not disturb the running job.
	asks[0].resolve({ dropped: [], output: { late: true }, spend: { calls: 1, inputTokens: 1, outputTokens: 1 }, ms: 1 });
	asks[1].resolve({ dropped: [], output: {}, spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, ms: 1 });
	assert.equal((await second).status, "ok");
	await queue.drained();
	assert.equal(queue.size(), 0);
});
