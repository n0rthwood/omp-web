// Round-3 regression tests — Smart TODO v2 #218 (third review round on
// 6d2dc60: P1 alphabetic target classifier + tri-state refusal, P1
// host-rejected identity clearing, P1 atomic deferred-intent
// persistence + crash-residue self-heal, P2 marker retention on failed
// reconstruction, P2 compaction redispatch dedupe). Fail-before evidence
// is captured against 6d2dc60 with the fixes stashed. Harness patterns
// follow issue218-delta.test.mjs (toWaitingAck / restart) and
// integration-v3.test.mjs (journal-seeded pending attempts).
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, started, tick } from "./fixture.mjs";
import { mutateInternal } from "../src/state.ts";
import { ownerReplyAgreesWithQuestion } from "../src/index.ts";

const GOAL = "Ship the Jetson port";
const LIMITS = { maxNodes: 96, maxDepth: 5 };

const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const REPORT_A = { result: "The detector runs on the Jetson at 9.8 fps.", evidence: "bench.py --device jetson on build 4f2a.", method: "Timed the full pipeline end to end on the target board." };

const summarySends = (f) => f.sent.filter((s) => s.payload.customType === "smart-todo:complete").length;

/** Drive a real summary dispatch to waiting_ack (issue218-delta pattern). */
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

/** Restart simulation: a fresh process restores this journal. */
async function restart(f, options = {}) {
	const b = fixture({ sessionId: f.session, ...options });
	b.entries.push(...f.entries);
	await b.emit("session_start");
	await tick(24);
	return b;
}

// ---------------------------------------------------------------------------
// Round-3 P1: the classifier rejected EVERY multi-letter Latin identifier,
// so '批准部署到 blue 环境吗？' vs '同意部署到 green 环境' extracted EMPTY
// sets on both sides, agreed vacuously, and materializeAuthorization
// granted over a mismatched environment. The run ADJACENT to a cue is the
// name slot: a multi-letter Latin run there is an identifier unless it is
// a stoplisted verb/filler; the comparison is a tri-state (resolved /
// unresolved / plain) and an unresolved side refuses against a resolved
// one instead of folding into vacuous agreement.
// ---------------------------------------------------------------------------

test("round-3 P1: an alphabetic cue-adjacent environment name is a target — blue vs green refuses, blue vs blue agrees", () => {
	// The round-3 false grant: pre-fix both sides extracted the EMPTY
	// set and the shared 部署 action agreed vacuously.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 blue 环境吗？", "同意部署到 green 环境"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 blue 环境吗？", "同意部署到 blue 环境"), true);
	// The English phrasing carries the same names through the same
	// adjacency+stoplist rule ("to"/"the" are filler, "blue"/"green" are
	// the name slot next to the cue; the mid-word window fragment "o"
	// of "…deploy" is still never an identifier).
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to the blue env?", "agree to deploy to the green env"), false);
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to the blue env?", "agree to deploy to the blue env"), true);
	// A resolved side refuses an UNRESOLVED counterpart: the reply names
	// a cue environment it cannot resolve, which proves nothing about
	// WHICH environment is authorized (the tri-state signal is consumed
	// as refusal, not folded into agreement).
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 blue 环境吗？", "同意部署到环境"), false);
	// The stoplist keeps prose out of the name slot: "to" is adjacent to
	// the cue but filler; the round-1 English pair still agrees/refuses
	// on the single-letter targets exactly as before.
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A", "agree to deploy to server A"), true);
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A", "agree to deploy to server B"), false);
	// Both sides unresolved (a same-scope expression like 测试环境, which
	// the scope mechanism owns) keeps agreeing through the action
	// comparison — the tri-state never turns scope replies into refusals.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到测试环境吗？", "同意部署到测试环境"), true);
});

// ---------------------------------------------------------------------------
// Round-3 P1: the host_rejected transition retained the old attemptId /
// runId, so the deferred-resend intent (which requires an absent
// attemptId) could never fire: withdrawal/stop skipped it and every
// restart re-queried and re-charged the same rejected attempt. The
// rejection now clears the identity in the same transition, the intent
// lands atomically with it, and a second restart never re-charges.
// ---------------------------------------------------------------------------

test("round-3 P1: a host-rejected attempt defers with its identity cleared — the withdraw dispatches once and a second restart never re-charges it", async () => {
	const calls = [];
	const f = await started({
		querySummaryAttempt: (id, runId) => { calls.push([id, runId]); return "not_found"; },
		judge: () => ({ verdict: "done", reasoning: "met", gaps: [], decisions: [] }),
	}, GOAL, [{ title: "Only task" }]);
	await tick();
	// Drive the map to genuinely work-clear: the recovery resend obeys
	// the shared readiness conjunction (the integration-v3 crash-test
	// precondition), so a queued owner input is the ONLY thing gating it.
	await f.tool({ op: "done", id: "t1", evidence: "port runs" });
	await f.tool({ op: "req_met", id: "R1", evidence: "it runs", nodes: ["t1"] });
	// A queued owner input blocks the recovery resend. Queued BEFORE the
	// seeded verification entry: a plugin-driven save (the input's own
	// admission) journals over the in-memory state, so any direct journal
	// append must come after the last plugin save or it would be lost.
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-rej-block" });
	const verified = mutateInternal(f.state(), { op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence", verifiedAt: "2026-12-30T00:00:00Z", validForGoalVersion: f.state().versions.goalVersion, validForEvidenceVersion: f.state().versions.evidenceVersion, requirementVersion: f.state().versions.requirementVersion, evidenceRefs: [{ id: "t1", kind: "artifact", locator: "t1.log" }] }, LIMITS, "judge");
	f.pi.appendEntry("smart-todo-state", { ...verified, revision: verified.revision + 1 });
	// The outgoing attempt was persisted BEFORE sending; the host never
	// accepted it (crash before acceptance) — the host confirms not_found
	// for it. Seeded as the journal's last state entry.
	const base = f.state();
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		completion: { ...base.completion, summaryState: "requested", completionId: "completion-crash", completionVersion: base.completion.completionVersion + 1, attemptId: "att-crash", runId: "run-crash", attempts: 0, acknowledged: false, summaryFailed: false, requestedAt: "2026-12-30T10:00:00Z" },
	});
	await f.emit("session_start");
	assert.equal(f.state().completion.summaryState, "requested");
	assert.equal(f.state().completion.attempts, 1, "the rejection charged exactly one attempt");
	assert.deepEqual(calls, [["att-crash", "run-crash"]], "the host was queried for the rejected attempt");
	assert.equal(f.state().completion.deferredResend, true, "the gated resend is a durable intent");
	assert.equal(f.state().completion.attemptId, undefined, "the rejected identity is cleared when the intent lands — deferredResendIntent can now see it");
	assert.equal(summarySends(f), 0, "the resend waits over the queued blocker");
	// Restart #2: the intent restores WITHOUT an identity — the host is
	// never queried for the dead attempt again. Pre-fix the retained
	// attemptId made restart #2 re-query and re-charge att-crash (a
	// second budget burn) and the intent stayed unreachable.
	const b = await restart(f, { querySummaryAttempt: (id, runId) => { calls.push([id, runId]); return "not_found"; } });
	assert.equal(calls.length, 1, "the second restart never re-queries the rejected attempt");
	assert.equal(b.state().completion.attempts, 1, "the second restart never re-charges the rejected attempt");
	assert.equal(b.state().completion.deferredResend, true, "the intent survives the restart");
	assert.equal(summarySends(b), 0);
	// Withdrawing the blocker re-evaluates the intent: ready -> dispatch
	// exactly once, the intent dies with the outgoing attempt.
	await b.slash("withdraw q-rej-block");
	assert.equal(summarySends(b), 1, "the withdrawn blocker dispatches the deferred resend exactly once");
	assert.equal(b.state().completion.deferredResend, undefined, "the intent dies with the outgoing attempt");
	assert.ok(b.state().completion.attemptId, "the resend binds a fresh attempt");
});

// ---------------------------------------------------------------------------
// Round-3 P1: the termination path journaled the `requested` transition
// FIRST and the deferred intent in a SEPARATE second save — a process
// loss between the two writes restored a completion with neither an
// attempt identity nor an intent, which host recovery, withdrawal and
// stop all skip. The intent is now persisted IN the termination
// transition itself (single save), and bindOutgoingAttempt still clears
// it when the resend actually goes out.
// ---------------------------------------------------------------------------

test("round-3 P1: the termination transition persists the resend intent in the same journal entry", async () => {
	const { f } = await toWaitingAck();
	// A queued owner input gates the bounded resend.
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-atom-block" });
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] } });
	const stateEntries = () => f.entries.filter((e) => e.customType === "smart-todo-state");
	const before = stateEntries().length;
	await f.emit("agent_end", { messages: [] });
	const term = stateEntries()[before];
	assert.ok(term, "the termination journaled");
	assert.equal(term.data.completion.summaryState, "requested");
	assert.equal(term.data.completion.attemptId, undefined, "the terminated attempt carries no identity");
	assert.equal(term.data.completion.deferredResend, true, "the intent is IN the termination transition itself — a crash between the old two writes can no longer restore an identity-less, intent-less completion");
	assert.equal(summarySends(f), 1, "the gated resend did not dispatch over the blocker");
});

test("round-3 P1: the crash residue (requested, no identity, no intent) self-heals into a durable deferred intent", async () => {
	const { f } = await toWaitingAck();
	// A queued blocker keeps the healed intent deferred (not dispatched).
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-heal-block" });
	// Hand-build the crash residue: the termination transition's save
	// landed (`requested`, identity cleared) but the intent save never
	// did — the old two-write pattern's intermediate journal state.
	const base = f.state();
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		completion: { ...base.completion, summaryState: "requested", attemptId: undefined, runId: undefined, deferredResend: undefined, attempts: 1 },
	});
	const b = await restart(f);
	assert.equal(b.state().completion.summaryState, "requested");
	assert.equal(b.state().completion.deferredResend, true, "the residue self-heals into a durable deferred intent (the conservative recovery: the attempt budget stands)");
	assert.equal(b.state().completion.attemptId, undefined);
	assert.equal(summarySends(b), 0, "the healed resend waits over the queued blocker");
	// Withdraw the blocker: the healed intent dispatches exactly once.
	await b.slash("withdraw q-heal-block");
	assert.equal(summarySends(b), 1, "the healed intent dispatches after the blocker clears");
	assert.equal(b.state().completion.deferredResend, undefined, "the healed intent dies with the outgoing attempt");
});

// ---------------------------------------------------------------------------
// Round-3 P2: persistObligation returns undefined on failure (e.g. all 64
// obligation slots hold live records) and the reconstruction cleared
// EVERY marker unconditionally — the next rebuild then had neither a
// marker nor an obligation for the node, stranding it. Only markers
// whose replacement obligation persisted (or already exists) are cleared;
// failed ones keep the marker so the next queue-cancelling rebuild
// retries.
// ---------------------------------------------------------------------------

test("round-3 P2: a failed reconstruction keeps the acceptance marker — the next rebuild retries", async () => {
	const held = Promise.withResolvers();
	const f = await started({ judge: (kind) => kind === "acceptance" ? held.promise : undefined }, GOAL, TREE);
	await tick();
	// Hand-build: a stale acceptance marker on the open node + all 64
	// obligation slots holding live (pending, non-terminal) records —
	// the saturation the review found. Stop-kind fillers are inert for
	// dispatch (the dispatcher skips them), keeping the test focused.
	const base = f.state();
	const fillers = Array.from({ length: 64 }, (_, i) => ({ id: `filler-${i + 1}`, kind: "stop", subjectId: `filler-${i + 1}`, judgementId: `j-filler-${i + 1}`, dependencies: {}, status: "pending", attempts: 0 }));
	f.pi.appendEntry("smart-todo-state", { ...base, revision: base.revision + 1, acceptanceRuns: [{ runId: "acc-stale-1", nodeId: "t1.1" }], obligations: fillers });
	// Rebuild #1 (queue-cancelling): the reconstruction's persistObligation
	// hits the 64-slot cap and returns undefined — the marker must SURVIVE.
	await f.emit("session_branch");
	await tick(12);
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.runId === "acc-stale-1"), "the marker survives the failed reconstruction");
	assert.ok(!(f.state().obligations ?? []).some((o) => o.kind === "acceptance"), "nothing was persisted through the cap");
	// Free slots: the next rebuild retries and succeeds — the obligation
	// is persisted and the dead marker is cleared.
	const freed = { ...f.state(), revision: f.state().revision + 1, obligations: f.state().obligations.slice(0, 32) };
	f.pi.appendEntry("smart-todo-state", freed);
	await f.emit("session_branch");
	await tick(12);
	const ob = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.ok(ob, `the retry persisted the obligation (got ${JSON.stringify((f.state().obligations ?? []).map((o) => [o.kind, o.status]))})`);
	assert.ok(!(f.state().acceptanceRuns ?? []).some((r) => r.runId === "acc-stale-1"), "the dead marker is cleared once the obligation persisted");
	held.resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(12);
});

// ---------------------------------------------------------------------------
// Round-3 P2: a same-session compaction preserves the live queue but
// re-runs dispatchPendingObligations while the reconstructed acceptance
// job is still queued/running — the queue has no dedupe, so the
// redispatch enqueued a SECOND judgement for the same record (double
// spend, double verdict). Obligation ids dispatched in the current queue
// generation are tracked in a per-generation set and skipped.
// ---------------------------------------------------------------------------

test("round-3 P2: a queue-preserving rebuild never double-enqueues a reconstructed acceptance obligation", async () => {
	const helds = [];
	let acceptanceCalls = 0;
	const f = await started({
		judge: (kind) => {
			if (kind !== "acceptance") return undefined;
			acceptanceCalls++;
			const h = Promise.withResolvers();
			helds.push(h);
			return h.promise;
		},
	}, GOAL, TREE);
	await tick();
	await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
	await tick(12);
	// The first-round acceptance is in flight (held) and carries its
	// marker; it persists no obligation.
	assert.equal(acceptanceCalls, 1);
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the in-flight dispatch carries its marker");
	// Rebuild #1 (queue-cancelling): the obligation is reconstructed and
	// dispatched — the reconstructed job waits behind the held judgement
	// (the pump is serial; the held job owns the slot).
	await f.emit("session_branch");
	await tick(12);
	const ob = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.ok(ob, "the reconstructed obligation is durable");
	assert.equal(acceptanceCalls, 1, "the reconstructed job waits behind the held judgement");
	// A same-session compaction preserves the live queue but re-runs
	// dispatchPendingObligations: the record is still pending while its
	// job waits — the redispatch would enqueue a second judgement for
	// the same report.
	await f.emit("session_compact");
	await tick(12);
	// Drain the queue one judgement at a time: the held first-round
	// judgement voids (cancelled generation), the reconstructed job runs
	// and lands its verdict — exactly ONE acceptance judgement for the
	// obligation. Pre-fix the compaction's duplicate job runs a THIRD
	// acceptance judgement here (another judge spend + verdict).
	helds[0].resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(24);
	assert.equal(acceptanceCalls, 2, "the reconstructed obligation ran exactly one judgement");
	helds[1].resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(24);
	assert.equal(acceptanceCalls, 2, "the compaction never spent a second judgement for the same report");
	assert.equal(helds.length, 2, "no duplicate job was enqueued at compaction");
});