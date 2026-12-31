import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, ownerInput, started, tick } from "./fixture.mjs";
import { mutate, mutateInternal, syncGoal } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };

const draftOf = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;

async function onboard(f, goalText = "Ship the Jetson port") {
	await f.emit("session_start");
	const startId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	let out = await f.tool({ op: "goal_start", goalText, ownerMessageId: startId, inputEventId: startId });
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
	out = await f.tool({ op: "goal_review", verdict: "accept", reasoning: "plan is sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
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
	// Owner confirm (slash path, real recorded input) atomically inits.
	await f.slash("confirm 确认，按这个计划开始");
	assert.match(f.notices.at(-1)[0], /confirmed and initialized/);
	const state = f.state();
	assert.equal(state.goal.text, "Ship the Jetson port");
	assert.equal(state.nodes[0].id, "t0");
	assert.ok(state.requirements.some((r) => r.text === "Jetson port runs"));
	// Execution gate during a fresh draft: start is blocked.
	const g = fixture();
	await g.emit("session_start");
	const blockedId = await ownerInput(g, "把这个作为 goal 启动 smart todo");
	await g.tool({ op: "goal_start", goalText: "Blocked goal", ownerMessageId: blockedId, inputEventId: blockedId });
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
	const ownerEntry = d.thread.find((m) => m.role === "owner");
	assert.equal(ownerEntry.text, "What do you mean by SERP?", "flags must not leak into answer text");
	assert.equal(ownerEntry.inputEventId, "evt-42");
	// Thread judge returned no usable verdict: bounded needs_agent outcome
	// (persisted concrete follow-up), never a hang.
	assert.equal(d.status, "waiting_agent");
	assert.match(d.thread.at(-1).text, /needs_agent/);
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
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	// Drive the map to a satisfied, work-clear state through the tool.
	// Onboarding seeded R1 (the goal itself); req_add becomes R2. Both
	// must be met and verified before completion can be requested.
	await f.tool({ op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	await f.tool({ op: "req_met", id: "R2", evidence: "p95 12 ms", nodes: ["t1"] });
	// No hand-injected verifications: the stop judge must verify the met
	// claims itself (B2 verification pipeline), then completion is requested.
	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(out, undefined);
	assert.ok(f.state().verifications.filter((v) => v.status === "verified").length >= 2, "judge must create verification records for met claims");
	// A second stop must not double-request: the attempt is already requested.
	const out2 = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(out2, undefined);
	assert.equal(f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length, 1);
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length, 1);
	// Real SDK ordering for an agent-attributed wake: before_agent_start
	// never runs. The dispatched run binds at agent_start/message_start,
	// and an intervening wake must not replace the bound run.
	const dispatch = f.sent.find((s) => s.payload.customType === "smart-todo:complete");
	const marker = dispatch.payload.details.smartTodoSummary;
	assert.ok(marker?.attemptId, "dispatch carries the attempt marker");
	// Intervening wake starts (and ends) before the summary message lands.
	await f.emit("agent_start");
	await f.emit("agent_end", { messages: [] });
	// The summary run itself: agent_start then message_start binds it.
	await f.emit("agent_start");
	await f.emit("message_start", { type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: marker } } });
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	assert.equal(f.state().completion.attemptId, marker.attemptId);
	// A tool-carrying assistant message must not ack.
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "toolCall", name: "bash" }] } });
	await f.entries.push({ type: "message", id: "entry-tool", message: { role: "assistant", stopReason: "stop", content: [{ type: "toolCall", name: "bash" }] } });
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	// The bound final text acks only via its durable journal entry at a
	// terminal agent_end (SDK messages carry no id/runId/isFinal).
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	assert.equal(f.state().completion.summaryState, "waiting_ack", "message_end alone never acks");
	f.entries.push({ type: "message", id: "entry-final-1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.summaryState, "acked");
	assert.equal(f.state().completion.summaryMessageId, "entry-final-1");
	assert.equal(f.state().nodes[0].status, "completed");
	// Synthetic text with no journal entry cannot ack a new attempt.
	const sentBefore = f.sent.filter((x) => x.payload.customType === "smart-todo:complete").length;
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.sent.filter((x) => x.payload.customType === "smart-todo:complete").length, sentBefore);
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
	const scoped = parseSmartTodoAnswerText("answer d2 yes please --branch-id=br-1 --goal-id=g-1 --input-event-id=e9");
	assert.deepEqual(scoped.meta, { branchId: "br-1", goalId: "g-1", inputEventId: "e9" });
	assert.equal(scoped.answer, "yes please");
});

test("goal_confirm: one state commit, draft_confirmed journaled, old goalHistory preserved", async () => {
	const f = await started(() => undefined, "Old goal");
	await tick();
	const start2Id = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	const steps = [
		{ op: "goal_start", goalText: "Ship the Jetson port", ownerMessageId: start2Id, inputEventId: start2Id },
		{ op: "goal_ground", facts: [{ claim: "Jetson board present", source: "repo", locator: "boards/jetson" }], assumptions: [] },
		{ op: "goal_plan", vision: { original: "Ship the Jetson port", successCriteria: ["Jetson port runs"], constraints: [] }, phases: [{ title: "Port", purpose: "Port the build", acceptance: "Jetson port runs" }], requirements: [{ text: "Jetson port runs", quote: "Ship the Jetson port" }] },
		{ op: "goal_review", verdict: "accept", reasoning: "plan is sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" },
		{ op: "goal_propose" },
	];
	for (const step of steps) {
		const out = await f.tool(step);
		assert.equal(out.isError, undefined, out.content[0].text);
	}
	const stateBefore = f.entries.filter((e) => e.customType === "smart-todo-state").length;
	await f.slash("confirm 确认，按这个计划开始");
	assert.match(f.notices.at(-1)[0], /confirmed and initialized/);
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

test("slash owner answer registers a durable applied state.inputs record (BLOCKER 21)", async () => {
	const f = await started({}, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "What is a SERP?", why: "Owner asked", options: [] });
	await f.slash("answer d1 What do you mean by SERP? --input-event-id=evt-reg --expected-thread-seq=0 --owner-message-id=m-reg");
	const recorded = f.state().inputs.find((e) => e.eventId === "evt-reg");
	assert.ok(recorded, "answer input is registered durably, not only in memory");
	assert.equal(recorded.state, "applied");
	assert.match(recorded.text, /SERP/);
	// Hydration survives a rebuild: the persisted record still resolves
	// the owner event after the in-memory registry is gone.
	await f.emit("session_switch");
	const after = f.state().inputs.find((e) => e.eventId === "evt-reg");
	assert.ok(after && after.state === "applied", "applied input record survives rebuild");
});

test("native goal completion: payload recorded exactly once, only after ack", async () => {
	const f = fixture({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) });
	await f.emit("session_start");
	// Establish an already-committed native goal (host-confirmed) through
	// the reducer, journalled — a fresh native goal now goes through
	// onboarding instead of init.
	let state = syncGoal(undefined, { id: "g-native", objective: "Ship the Jetson port", status: "active" });
	state = mutate(state, { op: "add", parentId: "t0", title: "Only task", kind: "task" }, LIMITS, "agent");
	state = mutate(state, { op: "done", id: "t1", evidence: "e" }, LIMITS, "agent");
	state = mutate(state, { op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" }, LIMITS, "agent");
	state = mutate(state, { op: "req_met", id: "R1", evidence: "p95 12 ms", nodes: ["t1"] }, LIMITS, "agent");
	const v = state.versions;
	state = mutateInternal(state, {
		op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence",
		verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: v.goalVersion, validForEvidenceVersion: v.evidenceVersion,
		requirementVersion: v.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }],
	}, LIMITS, "judge");
	f.entries.push({ type: "custom", customType: "smart-todo-state", data: state });
	await f.emit("session_switch");
	await tick();
	const completions = () => f.entries.filter((e) => e.customType === "smart-todo-completion");
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(completions().length, 0, "no payload before ack");
	// Dispatched summary run: agent_start then message_start of the
	// summary custom message binds the attempt (no before_agent_start).
	const dispatch = f.sent.find((s) => s.payload.customType === "smart-todo:complete");
	const marker = dispatch.payload.details.smartTodoSummary;
	await f.emit("agent_start");
	await f.emit("message_start", { type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: marker } } });
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	f.entries.push({ type: "message", id: "entry-native-final", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	await f.emit("agent_end", { messages: [] });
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

// ---------------------------------------------------------------------------
// B2 regressions (node:t7.2.10.5)
// ---------------------------------------------------------------------------

test("B2: stop judge satisfaction lands verification records and reaches completion", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "Met.", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(out, undefined);
	assert.ok(f.state().verifications.some((v) => v.requirementId === "R1" && v.status === "verified"), "judge satisfaction must create a verified record");
	assert.equal(f.state().completion.summaryState, "requested");
});

test("B2: paused session performs 0 auto-continues", async () => {
	const f = await started({ judge: () => ({ verdict: "continue", reasoning: "keep going", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.prompt("停下来，你在干什么先给我说清楚");
	assert.equal(f.state().control.mode, "paused_by_owner");
	const wakesBefore = f.state().cycle?.wakesSent ?? 0;
	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "Stopping." } });
	assert.equal(out, undefined);
	assert.equal(f.state().cycle?.wakesSent ?? 0, wakesBefore, "paused must not wake");
});

test("B2: answer with stale expectedThreadSeq errors and does not commit", async () => {
	const f = await started({ judge: () => undefined }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "What is a SERP?", why: "Owner asked", options: [] });
	const before = f.state().decisions.find((d) => d.id === "d1").thread.length;
	await f.slash("answer d1 some answer --expected-thread-seq=99");
	assert.equal(f.state().decisions.find((d) => d.id === "d1").thread.length, before, "stale seq must not append");
	assert.match(f.notices.at(-1)[0], /stale|expectedThreadSeq/i);
});

test("B2: host attempt status derives from persisted completion", async () => {
	const { smartTodoAttemptStatusFromState } = await import("../../../ops/session-host/web-compat.ts");
	const waiting = { completion: { summaryState: "waiting_ack", attemptId: "a1", acknowledged: false } };
	assert.equal(smartTodoAttemptStatusFromState(waiting, "a1"), "running");
	assert.equal(smartTodoAttemptStatusFromState(waiting, "other"), "not_found");
	assert.equal(smartTodoAttemptStatusFromState({ completion: { summaryState: "acked", attemptId: "a1", acknowledged: true } }, "a1"), "completed");
	assert.equal(smartTodoAttemptStatusFromState({ completion: { summaryState: "failed", attemptId: "a1" } }, "a1"), "failed");
	assert.equal(smartTodoAttemptStatusFromState(undefined, "a1"), "unknown");
});

test("B2: normal owner input persists a durable input record", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.prompt("please keep going with the camera work");
	const inputs = f.state().inputs;
	assert.ok(inputs.length > 0 && inputs.every((e) => e.eventId && e.state === "applied"), "every owner message must persist an applied input record");
});

test("B2: withdrawing a pause input recomputes control without resetting cycle budget", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	const beforeCycle = f.state().cycle?.cycleId;
	await f.prompt("停下来，你在干什么先给我说清楚");
	assert.equal(f.state().control.mode, "paused_by_owner");
	const pauseEvent = f.state().inputs.find((e) => e.state === "applied" && /停下来/.test(e.text));
	assert.ok(pauseEvent, "pause input must be persisted");
	const wakesBefore = f.state().cycle?.wakesSent ?? 0;
	await f.slash(`withdraw ${pauseEvent.eventId}`);
	assert.notEqual(f.state().control.mode, "paused_by_owner", "withdrawal must recompute control");
	assert.equal(f.state().inputs.find((e) => e.eventId === pauseEvent.eventId).state, "withdrawn");
	assert.equal(f.state().cycle?.wakesSent ?? 0, wakesBefore, "withdrawal must not restore spent budget");
	assert.equal(f.state().cycle?.cycleId, beforeCycle ?? f.state().cycle?.cycleId);
});

test("B2: stop judgement pages through every due requirement beyond 24", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "Met.", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	for (let i = 2; i <= 26; i++) await f.tool({ op: "req_add", text: `Requirement ${i}`, quote: `owner asked ${i}`, source: "goal" });
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	for (const r of f.state().requirements) await f.tool({ op: "req_met", id: r.id, evidence: "done", nodes: ["t1"] });
	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(out, undefined);
	const verified = new Set(f.state().verifications.filter((v) => v.status === "verified").map((v) => v.requirementId));
	assert.equal(verified.size, f.state().requirements.length, `every due requirement must be verified, got ${[...verified].join(",")}`);
	// After the final successful page the summary is requested immediately.
	assert.ok(f.sent.some((s) => s.payload.customType === "smart-todo:complete"), "paginated final check requests the summary");
});

// ---------------------------------------------------------------------------
// Host attempt-status query wired into rebuild (node:t7.2.10.5.4)
// ---------------------------------------------------------------------------

/** Seed a persisted waiting_ack attempt and re-emit session_start so
 *  rebuild reconciles it through the injected host query.
 *
 *  The work must be genuinely clear first (#219-3): the recovery ack
 *  revalidates the completion conditions, and an ack over open work is
 *  stale by design. Drive the map to work-clear through the tool (done
 *  the node, meet the requirement, verify the claim) before injecting
 *  the persisted attempt. */
async function startedWithPendingAttempt(querySummaryAttempt, { attempts = 0, finalMessage } = {}) {
	const calls = [];
	const f = await started({ querySummaryAttempt: (id, runId) => { calls.push([id, runId]); return querySummaryAttempt(id, runId); }, judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "done", id: "t1", evidence: "port runs" });
	await f.tool({ op: "req_met", id: "R1", evidence: "it runs", nodes: ["t1"] });
	// verification is an internal op: drive it through the trusted reducer.
	const verified = mutateInternal(f.state(), { op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence", verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: f.state().versions.goalVersion, validForEvidenceVersion: f.state().versions.evidenceVersion, requirementVersion: f.state().versions.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }] }, LIMITS, "judge");
	f.pi.appendEntry("smart-todo-state", { ...verified, revision: verified.revision + 1 });
	const base = f.state();
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		completion: { ...base.completion, summaryState: "waiting_ack", completionId: "completion-host-1", completionVersion: base.completion.completionVersion + 1, attemptId: "att-host", runId: "run-host", attempts, acknowledged: false, summaryFailed: false, requestedAt: "2026-12-30T10:00:00Z" },
	});
	if (finalMessage) f.entries.push({ type: "message", message: finalMessage });
	return { f, calls };
}

const hostFinal = (over = {}) => ({ role: "assistant", id: "m-final-host", runId: "run-host", stopReason: "stop", content: [{ type: "text", text: "All verified; no open risks." }], ...over });

test("rebuild: host running waits and queries by attemptId/runId", async () => {
	const { f, calls } = await startedWithPendingAttempt(() => "running");
	await f.emit("session_start");
	assert.deepEqual(calls, [["att-host", "run-host"]]);
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	assert.equal(f.state().completion.attempts, 0);
	assert.equal(f.state().completion.attemptId, "att-host");
});

test("rebuild: host unknown waits (indeterminate is never non-delivery)", async () => {
	const { f, calls } = await startedWithPendingAttempt(async () => "unknown");
	await f.emit("session_start");
	assert.deepEqual(calls, [["att-host", "run-host"]]);
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	assert.equal(f.state().completion.attempts, 0);
});

test("rebuild: host completed with a valid final text acks exactly that attempt", async () => {
	const { f } = await startedWithPendingAttempt(() => "completed", { finalMessage: hostFinal() });
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "acked");
	assert.equal(f.state().completion.acknowledged, true);
	assert.equal(f.state().completion.summaryMessageId, "m-final-host");
});

test("rebuild: crash before host acceptance recovers and re-dispatches the persisted attempt", async () => {
	const f = await started({ querySummaryAttempt: () => "not_found" }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	// #218-7 (B2c): the recovery resend is a summary dispatch and passes
	// the shared readiness conjunction — the seeded attempt must sit on
	// genuinely work-clear state (the same precondition #219-3 already
	// applies to the recovery ACK in startedWithPendingAttempt); a
	// `requested` summary over an open-work map is a state the real
	// requestCompletionIfReady gate never produces.
	await f.tool({ op: "done", id: "t1", evidence: "port runs" });
	await f.tool({ op: "req_met", id: "R1", evidence: "it runs", nodes: ["t1"] });
	const verified = mutateInternal(f.state(), { op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence", verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: f.state().versions.goalVersion, validForEvidenceVersion: f.state().versions.evidenceVersion, requirementVersion: f.state().versions.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }] }, LIMITS, "judge");
	f.pi.appendEntry("smart-todo-state", { ...verified, revision: verified.revision + 1 });
	const base = f.state();
	// The outgoing attempt was persisted by requestSummary BEFORE sending;
	// the host never accepted it (crash before acceptance).
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		completion: { ...base.completion, summaryState: "requested", completionId: "completion-crash", completionVersion: base.completion.completionVersion + 1, attemptId: "att-crash", runId: "run-crash", attempts: 0, acknowledged: false, summaryFailed: false, requestedAt: "2026-12-30T10:00:00Z" },
	});
	const sentBefore = f.sent.filter((x) => x.payload.customType === "smart-todo:complete").length;
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(f.state().completion.attempts, 1);
	assert.notEqual(f.state().completion.attemptId, "att-crash", "a fresh outgoing attempt is persisted");
	assert.equal(f.sent.filter((x) => x.payload.customType === "smart-todo:complete").length, sentBefore + 1, "recovery actually resends, not just transitions");
});

test("rebuild: host completed without a deliverable final text resends once, bounded", async () => {
	const { f } = await startedWithPendingAttempt(() => "completed");
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "requested", "completed without a valid ack must not wait forever");
	assert.equal(f.state().completion.attempts, 1);
	assert.notEqual(f.state().completion.attemptId, "att-host", "recovery resend persists a fresh outgoing attempt");
	assert.ok(f.sent.some((x) => x.payload.customType === "smart-todo:complete"), "recovery resend actually re-dispatches");
});

test("rebuild: host completed but final text is for another run does not ack", async () => {
	const { f } = await startedWithPendingAttempt(() => "completed", { finalMessage: hostFinal({ runId: "run-other" }) });
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(f.state().completion.acknowledged, false);
	assert.equal(f.state().completion.attempts, 1);
});

test("rebuild: host failed resends once, then fails at the attempt cap", async () => {
	const first = await startedWithPendingAttempt(() => "failed");
	await first.f.emit("session_start");
	assert.equal(first.f.state().completion.summaryState, "requested");
	assert.equal(first.f.state().completion.attempts, 1);
	const second = await startedWithPendingAttempt(() => "failed", { attempts: 1 });
	await second.f.emit("session_start");
	assert.equal(second.f.state().completion.summaryState, "failed");
	assert.equal(second.f.state().completion.summaryFailed, true);
	assert.equal(second.f.state().completion.attempts, 2);
});

test("rebuild: host not_found resends once, then fails at the attempt cap", async () => {
	const first = await startedWithPendingAttempt(() => "not_found");
	await first.f.emit("session_start");
	assert.equal(first.f.state().completion.summaryState, "requested");
	assert.equal(first.f.state().completion.attempts, 1);
	const second = await startedWithPendingAttempt(() => "not_found", { attempts: 1 });
	await second.f.emit("session_start");
	assert.equal(second.f.state().completion.summaryState, "failed");
	assert.equal(second.f.state().completion.attempts, 2);
});

test("rebuild: a throwing or garbage host query falls back to the journal-derived wait", async () => {
	const throwing = await startedWithPendingAttempt(() => { throw new Error("host down"); });
	await throwing.f.emit("session_start");
	assert.equal(throwing.f.state().completion.summaryState, "waiting_ack", "throwing host channel must not resend");
	const garbage = await startedWithPendingAttempt(() => "delivered");
	await garbage.f.emit("session_start");
	assert.equal(garbage.f.state().completion.summaryState, "waiting_ack", "non-status host answer must not resend");
});

test("rebuild: no host query at all keeps the journal-derived wait", async () => {
	const f = await started({}, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	const base = f.state();
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		completion: { ...base.completion, summaryState: "waiting_ack", completionId: "completion-host-1", completionVersion: base.completion.completionVersion + 1, attemptId: "att-host", runId: "run-host", attempts: 0, acknowledged: false, summaryFailed: false },
	});
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	assert.equal(f.state().completion.attemptId, "att-host");
});

test("B2: tight judge budget rejects calls without leaking reservations", async () => {
	const f = await started({ settings: { judgeTokenBudget: 2000 } }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	const out1 = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "Stopping." } });
	assert.equal(typeof out1 === "undefined" || out1.continue === true, true);
	const out2 = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "Stopping again." } });
	assert.equal(typeof out2 === "undefined" || out2.continue === true, true);
	assert.ok(f.state(), "state survives budget-rejected judge calls");
});

test("native onboarding: goal_updated draft keeps native id through owner confirm", async () => {
	const f = fixture();
	await f.emit("session_start");
	await f.emit("goal_updated", { goal: { id: "g-native-9", objective: "Ship the native thing", status: "active" } });
	assert.equal(draftOf(f)?.draftId, "gd-native-g-native-9", "native draft carries the native goal id");
	assert.equal(draftOf(f)?.baseGoalId, "g-native-9");
	assert.equal(f.state(), undefined, "no committed state before confirmation");
	for (const step of [
		{ op: "goal_ground", facts: [{ claim: "native goal present", source: "repo", locator: "goal" }], assumptions: [] },
		{ op: "goal_plan", vision: { original: "Ship the native thing", successCriteria: ["native thing ships"], constraints: [] }, phases: [{ title: "Ship", purpose: "Ship it", acceptance: "native thing ships" }], requirements: [{ text: "native thing ships", quote: "Ship the native thing" }] },
		{ op: "goal_review", verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" },
		{ op: "goal_propose" },
	]) {
		const out = await f.tool(step);
		assert.equal(out.isError, undefined, out.content[0].text);
	}
	await f.slash("confirm 确认，按这个计划开始");
	const state = f.state();
	assert.equal(state.goal.source, "native", "confirmed native draft commits a native goal, not plugin");
	assert.equal(state.goal.nativeGoalId, "g-native-9");
	assert.equal(state.goalId, "g-native-9");
});

test("rebuild: host receipt detail binds a requested attempt and acks from the durable final message", async () => {
	const f = await started({ querySummaryAttempt: () => ({ status: "completed", hostRunId: "host-run-9", finalMessageId: "entry-receipt-final" }), judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	// The work must be genuinely clear first (#219-3): the receipt-driven
	// recovery ack revalidates the completion conditions.
	await f.tool({ op: "done", id: "t1", evidence: "port runs" });
	await f.tool({ op: "req_met", id: "R1", evidence: "it runs", nodes: ["t1"] });
	const verified = mutateInternal(f.state(), { op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence", verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: f.state().versions.goalVersion, validForEvidenceVersion: f.state().versions.evidenceVersion, requirementVersion: f.state().versions.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }] }, LIMITS, "judge");
	f.pi.appendEntry("smart-todo-state", { ...verified, revision: verified.revision + 1 });
	const base = f.state();
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		completion: { ...base.completion, summaryState: "requested", completionId: "completion-receipt", completionVersion: base.completion.completionVersion + 1, attemptId: "att-receipt", attempts: 0, acknowledged: false, summaryFailed: false, requestedAt: "2026-12-30T10:00:00Z" },
	});
	f.entries.push({ type: "message", id: "entry-receipt-final", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified; receipt final." }] } });
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "acked");
	assert.equal(f.state().completion.summaryMessageId, "entry-receipt-final");
	assert.equal(f.state().completion.runId, "host-run-9");
});

test("native onboarding: replacement native goal with the same objective supersedes the draft", async () => {
	const f = fixture();
	await f.emit("session_start");
	await f.emit("goal_updated", { goal: { id: "g-first", objective: "Ship the thing", status: "active" } });
	assert.equal(draftOf(f)?.baseGoalId, "g-first");
	await f.emit("goal_updated", { goal: { id: "g-second", objective: "Ship the thing", status: "active" } });
	assert.equal(draftOf(f)?.baseGoalId, "g-second", "same objective, different native id must not be ignored");
	assert.equal(f.state(), undefined, "still onboarding, no committed state");
});

test("first native onboarding: goal complete is blocked before any committed state exists", async () => {
	const f = fixture();
	await f.emit("session_start");
	await f.emit("goal_updated", { goal: { id: "g-first-native", objective: "Ship the native thing", status: "active" } });
	assert.equal(f.state(), undefined, "draft only, no committed state");
	assert.ok(draftOf(f), "native draft created");
	const out = await f.emit("tool_call", { toolName: "goal", toolCallId: "gc1", input: { op: "complete" } });
	assert.equal(out?.block, true, "native completion must be blocked by the active draft, not by missing state");
	assert.match(out.reason, /onboarding draft/);
});

test("stop consumes a persisted pending stop retry instead of allocating a new obligation", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	const base = f.state();
	const deps = {
		kind: "committed", sessionId: base.sessionId ?? "s1", branchId: base.branchId ?? "b1",
		goalId: base.goalId, goalVersion: base.versions.goalVersion, controlVersion: base.versions.controlVersion,
		inputWatermark: base.versions.inputWatermark, requirementVersion: base.versions.requirementVersion,
		evidenceVersion: base.versions.evidenceVersion, threadVersion: base.versions.threadVersion,
		completionVersion: base.versions.completionVersion,
	};
	const seeded = mutateInternal(base, { op: "obligation", action: "enqueue", kind: "stop", subjectId: "stop", judgementId: "j-retry", dependencies: deps }, LIMITS, "judge");
	const retryId = seeded.obligations.at(-1).id;
	f.pi.appendEntry("smart-todo-state", { ...seeded, revision: base.revision + 1 });
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "Stopping." } });
	const stops = f.state().obligations.filter((o) => o.kind === "stop");
	assert.equal(stops.length, 1, "the pending retry is consumed, not duplicated");
	assert.equal(stops[0].id, retryId, "the same obligation record is settled");
	assert.equal(stops[0].status, "done");
});

test("native goal drop cancels the pending draft and tombstones provenance", async () => {
	const f = fixture();
	await f.emit("session_start");
	await f.emit("goal_updated", { goal: { id: "g-drop", objective: "Ship it", status: "active" } });
	assert.equal(draftOf(f)?.draftId, "gd-native-g-drop");
	await f.emit("goal_updated", { goal: null });
	assert.equal(draftOf(f)?.status, "draft_cancelled", "drop cancels the pending draft");
	assert.equal(f.state(), undefined, "no committed state from a dropped draft");
	assert.ok(f.entries.some((e) => e.customType === "smart-todo-native-goal-invalidated" && e.data.draftId === "gd-native-g-drop"), "provenance invalidation is durable");
	// Rebuild restores history without resurrecting the trusted id/draft.
	await f.emit("session_start");
	assert.equal(draftOf(f)?.status, "draft_cancelled");
	assert.equal(f.state(), undefined);
});

test("aborted terminal ending dispatches the bounded retry (not stranded requested)", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	await f.tool({ op: "req_met", id: "R2", evidence: "p95 12 ms", nodes: ["t1"] });
	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(out, undefined);
	assert.equal(f.state().completion.summaryState, "requested");
	const marker = f.sent.find((s) => s.payload.customType === "smart-todo:complete")?.payload.details.smartTodoSummary;
	await f.emit("agent_start");
	await f.emit("message_start", { type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: marker } } });
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] } });
	const before = f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length;
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length, before + 1, "first aborted attempt retries once");
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(f.state().completion.attempts, 1);
});

test("BLOCKER 16: undelivered proposal is not confirmable; identical text under another proposal id is not delivery", async () => {
	const f = fixture();
	await f.emit("session_start");
	// Suppress journaling of the proposal custom_message: sendMessage
	// returns void, so no host commit exists yet.
	const originalSend = f.pi.sendMessage;
	f.pi.sendMessage = (payload, options) => { f.sent.push({ payload, options }); };
	await onboard(f);
	assert.equal(draftOf(f).status, "draft_publishing", "void sendMessage never self-acknowledges delivery");
	assert.equal(draftOf(f).proposal.deliveryState, "pending");
	await f.slash("confirm 确认，按这个计划开始");
	assert.equal(f.state(), undefined, "confirm before host delivery must not init");
	// A journal entry with the same text but a different proposalId
	// is not delivery for this proposal.
	f.entries.push({ type: "custom_message", customType: "smart-todo:goal-proposal", content: draftOf(f).proposal.text, display: true, details: { proposalId: "prop-other", deliveredSeq: 99 } });
	await f.tool({ op: "goal_propose" });
	assert.equal(draftOf(f).status, "draft_publishing", "identical text under another proposal id is not delivery");
	// The real commit (identified, with reserved seq) acknowledges.
	const sent = f.sent.find((s) => s.payload?.customType === "smart-todo:goal-proposal");
	f.entries.push({ type: "custom_message", customType: "smart-todo:goal-proposal", content: sent.payload.content, display: true, details: sent.payload.details });
	await f.tool({ op: "goal_propose" });
	assert.equal(draftOf(f).status, "draft_proposed", "identified host-journal commit acknowledges delivery");
	void originalSend;
});

test("BLOCKER 21: plain slash answer gets a stable applied identity and authorizes", async () => {
	const f = await started({ judge: (kind) => kind === "btw" ? { reasoning: "owner wants agent work", answer: "needs_agent: explain SERP" } : undefined }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "Approve the deployment?", why: "Owner asked", options: [] });
	const decision = f.state().decisions.at(-1);
	assert.equal(decision.status, "waiting_owner");
	const before = f.entries.filter((e) => e.customType === "smart-todo-owner-input").length;
	await f.slash(`answer ${decision.id} yes, approved`);
	const recorded = f.entries.filter((e) => e.customType === "smart-todo-owner-input").at(-1)?.data.event;
	assert.ok(recorded?.inputEventId, "plain slash answer mints a stable owner-input identity");
	assert.ok(f.entries.filter((e) => e.customType === "smart-todo-owner-input").length > before);
	const thread = f.state().decisions.find((d) => d.id === decision.id).thread;
	assert.equal(thread.at(-1).inputEventId, recorded.inputEventId, "thread message cites the minted identity");
	assert.ok(f.state().inputs.some((e) => e.eventId === recorded.inputEventId && e.state === "applied"), "answer registered as applied input");
});
