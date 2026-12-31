import assert from "node:assert/strict";
import test from "node:test";
import {
	completionBlockers, isState, mutate, mutateInternal, openWork, recap, renderFull, syncGoal, uiProjection, USER_ONLY_OPS,
} from "../src/state.ts";
import { parseJudgeOutput } from "../src/judge.ts";
import { buildProjection } from "../src/render.ts";
import { started, tick } from "./fixture.mjs";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params, limits = LIMITS) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, limits, "judge") : mutate(state, params, limits, "agent");
const user = (state, params, limits = LIMITS) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, limits, "user") : mutate(state, params, limits, "user");
const checked = (state) => {
	assert.equal(isState(state), true, "state must satisfy isState");
	return state;
};

function tree() {
	return agent(syncGoal(undefined, { id: "goal-1", objective: "Evaluate moving to Jetson", status: "active" }), {
		op: "init",
		items: [
			{ ref: "bench", title: "Benchmark both platforms", kind: "subgoal", purpose: "Know the real gap", whyHere: "Phase 1: measure" },
			{ title: "Run Jetson benchmark", parentId: "bench" },
		],
	});
}

test("btw_add records a side-track entry without touching the task tree", () => {
	const base = tree();
	const next = checked(user(base, { op: "btw_add", question: "How warm does the Jetson get under load?" }));
	assert.deepEqual(next.btw, [{ id: "b1", question: "How warm does the Jetson get under load?", status: "open", createdSeq: next.seq, updatedSeq: next.seq }]);
	assert.equal(next.nodes.length, base.nodes.length, "BTW never enters the main task tree");
	assert.equal(next.mainline.text, "Evaluate moving to Jetson", "mainline is seeded from the goal");
	assert.deepEqual(completionBlockers(next), completionBlockers(base), "an open BTW adds no completion blocker");
	assert.deepEqual(openWork(next), openWork(base));
});

test("btw_answer files a fast result; a second answer is rejected", () => {
	const withBtw = user(tree(), { op: "btw_add", question: "What is the fan curve?" });
	const answered = checked(agent(withBtw, { op: "btw_answer", id: "b1", answer: "Fan peaks at 62 C.", model: "stub/fast" }));
	assert.equal(answered.btw[0].status, "answered");
	assert.equal(answered.btw[0].answer, "Fan peaks at 62 C.");
	assert.equal(answered.btw[0].model, "stub/fast");
	assert.throws(() => agent(answered, { op: "btw_answer", id: "b1", answer: "again" }), /not open/);
	assert.throws(() => agent(withBtw, { op: "btw_answer", id: "b9", answer: "x" }), /unknown BTW/);
});

test("promotion is owner-only, switches the single mainline, demotes the old one and audits", () => {
	assert.ok(USER_ONLY_OPS.includes("btw_promote"));
	const withBtw = user(tree(), { op: "btw_add", question: "Switch the whole line to Jetson instead?" });
	const answered = agent(withBtw, { op: "btw_answer", id: "b1", answer: "Yes, it is cheaper." });
	assert.throws(() => agent(answered, { op: "btw_promote", id: "b1" }), /owner's call/);
	const promoted = checked(user(answered, { op: "btw_promote", id: "b1" }));
	assert.equal(promoted.mainline.text, "Switch the whole line to Jetson instead?");
	assert.equal(promoted.mainline.btwId, "b1");
	assert.equal(promoted.btw[0].status, "promoted");
	assert.equal(promoted.nodes.length, answered.nodes.length, "promotion does not rewrite the task tree");
	assert.equal(promoted.goal.text, answered.goal.text, "promotion does not rewrite the goal");
	const demoted = promoted.btw.find((b) => b.status === "superseded");
	assert.ok(demoted, "the old mainline becomes side-track history");
	assert.equal(demoted.question, "Evaluate moving to Jetson");
	assert.equal(demoted.promotedFrom, "b1");
	assert.deepEqual(promoted.audit, [{ seq: demoted.createdSeq, kind: "promote", fromBtw: "b1", from: "Evaluate moving to Jetson", to: "Switch the whole line to Jetson instead?" }]);
	assert.throws(() => user(promoted, { op: "btw_promote", id: "b1" }), /already the mainline/);
	assert.throws(() => user(promoted, { op: "btw_promote", id: demoted.id }), /superseded/);
});

test("projection, recap and UI projection carry the mainline and the BTW count", () => {
	const withBtw = agent(user(tree(), { op: "btw_add", question: "Side question?" }), { op: "btw_answer", id: "b1", answer: "Done." });
	const projection = buildProjection(withBtw, "main").text;
	assert.match(projection, /Mainline: "Evaluate moving to Jetson"/);
	assert.match(projection, /BTW side-track: 1 entry \(0 open\)/);
	assert.match(recap(withBtw), /Mainline: "Evaluate moving to Jetson"/);
	assert.match(renderFull(withBtw), /BTW side-track \(1/);
	const ui = uiProjection(withBtw);
	assert.equal(ui.mainline.text, "Evaluate moving to Jetson");
	assert.equal(ui.btw[0].status, "answered");
});

test("btw judge kind: a short answer parses, a missing answer does not", () => {
	const materials = { goal: "Ship it", docs: [{ label: "BTW side-track question", text: "How warm?", quotable: true }] };
	const ok = parseJudgeOutput("btw", JSON.stringify({ reasoning: "materials mention 62 C", answer: "It peaks at 62 C." }), materials);
	assert.equal(ok.ok, true);
	assert.equal(ok.output.answer, "It peaks at 62 C.");
	assert.equal(parseJudgeOutput("btw", JSON.stringify({ reasoning: "no answer" }), materials).ok, false);
});

test("command: /smart-todo btw runs the fast tier and files a side-track answer, then promote switches the mainline", async () => {
	const f = await started({
		judge: (kind) => (kind === "btw" ? { reasoning: "from the question", answer: "It peaks at 62 C." } : undefined),
		models: { "@task": { provider: "stub", id: "deep" }, "@smol": { provider: "stub", id: "fast" }, "@default": { provider: "stub", id: "default" }, "@judge": { provider: "stub", id: "judge" } },
	}, "Ship the Jetson port", [
		{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Run on Jetson", whyHere: "Phase 1" },
		{ title: "Benchmark", parentId: "port" },
	]);
	const nodesBefore = f.state().nodes.length;
	await f.slash("btw How warm does the Jetson get under load?");
	await tick(20);
	const state = f.state();
	assert.equal(state.btw.length, 1);
	assert.equal(state.btw[0].status, "answered");
	assert.equal(state.btw[0].answer, "It peaks at 62 C.");
	assert.equal(state.btw[0].model, "stub/fast", "BTW investigation uses the fast tier");
	assert.equal(state.nodes.length, nodesBefore, "BTW investigation adds no task nodes");
	assert.equal(state.verdicts.some((v) => v.kind === "btw"), false, "a BTW answer is not a verdict");
	const btwCall = f.calls.find((c) => c.kind === "btw");
	assert.ok(btwCall, "a btw judge call happened");
	assert.equal(btwCall.model.id, "fast");
	assert.ok(f.sent.some((entry) => entry.payload.customType === "smart-todo:progress" && /Mainline: Ship the Jetson port/.test(entry.payload.content) && /BTW 1/.test(entry.payload.content)), "progress reports mainline + BTW count");
	assert.ok(f.sent.some((entry) => entry.payload.customType === "smart-todo:btw"), "a side-track result card was sent");

	await f.slash("promote b1");
	const promoted = f.state();
	// Promotion routes through onboarding: a draft for the btw question,
	// old goal paused (goalChangePending), mainline unchanged until the
	// owner confirms the new goal.
	assert.equal(promoted.mainline.text, "Ship the Jetson port");
	assert.equal(promoted.goalChangePending, true);
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.goalText, "How warm does the Jetson get under load?");
	assert.equal(draft.status, "draft_grounding");
});

test("BTW promote persists source identity and pauses the old goal; cancel leaves it paused but resumable (BLOCKER 18)", async () => {
	const f = await started({
		judge: (kind) => (kind === "btw" ? { reasoning: "from the question", answer: "It peaks at 62 C." } : undefined),
	}, "Ship the Jetson port", [
		{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Run on Jetson", whyHere: "Phase 1" },
	]);
	await f.slash("btw How warm does the Jetson get under load?");
	await tick(20);
	await f.slash("promote b1");
	const promoted = f.state();
	assert.equal(promoted.control.mode, "paused_by_owner", "old goal paused on promotion");
	assert.equal(promoted.goalChangePending, true);
	const draft = f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	assert.equal(draft.btwSourceId, "b1");
	assert.equal(draft.replacedGoalId, promoted.goalId);
	assert.equal(draft.status, "draft_grounding");
	await f.slash("cancel");
	await tick(2);
	const cancelled = f.state();
	assert.equal(cancelled.goalChangePending, false, "cancel clears goalChangePending");
	assert.equal(cancelled.control.mode, "paused_by_owner", "old goal stays paused after cancel");
	// BLOCKER 18: the attached onboarding record (not just the journal
	// draft) reaches its terminal transition.
	assert.equal(cancelled.onboarding?.status, "draft_cancelled", "attached draft is synchronously cancelled in state");
	assert.equal(f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft.status, "draft_cancelled");
	// Explicit resume works: the paused old goal is resumable.
	await f.prompt("继续");
	assert.equal(f.state().control.mode, "active", "old goal is explicitly resumable after BTW cancel");
});
