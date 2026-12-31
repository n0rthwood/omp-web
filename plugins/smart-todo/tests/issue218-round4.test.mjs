// Round-4 regression tests — Smart TODO v2 #218 (fourth review round on
// 8bbec25: P1 enumeration name-slot acceptance across the whole pre-cue
// enumeration, P1 termination/recovery saves keep the state save()
// installs, P2 a retained marker survives the cancelled dispatch's late
// settlement, F5 the redispatch-dedupe set releases terminalized and
// re-armed records). Harness patterns follow issue218-round3.test.mjs /
// issue218-delta.test.mjs (toWaitingAck / restart) and
// issue218-wave2.test.mjs (held-judgement stale chains). Fail-before
// evidence is captured against 8bbec25 with each fix unstaged.
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, started, tick } from "./fixture.mjs";
import { ownerReplyAgreesWithQuestion } from "../src/index.ts";

const GOAL = "Ship the Jetson port";

const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const REPORT_A = { result: "The detector runs on the Jetson at 9.8 fps.", evidence: "bench.py --device jetson on build 4f2a.", method: "Timed the full pipeline end to end on the target board." };
const REPORT_B = { result: "A second measurement run confirms 9.8 fps.", evidence: "bench log 2, three runs.", method: "Timed the pipeline again on the board." };

/** Restart simulation: a fresh process restores this journal. */
async function restart(f, options = {}) {
	const b = fixture({ sessionId: f.session, ...options });
	b.entries.push(...f.entries);
	await b.emit("session_start");
	await tick(24);
	return b;
}

// ---------------------------------------------------------------------------
// Round-4 P1 (#218): the adjacency name-slot rule applied ONLY to the
// final pre-cue run, so an enumeration like "批准部署到 red、blue 环境"
// extracted {blue} — "red" sat one run out of the name slot and was
// dropped. A reply naming only "blue" then matched the two-env question
// through the shared-verb gate. Name-slot acceptance now spans the WHOLE
// enumeration group adjacent to the cue (runs joined by 、 ， , or the
// separator words 和/与/及/或/and/or); runs before the group keep the
// non-adjacent classification and the both-unresolved fall-through is
// untouched.
// ---------------------------------------------------------------------------

test("round-4 P1: enumeration name-slot acceptance spans the whole pre-cue enumeration — red、blue vs blue refuses, red、blue vs red、blue agrees", () => {
	// The round-4 false grant: pre-fix the question extracted {blue}
	// only ("red" was one run out of the name slot), so a reply naming
	// just one of the two enumerated environments was granted.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 red、blue 环境吗？", "同意部署到环境 blue"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 red、blue 环境吗？", "同意部署到 red、blue 环境"), true);
	// The single-name question keeps agreeing (the round-3 pin).
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 blue 环境吗？", "同意部署到环境 blue"), true);
	// Separator words join the enumeration too ("109 和 24").
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 109 和 24 机器吗？", "同意部署到 24 机器"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 109 和 24 机器吗？", "同意部署到 109 和 24 机器"), true);
	// Existing pins hold: an A、B enumeration refuses a tail-only reply,
	// and the "and" enumeration resolves the full set against a
	// tail-only reply.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 A、B 环境吗？", "同意部署到 B 环境"), false);
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A and B", "agree to deploy to server B"), false);
	// Both-unresolved (scope-owned) replies keep agreeing through the
	// action comparison — the group rule never turns them into refusals.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到测试环境吗？", "同意部署到测试环境"), true);
});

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

// ---------------------------------------------------------------------------
// Round-4 P1 (#218): the termination save persisted the settled state
// at revision N+1 and THEN re-assigned the pre-save snapshot (revision
// N) into memory. The journal entry sits at N+1 while memory says N,
// so the NEXT ordinary mutation (which computes N+1) collides with
// the termination entry's revision and save()'s dedupe drops it from
// the journal — the mutation is lost on restart, and withdrawal can
// then dispatch a summary over unjudged work. The fix keeps the state
// save() installs (the F6 pattern from 6d2dc60); the same shape is
// fixed in the recovery block (hostAccepted binding, legacy runId
// binding, recovered-state save).
// ---------------------------------------------------------------------------

test("round-4 P1: the termination save keeps its own state — the next ordinary input mutation lands in the journal and survives a restart", async () => {
	const { f } = await toWaitingAck();
	// A queued owner input gates the bounded resend.
	f.emit("input", { type: "input", text: "one more thing to verify", source: "rpc", queueId: "q-p12-block" });
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] } });
	const stateEntries = () => f.entries.filter((e) => e.customType === "smart-todo-state");
	const before = stateEntries().length;
	await f.emit("agent_end", { messages: [] });
	assert.equal(stateEntries().length, before + 1, "the termination journaled exactly one entry");
	const term = stateEntries()[before];
	assert.equal(term.data.completion.summaryState, "requested");
	assert.equal(term.data.completion.deferredResend, true, "the gated resend intent is durable");
	const termRevision = term.data.revision;
	// The next ORDINARY input mutation. Pre-fix the termination
	// re-assigned the pre-save snapshot (revision N) after save() had
	// already installed revision N+1, so this mutation's save collided
	// with the termination entry's revision and the journal DEDUPED it
	// away — the input would be lost on restart.
	await f.emit("input", { type: "input", text: "and one more thing", source: "rpc", queueId: "q-p12-second" });
	const withSecond = stateEntries().filter((e) => e.data.inputs?.some((x) => x.eventId === "q-p12-second"));
	assert.ok(withSecond.length > 0, `the post-termination mutation lands in the journal (state entries ${before} -> ${stateEntries().length})`);
	assert.ok(withSecond.at(-1).data.revision > termRevision, `the revision strictly increases (${termRevision} -> ${withSecond.at(-1).data.revision})`);
	// Restart: the mutation is in the journal, so the restored state has it.
	const b = await restart(f);
	assert.ok(b.state().inputs.some((e) => e.eventId === "q-p12-second"), "the post-termination mutation survives the restart");
	assert.equal(b.state().completion.deferredResend, true, "the termination intent survives too");
});

// ---------------------------------------------------------------------------
// Round-4 P2 (#218): a same-session branch cancels a RUNNING first-round
// acceptance and the reconstruction's persistObligation fails at the 64-
// slot cap — the cleanup pass RETAINS the marker (round-3 P2) as the
// only retry handle. The cancelled provider's LATER settlement ran
// settle's first statement endAcceptanceRun(runId) BEFORE the
// generationLost guard, deleting the retained marker: with no obligation
// either, the next queue-cancelling rebuild found nothing to retry and
// the node stranded with neither fence nor record. The settle now skips
// the marker end when its generation is lost (a normal, non-voided
// settle still ends the marker for every outcome).
// ---------------------------------------------------------------------------

test("round-4 P2: a retained marker survives the cancelled dispatch's late settlement — the obligation is retried once slots free", async () => {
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
	// A first-round acceptance is in flight (held): it carries its
	// marker and persists no obligation.
	await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
	await tick(12);
	assert.equal(acceptanceCalls, 1, "precondition: the first-round acceptance is running");
	const firstRun = (f.state().acceptanceRuns ?? []).find((r) => r.nodeId === "t1.1");
	assert.ok(firstRun, "precondition: the in-flight dispatch carries its marker");
	// Saturate the obligation slots: all 64 hold live (pending,
	// non-terminal) stop-kind filler records — inert for dispatch.
	const base = f.state();
	const fillers = Array.from({ length: 64 }, (_, i) => ({ id: `filler-${i + 1}`, kind: "stop", subjectId: `filler-${i + 1}`, judgementId: `j-filler-${i + 1}`, dependencies: {}, status: "pending", attempts: 0 }));
	f.pi.appendEntry("smart-todo-state", { ...base, revision: base.revision + 1, obligations: fillers });
	// Rebuild #1 (queue-cancelling): the reconstruction's persistObligation
	// hits the 64-slot cap — the marker is RETAINED for a retry.
	await f.emit("session_branch");
	await tick(12);
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the marker survives the failed reconstruction");
	assert.ok(!(f.state().obligations ?? []).some((o) => o.kind === "acceptance"), "nothing was persisted through the cap");
	// The cancelled provider settles LATER: its settle must NOT end the
	// retained marker. Pre-fix the first settle statement ended it and
	// the generationLost guard then voided with no obligation — the next
	// rebuild had neither marker nor record to retry.
	helds[0].resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(12);
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the late cancelled settlement leaves the retained marker intact");
	// Free slots: the next rebuild retries — the obligation persists,
	// is dispatched and judged, and the retained marker is cleared once
	// its replacement exists.
	const freed = { ...f.state(), revision: f.state().revision + 1, obligations: f.state().obligations.slice(0, 32) };
	f.pi.appendEntry("smart-todo-state", freed);
	await f.emit("session_branch");
	await tick(12);
	const ob = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.ok(ob, "the retry persisted the obligation");
	// The RETAINED marker is cleared; the re-dispatched judgement
	// legitimately mints a FRESH marker for the node (its run holds
	// the fence while it judges), so the assertion tracks the old
	// run id, not the node.
	assert.ok(!(f.state().acceptanceRuns ?? []).some((r) => r.runId === firstRun.runId), "the retained marker is cleared once the obligation persisted");
	assert.equal(acceptanceCalls, 2, "the reconstructed obligation was re-dispatched and judged");
	helds[1].resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(24);
	const done = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.equal(done?.status, "done", "the retried acceptance settles done");
	assert.deepEqual(f.state().acceptanceRuns ?? [], [], "the retried judgement's own marker ends with its settlement");
});

// ---------------------------------------------------------------------------
// Round-4 scope caveat F5 (#218): enqueuedObligationIds (the
// compaction-redispatch dedupe set) had NO settle-time deletion, and
// rearmObligation REUSES the existing obligation id — so an obligation
// re-armed after a stale settle within the SAME queue generation would
// be skipped by every dispatchPendingObligations pass for the rest of
// the generation ("skipped forever"). The set is now released when the
// record terminalizes (finishObligation / terminalizeObligation /
// completeObligation) or re-arms (rearmObligation). Boundary: direct
// enqueues (the preserveStaleJudgement redispatch callbacks, owner-
// ledger and thread judgements) bypass the set — the set only guards
// the dispatchPendingObligations redispatch loop.
// ---------------------------------------------------------------------------

test("round-4 F5 (amended round-5 F-2): one live dispatch per retry — the re-armed record's direct redispatch IS the retry; compaction does not duplicate it", async () => {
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
	assert.equal(acceptanceCalls, 1, "precondition: the first-round acceptance is in flight");
	// A queue-cancelling rebuild reconstructs the acceptance obligation
	// and dispatches it through dispatchObligation — the record's id
	// enters the redispatch-dedupe set.
	await f.emit("session_branch");
	await tick(12);
	const ob1 = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.ok(ob1, "the reconstructed obligation is durable");
	assert.equal(acceptanceCalls, 1, "the reconstructed job waits behind the held first-round judgement");
	// The held first-round judgement voids (cancelled generation); the
	// reconstructed judgement then runs and binds the record.
	helds[0].resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(12);
	assert.equal(acceptanceCalls, 2, "the reconstructed judgement runs");
	// Supersede its report: when the judgement settles it is STALE, and
	// settle preserves it by RE-ARMING the same record (the id is
	// reused) — the redispatch callback enqueues the next judgement.
	await f.tool({ op: "report", id: "t1.1", ...REPORT_B });
	helds[1].resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(24);
	const ob2 = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.ok(ob2, "the record survived the stale settle");
	assert.equal(ob2.status, "pending", "the stale settle re-armed the record");
	assert.equal(ob2.retryCount, 1, "the re-arm charged one retry");
	// A queue-preserving rebuild (compaction) re-runs
	// dispatchPendingObligations. Round-5 F-2 (#218): the re-armed
	// record's direct redispatch IS the retry's one live dispatch —
	// preserveStaleJudgement records the id in the dedupe set when the
	// direct enqueue succeeds, so the compaction SKIPS the record. The
	// old expectation (a 5th judge run from the compaction) was
	// rewarding the bug: a SECOND authoritative judgement for the same
	// retry, able to close the node via a duplicate `achieved` even
	// though the first retry kept it open. One live dispatch per retry.
	await f.emit("session_compact");
	await tick(12);
	assert.equal(acceptanceCalls, 3, "the compaction added no judgement while the held dispatch is live");
	const obMid = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.equal(obMid?.status, "pending", "the re-armed record is still pending under the held dispatch");
	helds[2].resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(24);
	assert.equal(acceptanceCalls, 4, "the held dispatch's settlement and the direct retry J_c both ran — no compaction duplicate");
	assert.equal(helds.length, 4, "exactly four judgement runs — the pre-fix compaction duplicate (J_d) is absent");
	helds[3].resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(24);
	assert.equal(acceptanceCalls, 4, "J_c's settlement runs no further judgement");
	const final = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectKey === "acceptance:t1.1");
	assert.equal(final?.status, "done", "the record terminalizes done through the chain");
	assert.deepEqual(f.state().acceptanceRuns ?? [], [], "every dispatch marker ends with its settlement");
});