// Mandatory-review regression tests — Smart TODO v2 #218 (findings 1,
// 3-9; finding 2 is pinned by the adjusted B1c restart test in
// issue218-wave2.test.mjs, finding 10 by the extended B2a test in
// issue218-b2ab.test.mjs). Fail-before evidence is captured against the
// branch tip with the fix stashed. Harness patterns follow
// issue218-b2cde.test.mjs (toWaitingAck / draftToPlan /
// slashCommittedGoal) and issue218-b1e.test.mjs (tool_call/tool_result
// voiding).
import assert from "node:assert/strict";
import test from "node:test";
import { confirmDraft, fixture, started, tick } from "./fixture.mjs";
import { mutateInternal } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const T0 = "2026-12-30T00:00:00Z";
const GOAL = "Ship the Jetson port";

const draftOf = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
const summarySends = (f) => f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length;

/** Drive a real summary dispatch to waiting_ack (integration-v3 /
 *  issue218-b2cde pattern). */
async function toWaitingAck() {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, GOAL, [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	await f.tool({ op: "req_met", id: "R2", evidence: "p95 12 ms", nodes: ["t1"] });
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(f.state().completion.summaryState, "requested");
	const dispatch = f.sent.find((s) => s.payload.customType === "smart-todo:complete");
	const marker = dispatch.payload.details.smartTodoSummary;
	await f.emit("agent_start");
	await f.emit("message_start", { type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: marker } } });
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	return { f, marker };
}

/** A committed goal driven entirely through slash/tool paths (no owner
 *  prompt input), so state.inputs starts empty. */
async function slashCommittedGoal(f) {
	await f.emit("session_start");
	await f.slash(`goal ${GOAL}`);
	await confirmDraft(f);
}

/** Drive onboarding to a planned draft (goal_start -> ground -> plan).
 *  With the judge ON, goal_plan also dispatches the plan review. */
async function draftToPlan(f, goal = GOAL) {
	await f.emit("session_start");
	await f.slash(`goal ${goal}`);
	await f.tool({ op: "goal_ground", facts: [{ claim: goal, source: "document", locator: "fixture" }] });
	const out = await f.tool({
		op: "goal_plan",
		vision: { original: goal, successCriteria: [goal], constraints: [] },
		phases: [{ title: goal, purpose: goal, acceptance: goal }],
		requirements: [{ text: goal, quote: goal }],
	});
	assert.equal(out.isError, undefined, out.content[0].text);
}

// ---------------------------------------------------------------------------
// Finding 1: the receipt-bound ledger obligation must be persisted at
// ENQUEUE time — B2f routes every consumption receipt through the serial
// queue, so a job WAITING behind another judge has not run materials()
// yet; a restart in that window must still find the obligation.
// ---------------------------------------------------------------------------

test("review finding 1: the receipt-bound ledger obligation is persisted at enqueue, before the serial queue runs it", async () => {
	const held = Promise.withResolvers();
	const f = await started({ judge: (kind) => kind === "ledger" ? held.promise : undefined }, GOAL);
	await tick(12);
	// Consume the first owner input: its ledger job runs and is held,
	// occupying the serial queue.
	const consume = async (queueId, text) => {
		f.emit("input", { type: "input", text, source: "rpc", queueId });
		const msg = { role: "user", content: text };
		f.entries.push({ type: "message", message: msg });
		await f.emit("message_end", { type: "message_end", message: msg, queueId });
	};
	await consume("QA0", "第一条消息");
	await tick(12);
	assert.equal(f.calls.filter((c) => c.kind === "ledger").length, 1, "the first ledger judgement is in flight (held)");
	// The second consumption's ledger job WAITS behind the held one: its
	// materials() has not run. The obligation must exist anyway — a
	// restart in this window must find it for recovery re-dispatch (and
	// the completion gate must see the pending_obligation blocker).
	await consume("QA1", "第二条消息");
	await tick(12);
	const ob = f.state().obligations.find((o) => o.kind === "ledger" && o.subjectKey === "ledger:QA1");
	assert.ok(ob, "the waiting ledger job's obligation is persisted at enqueue");
	assert.equal(ob.status, "pending");
	assert.equal(f.calls.filter((c) => c.kind === "ledger").length, 1, "the waiting job has not dispatched");
	held.resolve({ reasoning: "ok", add: [], modify: [], waive: [], answers: [] });
	await tick(24);
});

// ---------------------------------------------------------------------------
// Finding 3 (fix applied, no e2e pin): the update() goal-replacement path
// isolates BEFORE saving — with an active acceptance marker the
// marker-end save collides on revision and the journal dedupes the goal
// change away. The fix clears the markers INSIDE the replacement state and
// persists atomically. The cited driver (public `init`) is blocked at the
// tool boundary (init is an INTERNAL op — update() throws; the tool schema
// and the slash surface never carry it), and no other public op changes
// goalKey, so no public entry currently drives this path; the only
// reachable replacement driver (goal_confirm) saves BEFORE isolating and
// never collided. The fix hardens update() for any goal-changing caller.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Finding 4: task-result stamps must carry the COMPLETE goal identity —
// the goal TEXT may change under a preserved goalId (a native goal
// objective edit via syncGoal keeps goalId and the tree), so a goalId-only
// comparison lets a late result pass the stamp check and reconstruct
// bindings against the changed goal.
// ---------------------------------------------------------------------------

const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

test("review finding 4: a late task result is voided when the goal text changes under a preserved goalId", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, GOAL, TREE);
	await tick();
	// Adopt a native goal through the real runtime event, then confirm the
	// draft: the committed state carries goalId = the native goal id.
	await f.emit("goal_updated", { goal: { id: "nat-x", objective: "Native objective A", status: "active" } });
	await confirmDraft(f, "Native objective A", TREE);
	assert.equal(f.state().goalId, "nat-x");
	assert.equal(f.state().goal.source, "native");
	// A task dispatched under the FIRST objective is stamped.
	const call = await f.emit("tool_call", { toolName: "task", toolCallId: "tc-native", input: { agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" } });
	assert.ok(call?.input?.task?.includes("node:t1.1"), "precondition: the dispatch is bound to t1.1");
	// The native goal's objective is EDITED: syncGoal updates the goal text
	// and PRESERVES the goalId — a goalId-only stamp cannot see it.
	await f.emit("goal_updated", { goal: { id: "nat-x", objective: "Native objective B", status: "active" } });
	const goalIdAfter = f.state().goalId;
	assert.equal(goalIdAfter, "nat-x", "precondition: the goalId is preserved");
	assert.equal(f.state().goal.text, "Native objective B");
	// The old call's result arrives late: it must be VOIDED against the
	// changed goal identity, not stored.
	const result = await f.emit("tool_result", {
		toolName: "task", toolCallId: "tc-native", input: call.input, isError: false, content: [],
		details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: "benchmark done" }] },
	});
	assert.ok(f.entries.some((e) => e.customType === "smart-todo-voided-dispatch" && e.data.toolCallId === "tc-native"),
		`the voided dispatch must be journalled (got ${JSON.stringify(f.entries.filter((e) => e.customType === "smart-todo-voided-dispatch").map((e) => e.data))})`);
	assert.equal(f.state().nodes.find((n) => n.id === "t1.1").report, undefined,
		"a voided-generation result must not be stored");
	assert.equal(result, undefined, "the voided result carries no additionalContext");
});

// ---------------------------------------------------------------------------
// Finding 5: the recovery/terminated-attempt resends call dispatchSummary
// directly — they must obey the FULL blocker projection (completion.ts),
// not just the narrow state.ts one: a paused control blocks them.
// ---------------------------------------------------------------------------

test("review finding 5: the terminated-attempt resend obeys the FULL blocker projection — a paused control blocks it", async () => {
	const { f } = await toWaitingAck();
	// A control-op goal change pauses the old goal (no input event, no
	// completion invalidation).
	await f.slash(`goal Ship something else entirely`);
	assert.equal(f.state().control.mode, "paused_by_owner");
	// The summary run terminates abnormally: the attempt is terminated
	// back to `requested` and the bounded resend is gated.
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] } });
	const before = summarySends(f);
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.summaryState, "requested", "the terminated attempt returns to requested");
	assert.equal(summarySends(f), before,
		"the resend is blocked by the paused control (full projection), not just the narrow one");
});

// ---------------------------------------------------------------------------
// Finding 6: a deferred summary resend strands when its blocking queued
// input is WITHDRAWN instead of consumed — withdrawal must re-evaluate
// (dispatch when ready) or invalidate the undispatched request.
// ---------------------------------------------------------------------------

test("review finding 6: withdrawing the input that blocked a deferred summary resend does not strand the goal", async () => {
	const { f } = await toWaitingAck();
	// An owner input is admitted but NOT consumed: it blocks the deferred
	// resend as a queued-unjudged input.
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-f6-block" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "q-f6-block")?.state, "queued");
	// The summary run terminates abnormally: the attempt is terminated
	// back to `requested` and the bounded resend waits over the queued
	// input.
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] } });
	const before = summarySends(f);
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.summaryState, "requested", "the terminated attempt returns to requested");
	assert.equal(summarySends(f), before, "the resend waits over the queued input");
	// The queued input is WITHDRAWN (not consumed): the completion must
	// not strand — the deferred resend re-evaluates (ready -> dispatch).
	await f.slash("withdraw q-f6-block");
	assert.equal(summarySends(f), before + 1, "the withdrawn blocker re-dispatches the deferred resend");
	assert.equal(f.state().completion.summaryState, "requested");
});

// ---------------------------------------------------------------------------
// Finding 7: chained pause withdrawal — two queued pause inputs admit
// under ONE control record citing the FIRST; withdrawing it must rebind
// the provenance to the surviving event even when the mode is unchanged,
// or withdrawing the second pause can no longer restore active.
// ---------------------------------------------------------------------------

test("review finding 7: chained pause withdrawal rebinds control provenance to the surviving event", async () => {
	const f = fixture({});
	await slashCommittedGoal(f);
	// Two queued pause inputs admit under ONE control record citing the
	// FIRST (admission only writes control while the mode differs).
	f.emit("input", { type: "input", text: "停下来", source: "rpc", queueId: "q-f7-p1" });
	assert.equal(f.state().control.mode, "paused_by_owner");
	assert.equal(f.state().control.inputId, "q-f7-p1");
	f.emit("input", { type: "input", text: "先停下来", source: "rpc", queueId: "q-f7-p2" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "q-f7-p2")?.state, "queued");
	// Withdraw the FIRST pause: the derived mode is unchanged (the
	// surviving pause still holds) — but control must stop citing the
	// withdrawn event.
	await f.slash("withdraw q-f7-p1");
	assert.equal(f.state().control.mode, "paused_by_owner", "the surviving pause holds the mode");
	assert.notEqual(f.state().control.inputId, "q-f7-p1", "control no longer cites the withdrawn event");
	assert.equal(f.state().control.inputId, "q-f7-p2", "provenance is rebound to the surviving derived event");
	// Withdraw the SECOND: with the provenance fixed, the withdrawal is
	// the control's own cause again and active is restored. Pre-fix the
	// control still cited q-f7-p1 and this withdrawal could not restore.
	await f.slash("withdraw q-f7-p2");
	assert.equal(f.state().control.mode, "active", "the chained pause fully withdraws");
});

// ---------------------------------------------------------------------------
// Finding 8: the withdrawal-replay restriction rank must follow
// transitionControl (paused beats scope_uncertain) — a replay deriving
// scope_uncertain must NEVER demote an owner pause.
// ---------------------------------------------------------------------------

test("review finding 8: a withdrawal replay never demotes an owner pause to scope_uncertain (rank follows transitionControl)", async () => {
	const f = fixture({});
	await slashCommittedGoal(f);
	// An applied scope-uncertain input + an applied normal input, under a
	// foreign control-op pause (control cites an event NOT in
	// state.inputs — goal_change_pending, registry-only).
	let s = mutateInternal(f.state(), { op: "input", eventId: "evt-f8-scope", text: "写到 issue 里面修", state: "applied", arrivedAt: T0 }, LIMITS, "user");
	s = mutateInternal(s, { op: "input", eventId: "evt-f8-normal", text: "普通消息一条", state: "applied", arrivedAt: T0 }, LIMITS, "user");
	s = mutateInternal(s, { op: "control", mode: "paused_by_owner", reason: "goal_change_pending", inputId: "evt-f8-foreign", ownerMessageId: "evt-f8-foreign" }, LIMITS, "user");
	f.pi.appendEntry("smart-todo-state", { ...s, revision: s.revision + 1 });
	await f.emit("session_start");
	assert.equal(f.state().control.mode, "paused_by_owner");
	// Withdraw the unrelated normal input: the replay derives
	// scope_uncertain from the surviving scope input. transitionControl
	// gives paused_by_owner priority over scope_uncertain (paused beats
	// scope), so the replay may NOT demote the foreign owner pause.
	await f.slash("withdraw evt-f8-normal");
	assert.equal(f.state().control.mode, "paused_by_owner", "the owner pause outranks the derived scope uncertainty");
	assert.equal(f.state().control.reason, "goal_change_pending");
});

// ---------------------------------------------------------------------------
// Finding 9: the draft-review re-entry marker must be reset when its
// queue generation is cancelled — a re-entered review removed with the
// cancelled generation would never re-enqueue, stranding the draft.
// ---------------------------------------------------------------------------

test("review finding 9: a queue-cancelling rebuild resets the draft-review re-entry marker — the cancelled review re-enqueues", async () => {
	const held = Promise.withResolvers();
	const f = fixture({ judge: (kind) => kind === "plan" ? held.promise : undefined });
	await draftToPlan(f);
	await tick(12);
	assert.equal(f.calls.length, 1, "precondition: the first review is in flight (held)");
	// Rebuild #1: the re-entry marker is set and the re-entered review
	// queues behind the held one.
	await f.emit("session_start");
	await tick(12);
	// Rebuild #2 (queue-cancelling): the waiting review is dropped with
	// the cancelled generation. The marker must be reset so the review
	// re-enqueues instead of stranding the draft.
	await f.emit("session_branch");
	await tick(12);
	// Release the held review: the queue drains; any re-enqueued review
	// dispatches.
	held.resolve({});
	await tick(24);
	assert.ok(f.calls.length >= 2, `the re-entered review was re-enqueued after the queue-cancelling rebuild (calls: ${f.calls.length})`);
	assert.equal(draftOf(f).status, "draft_planning", "the draft is not stranded");
});