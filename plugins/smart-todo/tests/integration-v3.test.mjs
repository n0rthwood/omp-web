import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, started, tick } from "./fixture.mjs";

const draftOf = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;

async function onboard(f, goalText = "Ship the Jetson port") {
	await f.emit("session_start");
	let out = await f.tool({ op: "goal_start", goalText, ownerMessageId: "m-start", inputEventId: "e-start" });
	assert.equal(out.isError, undefined, out.content[0].text);
	out = await f.tool({ op: "goal_ground", facts: [{ claim: "Jetson board present", source: "repo", locator: "boards/jetson" }], assumptions: [] });
	assert.equal(out.isError, undefined, out.content[0].text);
	out = await f.tool({
		op: "goal_plan",
		vision: { original: goalText, successCriteria: ["Jetson port runs"], constraints: [] },
		phases: [{ title: "Port", purpose: "Port the build", acceptance: "Jetson port runs" }],
		requirements: [{ text: "Jetson port runs", quote: goalText }],
	});
	assert.equal(out.isError, undefined, out.content[0].text);
	out = await f.tool({ op: "goal_review", verdict: "accept", reasoning: "plan is sound" });
	assert.equal(out.isError, undefined, out.content[0].text);
	out = await f.tool({ op: "goal_propose" });
	assert.equal(out.isError, undefined, out.content[0].text);
	return out;
}

test("onboarding: draft -> review -> propose -> owner confirm -> init; self-confirm rejected", async () => {
	const f = fixture();
	await onboard(f);
	assert.equal(f.state(), undefined, "no init before owner confirmation");
	assert.equal(draftOf(f).status, "draft_proposed");
	assert.equal(draftOf(f).proposal.deliveryState, "delivered");
	// Agent self-confirm (no owner evidence) must be rejected, no init.
	const self = await f.tool({ op: "goal_confirm", proposalId: draftOf(f).proposal.proposalId });
	assert.equal(self.isError, true, self.content[0].text);
	assert.equal(f.state(), undefined);
	// Owner confirm with real evidence atomically inits.
	const ok = await f.tool({
		op: "goal_confirm", proposalId: draftOf(f).proposal.proposalId,
		ownerMessageId: "m-confirm", inputEventId: "e-confirm", text: "确认，按这个计划开始",
	});
	assert.equal(ok.isError, undefined, ok.content[0].text);
	const state = f.state();
	assert.equal(state.goal.text, "Ship the Jetson port");
	assert.equal(state.nodes[0].id, "t0");
	assert.ok(state.requirements.some((r) => r.text === "Jetson port runs"));
	// Execution gate during a fresh draft: start is blocked.
	const g = fixture();
	await g.emit("session_start");
	await g.tool({ op: "goal_start", goalText: "Blocked goal", ownerMessageId: "m1", inputEventId: "e1" });
	await g.slash("start");
	assert.match(g.notices.at(-1)[0], /blocked/);
	assert.equal(g.state(), undefined);
});

test("answer slash flags parse, thread judge runs, duplicate inputEventId is idempotent", async () => {
	const f = await started({ judge: (kind) => kind === "btw" ? { reasoning: "owner wants agent work", answer: "needs_agent: explain SERP" } : undefined }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	// File an owner decision directly.
	await f.tool({ op: "owner", question: "What is a SERP?", why: "Owner asked", options: [] });
	const before = f.state().decisions.length;
	assert.equal(before, 1);
	const cmd = `answer d1 What do you mean by SERP? --input-event-id=evt-42 --expected-thread-seq=0 --owner-message-id=m-42`;
	await f.slash(cmd);
	await tick(12);
	const state = f.state();
	const d = state.decisions.find((x) => x.id === "d1");
	assert.equal(d.thread.at(-1).text, "What do you mean by SERP?", "flags must not leak into answer text");
	assert.equal(d.thread.at(-1).inputEventId, "evt-42");
	// Thread judge classified it as agent work (not resolved by the judge).
	assert.equal(d.status, "waiting_agent");
	// Duplicate delivery of the same inputEventId: no second thread message.
	const lenBefore = d.thread.length;
	await f.slash(cmd);
	await tick(4);
	assert.equal(f.state().decisions.find((x) => x.id === "d1").thread.length, lenBefore);
});

test("pause input blocks auto-continue (0 wakes); resume works; ambiguous scope -> scope_uncertain", async () => {
	const f = await started(() => ({ verdict: "continue", reasoning: "keep going", gaps: [], decisions: [] }), "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.prompt("停下来，你在干什么先给我说清楚");
	assert.equal(f.state().control.mode, "paused_by_owner");
	const sentBefore = f.sent.length;
	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "Stopping." } });
	assert.equal(out, undefined, "paused: no continue");
	assert.equal(f.sent.length, sentBefore);
	await f.prompt("继续");
	assert.equal(f.state().control.mode, "active");
	await f.prompt("写到 issue 里面修");
	assert.equal(f.state().control.mode, "scope_uncertain");
});

test("completion request -> ack -> t0 close; non-ack does not close", async () => {
	const f = await started(() => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }), "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	// Drive the map to a satisfied, work-clear state through the tool.
	// Onboarding seeded R1 (the goal itself); req_add becomes R2. Both
	// must be met and verified before completion can be requested.
	await f.tool({ op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	await f.tool({ op: "req_met", id: "R2", evidence: "p95 12 ms", nodes: ["t1"] });
	for (const requirementId of ["R1", "R2"]) {
		const v = f.state().versions;
		const ver = await f.tool({
			op: "verification", requirementId, kind: "deliverable", status: "verified", verifiedBy: "evidence",
			verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: v.goalVersion, validForEvidenceVersion: v.evidenceVersion,
			requirementVersion: v.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }],
		});
		assert.equal(ver.isError, undefined, ver.content[0].text);
	}
	// Stop: exactly one completion request, no continue.
	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(out, undefined);
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length, 1);
	// A tool-carrying assistant message must not ack.
	await f.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: "summary", systemPrompt: [] });
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", id: "m-tool", content: [{ type: "toolCall", name: "bash" }] } });
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	// The bound final text acks and closes t0.
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", id: "m-final", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	assert.equal(f.state().completion.summaryState, "acked");
	assert.equal(f.state().nodes[0].status, "completed");
});

test("report raw-first capture + by-id view", async () => {
	const f = await started(() => undefined, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	const nodeId = f.state().nodes.find((n) => n.id !== "t0").id;
	await f.tool({ op: "report", id: nodeId, result: "Done.", evidence: "Test output.", method: "Ran tests." });
	const view = await f.tool({ op: "view", kind: "node", id: nodeId });
	assert.equal(view.isError, undefined, view.content[0].text);
	assert.match(view.content[0].text, new RegExp(nodeId));
	const missing = await f.tool({ op: "view", kind: "node", id: "t99" });
	assert.match(missing.content[0].text, /UNAVAILABLE/);
});

test("parseSmartTodoAnswerText mirrors the host grammar", async () => {
	const { parseSmartTodoAnswerText } = await import("../src/index.ts");
	const parsed = parseSmartTodoAnswerText("answer d2 yes please --input-event-id=e9 --expected-thread-seq=3 --owner-message-id=m9");
	assert.deepEqual(parsed, { decisionId: "d2", answer: "yes please", meta: { inputEventId: "e9", expectedThreadSeq: 3, ownerMessageId: "m9" } });
});

test("goal_confirm: one state commit, draft_confirmed journaled, old goalHistory preserved", async () => {
	const f = await started(() => undefined, "Old goal");
	await tick();
	const steps = [
		{ op: "goal_start", goalText: "Ship the Jetson port", ownerMessageId: "m-start2", inputEventId: "e-start2" },
		{ op: "goal_ground", facts: [{ claim: "Jetson board present", source: "repo", locator: "boards/jetson" }], assumptions: [] },
		{ op: "goal_plan", vision: { original: "Ship the Jetson port", successCriteria: ["Jetson port runs"], constraints: [] }, phases: [{ title: "Port", purpose: "Port the build", acceptance: "Jetson port runs" }], requirements: [{ text: "Jetson port runs", quote: "Ship the Jetson port" }] },
		{ op: "goal_review", verdict: "accept", reasoning: "plan is sound" },
		{ op: "goal_propose" },
	];
	for (const step of steps) {
		const out = await f.tool(step);
		assert.equal(out.isError, undefined, out.content[0].text);
	}
	const stateBefore = f.entries.filter((e) => e.customType === "smart-todo-state").length;
	const ok = await f.tool({ op: "goal_confirm", proposalId: draftOf(f).proposal.proposalId, ownerMessageId: "m-confirm2", inputEventId: "e-confirm2", text: "确认，按这个计划开始" });
	assert.equal(ok.isError, undefined, ok.content[0].text);
	assert.equal(f.entries.filter((e) => e.customType === "smart-todo-state").length, stateBefore + 1, "confirm must persist exactly one state commit (no init + req_add loop)");
	const state = f.state();
	assert.equal(state.goalId, `goal-${draftOf(f).draftId}`);
	assert.equal(state.onboarding.status, "draft_confirmed");
	assert.equal(state.nodes[0].id, "t0");
	assert.ok(state.requirements.some((r) => r.text === "Jetson port runs"));
	assert.ok(state.goalHistory.some((h) => h.text === "Old goal"), "replacing a goal keeps its history");
	assert.ok(state.goalHistory.some((h) => h.text === "Ship the Jetson port"));
	assert.equal(draftOf(f).status, "draft_confirmed", "confirmed draft status is journaled");
});

test("dedicated thread judge: structured verdicts applied, unbacked resolve degrades", async () => {
	const judge = (kind) => kind === "thread" ? { verdict: "needs_owner", text: "Which SERP data source should I use?", reasoning: "owner reply does not pick a source" } : undefined;
	const f = await started({ judge }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "What is a SERP?", why: "Owner asked", options: [] });
	await f.slash("answer d1 What do you mean by SERP? --input-event-id=evt-t1 --expected-thread-seq=0 --owner-message-id=m-t1");
	await tick(12);
	assert.ok(f.calls.some((c) => c.kind === "thread"), "thread judge kind used, not the btw judge");
	const d = f.state().decisions.find((x) => x.id === "d1");
	assert.equal(d.status, "waiting_owner", "needs_owner verdict goes back to the owner on the same thread");
	assert.equal(f.state().decisions.length, 1, "no new decision filed");

	const g = await started({ judge: (kind) => kind === "thread" ? { verdict: "resolved", text: "owner approved", reasoning: "owner said yes" } : undefined }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await g.tool({ op: "owner", question: "Approve prod?", why: "release gate", options: [] });
	await g.slash("answer d1 yes --input-event-id=evt-t2 --expected-thread-seq=0 --owner-message-id=m-t2");
	await tick(12);
	const gd = g.state().decisions.find((x) => x.id === "d1");
	assert.notEqual(gd.status, "resolved", "unbacked resolve must not resolve");
	assert.equal(gd.thread.at(-1).role, "judge");
	assert.match(gd.thread.at(-1).text, /without valid backing/);
});

test("native goal completion: payload recorded exactly once, only after ack", async () => {
	const f = await started(() => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }), "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	// Adopt a native goal (mode_change + reset, as the host delivers it).
	f.entries.push({ type: "mode_change", mode: "goal", data: { goal: { id: "g-native", objective: "Ship the Jetson port", status: "active" } } }, { type: "reset_boundary" });
	await f.emit("session_switch");
	const init = await f.tool({ op: "init", items: [{ title: "Only task" }] });
	assert.equal(init.isError, undefined, init.content[0].text);
	await f.tool({ op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "p95 12 ms", nodes: ["t1"] });
	const v = f.state().versions;
	const ver = await f.tool({
		op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence",
		verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: v.goalVersion, validForEvidenceVersion: v.evidenceVersion,
		requirementVersion: v.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }],
	});
	assert.equal(ver.isError, undefined, ver.content[0].text);
	const completions = () => f.entries.filter((e) => e.customType === "smart-todo-completion");
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(completions().length, 0, "no payload before ack");
	await f.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: "summary", systemPrompt: [] });
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", id: "m-final", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	assert.equal(f.state().completion.summaryState, "acked");
	assert.equal(completions().length, 1, "exactly one completion payload after ack");
	const payload = completions()[0].data.payload;
	assert.equal(payload.goalId, "g-native");
	assert.equal(payload.acknowledged, true);
	assert.equal(payload.source, "smart-todo:completion-acked");
	assert.ok(payload.idempotencyKey.startsWith(`completeGoal:${payload.completionId}:`));
	// A second final message must not dispatch again.
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", id: "m-again", content: [{ type: "text", text: "Again." }] } });
	assert.equal(completions().length, 1);
});

test("direct-save audit: owner language change is journaled (revision bump), not dropped by the dedupe", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	assert.equal(f.state().language, "en");
	const before = f.entries.filter((e) => e.customType === "smart-todo-state").length;
	const beforeRevision = f.state().revision;
	// message_end runs ingestOwnerInput (which may itself save a cycle) before
	// the language save; the language must still land in its own state entry.
	await f.emit("message_end", { message: { role: "user", content: "请先检查相机驱动" } });
	const stateEntries = f.entries.filter((e) => e.customType === "smart-todo-state");
	assert.ok(stateEntries.length > before, "a new state entry must be appended for the language change");
	const last = stateEntries.at(-1);
	assert.equal(last.data.language, "zh", "newest journal entry must carry the new language");
	assert.ok(last.data.revision > beforeRevision, "language save must bump revision so save() does not dedupe it away");
});

test("direct-save audit: scout unverified flag is journaled (revision bump), not dropped by the dedupe", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", [
		{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
		{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
	]);
	const report = `## Result
The README describes the driver interface.

## Evidence
driver/README.md lines 12-40.

## Method
Read the README only.

## Caveats and unverified
- Not run on hardware

## Discovered must-do work
- None yet
`;
	const call = await f.emit("tool_call", { toolName: "task", toolCallId: "scout-1", input: { agent: "scout", task: "node:t1.1 Inspect the driver README", solutionSpace: "" } });
	await f.emit("tool_result", {
		toolName: "task", toolCallId: "scout-1", input: call.input, isError: false, content: [],
		details: { results: [{ index: 0, id: "Scout1", exitCode: 0, output: report }] },
	});
	const stateEntries = f.entries.filter((e) => e.customType === "smart-todo-state");
	const node = stateEntries.at(-1).data.nodes.find((n) => n.id === "t1.1");
	assert.equal(node.unverified, true, "newest journal entry must carry the scout unverified flag");
	assert.ok(stateEntries.at(-1).data.revision > stateEntries.at(-2).data.revision, "unverified save must bump revision so save() does not dedupe it away");
});

test("direct-save audit: thread judge verdict is journaled as its own state entry", async () => {
	const f = await started({ judge: (kind) => kind === "btw" ? { reasoning: "owner wants agent work", answer: "needs_agent: explain SERP" } : undefined }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "What is a SERP?", why: "Owner asked", options: [] });
	const before = f.entries.filter((e) => e.customType === "smart-todo-state").length;
	await f.slash(`answer d1 What do you mean by SERP? --input-event-id=evt-journal --expected-thread-seq=0 --owner-message-id=m-journal`);
	await tick(12);
	const stateEntries = f.entries.filter((e) => e.customType === "smart-todo-state");
	assert.ok(stateEntries.length > before, "thread judge resolution must append a state entry");
	const last = stateEntries.at(-1);
	assert.equal(last.data.decisions.find((d) => d.id === "d1").status, "waiting_agent");
});
