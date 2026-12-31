// Round-6 regression tests — Smart TODO v2 #218 (seventh review round on
// 22e7da7):
//   P1-A  the enumeration walk's round-5 prose break SILENTLY DROPPED
//         name-like runs: "deploy to red then uk env?" resolved to {uk}
//         and matched "agree to deploy to uk env" (a false grant over a
//         question that names two environments sequentially). The fix is
//         fail-closed by construction: a run the walk discarded that is
//         itself identifier-like marks the side DISCARDED, and the
//         agreement gate refuses whenever either side discarded one.
//   P1-B  the rebuild's cancel boundary (queue.cancel + epoch++) awaits
//         loadSettings BEFORE the snapshot restore populates the
//         retention set: a cancelled first-round acceptance settling in
//         that window ended its marker, and the restored snapshot carried
//         neither marker nor obligation — reconstruction never ran. The
//         cancel boundary now snapshot-retains every live marker
//         provisionally; the cleanup pass prunes that set to exactly the
//         markers it keeps.
//   P2    preserveStaleJudgement recorded the re-armed record's id in
//         the dedupe set when its direct redispatch returned normally —
//         but a normal return does not establish a job exists
//         (enqueueReportJudges silently returns when judging is off, the
//         budget is exhausted, or the report is incomplete/failed). The
//         id is now recorded only on an explicit enqueue receipt.
//   P2'   (pre-existing apply-path weakness noted by the round-6
//         reviewer, not a patch regression) acceptance/triage fresh()
//         bound epoch+node+report but NOT the goal identity: syncGoal
//         edits the objective under a preserved goalId without
//         cancelling the queue or advancing the epoch, so an
//         old-objective result reached apply() and land() before the
//         settle-time generation guard. fresh() now binds goalKey.
// Harness patterns follow issue218-round4/round5 (held-judgement chains,
// native-goal adoption via goal_updated + confirmDraft). Fail-before
// evidence is captured against 22e7da7 with each fix reverted.
import test from "node:test";
import assert from "node:assert/strict";
import { started, tick, confirmDraft, settingsFor } from "./fixture.mjs";
import { ownerReplyAgreesWithQuestion } from "../src/index.ts";

const GOAL = "Ship the Jetson port";

const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];

const REPORT_A = { result: "The detector runs on the Jetson at 9.8 fps.", evidence: "bench.py --device jetson on build 4f2a.", method: "Timed the full pipeline end to end on the target board." };

// ---------------------------------------------------------------------------
// Round-6 P1-A (#218): fail-closed by construction. The round-5 break-at-
// prose rule stops the group walk at a stoplisted run ("then", "to") but
// the runs BEFORE the break kept the non-adjacent classification, which
// drops multi-letter Latin names ("red"). A dropped run that is itself
// identifier-like is a target name the scan could not place: the side
// proves nothing about WHICH target it names, so the agreement gate
// refuses. Stoplisted prose, enumeration separator words and scope
// synonyms never set the flag — the round-5 directional break, the
// server/host noun pins and the 测试环境/预发 scope fall-through are
// untouched.
// ---------------------------------------------------------------------------

test("round-6 P1-A: a discarded name-like run refuses the match — a sequential-target question does not grant over a tail-only reply", () => {
	// The round-6 false grant (fail-before: pre-fix this returned true —
	// the walk broke at stoplisted "then", "red" was silently dropped,
	// both sides resolved to {uk}, and the shared verb granted).
	assert.equal(ownerReplyAgreesWithQuestion("deploy to red then uk env?", "agree to deploy to uk env"), false);
	// Directional phrasing: the reply's discarded "red" (beyond the
	// stoplisted "to") makes the REPLY side discarded — it never matches
	// the two-env question, with or without the cue on the reply side.
	assert.equal(ownerReplyAgreesWithQuestion("deploy to env red, blue?", "agree to deploy from red to blue env"), false);
	assert.equal(ownerReplyAgreesWithQuestion("deploy to env red, blue", "agree to deploy from red to blue"), false);
	// Fail-closed is not selective: repeating the discarded-name question
	// back does not grant either (both sides discarded — the owner re-ask
	// is the acceptable cost).
	assert.equal(ownerReplyAgreesWithQuestion("deploy to red then uk env?", "agree to deploy to red then uk env"), false);
	// Scope synonyms in the discarded remainder never set the flag: the
	// scope mechanism decides, and a same-class reply still agrees.
	assert.equal(ownerReplyAgreesWithQuestion("deploy to staging via prod env?", "agree to deploy to staging via prod env"), true);
	// The round-5 directional break and the round-4 enumeration pins are
	// untouched by the new rule (regression guards).
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 red、blue 环境吗？", "同意部署到环境 blue"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 red、blue 环境吗？", "同意部署到 red、blue 环境"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到测试环境吗？", "同意部署到测试环境"), true);
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A", "agree to deploy to server A"), true);
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A", "agree to deploy to server B"), false);
});

// ---------------------------------------------------------------------------
// Round-6 P1-B (#218): the cancelled acceptance's late settle must not
// outrun the rebuild. The harness arms a controllable loadSettings hook so
// the held judge settles WHILE the rebuild is parked inside the await —
// after queue.cancel()+epoch++ but before the snapshot restore and the
// retention-set population. Pre-fix the late settle ended the marker (the
// set was still empty) and the restored snapshot carried neither marker
// nor obligation, so reconstruction never ran.
// ---------------------------------------------------------------------------

test("round-6 P1-B: a cancelled first-round acceptance settling during the rebuild's loadSettings await keeps its marker — reconstruction runs exactly once", async () => {
	const helds = [];
	let acceptanceCalls = 0;
	let armed = false;
	let release = undefined;
	const f = await started({
		judge: (kind) => {
			if (kind !== "acceptance") return undefined;
			acceptanceCalls++;
			const h = Promise.withResolvers();
			helds.push(h);
			return h.promise;
		},
		// The gate holds EVERY settings load once armed: the rebuild parks
		// between the cancel boundary and the snapshot restore.
		loadSettings: async (cwd, isBuiltin) => {
			if (armed && release === undefined) await new Promise((r) => { release = r; });
			return settingsFor({ builtin: isBuiltin, user: {} });
		},
	}, GOAL, TREE);
	await tick();
	await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
	await tick(12);
	assert.equal(acceptanceCalls, 1, "precondition: the first-round acceptance is in flight");
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "precondition: the in-flight dispatch carries its marker");
	// Arm the gate and start the same-session queue-cancelling rebuild: it
	// cancels the queue, advances the epoch, then parks in the await.
	armed = true;
	const rebuilding = f.emit("session_switch");
	await tick(4);
	// The cancelled dispatch settles DURING the await. Pre-fix its late
	// settle ended the marker (the retention set is populated only after
	// the restore), and the restored snapshot carried neither marker nor
	// obligation.
	helds[0].resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(12);
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the late settle inside the await window does not end the provisionally retained marker");
	// Release the gate: the rebuild restores the snapshot and its cleanup
	// pass reconstructs the interrupted acceptance exactly once.
	release?.();
	await rebuilding;
	await tick(24);
	assert.ok((f.state().acceptanceRuns ?? []).some((r) => r.nodeId === "t1.1"), "the retained marker survives the rebuild");
	assert.equal(acceptanceCalls, 2, "the rebuild reconstructed the interrupted acceptance exactly once");
	helds[1]?.resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(12);
});

// ---------------------------------------------------------------------------
// Round-6 P2 (#218): the dedupe set records a retry's id ONLY when the
// direct redispatch actually enqueued a job. A normal return from
// redispatch() does not establish a job exists: enqueueReportJudges
// silently returns when judging is disabled (budget 0), the budget is
// exhausted, or the report is incomplete/failed. Pre-fix the id entered
// the set anyway and a queue-preserving rebuild skipped the pending
// record forever ("recovery skips it").
// ---------------------------------------------------------------------------

test("round-6 P2: a stale settle whose direct redispatch enqueued nothing leaves the record OUT of the dedupe set — compaction redispatches it exactly once", async () => {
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
	// same-session compaction: the queue and the held job stay live, but
	// judgeOn() is now false.
	settings.judgeTokenBudget = 0;
	await f.emit("session_compact");
	await tick(12);
	// The held judgement times out: its settle re-arms the record and
	// direct-redispatches — with the judge off, enqueueReportJudges
	// silently enqueues NOTHING.
	assert.ok(f.fire((t) => t.delay === 1000 * 4) >= 1, "the acceptance judge timeout fired");
	await tick(24);
	const rec = (f.state().obligations ?? []).find((o) => o.kind === "acceptance" && o.subjectId === "t1.1");
	assert.ok(rec && rec.status === "pending", "precondition: the stale settle re-armed a pending record with no live job");
	// Re-enable judging and compact again: the record has no live
	// dispatch, so recovery must dispatch it exactly once. Pre-fix its id
	// sat in the dedupe set and the rebuild skipped it forever.
	settings.judgeTokenBudget = 20000000;
	await f.emit("session_compact");
	await tick(24);
	assert.equal(acceptanceCalls, 2, "the pending record with no live dispatch is redispatched exactly once");
	helds[1]?.resolve({ achieved: false, method_ok: true, reasoning: "open", quotes: [], gaps: [] });
	await tick(12);
});

// ---------------------------------------------------------------------------
// Round-6 P2' (#218, the reviewer's pre-existing apply-path finding):
// syncGoal changes the goalKey under a preserved goalId WITHOUT
// cancelling the queue or advancing the epoch, and acceptance fresh()
// bound neither — an old-objective result reached apply() and land()
// before the settle-time generation guard. fresh() now binds the goal
// identity: a mid-run objective change stales the judgement, nothing
// lands, and the settle voids it through generationLost (the existing
// journal audit). The ledger job already binds goalKey in its fresh().
// ---------------------------------------------------------------------------

test("round-6 P2': an objective edit under the same goal id stales the in-flight acceptance — the old-objective result lands nothing and the settle voids it", async () => {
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
	// Adopt a native goal and confirm the draft so a later goal_updated
	// with the SAME id goes through syncGoal (an objective edit that
	// changes the goalKey under a preserved goalId).
	await f.emit("goal_updated", { goal: { id: "nat-f4", objective: "Native objective F4", status: "active" } });
	await confirmDraft(f, "Native objective F4", TREE);
	assert.equal(f.state().goal.source, "native", "precondition: the committed goal is native");
	await f.tool({ op: "report", id: "t1.1", ...REPORT_A });
	await tick(12);
	assert.equal(acceptanceCalls, 1, "precondition: the first-round acceptance is in flight");
	const verdictsBefore = (f.state().verdicts ?? []).length;
	// The objective changes mid-run: the queue is NOT cancelled and the
	// epoch does NOT advance (same goal id), so pre-fix the in-flight
	// judgement's fresh() still passed and its result landed.
	await f.emit("goal_updated", { goal: { id: "nat-f4", objective: "Native objective F4 revised", status: "active" } });
	await tick(12);
	helds[0].resolve({ achieved: true, method_ok: true, reasoning: "done", quotes: [], gaps: [] });
	await tick(24);
	assert.equal((f.state().verdicts ?? []).length, verdictsBefore, "the old-objective acceptance lands nothing");
	assert.ok(f.entries.some((e) => e.customType === "smart-todo-voided-judgement" && e.data.kind === "acceptance" && e.data.subjectKey === "acceptance:t1.1"), "the stale settle voids the judgement through generationLost (existing journal audit)");
});