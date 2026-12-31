import assert from "node:assert/strict";
import test from "node:test";

const T = await import("../src/threads.ts");
const P = await import("../src/protocol.ts");

// Owner thread, intentKey dedupe, authorization and obligation
// preservation (design v3, 6.1-6.5, 7.2, 9, A.5, acceptance 3/5/6/7).

const NOW = "2026-12-30T12:00:00Z";
let ids = 0;
const mid = () => `m-${++ids}`;

const decision = (overrides = {}) => T.createOwnerDecision({
	id: "d1",
	kind: "approval",
	question: "是否批准该变更上线？",
	why: "生产变更只能由 owner 批准",
	options: ["批准", "拒绝"],
	whoMustAct: "owner",
	resolutionType: "explicit_authorization",
	...overrides,
});

function ownerAppend(d, text, extra = {}) {
	const result = T.appendOwnerMessage(d, { messageId: extra.messageId ?? mid(), seq: extra.seq ?? d.seq + 1, text, now: NOW, ...extra });
	assert.equal(result.reason, extra.expectReason ?? "appended", `append "${text.slice(0, 24)}" -> ${result.reason}`);
	return result;
}

// ---------------------------------------------------------------------------
// Owner append: verbatim text, stable identity, no direct resolution
// ---------------------------------------------------------------------------

test("owner text is stored verbatim, never truncated, with stable messageId/seq/version", () => {
	const long = `第一行 截图要求
	S second line with 退化 superscript & special chars "quotes" 'single' 中文引号「保留」
	${"x".repeat(4000)}`;
	const d = decision();
	const { decision: d2 } = ownerAppend(d, long, { messageId: "m-owner-1", inputEventId: "ev-1", source: "panel" });
	assert.equal(d2.thread.length, 1);
	const entry = d2.thread[0];
	assert.equal(entry.text, long, "verbatim, no truncation");
	assert.equal(entry.messageId, "m-owner-1");
	assert.equal(entry.seq, 1);
	assert.equal(entry.version, 1);
	assert.equal(entry.role, "owner");
	assert.equal(entry.inputEventId, "ev-1");
	assert.equal(entry.via, "panel");
	assert.equal(d2.status, "waiting_owner", "append alone never resolves");
	assert.equal(d2.resolution, undefined);
	assert.equal(d.seq, 0, "pure: input untouched");
});

test("duplicate delivery of the same owner message is idempotent, never a second entry", () => {
	const d = decision();
	const first = ownerAppend(d, "同意", { messageId: "m-1", inputEventId: "ev-1" });
	const again = T.appendOwnerMessage(first.decision, { messageId: "m-1", seq: 9, text: "同意", now: NOW });
	assert.equal(again.reason, "duplicate_input");
	assert.equal(again.message, null);
	assert.equal(again.decision.thread.length, 1);
	const sameInput = T.appendOwnerMessage(first.decision, { messageId: "m-other", seq: 9, text: "同意", now: NOW, inputEventId: "ev-1" });
	assert.equal(sameInput.reason, "duplicate_input");
	assert.equal(sameInput.decision.thread.length, 1);
});

test("seq must strictly increase; lower/equal seq is rejected", () => {
	const d = decision();
	assert.throws(() => T.appendOwnerMessage(d, { messageId: "m-x", seq: 0, text: "太早", now: NOW }), TypeError);
	const { decision: d2 } = ownerAppend(d, "第一条", { seq: 1 });
	assert.throws(() => T.appendOwnerMessage(d2, { messageId: "m-y", seq: 1, text: "重复 seq", now: NOW }), TypeError);
});

// ---------------------------------------------------------------------------
// Status transitions and thread judge trigger (6.4, 7.1/A.5 lifecycle)
// ---------------------------------------------------------------------------

test("status transitions: waiting_owner <-> waiting_agent -> resolved, never reopening", () => {
	assert.ok(T.threadStatusCanTransition("waiting_owner", "waiting_agent"));
	assert.ok(T.threadStatusCanTransition("waiting_owner", "resolved"));
	assert.ok(T.threadStatusCanTransition("waiting_agent", "waiting_owner"));
	assert.ok(T.threadStatusCanTransition("waiting_agent", "resolved"));
	assert.ok(!T.threadStatusCanTransition("waiting_owner", "waiting_owner"));
	assert.ok(!T.threadStatusCanTransition("resolved", "waiting_owner"));
	assert.ok(!T.threadStatusCanTransition("resolved", "waiting_agent"));
	assert.throws(() => P.bumpVersion(P.emptyVersions(), "inputSeq"), TypeError); // protocol still intact
});

test("shouldTriggerThreadJudge: applied owner message on open decision; queued/withdrawn/resolved never trigger", () => {
	const d = decision();
	assert.equal(T.shouldTriggerThreadJudge(d, { kind: "owner_message", state: "applied", inputEventId: "ev-1" }), true);
	assert.equal(T.shouldTriggerThreadJudge(d, { kind: "owner_message", inputEventId: "ev-2" }), true, "undefined state counts as applied");
	assert.equal(T.shouldTriggerThreadJudge(d, { kind: "owner_message", state: "queued", inputEventId: "ev-3" }), false, "queued input is not effective");
	assert.equal(T.shouldTriggerThreadJudge(d, { kind: "owner_message", state: "withdrawn", inputEventId: "ev-4" }), false);
	assert.equal(T.shouldTriggerThreadJudge(d, { kind: "judge_output" }), false);
	assert.equal(T.shouldTriggerThreadJudge(d, { kind: "agent_report" }), false);
	const first = ownerAppend(d, "先回答这个", { messageId: "m-ev1", inputEventId: "ev-1" }).decision;
	assert.equal(T.shouldTriggerThreadJudge(first, { kind: "owner_message", state: "applied", inputEventId: "ev-1" }), true, "the just-applied message triggers");
	const seen = ownerAppend(first, "再补充一点", { messageId: "m-ev2", inputEventId: "ev-2", seq: 2 }).decision;
	assert.equal(T.shouldTriggerThreadJudge(seen, { kind: "owner_message", state: "applied", inputEventId: "ev-1" }), false, "a binding on an older entry is a replayed input");
	assert.equal(T.shouldTriggerThreadJudge(seen, { kind: "owner_message", state: "applied", inputEventId: "ev-2" }), true, "the newest entry is fresh");
	assert.equal(T.shouldTriggerThreadJudge(seen, { kind: "owner_message", state: "applied", inputEventId: "ev-9" }), true, "unseen binding = new input");
	const waitingAgent = T.applyThreadJudgeOutput(seen, { type: "needs_agent", text: "agent work", reasoning: "needs check" }, seen.seq + 1, NOW);
	assert.equal(waitingAgent.status, "waiting_agent");
	assert.equal(T.shouldTriggerThreadJudge(waitingAgent, { kind: "owner_message", state: "applied", inputEventId: "ev-9" }), true, "owner info on waiting_agent triggers");
	const ownerMsg = [...waitingAgent.thread].reverse().find((m) => m.role === "owner");
	const auth = T.createOwnerAuthorization({ role: "owner", messageId: ownerMsg.messageId, inputEventId: ownerMsg.inputEventId, seq: ownerMsg.seq, text: ownerMsg.text }, ["release_approval"], { id: "a-1" });
	const resolved = T.resolveDecision(waitingAgent, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "owner approved" },
		authorizationId: "a-1",
		action: "release_approval",
		sourceOwnerMessageId: ownerMsg.messageId,
		seq: waitingAgent.seq + 1,
		now: NOW,
		authorizations: [auth],
	});
	assert.equal(resolved.status, "resolved");
	assert.equal(T.shouldTriggerThreadJudge(resolved, { kind: "owner_message", state: "applied", inputEventId: "ev-99" }), false, "resolved never retriggers");
});

// ---------------------------------------------------------------------------
// Machine thread messages: judge/agent/system never act as the owner
// ---------------------------------------------------------------------------

test("judge/agent/system messages append facts, never change status, never count as owner", () => {
	const d = decision();
	const j = T.appendJudgeThreadMessage(d, { messageId: "j-1", seq: 1, text: "judge observed status", evidence: "report r1", now: NOW });
	assert.equal(j.status, "waiting_owner");
	assert.equal(j.thread[0].role, "judge");
	const a = T.appendAgentThreadMessage(j, { messageId: "a-1", seq: 2, text: "agent delivered screenshot", evidence: "img://shot.png", now: NOW });
	assert.equal(a.status, "waiting_owner");
	const s = T.appendSystemThreadMessage(a, { messageId: "s-1", seq: 3, text: "authorization a-1 recorded", authorizationId: "a-1", now: NOW });
	assert.equal(s.status, "waiting_owner");
	assert.equal(s.thread[2].role, "agent", "system notes stay protocol-compatible");
	assert.equal(s.thread[2].source, "system");
	assert.throws(() => T.appendJudgeThreadMessage(j, { messageId: "j-1", seq: 4, text: "dup id", now: NOW }), TypeError);
	assert.throws(() => T.appendAgentThreadMessage(j, { messageId: "a-2", seq: 1, text: "old seq", now: NOW }), TypeError);
	assert.throws(() => T.appendSystemThreadMessage(j, { messageId: "s-2", seq: 5, text: "", now: NOW }), TypeError, "system notes need text or evidence");
	// A judge/agent/system entry can never be cited as the owner source.
	for (const entry of [j.thread[0], a.thread[0], s.thread[0]]) {
		assert.throws(() => T.resolveDecision(d, {
			resolutionType: "owner_action",
			resolution: { by: "judge", text: "x", reasoning: "cites machine entry" },
			sourceOwnerMessageId: entry.messageId,
			seq: 10,
			now: NOW,
		}), TypeError, `machine entry ${entry.messageId} is not an owner message`);
	}
});

// ---------------------------------------------------------------------------
// Authorization (6.2, A.5 授权事实)
// ---------------------------------------------------------------------------

test("createOwnerAuthorization: owner messages only, applied input only, exact single bounded scope", () => {
	const ownerMsg = { role: "owner", messageId: "m-1", inputEventId: "ev-1", seq: 1, text: "同意按此计划执行" };
	const auth = T.createOwnerAuthorization(ownerMsg, ["release_approval"], { id: "a-1", target: "node:prod" });
	assert.equal(auth.status, "active");
	assert.equal(auth.source, "owner");
	assert.equal(auth.action, "release_approval");
	assert.equal(auth.ownerMessageId, "m-1");
	assert.equal(auth.grantedAtSeq, 1);
	assert.ok(P.authorizationActive([auth], "a-1"));
	assert.ok(P.authorizationActive([auth], "a-1", "release_approval"));
	assert.ok(!P.authorizationActive([auth], "a-1", "screenshot"), "scope is exact");
	assert.ok(!P.authorizationActive([auth], "a-1", "release_approval_extra"), "no prefix match");
	assert.ok(!T.authorizationCovers(auth, "commit_code"));
	assert.ok(!T.authorizationCovers(auth, "open_pr"));
	assert.ok(T.authorizationCovers(auth, "release_approval"));
	assert.throws(() => T.createOwnerAuthorization({ ...ownerMsg, role: "judge" }, ["x"], { id: "a-j" }), TypeError, "judge is never an authorization source");
	assert.throws(() => T.createOwnerAuthorization({ ...ownerMsg, role: "agent" }, ["x"], { id: "a-g" }), TypeError);
	assert.throws(() => T.createOwnerAuthorization({ ...ownerMsg, inputEventId: undefined }, ["x"], { id: "a-q" }), TypeError, "authorization requires applied input");
	assert.throws(() => T.createOwnerAuthorization(ownerMsg, [], { id: "a-e" }), TypeError);
	assert.throws(() => T.createOwnerAuthorization(ownerMsg, ["", "x"], { id: "a-b" }), TypeError);

	const revoked = T.revokeAuthorization(auth, { revokedBy: "m-reject" });
	assert.equal(revoked.status, "revoked");
	assert.equal(revoked.revokedBy, "m-reject");
	assert.ok(!P.authorizationActive([revoked], "a-1"), "revocation unlocks nothing");
	assert.throws(() => T.revokeAuthorization(auth, { revokedBy: "" }), TypeError);
	const expired = T.expireAuthorization(auth);
	assert.equal(expired.status, "expired");
	assert.ok(!P.authorizationActive([expired], "a-1"));
});

// ---------------------------------------------------------------------------
// resolveDecision per resolutionType
// ---------------------------------------------------------------------------

test("explicit_authorization: owner source message + bound active authorization; judge may detect, never grant", () => {
	const d = decision();
	const { decision: d1 } = ownerAppend(d, "同意上线", { messageId: "m-yes", inputEventId: "ev-yes" });
	const auth = T.createOwnerAuthorization({ role: "owner", messageId: "m-yes", inputEventId: "ev-yes", seq: 1, text: "同意上线" }, ["release_approval"], { id: "a-1", target: "node:prod" });

	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "judge", text: "看起来像同意", reasoning: "guess from text" },
		seq: 5, now: NOW,
	}), TypeError, "no authorization id, no resolution");
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "owner approved" },
		authorizationId: "a-1",
		sourceOwnerMessageId: "m-unknown",
		seq: 5, now: NOW, authorizations: [auth],
	}), TypeError, "cited owner message must exist in the thread");
	// Absent action never matches, and a mismatched target never matches.
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "owner approved" },
		authorizationId: "a-1",
		sourceOwnerMessageId: "m-yes",
		seq: 5, now: NOW, authorizations: [auth],
	}), TypeError, "explicit_authorization without an exact action never unlocks");
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "owner approved" },
		authorizationId: "a-1", action: "release_approval", target: "node:other",
		sourceOwnerMessageId: "m-yes",
		seq: 5, now: NOW, authorizations: [auth],
	}), TypeError, "target mismatch never unlocks");
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "owner approved" },
		authorizationId: "a-1",
		sourceOwnerMessageId: "m-yes",
		seq: 5, now: NOW, authorizations: [{ ...auth, status: "revoked", revokedBy: "m-x" }],
	}), TypeError, "revoked authorization never unlocks");
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "owner approved" },
		authorizationId: "a-1",
		sourceOwnerMessageId: "m-yes",
		seq: 5, now: NOW, authorizations: [{ ...auth, source: "judge" }],
	}), TypeError, "judge-sourced record never unlocks");
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "owner approved" },
		authorizationId: "a-other",
		sourceOwnerMessageId: "m-yes",
		seq: 5, now: NOW, authorizations: [auth],
	}), TypeError, "unknown authorization id");

	const resolved = T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准上线", reasoning: "owner message m-yes explicitly approves release" },
		authorizationId: "a-1",
		action: "release_approval",
		sourceOwnerMessageId: "m-yes",
		seq: 5, now: NOW, authorizations: [auth],
	});
	assert.equal(resolved.status, "resolved");
	assert.deepEqual(resolved.resolution, { by: "owner", text: "批准上线", reasoning: "owner message m-yes explicitly approves release", seq: 5 });
	assert.equal(resolved.thread.at(-1).source, "system", "resolution recorded in thread");
	// Judge may resolve only by detecting the owner authorization.
	const d2 = decision({ id: "d2" });
	const { decision: d2b } = ownerAppend(d2, "同意上线", { messageId: "m-yes2", inputEventId: "ev-yes2" });
	const auth2 = T.createOwnerAuthorization({ role: "owner", messageId: "m-yes2", inputEventId: "ev-yes2", seq: 1, text: "同意上线" }, ["release_approval"], { id: "a-2" });
	const judgeResolved = T.resolveDecision(d2b, {
		resolutionType: "explicit_authorization",
		resolution: { by: "judge", text: "owner authorized in m-yes2", reasoning: "authorization a-2 detected, granted from owner message m-yes2" },
		authorizationId: "a-2",
		action: "release_approval",
		sourceOwnerMessageId: "m-yes2",
		seq: 5, now: NOW, authorizations: [auth2],
	});
	assert.equal(judgeResolved.status, "resolved");
});

test("objective_evidence needs non-empty agent evidence; owner approval alone never resolves it", () => {
	const d = decision({ id: "d-obj", kind: "deliverable", resolutionType: "objective_evidence", question: "Google-3 交付是否可用？" });
	const { decision: d1 } = ownerAppend(d, "同意", { messageId: "m-ok" });
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "objective_evidence",
		resolution: { by: "owner", text: "同意", reasoning: "owner said ok" },
		sourceOwnerMessageId: "m-ok",
		seq: 5, now: NOW,
	}), TypeError, "owner approval does not replace objective evidence");
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "objective_evidence",
		resolution: { by: "judge", text: "ok", reasoning: "no evidence" },
		seq: 5, now: NOW,
	}), TypeError);
	const resolved = T.resolveDecision(d1, {
		resolutionType: "objective_evidence",
		resolution: { by: "judge", text: "page renders", reasoning: "agent verified with screenshot + DOM dump" },
		evidence: "report:r3 screenshot img://g3.png",
		seq: 5, now: NOW,
	});
	assert.equal(resolved.status, "resolved");
});

test("owner_action needs the owner confirmation message; subjective_judgement needs the owner statement", () => {
	const dAction = decision({ id: "d-act", resolutionType: "owner_action", question: "owner 是否已登录并继续补测？" });
	const withOwner = ownerAppend(dAction, "我已登录，继续补测", { messageId: "m-login" }).decision;
	assert.throws(() => T.resolveDecision(withOwner, {
		resolutionType: "owner_action",
		resolution: { by: "judge", text: "owner seems logged in", reasoning: "judge inferred" },
		seq: 5, now: NOW,
	}), TypeError, "judge cannot confirm an owner action on its own");
	const resolvedAction = T.resolveDecision(withOwner, {
		resolutionType: "owner_action",
		resolution: { by: "judge", text: "owner 已登录", reasoning: "owner message m-login states the action was performed" },
		sourceOwnerMessageId: "m-login",
		seq: 5, now: NOW,
	});
	assert.equal(resolvedAction.status, "resolved");

	const dSubj = decision({ id: "d-subj", resolutionType: "subjective_judgement", question: "这个布局 owner 满意吗？" });
	assert.throws(() => T.resolveDecision(dSubj, {
		resolutionType: "subjective_judgement",
		resolution: { by: "judge", text: "probably yes", reasoning: "guess" },
		seq: 5, now: NOW,
	}), TypeError, "judge cannot answer for the owner");
	assert.throws(() => T.resolveDecision(dSubj, {
		resolutionType: "subjective_judgement",
		resolution: { by: "owner", text: "满意", reasoning: "no statement" },
		sourceOwnerMessageId: "m-none",
		seq: 5, now: NOW,
	}), TypeError);
});

test("resolutionType must match the decision; a resolved decision is never reopened", () => {
	const d = decision();
	assert.throws(() => T.resolveDecision(d, {
		resolutionType: "objective_evidence",
		resolution: { by: "judge", text: "x", reasoning: "y" },
		evidence: "e",
		seq: 5, now: NOW,
	}), TypeError);
	const { decision: d1 } = ownerAppend(d, "同意", { messageId: "m-1", inputEventId: "ev-1" });
	const auth = T.createOwnerAuthorization({ role: "owner", messageId: "m-1", inputEventId: "ev-1", seq: 1, text: "同意" }, ["release_approval"], { id: "a-1" });
	const resolved = T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "r" },
		authorizationId: "a-1", action: "release_approval", sourceOwnerMessageId: "m-1",
		seq: 5, now: NOW, authorizations: [auth],
	});
	assert.throws(() => T.resolveDecision(resolved, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "again", reasoning: "r" },
		authorizationId: "a-1", sourceOwnerMessageId: "m-1",
		seq: 9, now: NOW, authorizations: [auth],
	}), TypeError, "never reopen");
});

// ---------------------------------------------------------------------------
// Cross-question wrong-answer protection (A.5)
// ---------------------------------------------------------------------------

test("stale answers bound to an older thread seq are rejected, not applied", () => {
	const d = decision();
	const { decision: d1 } = ownerAppend(d, "先说清楚范围", { messageId: "m-q2", inputEventId: "ev-q2" }); // seq 1
	const d2 = T.appendJudgeThreadMessage(d1, { messageId: "j-1", seq: 2, text: "needs_owner: which scope?", now: NOW }); // question moved on
	const late = T.appendOwnerMessage(d2, { messageId: "m-late", seq: 3, text: "批准（对旧问题的回答）", now: NOW, expectedThreadSeq: 1 });
	assert.equal(late.reason, "stale_answer");
	assert.equal(late.message, null);
	assert.equal(late.decision.thread.length, d2.thread.length, "decision unchanged");
	assert.equal(late.decision.seq, d2.seq);
	// An answer bound to the current seq is accepted.
	const fresh = ownerAppend(d2, "按新范围批准", { messageId: "m-fresh", seq: 3, expectedThreadSeq: 2 });
	assert.equal(fresh.reason, "appended");
});

test("a resolved decision never reopens: old question re-delivery and late answers are ignored", () => {
	const d = decision({ id: "d-old" });
	const { decision: d1 } = ownerAppend(d, "同意上线", { messageId: "m-1", inputEventId: "ev-1" });
	const auth = T.createOwnerAuthorization({ role: "owner", messageId: "m-1", inputEventId: "ev-1", seq: 1, text: "同意上线" }, ["release_approval"], { id: "a-1" });
	const resolved = T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准", reasoning: "r" },
		authorizationId: "a-1", action: "release_approval", sourceOwnerMessageId: "m-1",
		seq: 5, now: NOW, authorizations: [auth],
	});
	// Verbatim re-delivery of the decision's own question (replay of the old ask).
	const replay = T.routeIntentMessage([resolved], { intentKey: resolved.intentKey, text: resolved.question, messageId: mid(), inputEventId: "ev-new" });
	assert.equal(replay.action, "ignore");
	assert.equal(replay.reason, "resolved_stale_answer");
	// Duplicate binding of an already-seen message.
	const dup = T.routeIntentMessage([resolved], { intentKey: resolved.intentKey, text: "同意上线", messageId: "m-1", inputEventId: "ev-1" });
	assert.equal(dup.action, "ignore");
	assert.equal(dup.reason, "resolved_redeliver");
	// A late answer bound to the old thread seq.
	const stale = T.routeIntentMessage([resolved], { intentKey: resolved.intentKey, text: "批准", expectedThreadSeq: 1, messageId: mid(), inputEventId: "ev-stale" });
	assert.equal(stale.action, "ignore");
	// Direct append also refuses without reopening.
	const blocked = T.appendOwnerMessage(resolved, { messageId: mid(), seq: 9, text: "批准", now: NOW, expectedThreadSeq: 1 });
	assert.equal(blocked.reason, "resolved_locked");
	assert.equal(blocked.decision.status, "resolved");
	// Binding-based matching, not text similarity: a DIFFERENT question with
	// similar wording on a resolved intent is a genuinely new message.
	const similar = T.routeIntentMessage([resolved], { intentKey: resolved.intentKey, text: "是否批准另一个变更上线？", messageId: mid(), inputEventId: "ev-other" });
	assert.equal(similar.action, "create", "new binding + new text is not silently swallowed");
	assert.equal(similar.reason, "resolved_intent_new");
});

// ---------------------------------------------------------------------------
// intentKey dedupe (6.2)
// ---------------------------------------------------------------------------

test("same intentKey returns the existing open decision instead of creating a duplicate", () => {
	const key = P.intentKeyFor({ kind: "approval", nodeId: "n-prod" });
	const d8 = T.createOwnerDecision({ id: "d8", kind: "approval", nodeId: "n-prod", question: "d8 问题", why: "w", options: ["是", "否"], whoMustAct: "owner", resolutionType: "explicit_authorization" });
	const d9Draft = { id: "d9", kind: "approval", nodeId: "n-prod", question: "d9（换描述的同一个确认）", why: "w", options: ["是", "否"], whoMustAct: "owner", resolutionType: "explicit_authorization" };
	assert.equal(d8.intentKey, key);
	const route = T.routeIntentMessage([d8], { intentKey: key, text: d9Draft.question, messageId: mid(), inputEventId: "ev-1" });
	assert.equal(route.action, "append", "duplicate intent reuses the existing decision");
	assert.equal(route.decision.id, "d8");
	assert.equal(T.findDecisionByIntentKey([d8], key).id, "d8");
	const routeNoKind = T.routeIntentMessage([d8], { intentKey: P.intentKeyFor({ kind: "other", nodeId: "n-prod" }), text: "x", messageId: mid(), inputEventId: "ev-2" });
	assert.equal(routeNoKind.action, "create");
	const routeNoMatch = T.routeIntentMessage([], { intentKey: key, text: "x", messageId: mid(), inputEventId: "ev-3" });
	assert.equal(routeNoMatch.action, "create");
	assert.equal(routeNoMatch.reason, "no_match");
});

// ---------------------------------------------------------------------------
// applyThreadJudgeOutput: judge never answers for the owner
// ---------------------------------------------------------------------------

test("judge 'resolved' without backing degrades; judge cannot resolve approval or subjective questions", () => {
	const d = decision(); // explicit_authorization
	const out = T.applyThreadJudgeOutput(d, { type: "resolved", text: "owner 同意了", reasoning: "guess from tone" }, 1, NOW);
	assert.equal(out.status, "waiting_owner", "unbacked judge resolve never resolves");
	assert.equal(out.resolution, undefined);
	assert.equal(out.thread.at(-1).role, "judge");
	assert.match(out.thread.at(-1).text, /without valid backing/);

	const subj = decision({ id: "d-s", resolutionType: "subjective_judgement", question: "owner 满意吗？" });
	const outSubj = T.applyThreadJudgeOutput(subj, { type: "satisfied", text: "满意", reasoning: "inferred" }, 1, NOW);
	assert.equal(outSubj.status, "waiting_owner");

	const obj = decision({ id: "d-o", resolutionType: "objective_evidence", question: "页面正常吗？" });
	const outObj = T.applyThreadJudgeOutput(obj, { type: "resolved", text: "正常", reasoning: "no evidence attached" }, 1, NOW);
	assert.equal(outObj.status, "waiting_agent", "objective resolve without evidence degrades to agent work");

	// With backing, the same outputs resolve.
	const authed = decision({ id: "d-a" });
	const withOwner = ownerAppend(authed, "同意上线", { messageId: "m-yes", inputEventId: "ev-yes" }).decision;
	const auth = T.createOwnerAuthorization({ role: "owner", messageId: "m-yes", inputEventId: "ev-yes", seq: 1, text: "同意上线" }, ["release_approval"], { id: "a-1" });
	const ok = T.applyThreadJudgeOutput(withOwner, {
		type: "resolved", text: "owner authorized", reasoning: "authorization a-1 from owner message m-yes",
		authorizationId: "a-1", sourceOwnerMessageId: "m-yes", action: "release_approval",
	}, 2, NOW, [auth]);
	assert.equal(ok.status, "resolved");
	const withStatement = ownerAppend(decision({ id: "d-b", resolutionType: "owner_action", question: "owner 登录了吗？" }), "已登录", { messageId: "m-in", inputEventId: "ev-in" }).decision;
	const okAction = T.applyThreadJudgeOutput(withStatement, {
		type: "satisfied", text: "owner 已登录", reasoning: "owner message m-in confirms",
		sourceOwnerMessageId: "m-in",
	}, 2, NOW);
	assert.equal(okAction.status, "resolved");
	const withEvidence = decision({ id: "d-c", resolutionType: "objective_evidence", question: "页面正常吗？" });
	const okObj = T.applyThreadJudgeOutput(withEvidence, {
		type: "resolved", text: "renders", reasoning: "verified",
		evidence: "img://proof.png + dom dump",
	}, 1, NOW);
	assert.equal(okObj.status, "resolved");
});

test("needs_agent/needs_owner map to the right status in the same thread; authorization output only records", () => {
	const d = decision({ id: "d-flow" });
	const agentWork = T.applyThreadJudgeOutput(d, { type: "needs_agent", text: "check delivery", reasoning: "objective part" }, 1, NOW);
	assert.equal(agentWork.status, "waiting_agent");
	assert.equal(agentWork.thread.at(-1).role, "judge");
	const backToOwner = T.applyThreadJudgeOutput(agentWork, { type: "needs_owner", text: "which scope?", reasoning: "owner must pick" }, 2, NOW);
	assert.equal(backToOwner.status, "waiting_owner");
	assert.equal(backToOwner.thread.at(-1).role, "judge");
	const againAgent = T.applyThreadJudgeOutput(backToOwner, { type: "needs_agent", text: "redo", reasoning: "again" }, 3, NOW);
	assert.equal(againAgent.status, "waiting_agent");
	const authNote = T.applyThreadJudgeOutput(againAgent, { type: "authorization", text: "auth seen", reasoning: "detected m-x", authorizationId: "a-x" }, 4, NOW);
	assert.equal(authNote.status, "waiting_agent", "detection alone never unlocks");
	assert.equal(authNote.thread.at(-1).authorizationId, "a-x");
	assert.equal(T.applyThreadJudgeOutput(d, { type: "needs_owner", text: "late", reasoning: "after resolve" }, 99, NOW).status, "waiting_owner", "outputs to an open decision only");
	assert.throws(() => T.applyThreadJudgeOutput(d, { type: "needs_owner", text: "x", reasoning: "y" }, 0, NOW), TypeError, "seq ordering enforced");
});

// ---------------------------------------------------------------------------
// Mixed verdict / obligation preservation (6.3, 6.5 v26, acceptance 6)
// ---------------------------------------------------------------------------

test("screenshot + approval in one message: screenshot delivery never satisfies approval (case 6)", () => {
	const d = decision({ id: "d-release", question: "给我截图，由我批准上线——是否批准上线？" });
	const { decision: d1, message } = ownerAppend(d, "给我截图，由我批准上线", { messageId: "m-mixed", inputEventId: "ev-mixed" });
	assert.equal(message.text, "给我截图，由我批准上线");
	const obligations = [
		{ key: "approval:release", kind: "approval", decisionId: d1.id, description: "owner 明确批准上线" },
		{ key: "screenshot:vnc", kind: "screenshot", decisionId: d1.id, description: "向 owner 交付可用截图" },
	];
	// Agent delivers the screenshot only.
	const shotClaim = { satisfies: "screenshot", by: "agent", evidence: "img://vnc-shot.png" };
	const afterShot = T.splitObligations(d1, obligations, [shotClaim]);
	assert.deepEqual(afterShot.satisfied, ["screenshot:vnc"]);
	assert.deepEqual(afterShot.open.map((o) => o.key), ["approval:release"], "approval stays open");
	// Even an explicit screenshot AUTHORIZATION covers the screenshot, never the approval.
	const shotAuth = T.createOwnerAuthorization({ role: "owner", messageId: "m-mixed", inputEventId: "ev-mixed", seq: 1, text: "给我截图，由我批准上线" }, ["screenshot"], { id: "a-shot", target: "vnc" });
	assert.ok(!P.authorizationActive([shotAuth], "a-shot", "release_approval"));
	assert.ok(!T.authorizationCovers(shotAuth, "release_approval"));
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "judge", text: "approved", reasoning: "owner gave screenshot permission" },
		authorizationId: "a-shot", sourceOwnerMessageId: "m-mixed",
		action: "release_approval",
		seq: 5, now: NOW, authorizations: [shotAuth],
	}), TypeError, "screenshot permission must not authorize the release");
	// Approval resolves only through its own bounded authorization.
	const approvalAuth = T.createOwnerAuthorization({ role: "owner", messageId: "m-mixed", inputEventId: "ev-mixed", seq: 1, text: "给我截图，由我批准上线" }, ["release_approval"], { id: "a-rel", target: "node:prod" });
	const resolvedApproval = T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "批准上线", reasoning: "explicit approval in m-mixed" },
		authorizationId: "a-rel", sourceOwnerMessageId: "m-mixed",
		action: "release_approval",
		seq: 5, now: NOW, authorizations: [approvalAuth],
	});
	assert.equal(resolvedApproval.status, "resolved");
	// ...and the screenshot obligation is still open afterwards.
	const afterApproval = T.unresolvedObligations(resolvedApproval, obligations, [{ satisfies: "approval", by: "owner", authorizationId: "a-rel" }], [approvalAuth]);
	assert.deepEqual(afterApproval.map((o) => o.key), ["screenshot:vnc"], "unaddressed obligation preserved");
});

test("rejection, revocation and ambiguous replies do not unlock approval (case 6)", () => {
	// Rejection: an owner message that declines cannot be the authorization source.
	const d = decision({ id: "d-rej" });
	const { decision: d1 } = ownerAppend(d, "不同意，不要上线", { messageId: "m-no", inputEventId: "ev-no" });
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "unlocked", reasoning: "owner replied" },
		sourceOwnerMessageId: "m-no",
		seq: 5, now: NOW,
	}), TypeError, "a reply without a bound authorization never unlocks");
	// An authorization bound to a DIFFERENT message cannot be cited for m-no.
	const authElsewhere = T.createOwnerAuthorization({ role: "owner", messageId: "m-earlier", inputEventId: "ev-earlier", seq: 0, text: "同意" }, ["release_approval"], { id: "a-else" });
	assert.throws(() => T.resolveDecision(d1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "x", reasoning: "y" },
		authorizationId: "a-else", sourceOwnerMessageId: "m-no",
		seq: 5, now: NOW, authorizations: [authElsewhere],
	}), TypeError, "authorization not bound to the cited owner message");
	// Revocation after a real grant.
	const dGrant = decision({ id: "d-grant" });
	const grantAppended = ownerAppend(dGrant, "同意上线", { messageId: "m-yes", inputEventId: "ev-yes" });
	const auth = T.createOwnerAuthorization({ role: "owner", messageId: "m-yes", inputEventId: "ev-yes", seq: grantAppended.message.seq, text: "同意上线" }, ["release_approval"], { id: "a-1" });
	const rejection = ownerAppend(grantAppended.decision, "撤销，不要上线", { messageId: "m-revoke", inputEventId: "ev-revoke" }).decision;
	const revokedAuth = T.revokeAuthorization(auth, { revokedBy: "m-revoke" });
	assert.throws(() => T.resolveDecision(rejection, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "x", reasoning: "y" },
		authorizationId: "a-1", sourceOwnerMessageId: "m-yes",
		seq: rejection.seq + 1, now: NOW, authorizations: [revokedAuth],
	}), TypeError, "revoked authorization unlocks nothing");
	// Ambiguous reply: no authorization exists, nothing unlocks.
	const dAmb = decision({ id: "d-amb" });
	const { decision: dAmb1 } = ownerAppend(dAmb, "再说吧", { messageId: "m-amb", inputEventId: "ev-amb" });
	assert.throws(() => T.resolveDecision(dAmb1, {
		resolutionType: "explicit_authorization",
		resolution: { by: "judge", text: "maybe", reasoning: "vague" },
		authorizationId: "a-none", sourceOwnerMessageId: "m-amb",
		seq: 5, now: NOW,
	}), TypeError);
	const ambObligations = [{ key: "approval:x", kind: "approval", description: "批准" }];
	const ambSplit = T.splitObligations(dAmb1, ambObligations, [{ satisfies: "approval", by: "owner", messageId: "m-amb" }]);
	assert.deepEqual(ambSplit.open.map((o) => o.key), ["approval:x"], "ambiguous reply keeps approval open");
});

test("mixed reply resolving one question keeps every other obligation open (6.3, v26)", () => {
	const d = decision({ id: "d-v26", resolutionType: "subjective_judgement", question: "交付验收：页面、措辞、截图可以吗？" });
	const { decision: d1 } = ownerAppend(d, "页面可以。措辞第二段有事实错误，另外什么叫 SERP？", { messageId: "m-v26", inputEventId: "ev-v26" });
	const obligations = [
		{ key: "answer:pages", kind: "confirmation", description: "owner 对页面的确认" },
		{ key: "fix:wording", kind: "agent_work", description: "修正第二段事实错误" },
		{ key: "explain:serp", kind: "agent_work", description: "解释 SERP 术语" },
	];
	const claims = [
		{ key: "answer:pages", satisfies: "confirmation", by: "owner", messageId: "m-v26" },
	];
	const split = T.splitObligations(d1, obligations, claims);
	assert.deepEqual(split.satisfied, ["answer:pages"]);
	assert.deepEqual(split.open.map((o) => o.key), ["fix:wording", "explain:serp"], "all unaddressed obligations survive, not just the first");
	// Agent work claims satisfy agent obligations one by one.
	const afterWork = T.splitObligations(d1, obligations, [
		claims[0],
		{ key: "fix:wording", satisfies: "agent_work", by: "agent" },
		{ key: "explain:serp", satisfies: "agent_work", by: "agent" },
	]);
	assert.deepEqual(afterWork.open, []);
	// A claim of the wrong kind or from the judge never clears an owner obligation.
	const wrongKind = T.splitObligations(d1, obligations, [{ key: "fix:wording", satisfies: "evidence", by: "agent", evidence: "e" }]);
	assert.equal(wrongKind.open.some((o) => o.key === "fix:wording"), true);
	const judgeClaim = T.splitObligations(d1, [{ key: "answer:pages", kind: "confirmation", description: "d" }], [{ satisfies: "confirmation", by: "judge", messageId: "j-x" }]);
	assert.deepEqual(judgeClaim.open.map((o) => o.key), ["answer:pages"], "judge never confirms for the owner");
	// A new obligation introduced by the reply is not dropped when the caller adds it.
	const withNew = [...obligations, { key: "verify:fix", kind: "evidence", description: "修正后的验证证据" }];
	const keep = T.unresolvedObligations(d1, withNew, [claims[0]]);
	assert.deepEqual(keep.map((o) => o.key), ["fix:wording", "explain:serp", "verify:fix"]);
});

// ---------------------------------------------------------------------------
// d5–d9 expected behaviours (6.5)
// ---------------------------------------------------------------------------

test("d5: login answered -> prerequisite released, supplemental testing as agent work, original node restored, never re-asked", () => {
	const d5 = T.createOwnerDecision({
		id: "d5", kind: "prerequisite", nodeId: "n-regression", question: "测试环境需要 owner 登录后才能继续补测，是否已登录？",
		why: "登录态只有 owner 能建立", options: ["已登录", "无法登录"], whoMustAct: "owner", resolutionType: "owner_action",
	});
	const { decision: d5a } = ownerAppend(d5, "已登录，继续补测", { messageId: "m-d5", inputEventId: "ev-d5" });
	assert.ok(T.shouldTriggerThreadJudge(d5a, { kind: "owner_message", state: "applied", inputEventId: "ev-d5" }));
	// Judge releases the prerequisite by citing the owner's own statement...
	const released = T.applyThreadJudgeOutput(d5a, {
		type: "satisfied", text: "owner 已登录", reasoning: "owner message m-d5 confirms the login action",
		sourceOwnerMessageId: "m-d5",
	}, d5a.seq + 1, NOW);
	assert.equal(released.status, "resolved");
	// ...and the supplemental testing is recorded as agent work in scope, on the same thread.
	const withWork = T.appendSystemThreadMessage(released, { messageId: "s-d5", seq: released.seq + 1, text: "补测写入原测试节点 n-regression 有效范围，恢复原测试", now: NOW });
	assert.equal(withWork.thread.at(-1).role, "agent");
	assert.equal(withWork.thread.some((m) => m.role === "owner" && m.text === "已登录，继续补测"), true);
	// 不允许: 反复问登录 — the resolved prerequisite is never reopened or re-asked.
	assert.equal(T.shouldTriggerThreadJudge(released, { kind: "owner_message", state: "applied", inputEventId: "ev-new" }), false);
	const reAsk = T.routeIntentMessage([released], { intentKey: released.intentKey, text: released.question, messageId: mid(), inputEventId: "ev-re" });
	assert.equal(reAsk.action, "ignore");
	// 不允许: 只关闭问题不补测 — the supplemental work note exists on the thread.
	assert.match(withWork.thread.at(-1).text, /补测/);
});

test("d6: '什么叫 SERP' is agent work, never a sign-off; delivery verification continues", () => {
	const d6 = T.createOwnerDecision({
		id: "d6", kind: "delivery_confirmation", requirementId: "R-google3", question: "Google-3 交付是否验收通过？",
		why: "客观交付以证据判断，签收需 owner", options: ["通过", "不通过"], whoMustAct: "owner", resolutionType: "subjective_judgement",
	});
	const { decision: d6a } = ownerAppend(d6, "什么叫 SERP？", { messageId: "m-d6", inputEventId: "ev-d6" });
	// The question must not be read as a verdict: judge unbacked resolve degrades.
	const abused = T.applyThreadJudgeOutput(d6a, { type: "satisfied", text: "owner 通过了", reasoning: "owner replied" }, d6a.seq + 1, NOW);
	assert.equal(abused.status, "waiting_owner");
	// Correct mapping: agent explains directly.
	const explained = T.applyThreadJudgeOutput(d6a, { type: "needs_agent", text: "直接解释 SERP 术语", reasoning: "术语解释是 agent_work，不为解释造子任务/签收" }, d6a.seq + 1, NOW);
	assert.equal(explained.status, "waiting_agent");
	const withExplanation = T.appendAgentThreadMessage(explained, { messageId: "a-d6", seq: explained.seq + 1, text: "SERP = 搜索引擎结果页……", now: NOW });
	assert.equal(withExplanation.status, "waiting_agent");
	// The delivery acceptance itself stays open and keeps being verified by evidence.
	const obligations = [
		{ key: "accept:google3", kind: "confirmation", decisionId: "d6", description: "owner 验收 Google-3 交付" },
		{ key: "evidence:google3", kind: "evidence", decisionId: "d6", description: "Google-3 交付证据核实" },
	];
	const claims = [{ key: "evidence:google3", satisfies: "evidence", by: "agent", evidence: "report:r-google3" }];
	const split = T.splitObligations(withExplanation, obligations, claims);
	assert.deepEqual(split.satisfied, ["evidence:google3"]);
	assert.deepEqual(split.open.map((o) => o.key), ["accept:google3"], "签收 remains with the owner");
});

test("d7: 'VNC 里面是空的' registers counter-evidence and re-delivery as agent work, not HTTP-200 success", () => {
	const d7 = T.createOwnerDecision({
		id: "d7", kind: "delivery", nodeId: "t-vnc", question: "VNC 临时访问入口是否可用？",
		why: "v23 发现无可用入口", options: ["可用", "不可用"], whoMustAct: "agent", resolutionType: "objective_evidence",
	});
	const delivered = T.appendAgentThreadMessage(d7, { messageId: "a-vnc1", seq: 1, text: "VNC 入口已重新交付", evidence: "http 200 /vnc/", now: NOW });
	const { decision: d7a } = ownerAppend(delivered, "VNC 里面是空的", { messageId: "m-d7", inputEventId: "ev-d7" });
	// Counter-evidence registered as judge note with the owner's verbatim fact.
	const countered = T.applyThreadJudgeOutput(d7a, {
		type: "needs_agent", text: "登记反证：owner 报告 VNC 空白", reasoning: "核实访问路径/画面/有效期，重新交付可用入口",
		evidence: "owner verbatim: VNC 里面是空的",
	}, d7a.seq + 1, NOW);
	assert.equal(countered.status, "waiting_agent");
	assert.ok(countered.thread.some((m) => m.evidence?.includes("VNC 里面是空的")), "counter-evidence preserved");
	// HTTP 200 alone (the earlier agent claim, seq 1) does not satisfy the delivery
	// once the owner counter-report (seq 2) stands.
	const obligations = [{ key: "deliver:vnc", kind: "evidence", decisionId: "d7", description: "可用入口证据（画面非空）" }];
	const staleSuccess = T.splitObligations(countered, obligations, [{ satisfies: "evidence", by: "agent", evidence: "http 200", seq: 1 }]);
	assert.deepEqual(staleSuccess.open.map((o) => o.key), ["deliver:vnc"], "HTTP 200 pre-dating the counter-report is refuted");
	// Fresh evidence delivered AFTER the counter-report satisfies the obligation again.
	const freshDelivery = T.splitObligations(countered, obligations, [{ satisfies: "evidence", by: "agent", evidence: "img://vnc-frame-nonblank.png", seq: countered.seq + 1 }]);
	assert.deepEqual(freshDelivery.satisfied, ["deliver:vnc"]);
	// A claim without seq is never treated as refuted (caller did not date it).
	const undated = T.splitObligations(countered, obligations, [{ satisfies: "evidence", by: "agent", evidence: "http 200" }]);
	assert.deepEqual(undated.satisfied, ["deliver:vnc"]);
	// Owner re-reports while agent work is pending: judge retriggers, no new dN.
	assert.ok(T.shouldTriggerThreadJudge(countered, { kind: "owner_message", state: "applied", inputEventId: "ev-d7b" }));
	const again = ownerAppend(countered, "VNC 还是空的", { messageId: "m-d7b", inputEventId: "ev-d7b" }).decision;
	assert.equal(again.id, "d7", "same thread, no new decision");
	// 未经授权改产品代码: a VNC delivery permission covers nothing else.
	const vncAuth = T.createOwnerAuthorization({ role: "owner", messageId: "m-d7b", inputEventId: "ev-d7b", seq: again.seq, text: "VNC 还是空的" }, ["vnc_redelivery"], { id: "a-vnc" });
	assert.ok(!T.authorizationCovers(vncAuth, "modify_product_code"));
	assert.ok(!P.authorizationActive([vncAuth], "a-vnc", "modify_product_code"));
});

test("d8/d9: duplicate confirmation is deduped by intentKey; explicit consent resolves only its own question", () => {
	const intent = P.intentKeyFor({ kind: "approval", requirementId: "R-fix" });
	const d8 = T.createOwnerDecision({ id: "d8", kind: "approval", requirementId: "R-fix", question: "是否同意修复方案？", why: "需要明确授权", options: ["同意", "不同意"], whoMustAct: "owner", resolutionType: "explicit_authorization" });
	const d9 = T.createOwnerDecision({ id: "d9", kind: "approval", requirementId: "R-fix", question: "（换个说法）修复方案可以吗？", why: "需要明确授权", options: ["同意", "不同意"], whoMustAct: "owner", resolutionType: "explicit_authorization" });
	assert.equal(d8.intentKey, d9.intentKey, "same requirement + kind = same intent, regardless of wording");
	const decisions = [d8, d9];
	const route = T.routeIntentMessage(decisions, { intentKey: d9.intentKey, text: "同意", messageId: mid(), inputEventId: "ev-consent" });
	assert.equal(route.action, "append");
	assert.equal(route.decision.id, "d8", "the FIRST open decision on the intent receives the answer; d9 is a duplicate");
	// Consent resolves that question only, with a bound authorization.
	const { decision: d8Answered, message } = ownerAppend(d8, "同意", { messageId: "m-d8-yes", inputEventId: "ev-consent" });
	const auth = T.createOwnerAuthorization({ role: "owner", messageId: message.messageId, inputEventId: "ev-consent", seq: message.seq, text: "同意" }, ["approve_fix_plan"], { id: "a-d8", target: "requirement:R-fix" });
	const d8Resolved = T.resolveDecision(d8Answered, {
		resolutionType: "explicit_authorization",
		resolution: { by: "owner", text: "同意修复方案", reasoning: "explicit consent m-d8-yes" },
		authorizationId: "a-d8", action: "approve_fix_plan", target: "requirement:R-fix", sourceOwnerMessageId: message.messageId,
		seq: d8Answered.seq + 1, now: NOW, authorizations: [auth],
	});
	assert.equal(d8Resolved.status, "resolved");
	// The consent does not extend to objective delivery of the fix: evidence still required.
	const delivery = T.createOwnerDecision({ id: "d-del", kind: "deliverable", requirementId: "R-fix", question: "修复是否已交付并验证？", why: "客观交付以证据判断", options: [], whoMustAct: "agent", resolutionType: "objective_evidence" });
	assert.throws(() => T.resolveDecision(delivery, {
		resolutionType: "objective_evidence",
		resolution: { by: "owner", text: "同意", reasoning: "owner consented to the plan" },
		sourceOwnerMessageId: "m-d8-yes",
		seq: 1, now: NOW,
	}), TypeError, "同意 does not imply the fix was delivered and verified");
	// Legacy open duplicate (d9) still receives the answer on the shared intent;
	// the resolved d8 itself is never reopened by a replay of its question.
	const migratedOpenDup = T.routeIntentMessage([d9, d8Resolved], { intentKey: intent, text: d8Resolved.question, messageId: mid(), inputEventId: "ev-replay" });
	assert.equal(migratedOpenDup.action, "append");
	assert.equal(migratedOpenDup.decision.id, "d9", "route prefers the open decision on the intent");
	const migratedResolvedOnly = T.routeIntentMessage([d8Resolved], { intentKey: intent, text: d8Resolved.question, messageId: mid(), inputEventId: "ev-replay2" });
	assert.equal(migratedResolvedOnly.action, "ignore", "换描述重新创建 never happens for the resolved intent");
});

test("acceptance 3 tie-in: an unresolved thread blocks nothing here but is never silently resolved by a judge verdict", () => {
	const d = decision({ id: "d-open" });
	const half = T.applyThreadJudgeOutput(d, { type: "resolved", text: "fine", reasoning: "no backing" }, 1, NOW);
	assert.equal(P.decisionOpen(half), true, "decision stays open");
	assert.equal(half.resolution, undefined);
});
