import assert from "node:assert/strict";
import test from "node:test";
import { fixture, ownerInput, lastOwnerInputId, tick } from "./fixture.mjs";

// Review6 G3 caveat (node t7.2.61.3.2): recordedEventFor's persisted-state
// fallback must reconstruct owner events with the SAME identity fields the
// in-memory path carries — kind, UI op and the draftId/draftVersion binding
// — so a valid owner authority keeps its binding after a restart even when
// the journal entry is lost and only the durable records remain.

const GOAL = "Ship the Jetson port";
const lastDraft = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;

/** Simulate journal loss: remove every OWNER_INPUT journal entry. */
function dropOwnerInputJournal(f) {
	for (let i = f.entries.length - 1; i >= 0; i--) {
		if (f.entries[i].customType === "smart-todo-owner-input") f.entries.splice(i, 1);
	}
}

// (G3 identity) A draft-bound UI owner event (panel cancel) reconstructed
// from durable state after a restart keeps its authority and binding:
// citing it still presents the authenticated cancel for the CURRENT
// draft, so the (already cancelled) draft is idempotently acknowledged —
// never a "no owner evidence" rejection.
test("G3 identity: a draft-bound UI owner event survives restart with its binding", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	await tick();
	const draft0 = lastDraft(f);
	assert.ok(draft0, "a draft exists");
	// A panel-style cancel: the host records a UI event bound to the
	// CURRENT draftId+draftVersion, then cancels the draft.
	await f.slash(`cancel ${draft0.draftId} v${draft0.draftVersion} 取消这个计划`);
	await tick();
	const cancelId = lastOwnerInputId(f);
	assert.ok(cancelId, "the cancel recorded a UI owner event");
	const recorded = f.entries.filter((e) => e.customType === "smart-todo-owner-input").at(-1)?.data.event;
	assert.equal(recorded.kind, "ui", "the recorded event is a UI event");
	assert.equal(recorded.uiOp, "goal_cancel");
	assert.equal(recorded.draftId, draft0.draftId);
	assert.equal(recorded.draftVersion, draft0.draftVersion);
	// Journal loss + restart: only durable records remain.
	dropOwnerInputJournal(f);
	await f.emit("session_start");
	await tick();
	// The cancelled draft restores (its journal entries survive). Citing
	// the owner event must reconstruct WITH its identity and still
	// acknowledge the cancel.
	const out = await f.tool({ op: "goal_cancel", inputEventId: cancelId });
	assert.ok(!out.isError, `the reconstructed UI event keeps its draft binding: ${out.content?.[0]?.text}`);
	assert.equal(out.details?.onboarding?.status, "draft_cancelled", "the cancel stands for the restored draft");
});

// (G3 identity shape) The reconstruction must keep the UI op identity and
// the draftId binding, not merely resolve: citing the cancel event of a
// SUPERSEDED draft against the current one is rejected as a wrong-draft UI
// event. A reconstruction that dropped kind/uiOp/draftId would either fail
// as "no owner evidence" (pre-fix) or silently authorize the cancel of the
// wrong draft (identity loss) — neither may happen.
test("G3 identity: a reconstructed UI event keeps its op and draftId binding", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	await tick();
	const draftA = lastDraft(f);
	assert.ok(draftA, "draft A exists");
	await f.slash(`cancel ${draftA.draftId} v${draftA.draftVersion} 取消这个计划`);
	await tick();
	const cancelAId = lastOwnerInputId(f);
	// A replacement draft (its own owner event, hence its own id)
	// supersedes A; the cancelled event stays bound to draft A only.
	const startId2 = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId2, inputEventId: startId2 });
	await tick();
	const draftB = lastDraft(f);
	assert.ok(draftB && draftB.draftId !== draftA.draftId, "draft B replaced draft A");
	// Journal loss + restart: draft B restores; the owner event must
	// reconstruct from durable records.
	dropOwnerInputJournal(f);
	await f.emit("session_start");
	await tick();
	const out = await f.tool({ op: "goal_cancel", inputEventId: cancelAId });
	assert.equal(out.isError, true, "a superseded draft's UI event never cancels the current draft");
	assert.match(out.content[0].text, /UI 事件/, "the rejection is the UI op/draft binding check, not lost owner evidence");
});

// (G3 skip-review) A skip-review owner answer cited after a restart with
// journal loss still carries its authoritative text, so the explicit
// skip intent is recognised and the skipReview proposal proceeds — the
// binding validation behaves the same before and after the restart.
test("G3 skip-review: a skip-review owner answer keeps its authority across restart", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	await tick();
	const must = async (input, label) => { const out = await f.tool(input); if (out.isError) throw new Error(`${label}: ${out.content[0].text}`); return out; };
	await must({ op: "goal_ground", facts: [{ claim: GOAL, source: "document", locator: "fixture" }] }, "ground");
	await must({ op: "goal_plan", vision: { original: GOAL, successCriteria: [GOAL], constraints: [] }, phases: [{ title: GOAL, purpose: GOAL, acceptance: GOAL }], requirements: [{ text: GOAL, quote: GOAL }] }, "plan");
	// The owner's explicit skip-review instruction, recorded as a real
	// owner input (no state projection exists during onboarding).
	const skipId = await ownerInput(f, "不用 review，直接发");
	await tick();
	// Journal loss + restart.
	dropOwnerInputJournal(f);
	await f.emit("session_start");
	await tick();
	// goal_propose with skipReview must still see the recorded skip
	// intent: the reconstructed owner event carries the full text.
	const out = await f.tool({ op: "goal_propose", proposalId: "P-skip", messageId: "M-skip", skipReview: true, inputEventId: skipId });
	assert.ok(!out.isError, `the skip-review authority survives restart: ${out.content?.[0]?.text}`);
	assert.equal(out.details?.onboarding?.status, "draft_proposed", "the skip-review proposal proceeded");
});

// (G3 withdrawal) A withdrawn owner event never resurrects through the
// durable mirror: the latest record wins, exactly like the journal.
test("G3 withdrawal: a withdrawn owner event does not resurrect from durable state", async () => {
	const f = fixture();
	await f.emit("session_start");
	const inputId = await ownerInput(f, "继续");
	await tick();
	// Withdraw the input (panel/slash channel): terminal (BLOCKER 15).
	await f.slash(`withdraw ${inputId}`);
	await tick();
	dropOwnerInputJournal(f);
	await f.emit("session_start");
	await tick();
	const out = await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: inputId, inputEventId: inputId });
	assert.equal(out.isError, true, "the withdrawn event is not owner authority after restart");
});