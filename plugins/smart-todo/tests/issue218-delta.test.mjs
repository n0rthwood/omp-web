// Delta-review regression tests — Smart TODO v2 #218 (second review
// round on 4eeeecb: findings 1, 2, 3, 4, 5, 6). Fail-before evidence is
// captured against 4eeeecb with the fix stashed. Harness patterns follow
// issue218-review.test.mjs (toWaitingAck / slashCommittedGoal) and
// issue218-wave2.test.mjs (restart).
import assert from "node:assert/strict";
import test from "node:test";
import { confirmDraft, fixture, started, tick } from "./fixture.mjs";
import { ownerReplyAgreesWithQuestion } from "../src/index.ts";

const GOAL = "Ship the Jetson port";

const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const REPORT_A = { result: "The detector runs on the Jetson at 9.8 fps.", evidence: "bench.py --device jetson on build 4f2a.", method: "Timed the full pipeline end to end on the target board." };

const summarySends = (f) => f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length;

/** Drive a real summary dispatch to waiting_ack (issue218-review pattern). */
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

/** Restart simulation: a fresh process restores this journal. */
async function restart(f, options = {}) {
	const b = fixture({ sessionId: f.session, ...options });
	b.entries.push(...f.entries);
	await b.emit("session_start");
	await tick(24);
	return b;
}

// ---------------------------------------------------------------------------
// Delta finding 1 (P1): the pre-cue window keeps EVERY enumerated
// target — an enumeration ("A、B") names the full target set, and the
// round-1 last-run extraction dropped the earlier targets so the
// equality gate matched a reply naming only the tail. Prose runs
// (surrounding English words, window fragments) are never targets.
// ---------------------------------------------------------------------------

test("delta finding 1: enumerated pre-cue targets survive; prose and fragments never enter the set", () => {
	// A、B enumerates two targets: a reply naming only the tail
	// grants nothing (pre-fix both sides extracted {b} and matched).
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 A、B 环境吗？", "同意部署到 B 环境"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 A、B 环境吗？", "同意部署到 A、B 环境"), true);
	// The round-1 prose pair stays: surrounding English prose is not an
	// identifier (and the fixed-width window's mid-word cut — "o" of
	// "…to" — is a fragment, never an identifier).
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to server A", "agree to deploy to server A"), true);
	// An enumerated question never matches a single-target reply.
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A and B", "agree to deploy to server B"), false);
	// Digit identifiers enumerate too.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 109、24 机器吗？", "同意部署到 24 机器"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 109、24 机器吗？", "同意部署到 109、24 机器"), true);
});

// ---------------------------------------------------------------------------
// Delta findings 2+4 (P1): the deferred resend is a DURABLE intent
// (completion.deferredResend), not process-local dispatch state. The
// terminated attempt's gated resend survives a restart and is consumed
// at the withdrawal re-evaluation, the rebuild reconstruction and the
// stop re-request. A restored LIVE attempt (requested WITH an
// attemptId) is never touched by withdrawal.
// ---------------------------------------------------------------------------

test("delta findings 2+4: the deferred resend survives a restart; withdrawing the blocker dispatches it", async () => {
	const { f } = await toWaitingAck();
	// A queued owner input blocks the deferred resend as a queued-
	// unjudged input.
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-dA-block" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "q-dA-block")?.state, "queued");
	// The summary run terminates abnormally: the attempt is terminated
	// back to `requested` and the bounded resend waits over the queued
	// input — the deferral is PERSISTED, not process-local.
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] } });
	const before = summarySends(f);
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(summarySends(f), before, "the resend waits over the queued input");
	assert.equal(f.state().completion.deferredResend, true, "the deferral is persisted (durable intent)");
	assert.equal(f.state().completion.attemptId, undefined, "the terminated attempt carries no attemptId");
	// Restart #1: the journal restores the intent; the blocker still
	// stands, so the resend stays deferred — never double-sent, never
	// invalidated, never stranded.
	const b = await restart(f);
	assert.equal(b.state().completion.summaryState, "requested");
	assert.equal(b.state().completion.deferredResend, true, "the intent survives the restart");
	assert.equal(summarySends(b), 0, "the blocked resend does not dispatch across the restart");
	// Withdrawing the blocker re-evaluates the intent: ready -> dispatch.
	await b.slash("withdraw q-dA-block");
	assert.equal(summarySends(b), 1, "the withdrawn blocker re-dispatches the deferred resend");
	assert.equal(b.state().completion.summaryState, "requested");
	assert.equal(b.state().completion.deferredResend, undefined, "the intent dies with the outgoing attempt");
	assert.ok(b.state().completion.attemptId, "the resend binds a fresh attempt");
});

test("delta findings 2+4: consuming the blocking input clears the deferred resend at the stop re-request", async () => {
	const { f } = await toWaitingAck();
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-dB-block" });
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] } });
	await f.emit("agent_end", { messages: [] });
	assert.equal(f.state().completion.deferredResend, true, "precondition: the deferral is persisted");
	// Restart #1: the intent survives; the blocker still stands.
	const b = await restart(f, { judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) });
	assert.equal(b.state().completion.deferredResend, true, "the intent survives the restart");
	assert.equal(summarySends(b), 0);
	// Consume the queued input (the B2f consumption receipt): it becomes
	// applied and its ledger judgement runs to completion.
	const msg = { role: "user", content: "one more thing to verify" };
	b.entries.push({ type: "message", message: msg });
	await b.emit("message_end", { type: "message_end", message: msg, queueId: "q-dB-block" });
	await tick(24);
	assert.equal(b.state().inputs.find((e) => e.eventId === "q-dB-block")?.state, "applied", "precondition: the blocker is consumed");
	// The stop re-request re-evaluates the intent: the blocker is gone
	// and the queue drained -> the deferred resend dispatches.
	await b.emit("session_stop", { last_assistant_message: { role: "assistant", content: "ok" } });
	assert.equal(b.state().completion.summaryState, "requested");
	assert.equal(b.state().completion.deferredResend, undefined, "the intent dies with the outgoing attempt");
	assert.equal(summarySends(b), 1, "the deferred resend dispatched");
});

test("delta finding 2: a restored LIVE attempt is untouched by an unrelated withdrawal — no double-send, no invalidation", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }) }, GOAL, [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" });
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	await f.tool({ op: "req_met", id: "R2", evidence: "p95 12 ms", nodes: ["t1"] });
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(f.state().completion.summaryState, "requested");
	assert.ok(f.state().completion.attemptId, "the dispatched attempt is bound in state");
	// Restart BEFORE the host accepts the dispatch: the attempt is
	// restored as a LIVE pending completion (requested WITH an
	// attemptId); the host channel is unavailable, so recovery waits.
	const b = await restart(f);
	assert.equal(b.state().completion.summaryState, "requested");
	assert.ok(b.state().completion.attemptId, "the live attempt survives the restart");
	assert.equal(summarySends(b), 0);
	// An unrelated queued input is admitted, then withdrawn. The old
	// `!pendingDispatch` inference could not tell the live attempt from
	// a deferred resend: it re-dispatched over the outstanding attempt
	// (double send) or invalidated it. The durable intent is absent ->
	// withdrawal touches nothing.
	b.emit("input", { type: "input", text: "hold on", source: "rpc", queueId: "q-live-x" });
	await b.slash("withdraw q-live-x");
	assert.equal(summarySends(b), 0, "no second summary over the restored live attempt");
	assert.equal(b.state().completion.summaryState, "requested");
	assert.equal(b.state().completion.attemptId, f.state().completion.attemptId, "the outstanding attempt is neither replaced nor invalidated");
	assert.equal(b.state().completion.deferredResend, undefined, "a live attempt never carries a deferred-resend intent");
});

// ---------------------------------------------------------------------------
// Delta finding 3 (P1): the reconstructed acceptance obligation is
// persisted BEFORE the markers are cleared — the obligation (not the
// marker, not a process-local list) is the recovery ledger. A
// marker-only node killed while its reconstructed job waits must be
// redispatched by the second rebuild, exactly once.
// ---------------------------------------------------------------------------

test("delta finding 3: the reconstructed acceptance obligation is durable before the kill — the second rebuild redispatches once", async () => {
	const heldFirst = Promise.withResolvers();
	const f = await started({ judge: (kind) => kind === "acceptance" ? heldFirst.promise : undefined }, GOAL, TREE);
	await tick();
	await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
	await tick(12);
	// Marker-only node: the in-flight first-round acceptance carries
	// its marker and persists NO obligation.
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the in-flight dispatch carries its marker");
	assert.ok(!(f.state().obligations ?? []).some((o) => o.kind === "acceptance"), "a first-round acceptance persists no obligation");
	// Rebuild #1 (queue-cancelling): the obligation must be PERSISTED
	// before the markers are cleared — the reconstructed job waits
	// behind the held judgement and has no replacement marker yet.
	await f.emit("session_branch");
	await tick(12);
	const ob = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.ok(ob, `the reconstructed obligation is durable before the kill (got ${JSON.stringify((f.state().obligations ?? []).map((o) => [o.kind, o.status]))})`);
	assert.equal(ob.status, "pending");
	assert.ok(!(f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the dead marker is cleared");
	// Kill while the reconstructed job waits: a fresh process restores
	// the journal; the old queue (and its waiting job) dies with it.
	const heldSecond = Promise.withResolvers();
	const b = fixture({ sessionId: f.session, judge: (kind) => kind === "acceptance" ? heldSecond.promise : undefined });
	b.entries.push(...f.entries);
	await b.emit("session_start");
	await tick(12);
	// The pending obligation is the recovery ledger: the second rebuild
	// redispatches it exactly once (one job -> one fresh marker).
	const markers = (b.state().acceptanceRuns ?? []).filter((r) => r.nodeId === "t1.1");
	assert.equal(markers.length, 1, `the redispatched acceptance carries exactly one fresh marker (got ${JSON.stringify(b.state().acceptanceRuns ?? [])})`);
	heldFirst.resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	heldSecond.resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(24);
});

// ---------------------------------------------------------------------------
// Delta finding 5 (P2): a mode-changing withdrawal replay records the
// SURVIVING barrier's input as the control cause, not the withdrawn
// event — otherwise withdrawing the actual pause afterwards can never
// restore the mode (the provenance check fails and scope ranks lower).
// ---------------------------------------------------------------------------

test("delta finding 5: a mode-changing withdrawal replay cites the surviving barrier, not the withdrawn event", async () => {
	const f = fixture({});
	await slashCommittedGoal(f);
	// Queue an uncertain-scope input, a pause and an unrelated normal
	// input: admission keeps the uncertain scope (the first control
	// input wrote it; later control inputs queue without rewriting).
	f.emit("input", { type: "input", text: "写到 issue 里面修", source: "rpc", queueId: "q-d5-scope" });
	assert.equal(f.state().control.mode, "scope_uncertain");
	f.emit("input", { type: "input", text: "停下来", source: "rpc", queueId: "q-d5-pause" });
	f.emit("input", { type: "input", text: "普通消息一条", source: "rpc", queueId: "q-d5-normal" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "q-d5-pause")?.state, "queued");
	assert.equal(f.state().control.mode, "scope_uncertain", "admission keeps the uncertain scope");
	// Withdraw the unrelated normal input: the replay DERIVES a pause
	// (the surviving pause outranks the scope uncertainty). The
	// mode-changing branch must cite the surviving pause, not the
	// withdrawn event.
	await f.slash("withdraw q-d5-normal");
	assert.equal(f.state().control.mode, "paused_by_owner");
	assert.equal(f.state().control.inputId, "q-d5-pause", "provenance is the surviving barrier's input");
	// Withdraw the pause: the provenance check now passes and the
	// scope uncertainty is restored. Pre-fix the control cited the
	// withdrawn normal input and scope ranked lower — stranded.
	await f.slash("withdraw q-d5-pause");
	assert.equal(f.state().control.mode, "scope_uncertain", "the uncertain scope is restored");
	assert.equal(f.state().control.inputId, "q-d5-scope");
});

// ---------------------------------------------------------------------------
// Delta finding 6 (P2): the invalidation transaction advances the
// persistent revision (the Review6 B14 pattern) — invalidateCompletion
// bumps completionVersion only, and save()'s revision dedupe would
// skip the journal entry entirely. save() retains its own updated
// state, so the next ordinary mutation lands instead of colliding with
// persistedRevision and being journal-omitted.
// ---------------------------------------------------------------------------

test("delta finding 6: the consumption-path invalidation is durable and the next ordinary mutation lands in the journal", async () => {
	const { f } = await toWaitingAck();
	assert.equal(f.state().completion.summaryState, "waiting_ack");
	const stateEntries = () => f.entries.filter((e) => e.customType === "smart-todo-state");
	const revBefore = stateEntries().at(-1).data.revision;
	// A newer owner input invalidates the pending completion attempt.
	const msg = { role: "user", content: "再看一下这个" };
	f.entries.push({ type: "message", message: msg });
	await f.emit("message_end", { type: "message_end", message: msg });
	// The invalidation is its OWN journal entry at the next revision —
	// it predates the consumed input and carries summaryState `none`.
	const invalidationEntry = stateEntries().find((e) => e.data.revision === revBefore + 1);
	assert.ok(invalidationEntry, `the invalidation advanced the persistent revision (revisions: ${JSON.stringify(stateEntries().map((e) => e.data.revision))})`);
	assert.equal(invalidationEntry.data.completion.summaryState, "none", "the invalidated completion reached the journal");
	assert.equal(invalidationEntry.data.inputs.length, stateEntries().find((e) => e.data.revision === revBefore).data.inputs.length, "the invalidation entry predates the consumed input");
	// The next ordinary mutation (the consumed input's own record) must
	// NOT collide with persistedRevision and be journal-omitted.
	const latest = stateEntries().at(-1);
	assert.ok(latest.data.revision > invalidationEntry.data.revision, `the next ordinary mutation lands in the journal (revisions ${invalidationEntry.data.revision} -> ${latest.data.revision})`);
	assert.ok(latest.data.inputs.some((e) => e.text === "再看一下这个"), "the consumed input is recorded");
});