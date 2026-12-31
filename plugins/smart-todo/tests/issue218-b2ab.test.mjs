// Wave B2 regression tests — Smart TODO v2 #218 (B2a: #218-1 fail-closed
// authorization target matching).
//
// Fail-before evidence is captured against the base commit before the
// fix lands. Harness patterns follow review5-authority-ui.test.mjs
// (fixture.mjs + slash answer + thread-judge classification).
import assert from "node:assert/strict";
import test from "node:test";
import { started, tick } from "./fixture.mjs";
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