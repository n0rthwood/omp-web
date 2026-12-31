// Wave B2 regression tests — Smart TODO v2 #218 (B2a: #218-1 fail-closed
// authorization target matching; B2b: #218-3 thread consumption watermark).
//
// Fail-before evidence is captured against the base commit before the
// matching fix lands. Harness patterns follow review5-authority-ui.test.mjs
// / issue218-wave2.test.mjs (fixture.mjs + restart-over-same-journal).
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, started, tick } from "./fixture.mjs";
import { ownerReplyAgreesWithQuestion } from "../src/index.ts";

const GOAL = "Ship the Jetson port";

async function until(check, label, rounds = 40) {
	for (let i = 0; i < rounds; i++) {
		if (check()) return;
		await tick(4);
	}
	throw new Error(`timed out waiting for ${label}`);
}

// ---------------------------------------------------------------------------
// B2a (#218-1): authorization must match the actual operation OBJECT.
// Fail closed: when target equivalence cannot be PROVEN, the reply does
// not authorize — a shared verb is never enough.
// ---------------------------------------------------------------------------

test("B2a (#218-1): target matching is fail-closed — conflicting or unproven targets never authorize", () => {
	// The review's headline case: both sides name a server, they differ.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到服务器 A 吗？", "同意部署到服务器 B"), false);
	// The merged scope group wrongly equated 测试环境 with 开发环境.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到测试环境吗？", "同意部署到开发环境"), false);
	// A bare affirmation carries no target and still stands.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到服务器 A 吗？", "同意"), true);
	// Same target on both sides agrees.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到测试环境吗？", "同意部署到测试环境"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 server-a 吗？", "同意部署到 server-a"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 server-a 吗？", "同意部署到 server-b"), false);
	// Question names A, reply names A+B: not proven equal.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到服务器 A 吗？", "同意部署到服务器 A 和 B"), false);
	// Cross-script synonyms inside one equivalence class still agree.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到 staging 环境吗？", "同意部署到预发环境"), true);
	// Fail closed on an unproven target: a verb-only reply to a targeted
	// question proves nothing about WHICH target is authorized.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到服务器 A 吗？", "同意部署"), false);
	// Numeric host names are targets too.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到机器 109 吗？", "同意部署到机器 109"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到机器 109 吗？", "同意部署到机器 24"), false);
	// The Review6 B2 / Review7 1 contract still holds unchanged.
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意写 issue"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意上线部署"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意"), true);
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to production?", "agree to deploy to staging"), false);
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to production?", "approve deploying to production"), true);
});

// #218 review finding 10: the target set must not depend on the PROSE
// around the cue — the same authorization embedded in a longer sentence
// names the same target (pre-fix the before-window scan added every
// surrounding Latin token: "deploy to server A" and "agree to deploy to
// server A" got different target sets).
test("review finding 10: the target set is the identifier adjacent to the cue, independent of the surrounding prose", () => {
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A", "agree to deploy to server A"), true);
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to server A", "agree to deploy to server A"), true);
	assert.equal(ownerReplyAgreesWithQuestion("deploy to server A", "agree to deploy to server B"), false);
	// The CJK name-before-cue phrasing still extracts the name.
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到北京服务器吗？", "同意部署到北京服务器"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到北京服务器吗？", "同意部署到上海服务器"), false);
});

// The judge classifies only; the grant comes from the recorded owner
// input via materializeAuthorization, which is where the matching lives.
const authJudge = (kind) => kind === "thread"
	? { verdict: "authorization", text: "owner reply recorded", reasoning: "judge classifies only", authorizationId: "judge-invented" }
	: undefined;

test("B2a (#218-1): end to end, a cross-server reply materializes no grant; the same-server reply does", async () => {
	// Negative: the question asks about server A, the owner answers about
	// server B. The shared verb "部署" must never grant A's authority.
	const f = await started({ judge: authJudge }, GOAL, [{ title: "Camera" }]);
	await tick();
	const out = await f.tool({ op: "owner", question: "批准部署到服务器 A 吗？", why: "release gate", options: [] });
	assert.equal(out.isError, undefined, out.content[0].text);
	await f.slash("answer d1 同意部署到服务器 B --input-event-id=evt-b2a-neg --expected-thread-seq=0 --owner-message-id=m-b2a-neg");
	await until(() => f.state().decisions.find((d) => d.id === "d1").thread.some((m) => m.role === "judge"), "thread judge to classify");
	assert.equal(f.state().authorizations.length, 0, "a cross-server reply creates no authorization grant");
	const d = f.state().decisions.find((x) => x.id === "d1");
	assert.ok(["waiting_owner", "waiting_agent"].includes(d.status), `decision must stay unresolved, got ${d.status}`);

	// Positive control: the same question answered about server A grants.
	const g = await started({ judge: authJudge }, GOAL, [{ title: "Camera" }]);
	await tick();
	await g.tool({ op: "owner", question: "批准部署到服务器 A 吗？", why: "release gate", options: [] });
	await g.slash("answer d1 同意部署到服务器 A --input-event-id=evt-b2a-pos --expected-thread-seq=0 --owner-message-id=m-b2a-pos");
	await until(() => g.state().authorizations.length === 1, "same-server affirmative to materialize a grant");
	assert.equal(g.state().authorizations[0].status, "active");
});

// ---------------------------------------------------------------------------
// B2b (#218-3): consumption watermark for thread judgements. A rebuild
// re-judges ONLY owner replies the judge has not consumed; the judge's
// classification is durable in the thread (appendJudge lands after the
// reply it classified), so seq order alone proves consumption.
// ---------------------------------------------------------------------------

const needsOwnerJudge = (kind) => kind === "thread"
	? { verdict: "needs_owner", text: "Which server should I deploy to?", reasoning: "the reply does not pick a server" }
	: undefined;

/** Append an owner thread message straight to the latest state entry —
 *  simulating the crash window where the reply was committed but the
 *  process died before the judge appended its classification. The seq
 *  continues the thread's own seq space (max of thread seqs and the
 *  decision seq), the same space applyThreadJudgeOutput guards. */
function appendOwnerReplyWithoutJudge(f, text) {
	const st = structuredClone(f.state());
	const decision = st.decisions.find((d) => d.id === "d1");
	assert.ok(decision, "decision d1 exists");
	const nextSeq = Math.max(decision.seq, ...decision.thread.map((m) => m.seq)) + 1;
	decision.thread.push({ seq: nextSeq, role: "owner", text, createdAt: "" });
	decision.seq = nextSeq;
	st.seq = Math.max(st.seq, nextSeq);
	const idx = f.entries.findLastIndex((e) => e.customType === "smart-todo-state");
	assert.ok(idx > -1, "a state entry exists to replace");
	f.entries[idx] = { type: "custom", customType: "smart-todo-state", data: st };
}

test("B2b (#218-3): a rebuild re-judges only unconsumed owner replies", async () => {
	// Phase 1: the owner replies and the judge classifies (needs_owner);
	// the thread obligation settles done with the classification durable
	// in the thread.
	const f = await started({ judge: needsOwnerJudge }, GOAL, [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "批准部署到服务器 A 吗？", why: "release gate", options: [] });
	await f.slash("answer d1 同意部署到服务器 A --input-event-id=evt-b2b-1 --expected-thread-seq=0 --owner-message-id=m-b2b-1");
	await tick(12);
	const d = f.state().decisions.find((x) => x.id === "d1");
	assert.equal(d.status, "waiting_owner", "the needs_owner verdict keeps the decision on the owner");
	assert.equal(d.thread.at(-1).role, "judge", "the judge classification is the durable latest message");
	assert.equal(f.calls.filter((c) => c.kind === "thread").length, 1, "exactly one thread judgement ran");
	const ob = f.state().obligations.find((o) => o.kind === "thread" && o.subjectId === "d1");
	assert.ok(ob && ob.status === "done", `the thread obligation settled done (got ${ob?.status})`);

	// Phase 2: restart — a fresh process over the same journal. The
	// latest owner reply predates the latest judge message: consumed,
	// never re-judged (no duplicate judge spend, no duplicate follow-up).
	const b = fixture({ sessionId: f.session, judge: needsOwnerJudge });
	b.entries.push(...f.entries);
	await b.emit("session_start");
	await tick(24);
	assert.equal(b.calls.filter((c) => c.kind === "thread").length, 0, "a consumed owner reply is not re-judged on rebuild");
	// The complementary half of Seventh-5 (obligation shape): the
	// consumed shape re-dispatches no thread judgement either.
	assert.equal(b.state().obligations.filter((o) => o.kind === "thread" && o.subjectId === "d1" && (o.status === "pending" || o.status === "running")).length, 0, "a consumed owner reply is not re-dispatched on rebuild");

	// Phase 3: a NEW owner reply after the last judge message is
	// unconsumed (crash window simulated: committed, never classified).
	// The rebuild re-judges it exactly once.
	appendOwnerReplyWithoutJudge(b, "换成服务器 B 部署吧");
	const c = fixture({ sessionId: f.session, judge: needsOwnerJudge });
	c.entries.push(...b.entries);
	await c.emit("session_start");
	await tick(24);
	assert.equal(c.calls.filter((x) => x.kind === "thread").length, 1, "an unconsumed owner reply is re-judged exactly once");
	const cd = c.state().decisions.find((x) => x.id === "d1");
	assert.equal(cd.thread.at(-1).role, "judge", "the re-judgement's classification lands in the thread");
});