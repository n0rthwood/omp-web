// Round-7 regression tests — Smart TODO v2 #218 (round-seven review on
// da74d9d):
//   P2    dispatchObligation recorded ob.id in the redispatch-dedupe set
//         BEFORE dispatching and ignored the enqueue receipts. The refill
//         path (session_stop → refillPersist → dispatchRefill →
//         dispatchObligation) carries NO judgeOn() gate (unlike
//         dispatchPendingObligations): with judging disabled, a refill
//         that requeued a report obligation landed its id in the set
//         while enqueueReportJudges silently returned false. Re-enabling
//         judging and compacting the same session then made
//         dispatchPendingObligations skip the pending record forever (the
//         id sat in the set, and the set survives compaction). The fix
//         receipt-gates the set entry for every obligation kind: ledger
//         (the enqueue call itself is the receipt), plan
//         (enqueuePlanReview now returns a boolean), triage/acceptance
//         (the existing enqueueReportJudges boolean), and thread
//         (runThreadJudge now returns a boolean; on the judging-off path
//         threadJudgeBounded leaves the reused record PENDING — it
//         rewrites the decision, never the obligation — so the id stays
//         out of the set and recovery can redispatch it).
// Harness pattern follows issue218-round6 P2 (settings-layer judge
// disable reloaded via same-session compaction + held-judgement timeout).
// The staleness that makes refill requeue the record is the
// input-watermark advance of a newly applied owner input (obligationFresh
// compares the bound inputWatermark of every committed binding).
// Fail-before evidence is captured against da74d9d with the fix stashed.
import test from "node:test";
import assert from "node:assert/strict";
import { started, tick, ownerInput } from "./fixture.mjs";

const GOAL = "Ship the Jetson port";

const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const REPORT_A = { result: "The detector runs on the Jetson at 9.8 fps.", evidence: "bench.py --device jetson on build 4f2a.", method: "Timed the full pipeline end to end on the target board." };

// ---------------------------------------------------------------------------
// Round-7 P2 (#218): the dedupe set records a refill-requeued record's id
// ONLY when its dispatch actually enqueued a job. The exact defect path:
// judging disabled → session_stop → refillPersist requeues a stale report
// obligation (this path has no judge gate) → dispatchRefill →
// dispatchObligation. Pre-fix the id entered the set even though
// enqueueReportJudges returned false, so re-enabling judging and
// compacting the same session skipped the pending record forever
// (zero acceptance-judge increases). Post-fix the record is redispatched
// exactly once.
// ---------------------------------------------------------------------------

test("round-7 P2: a refill requeue dispatched while judging is off leaves the record OUT of the dedupe set — re-enabling + compaction redispatches it exactly once", async () => {
	// judgeTimeoutMs is at the schema floor (1000): the acceptance job's
	// timeout (x4) gives a unique, fireable delay.
	const settings = { judgeTimeoutMs: 1000, judgeTokenBudget: 20000000 };
	const helds = [];
	let acceptanceCalls = 0;
	const f = await started({
		settings,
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
	// Disable judging through the settings layer and reload it with a
	// same-session compaction (the round-6 P2 pattern): the queue and the
	// held job stay live, but judgeOn() is now false.
	settings.judgeTokenBudget = 0;
	await f.emit("session_compact");
	await tick(12);
	// The held judgement times out: its settle re-arms a pending record;
	// the direct redispatch enqueues NOTHING (judge off) and the round-6
	// receipt gate keeps that id out of the set.
	assert.ok(f.fire((t) => t.delay === 1000 * 4) >= 1, "the acceptance judge timeout fired");
	await tick(24);
	const armed = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectId === "t1.1" && o.status === "pending");
	assert.ok(armed, "precondition: the stale settle re-armed a pending record with no live job");
	assert.equal(acceptanceCalls, 1, "the settle's direct redispatch enqueued nothing while judging is off");
	const watermarkAtArm = armed.dependencies?.inputWatermark;
	assert.ok(typeof watermarkAtArm === "number", "precondition: the armed record carries its bound dependencies");
	// A newly applied owner input advances the input watermark — the
	// armed record's committed binding (inputWatermark is bound for every
	// committed kind) is now stale.
	await ownerInput(f, "noted, carry on");
	await tick(12);
	const watermarkNow = f.state().versions.inputWatermark;
	assert.ok(watermarkNow > watermarkAtArm, `precondition: the owner input advanced the input watermark (${watermarkAtArm} -> ${watermarkNow})`);
	// session_stop runs refillPersist WITHOUT a judge gate: refill
	// requeues the stale record under a fresh id and dispatchRefill
	// dispatches it — with judging off, enqueueReportJudges enqueues
	// NOTHING. Pre-fix this recorded the requeued id in the dedupe set
	// anyway.
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "Stopping." } });
	await tick(24);
	const requeued = (f.state().obligations ?? []).filter((o) => o.kind === "acceptance" && o.subjectId === "t1.1" && o.status === "pending");
	assert.equal(requeued.length, 1, "the refill requeued the stale record under a fresh id (exactly one pending acceptance record)");
	assert.notEqual(requeued[0].id, armed.id, "the requeue is a fresh record id, not the armed one");
	assert.ok((f.state().obligations ?? []).some((o) => o.id === armed.id && o.status === "stale"), "the armed record was retired to stale by the refill requeue");
	assert.equal(acceptanceCalls, 1, "the refill dispatch enqueued nothing while judging is off");
	// Re-enable judging and compact the SAME session: recovery must
	// dispatch the pending record exactly once. Pre-fix its id sat in
	// the dedupe set (recorded without a job) and the rebuild skipped
	// it forever — zero increases.
	settings.judgeTokenBudget = 20000000;
	await f.emit("session_compact");
	await tick(24);
	assert.equal(acceptanceCalls, 2, "the pending record is redispatched exactly once after recovery");
	helds[1]?.resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(12);
});
