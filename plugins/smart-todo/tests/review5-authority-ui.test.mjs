// Review5 authority/UI acceptance coverage (group 3), node:t7.2.55.4.
//
// Real-SDK-backed through the shared fixture: every owner action travels
// the SDK event envelopes the host delivers (input -> before_agent_start
// -> message_end, plus slash/UI commands), and the judge is the only
// stub. Covers FifthReview BLOCKERs 7, 13 and 15:
//   (a) a stale canceled UI event for another draft cannot confirm the
//       current proposal (BLOCKER 15);
//   (b) a mixed affirmative + prohibition reply never grants deployment
//       authorization (BLOCKER 7);
//   (c) an unscoped waiver phrase never waives an unrelated requirement
//       (BLOCKER 13);
//   (d) /smart-todo off supersedes an old goal-start message, while an
//       explicit re-enable works (BLOCKER 14/15).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, lastOwnerInputId, ownerInput, started, tick } from "./fixture.mjs";

const draftOf = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;

async function until(check, label, rounds = 40) {
	for (let i = 0; i < rounds; i++) {
		if (check()) return;
		await tick(4);
	}
	throw new Error(`timed out waiting for ${label}`);
}

/** Drive an already-started draft to draft_proposed (ground -> plan ->
 *  review -> propose), mirroring integration-v3's onboard(). */
async function finishDraft(f, goalText) {
	let out = await f.tool({ op: "goal_ground", facts: [{ claim: `${goalText} is the objective`, source: "repo", locator: "fixture" }] });
	assert.equal(out.isError, undefined, out.content[0].text);
	out = await f.tool({
		op: "goal_plan",
		vision: { original: goalText, successCriteria: [`${goalText} done`], constraints: [] },
		phases: [{ title: "Work", purpose: goalText, acceptance: `${goalText} done` }],
		requirements: [{ text: `${goalText} done`, quote: goalText }],
	});
	assert.equal(out.isError, undefined, out.content[0].text);
	out = await f.tool({ op: "goal_review", verdict: "accept", reasoning: "plan is sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
	assert.equal(out.isError, undefined, out.content[0].text);
	out = await f.tool({ op: "goal_propose" });
	assert.equal(out.isError, undefined, out.content[0].text);
	const draft = draftOf(f);
	assert.equal(draft.status, "draft_proposed", JSON.stringify(draft));
	assert.ok(draft.proposal?.proposalId, "proposal delivered");
	return draft;
}

async function startDraft(f, goalText) {
	const id = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	const out = await f.tool({ op: "goal_start", goalText, ownerMessageId: id, inputEventId: id });
	assert.equal(out.isError, undefined, out.content[0].text);
	return finishDraft(f, goalText);
}

// ---------------------------------------------------------------------------
// (a) Stale canceled UI event for another draft cannot confirm the current
//     proposal.
// ---------------------------------------------------------------------------

test("(a) stale cancel UI event for a cancelled draft does not confirm the new proposal", async () => {
	const f = fixture();
	await f.emit("session_start");
	const first = await startDraft(f, "First goal");
	const firstDraftId = first.draftId;
	const firstProposalId = first.proposal.proposalId;

	// Owner cancels the first draft through the slash/UI path: this
	// records an applied kind:"ui" goal_cancel event bound to draft 1.
	await f.slash("cancel");
	assert.equal(draftOf(f).status, "draft_cancelled");
	const staleCancelId = lastOwnerInputId(f);
	assert.ok(staleCancelId, "slash cancel recorded an owner UI event");
	assert.equal(f.state(), undefined);

	// A second draft is proposed. The stale event must not authorize
	// anything about it.
	const second = await startDraft(f, "Second goal");
	assert.notEqual(second.draftId, firstDraftId);
	assert.equal(second.status, "draft_proposed");

	// Slash confirm carrying the FIRST draft's identity: rejected before
	// any authority event is recorded for the current draft.
	await f.slash(`confirm ${firstProposalId} v${first.draftVersion} 确认，按这个计划开始`);
	assert.match(f.notices.at(-1)[0], /rejected/, "stale proposal identity must be rejected");
	assert.equal(f.state(), undefined, "no init from a stale confirm");
	assert.equal(draftOf(f).draftId, second.draftId);
	assert.equal(draftOf(f).status, "draft_proposed");

	// Tool goal_confirm citing the stale CANCEL UI event (bound to
	// draft 1) for the current proposal: rejected; the event is a
	// cancel for another draft, not a confirmation of this one.
	const stale = await f.tool({
		op: "goal_confirm",
		proposalId: second.proposal.proposalId,
		draftId: second.draftId,
		draftVersion: second.draftVersion,
		ownerMessageId: staleCancelId,
		inputEventId: staleCancelId,
	});
	assert.equal(stale.isError, true, stale.content[0].text);
	assert.equal(f.state(), undefined, "stale cancel event must not init the current draft");
	assert.equal(draftOf(f).status, "draft_proposed", "current draft is untouched");

	// Slash cancel carrying the first draft's identity is likewise
	// rejected and does not cancel the current draft.
	await f.slash(`cancel ${firstDraftId} v${first.draftVersion} 取消`);
	assert.match(f.notices.at(-1)[0], /rejected/);
	assert.equal(draftOf(f).status, "draft_proposed");

	// Positive control: a genuine bare confirm for the current draft
	// still initializes.
	await f.slash("confirm 确认，按这个计划开始");
	assert.equal(f.state()?.goal.text, "Second goal");
});

// ---------------------------------------------------------------------------
// (b) Mixed affirmative + prohibition reply does not grant authorization.
// ---------------------------------------------------------------------------

const authJudge = (kind) => kind === "thread"
	? { verdict: "authorization", text: "owner reply recorded", reasoning: "judge classifies only", authorizationId: "judge-invented" }
	: undefined;

async function deployDecision(f) {
	const out = await f.tool({ op: "owner", question: "批准上线部署吗？", why: "release gate", options: [] });
	assert.equal(out.isError, undefined, out.content[0].text);
	const decision = f.state().decisions.at(-1);
	assert.equal(decision.resolutionType, "explicit_authorization");
	assert.equal(decision.whoMustAct, "owner");
	return decision;
}

test("(b) '同意只写 issue，禁止上线' grants no deployment authorization", async () => {
	const f = await started({ judge: authJudge }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	const decision = await deployDecision(f);

	await f.slash("answer d1 同意只写 issue，禁止上线 --input-event-id=evt-mixed --expected-thread-seq=0 --owner-message-id=m-mixed");
	await until(() => f.calls.some((c) => c.kind === "thread"), "thread judge to run");

	assert.equal(f.state().authorizations.length, 0, "mixed reply must create no authorization grant");
	const after = f.state().decisions.find((d) => d.id === decision.id);
	assert.ok(["waiting_owner", "waiting_agent"].includes(after.status), `decision must stay unresolved, got ${after.status}`);
	assert.equal(after.thread.find((m) => m.role === "owner")?.text, "同意只写 issue，禁止上线", "owner reply preserved verbatim");
});

test("(b) positive control: a clean '同意上线部署' materializes one grant bound to the decision question", async () => {
	const f = await started({ judge: authJudge }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	const decision = await deployDecision(f);

	await f.slash("answer d1 同意上线部署 --input-event-id=evt-clean --expected-thread-seq=0 --owner-message-id=m-clean");
	await until(() => f.state().authorizations.length === 1, "clean affirmative to materialize a grant");

	const grant = f.state().authorizations[0];
	assert.equal(grant.status, "active");
	assert.notEqual(grant.source, "judge", "grant is owner-sourced, never judge-supplied");
	assert.equal(grant.action, decision.question, "grant action is the decision's own question, not the owner's whole text");
	// Slash answers register the input event id as the owner message id
	// (no separate durable message id), so the grant binds that id.
	assert.equal(grant.ownerMessageId, "evt-clean");
});

// ---------------------------------------------------------------------------
// (c) Unscoped waiver phrase does not waive an unrelated requirement.
// ---------------------------------------------------------------------------

test("(c) unscoped '不用改代码，继续补测' does not waive R2; a scoped '豁免 R2' does", async () => {
	const judge = (kind, user) => {
		if (kind !== "ledger") return undefined;
		if (user.includes("不用改代码")) {
			return { reasoning: "judge tries to waive the test requirement", add: [], modify: [], waive: [{ id: "R2", quote: "不用改代码，继续补测" }], answers: [] };
		}
		if (user.includes("豁免 R2")) {
			return { reasoning: "owner explicitly waives R2", add: [], modify: [], waive: [{ id: "R2", quote: "豁免 R2，补测不再需要" }], answers: [] };
		}
		return undefined;
	};
	const f = await started({ judge }, "Ship the Jetson port", [{ title: "Camera" }]);
	await tick();
	const added = await f.tool({ op: "req_add", text: "补测覆盖完整", quote: "补测", source: "goal" });
	assert.equal(added.isError, undefined, added.content[0].text);
	assert.equal(f.state().requirements.find((r) => r.id === "R2")?.status, "open");

	const verdictsBefore = f.state().verdicts.length;
	await f.prompt("不用改代码，继续补测");
	await until(() => f.state().verdicts.length > verdictsBefore, "ledger verdict for the unscoped waiver prompt");
	const r2 = f.state().requirements.find((r) => r.id === "R2");
	assert.equal(r2.status, "open", "unscoped waiver words waive nothing");
	assert.equal(r2.waiver, undefined);
	assert.match(f.state().verdicts.at(-1).conclusion, /^0 added, 0 modified, 0 waived, 0 answered$/, "the waive item was dropped, not applied");

	// Positive control: the same requirement, named explicitly by id
	// in the owner's own words, waives.
	await f.prompt("豁免 R2，补测不再需要");
	await until(() => f.state().requirements.find((r) => r.id === "R2")?.status === "waived", "scoped waiver to land");
	assert.equal(f.state().requirements.find((r) => r.id === "R2").waiver?.scope[0], "R2");
});

// ---------------------------------------------------------------------------
// (d) /smart-todo off supersedes an old goal-start; explicit re-enable works.
// ---------------------------------------------------------------------------

test("(d) /smart-todo off blocks re-activation from the old goal-start message; fresh owner re-enable works", async () => {
	const f = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
	await f.emit("session_start");
	assert.equal(f.active().includes("smart_todo"), false, "builtin starts dormant");

	// Owner asks to start a goal while dormant; the message is journalled.
	const oldId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	assert.ok(oldId);

	// Owner switches the feature off: this supersedes the old message.
	await f.slash("off");
	assert.match(f.notices.at(-1)[0], /off/i);

	// Dormant auto-citation: with no explicit id, the tool may only use
	// a fresh start intent newer than the disabling event — the old
	// message is superseded, so nothing activates.
	const staleAuto = await f.onboardingTool({ op: "goal_start", goalText: "Stale goal" });
	assert.equal(staleAuto.isError, true, staleAuto.content[0].text);
	assert.equal(f.entries.some((e) => e.customType === "smart-todo-onboarding"), false, "old message must not create a draft after off");
	assert.equal(f.active().includes("smart_todo"), false);

	// Explicit re-enable: a NEW owner start message after the off,
	// cited by its recorded id, activates onboarding and clears the
	// disabled flag so subsequent onboarding ops run.
	const freshId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	const reEnabled = await f.onboardingTool({ op: "goal_start", goalText: "Re-enabled goal", ownerMessageId: freshId, inputEventId: freshId });
	assert.equal(reEnabled.isError, undefined, reEnabled.content[0].text);
	assert.equal(draftOf(f)?.goalText, "Re-enabled goal");
	const ground = await f.onboardingTool({ op: "goal_ground", facts: [{ claim: "board present", source: "repo", locator: "boards/jetson" }] });
	assert.equal(ground.isError, undefined, ground.content[0].text);
	assert.equal(draftOf(f).status, "draft_grounding", "onboarding proceeds after re-enable");
});

test("(d) explicitly citing the pre-off goal-start event by id does not re-activate after /smart-todo off", async () => {
	const f = fixture({ builtin: true, settings: { judgeTokenBudget: 0 } });
	await f.emit("session_start");
	const oldId = await ownerInput(f, "把这个作为 goal 启动 smart todo");
	await f.slash("off");

	const cited = await f.onboardingTool({ op: "goal_start", goalText: "Old citation goal", ownerMessageId: oldId, inputEventId: oldId });
	assert.equal(cited.isError, true, cited.content[0].text);
	assert.equal(f.entries.some((e) => e.customType === "smart-todo-onboarding"), false, "a superseded event is not fresh authority");
});
