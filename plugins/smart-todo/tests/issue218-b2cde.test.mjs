// Wave B2 regression tests — Smart TODO v2 #218 (B2c: #218-7 manual
// resend obeys the shared readiness gates + #219-3 liveGuards ack wiring;
// B2d: #218-9 withdrawal preserves non-input pauses; B2e: #218-12 a
// draft_planning strand reaches draft_blocked / restart re-entry).
//
// Fail-before evidence is captured against the base commit before the
// matching fix lands. Harness patterns follow integration-v3.test.mjs
// (seeded persisted completion + restart-over-same-journal) and
// issue218-b2ab.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { confirmDraft, fixture, started, tick } from "./fixture.mjs";
import { mutateInternal } from "../src/state.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const T0 = "2026-12-30T00:00:00Z";

const draftOf = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
const summarySends = (f) => f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length;

// ---------------------------------------------------------------------------
// B2c (#218-7 + #219-3 wiring): every summary dispatch entry passes the
// SAME readiness conjunction (empty judgement queue + no queued inputs +
// completion blockers + verification), and the ack-time re-check sees the
// runtime-only guards (queue / queued inputs) via liveGuards.
// ---------------------------------------------------------------------------

test("B2c (#218-7): manual resend refuses over a queued input; works after consumption and resets the attempt budget", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	// Drive the map to a genuinely work-clear ledger.
	await f.tool({ op: "done", id: "t1", evidence: "port runs" });
	await f.tool({ op: "req_met", id: "R1", evidence: "it runs", nodes: ["t1"] });
	// An owner input is admitted but NOT consumed (queued, unjudged).
	// (Admission saves from module state, so it must run BEFORE any
	// appendEntry-injected record — the latest journal entry wins.)
	f.emit("input", { type: "input", text: "please also check the logs later", source: "rpc", queueId: "q-b2c-resend" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "q-b2c-resend")?.state, "queued");
	// Inject the verification record (internal op via the trusted reducer).
	const verified = mutateInternal(f.state(), { op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence", verifiedAt: T0, validForGoalVersion: f.state().versions.goalVersion, validForEvidenceVersion: f.state().versions.evidenceVersion, requirementVersion: f.state().versions.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }] }, LIMITS, "judge");
	f.pi.appendEntry("smart-todo-state", { ...verified, revision: verified.revision + 1 });
	// Seed an exhausted (failed) summary over that state.
	const base = f.state();
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		completion: { ...base.completion, summaryState: "failed", completionId: "completion-b2c", completionVersion: base.completion.completionVersion + 1, attemptId: "att-b2c", runId: "run-b2c", attempts: 2, acknowledged: false, summaryFailed: true, requestedAt: "2026-12-30T10:00:00Z" },
	});
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "failed");
	const sentBefore = summarySends(f);
	// The manual resend must obey the same gates as the automatic path:
	// a queued-but-unjudged input blocks it (state unchanged, no dispatch).
	await f.slash("resend");
	assert.equal(f.state().completion.summaryState, "failed", "resend refuses while a queued input is unjudged");
	assert.equal(summarySends(f), sentBefore, "no summary dispatched over the unjudged input");
	// Once the input is consumed, the resend works and resets the budget.
	const applied = mutateInternal(f.state(), { op: "input", action: "apply", eventId: "q-b2c-resend", appliedAt: T0 }, LIMITS, "user");
	f.pi.appendEntry("smart-todo-state", { ...applied, revision: applied.revision + 1 });
	await f.emit("session_start");
	await f.slash("resend");
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(f.state().completion.attempts, 0, "manual resend resets the exhausted attempt budget");
	assert.equal(summarySends(f), sentBefore + 1, "the resend actually dispatches");
});

/** Drive a real summary dispatch to waiting_ack (integration-v3 pattern). */
async function toWaitingAck() {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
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

test("B2c (#218-7/#219-3): a live ack with a queued input pending is invalidated (staleAckInvalidated), not acked", async () => {
	const { f } = await toWaitingAck();
	// An owner input queues while the summary is in flight — it is NOT a
	// state-level blocker, so only the runtime liveGuards can catch it.
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-b2c-ack" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "q-b2c-ack")?.state, "queued");
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	f.entries.push({ type: "message", id: "entry-final-b2c", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.summaryState, "none", "the stale ack invalidates the completion instead of acking it");
	assert.notEqual(f.state().completion.acknowledged, true);
	assert.equal(f.state().nodes[0].status, "in_progress", "t0 stays open over the unjudged input");
});

test("B2c (#218-7): a legitimate completion still finalizes (acked + t0 closed) — finalize needs no liveGuards", async () => {
	// Pin: buildNativeGoalCompletion keeps its post-ack default with NO
	// liveGuards. Both finalize call sites run while the runtime guards
	// are provably clean (live: synchronous right after the guarded ack;
	// recovery: after rebuild cancelled the queue), so a legitimate
	// completion must still finalize exactly as before.
	const { f } = await toWaitingAck();
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	f.entries.push({ type: "message", id: "entry-final-legit", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All verified. Goal complete." }] } });
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.summaryState, "acked");
	assert.equal(f.state().completion.acknowledged, true);
	assert.equal(f.state().nodes[0].status, "completed", "t0 closes on a legitimate ack");
});
// ---------------------------------------------------------------------------
// B2d (#218-9): withdrawing a queued input must preserve pause state that
// was NOT produced by input history — a control-op pause (/smart-todo
// goal B -> goal_change_pending, recorded only in the owner-event
// registry, never in state.inputs) must survive an unrelated withdrawal.
// ---------------------------------------------------------------------------

/** A committed goal driven entirely through slash/tool paths (no owner
 *  prompt input), so state.inputs starts empty. */
async function slashCommittedGoal(f) {
	await f.emit("session_start");
	await f.slash("goal Ship the Jetson port");
	await confirmDraft(f);
}

test("B2d (#218-9): an unrelated withdrawal preserves a control-op pause (goal_change_pending)", async () => {
	const f = fixture({});
	await slashCommittedGoal(f);
	assert.equal(f.state().control.mode, "active");
	// An EARLIER APPLIED resume input in the ledger (wave-1 review note
	// #10: it must never overwrite a foreign pause during withdrawal
	// replay). Seeded through the trusted reducer + rebuild, since the
	// replay reads the persisted state.
	const seeded = mutateInternal(f.state(), { op: "input", eventId: "evt-b2d-resume", text: "继续", state: "applied", arrivedAt: T0 }, LIMITS, "user");
	f.pi.appendEntry("smart-todo-state", { ...seeded, revision: seeded.revision + 1 });
	await f.emit("session_start");
	// /smart-todo goal B: pauses goal A via a CONTROL op — the pause has
	// no state.inputs event behind it (registry-only owner event).
	await f.slash("goal Ship something else entirely");
	assert.equal(f.state().control.mode, "paused_by_owner");
	assert.equal(f.state().control.reason, "goal_change_pending");
	const pauseInputId = f.state().control.inputId;
	// An unrelated queued message, then its withdrawal.
	f.emit("input", { type: "input", text: "an unrelated queued note", source: "rpc", queueId: "q-b2d-unrelated" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "q-b2d-unrelated")?.state, "queued");
	await f.slash("withdraw q-b2d-unrelated");
	assert.equal(f.state().control.mode, "paused_by_owner", "the control-op pause survives an unrelated withdrawal");
	assert.equal(f.state().control.reason, "goal_change_pending");
	assert.equal(f.state().control.inputId, pauseInputId, "the pause keeps its own provenance");
});

test("B2d (#218-9): withdrawing an applied resume input reverts the control to its pause", async () => {
	const f = fixture({});
	await slashCommittedGoal(f);
	// Seed the input-ledger pause + applied-resume shape ingestOwnerInput
	// produces for a "停下来" then "继续" pair: [pause applied, control
	// paused(inputId=pause), resume applied, control active(inputId=resume)].
	let s = mutateInternal(f.state(), { op: "input", eventId: "evt-b2d-pause", text: "停下来", state: "applied", arrivedAt: T0 }, LIMITS, "user");
	s = mutateInternal(s, { op: "control", mode: "paused_by_owner", reason: "explicit pause by owner", inputId: "evt-b2d-pause", ownerMessageId: "evt-b2d-pause" }, LIMITS, "user");
	s = mutateInternal(s, { op: "input", eventId: "evt-b2d-resume", text: "继续", state: "applied", arrivedAt: T0 }, LIMITS, "user");
	s = mutateInternal(s, { op: "control", mode: "active", reason: "owner resume", inputId: "evt-b2d-resume", ownerMessageId: "evt-b2d-resume" }, LIMITS, "user");
	f.pi.appendEntry("smart-todo-state", { ...s, revision: s.revision + 1 });
	await f.emit("session_start");
	assert.equal(f.state().control.mode, "active");
	// Withdraw the resume itself: the pause it lifted must come back —
	// the current control cites the withdrawn event (provenance rule b).
	await f.slash("withdraw evt-b2d-resume");
	assert.equal(f.state().control.mode, "paused_by_owner", "withdrawing the resume reverts the control to the pause");
});

// ---------------------------------------------------------------------------
// B2e (#218-12): a draft stranded in draft_planning when the judge is
// unavailable must reach the explicit, recoverable draft_blocked through
// the bounded fail path; the retry timer is bound to its draft version;
// and a restart re-enters the review for a restored draft_planning draft.
// ---------------------------------------------------------------------------

/** Drive onboarding to a planned draft (goal_start -> ground -> plan).
 *  With the judge ON, goal_plan also dispatches the plan review. */
async function draftToPlan(f, goal = "Ship the Jetson port") {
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

test("B2e (#218-12): judge unavailable at goal_plan reaches draft_blocked through bounded retries — no silent strand", async () => {
	const f = fixture({ settings: { judgeTokenBudget: 0 } });
	await draftToPlan(f);
	assert.equal(draftOf(f).status, "draft_planning");
	assert.equal(f.calls.length, 0, "the judge is never dispatched with a zero budget");
	assert.equal(f.timers.size, 1, "the pre-dispatch fail path armed a bounded retry");
	// Fire the bounded retry chain to exhaustion.
	for (let i = 0; i < 8 && f.timers.size > 0; i++) f.fire();
	const draft = draftOf(f);
	assert.equal(draft.status, "draft_blocked", "the strand terminalizes into the explicit recoverable state");
	assert.match(draft.review?.note ?? "", /judge unavailable/);
	assert.equal(f.calls.length, 0, "no judge attempt was ever made");
});

test("B2e (#218-12): a stale retry timer is bound to its draft version — a replaced draft is never driven by it", async () => {
	// Default stub: the judge answers "{}" → the review verdict is
	// unusable → the bounded fail path (the same one a judge outage hits).
	const f = fixture({});
	await draftToPlan(f);
	await tick();
	assert.equal(f.calls.length, 1, "draft A's review dispatched and failed");
	assert.equal(f.timers.size, 1, "A's bounded retry armed");
	// Replace: cancel A, start B, plan B (B's own review fails on its own chain).
	await f.slash("cancel 取消");
	await draftToPlan(f, "Ship something else entirely");
	await tick();
	assert.equal(f.calls.length, 2, "B's own review dispatched and failed");
	assert.equal(f.timers.size, 2, "A's stale timer + B's live timer");
	const callsBefore = f.calls.length;
	f.fire(); // both timers fire
	await tick();
	assert.equal(f.calls.length, callsBefore + 1, "only B's timer re-dispatched; A's stale timer is a no-op");
	assert.equal(draftOf(f).status, "draft_planning", "B was not drained into draft_blocked by A's stale timer");
});

test("B2e (#218-12): a restart re-enters a stranded draft_planning review; with the judge still off it terminalizes to draft_blocked", async () => {
	const f = fixture({ settings: { judgeTokenBudget: 0 } });
	await draftToPlan(f);
	assert.equal(f.timers.size, 1, "the pre-dispatch fail path armed a bounded retry");
	// Restart: same journal, fresh rebuild restores the draft_planning draft.
	await f.emit("session_start");
	// The re-entry arms another bounded attempt; fire the chain to exhaustion.
	for (let i = 0; i < 8 && f.timers.size > 0; i++) f.fire();
	assert.equal(draftOf(f).status, "draft_blocked");
	assert.equal(f.calls.length, 0, "the judge was never dispatched");
});

test("B2e (#218-12): a restart re-enters the review for a restored draft_planning draft (judge on dispatches it)", async () => {
	const f = fixture({});
	await draftToPlan(f);
	await tick();
	assert.equal(f.calls.length, 1, "the review dispatched and failed; the draft stays in draft_planning under bounded retry");
	assert.equal(draftOf(f).status, "draft_planning");
	// Restart: the restored draft_planning draft re-enters the review path.
	await f.emit("session_start");
	await tick();
	assert.equal(f.calls.length, 2, "the re-entry re-dispatched the review for the restored draft");
});
