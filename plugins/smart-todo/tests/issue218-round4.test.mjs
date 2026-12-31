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