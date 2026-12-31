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