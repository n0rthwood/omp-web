// Round-5 regression tests — Smart TODO v2 #218 (fifth review round on
// 65b8dc5: F-1 the enumeration group walk crossed stoplisted prose so a
// directional "from red to blue" reply extracted {red, blue} and matched
// a two-env question; F-2 the rearm released the dedupe id BEFORE the
// direct redispatch enqueued the retry, so a compaction enqueued a SECOND
// authoritative judgement for the same retry; F-3 the settle's blanket
// generationLost skip orphaned markers on a same-goal-id objective change,
// fencing the subtree's auto-close until a queue-cancelling rebuild).
// Harness patterns follow issue218-round4.test.mjs (held-judgement chains)
// and issue218-review.test.mjs (native-goal adoption via goal_updated +
// confirmDraft). Fail-before evidence is captured against 65b8dc5 with
// each fix reverted.
import assert from "node:assert/strict";
import test from "node:test";
import { started, tick, confirmDraft } from "./fixture.mjs";
import { ownerReplyAgreesWithQuestion } from "../src/index.ts";

const GOAL = "Ship the Jetson port";

const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const REPORT_A = { result: "The detector runs on the Jetson at 9.8 fps.", evidence: "bench.py --device jetson on build 4f2a.", method: "Timed the full pipeline end to end on the target board." };

// ---------------------------------------------------------------------------
// Round-5 F-1 (#218): the enumeration name-slot group walk (round-4 P1)
// continued ACROSS a stoplisted prose run. "agree to deploy from red to
// blue env" is a directional phrase (source red, target blue), but the
// walk crossed the stoplisted "to" and pulled "red" into the group, so
// the reply extracted {red, blue} — equal to the two-env question
// "deploy to env red, blue?" — and materializeAuthorization granted both
// environments though the owner approved only from-red-to-BLUE. The walk
// now STOPS at a run that is neither an enumeration separator nor an
// identifier; runs before the break keep the non-adjacent classification.
// ---------------------------------------------------------------------------

test("round-5 F-1: stoplisted prose between runs terminates the enumeration group — a directional 'from red to blue' reply does not match a two-env question", () => {
	// The round-5 false grant (fail-before: pre-fix this returned true).
	assert.equal(ownerReplyAgreesWithQuestion("deploy to env red, blue?", "agree to deploy from red to blue env"), false);
	// Asymmetric pin per reviewer: the directional reply never matches the
	// enumerated question, with or without the cue on the reply side.
	assert.equal(ownerReplyAgreesWithQuestion("deploy to env red, blue", "agree to deploy from red to blue"), false);
	// The group rule is NOT a blanket refusal: pure-punctuation and
	// separator-word enumerations still resolve the full set (round-4 pins).
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 red、blue 环境吗？", "同意部署到环境 blue"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 red、blue 环境吗？", "同意部署到 red、blue 环境"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 109 和 24 机器吗？", "同意部署到 24 机器"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 109 和 24 机器吗？", "同意部署到 109 和 24 机器"), true);
	// A directional CJK phrase ("从北京到上海") is one run and resolves to
	// its own remainder, unaffected by the break rule.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到北京、上海环境吗？", "同意部署到环境 上海"), false);
});

// ---------------------------------------------------------------------------
// Round-5 F-2 (#218) guard: preserveStaleJudgement now records the
// re-armed record's id in the dedupe set when its direct redispatch
// succeeds, so a compaction skips it (the amended round-4 F5 test pins the
// in-flight case). This guard pins the OTHER side: a pending record whose
// id the dedupe set has NEVER seen (the state a re-arm leaves when its
// direct redispatch produced no live job) IS still redispatched by a
// queue-preserving rebuild — the F-2 recording does not over-suppress and
// strand the record ("skipped forever", the round-4 F5 defect).
// ---------------------------------------------------------------------------

test("round-5 F-2 guard: a pending record with no live dispatch IS redispatched by a compaction rebuild — the dedupe recording does not strand it", async () => {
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
	// Settle the first-round judgement (a first-round acceptance persists
	// no record) so the queue is idle and no record/marker remains.
	helds[0].resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(24);
	// A pending acceptance record with a FRESH id the process's dedupe set
	// has never seen — exactly the state a re-arm leaves when its direct
	// redispatch threw (no job live, id released). A queue-preserving
	// rebuild (compaction) re-runs dispatchPendingObligations and MUST
	// dispatch it; compaction re-reads the journal, so the appended state
	// is what the rebuild restores.
	const base = f.state();
	f.pi.appendEntry("smart-todo-state", {
		...base, revision: base.revision + 1,
		obligations: [{ id: "surgery-acc-1", kind: "acceptance", subjectId: "t1.1", judgementId: "j-surgery-1", dependencies: {}, status: "pending", attempts: 0, subjectKey: "acceptance:t1.1" }],
	});
	await f.emit("session_compact");
	await tick(12);
	assert.equal(acceptanceCalls, 2, "the compaction redispatched the pending record that had no live dispatch");
	helds[1]?.resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(12);
});

// ---------------------------------------------------------------------------
// Round-5 F-3 (#218): the acceptance settle skipped endAcceptanceRun for
// EVERY generationLost dispatch (round-4 P2). But a goal_updated objective
// change under the SAME goal id goes through syncGoal, which clones the
// state PRESERVING the acceptance markers while changing the goalKey — and
// no reconstruction owns those markers. An in-flight acceptance plus that
// objective change left the marker orphaned: the late settle skipped its
// end (generationLost true) and no cleanup pass would clear it, fencing
// the subtree's auto-close (state.ts #219-2 guard) until a queue-cancelling
// rebuild. The settle now skips the marker end ONLY for runIds the cleanup
// pass RETAINED for reconstruction, and the goal_updated path ends the
// obsolete markers of the changed objective in the same save (mirroring
// isolation). Minimal choice: end the obsolete markers and let existing
// obligation recovery take over — syncGoal preserves nodes/reports, so no
// reconstruction obligations are created here.
// ---------------------------------------------------------------------------

test("round-5 F-3: an objective change under the same goal id ends the in-flight acceptance's obsolete marker — no orphaned auto-close fence", async () => {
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
	// Adopt a native goal and confirm the draft: the committed state
	// carries goalId = the native goal id and source = native, so a later
	// goal_updated with the SAME id goes through syncGoal (an objective
	// edit that changes the goalKey under a preserved goalId).
	await f.emit("goal_updated", { goal: { id: "nat-f3", objective: "Native objective F3", status: "active" } });
	await confirmDraft(f, "Native objective F3", TREE);
	assert.equal(f.state().goal.source, "native", "precondition: the committed goal is native");
	// A first-round acceptance is in flight (held): it carries its marker.
	await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
	await tick(12);
	assert.equal(acceptanceCalls, 1, "precondition: the first-round acceptance is running");
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "precondition: the in-flight dispatch carries its marker");
	// The native goal's objective is EDITED under the SAME goal id: syncGoal
	// clones the state PRESERVING the markers but changes the goalKey. The
	// markers of the changed objective are obsolete — the goal_updated path
	// ends them in the same save. Pre-fix they survived with no
	// reconstruction owning them.
	await f.emit("goal_updated", { goal: { id: "nat-f3", objective: "Native objective F3 revised", status: "active" } });
	await tick(12);
	assert.ok(!(f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the objective change ends the obsolete marker");
	// The held dispatch's late settle leaves no marker either (it was
	// already ended; the double end is silent) — the subtree is not fenced.
	helds[0].resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(24);
	assert.ok(!(f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the late settle leaves no live marker fencing the node");
});
