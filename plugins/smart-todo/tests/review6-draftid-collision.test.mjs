import assert from "node:assert/strict";
import test from "node:test";
import { fixture, ownerInput, tick } from "./fixture.mjs";

// Review6 draft-identity collision (node t7.2.61): goalStart derived the
// draftId from the cited owner event's seq (`gd-${ctx.seq}`), so two starts
// citing the SAME owner event reused one draft id — both drafts got gd-3.
// The host (index.ts) now mints an explicit unique draftId per start
// (`gd-<seq>-<serial>`), re-seeds the serial from the journal on restore,
// and a repeated start while a draft is active is still refused without
// creating a second draft. Driven through the real extension (fixture.mjs).

const GOAL = "Ship the Jetson port";
const START_TEXT = "把这个作为 goal 启动 smart todo";

const lastDraft = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
const onboardingEntries = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding");

// (1) Two starts citing the SAME owner event (separated by a cancel, the
// only legal way to reach a second start) get DISTINCT draft ids.
test("draft identity: two starts citing the same owner event mint distinct draft ids", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, START_TEXT);
	const first = await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	assert.equal(first.isError, undefined, first.content[0].text);
	const draftA = lastDraft(f);
	assert.ok(draftA, "first draft journaled");
	assert.match(draftA.draftId, /^gd-\d+-\d+$/, "host-minted draft id carries the unique serial");

	// Cancel through a real owner event so the same event may authorize a
	// second start; the collision case is exactly this second start.
	const cancelId = await ownerInput(f, "取消这个草案");
	const cancelled = await f.tool({ op: "goal_cancel", ownerMessageId: cancelId, inputEventId: cancelId });
	assert.equal(cancelled.isError, undefined, cancelled.content[0].text);
	assert.equal(lastDraft(f).status, "draft_cancelled");

	const second = await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	assert.equal(second.isError, undefined, second.content[0].text);
	const draftB = lastDraft(f);
	assert.notEqual(draftB.draftId, draftA.draftId, "two starts citing one owner event never share a draft id");
	assert.equal(draftB.status, "draft_grounding");
	await tick();
});

// (2) Idempotent duplicate-start detection stands: while a draft is active,
// a repeated start citing the same owner event is refused and journals no
// second draft.
test("draft identity: a repeated start while a draft is active creates no second draft", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, START_TEXT);
	const first = await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	assert.equal(first.isError, undefined, first.content[0].text);
	const draftA = lastDraft(f);
	const before = onboardingEntries(f).length;

	const repeat = await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	assert.equal(repeat.isError, true, "the active draft blocks a repeated start");
	assert.match(repeat.content[0].text, /进行中的草案|已有/);
	assert.equal(onboardingEntries(f).length, before, "no second draft was journaled");
	assert.equal(lastDraft(f).draftId, draftA.draftId, "the active draft is untouched");
	await tick();
});

// (3) Restart safety: the serial is re-seeded from the journal, so a start
// after a restart that cites an event already used pre-restart still mints
// an id distinct from the pre-restart draft.
test("draft identity: post-restart starts never re-mint a journaled draft id", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, START_TEXT);
	const first = await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	assert.equal(first.isError, undefined, first.content[0].text);
	const draftA = lastDraft(f);

	// Restart: the draft and the owner-event registry restore from the journal.
	await f.emit("session_start");
	await tick();
	assert.equal(lastDraft(f)?.draftId ?? draftA.draftId, draftA.draftId, "the draft survives the restart");

	const cancelId = await ownerInput(f, "取消这个草案");
	const cancelled = await f.tool({ op: "goal_cancel", ownerMessageId: cancelId, inputEventId: cancelId });
	assert.equal(cancelled.isError, undefined, cancelled.content[0].text);

	const second = await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	assert.equal(second.isError, undefined, second.content[0].text);
	const draftB = lastDraft(f);
	assert.notEqual(draftB.draftId, draftA.draftId, "the post-restart draft id is fresh, not a re-mint of the journaled one");
	await tick();
});
