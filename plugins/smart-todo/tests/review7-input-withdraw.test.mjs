// BLOCKER 11 regression: control recomputation must not replay a QUEUED
// resume. While paused, withdrawing another queued input must not lift
// the pause — the queued resume only takes effect when the host actually
// applies it. Queued barrier inputs (pause / scope_uncertain / abort) and
// applied events keep replaying exactly as before.
import assert from "node:assert/strict";
import test from "node:test";

const I = await import("../src/input.ts");

const T0 = "2026-12-30T00:00:00Z";
const mkState = (extra = {}) => I.createInputState(I.defaultActiveControl(), extra);

function ingest(state, args) {
	const r = I.ingestInputEvent(state, args);
	assert.equal(r.added, true, `ingest ${args.eventId ?? args.seq}`);
	return r.state;
}
function apply(state, eventId) {
	const r = I.applyInputEvent(state, eventId);
	assert.equal(r.applied, true, `apply ${eventId}: ${r.reason}`);
	return r.state;
}

test("BLOCKER 11: withdrawing an unrelated queued input while paused does not apply the queued resume early", () => {
	let state = mkState();
	state = ingest(state, { eventId: "p1", seq: 1, text: "pause", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "p1");
	assert.equal(state.control.mode, "paused_by_owner");
	state = ingest(state, { eventId: "r1", seq: 2, text: "resume", messageId: "m2", arrivedAt: T0 });
	state = ingest(state, { eventId: "n1", seq: 3, text: "do work", messageId: "m3", arrivedAt: T0 });
	assert.equal(state.events.find((e) => e.eventId === "r1").state, "queued", "the resume is queued, not applied");

	const result = I.withdrawInputEvent(state, "n1");
	assert.equal(result.withdrawn, true);
	assert.equal(result.state.control.mode, "paused_by_owner", "withdrawal must not lift the pause: the queued resume was never applied");

	// The queued resume still applies normally once the host consumes it.
	const resumed = I.applyInputEvent(result.state, "r1");
	assert.equal(resumed.applied, true, resumed.reason);
	assert.equal(resumed.state.control.mode, "active");
});

test("BLOCKER 11: a queued pause still imposes its barrier through recomputation (the fix is resume-specific)", () => {
	let state = mkState();
	state = ingest(state, { eventId: "p1", seq: 1, text: "pause", messageId: "m1", arrivedAt: T0 });
	state = ingest(state, { eventId: "n1", seq: 2, text: "do work", messageId: "m2", arrivedAt: T0 });
	// Recompute through an unrelated withdrawal: the queued pause barrier
	// still replays — a queued pause blocks even when re-derived.
	const result = I.withdrawInputEvent(state, "n1");
	assert.equal(result.state.control.mode, "paused_by_owner", "a queued pause blocks even when re-derived through withdrawal");
});

test("BLOCKER 11: applied events replay unchanged; only a QUEUED resume is deferred", () => {
	let state = mkState();
	state = ingest(state, { eventId: "p1", seq: 1, text: "pause", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "p1");
	assert.equal(state.control.mode, "paused_by_owner");
	state = ingest(state, { eventId: "r1", seq: 2, text: "resume", messageId: "m2", arrivedAt: T0 });
	state = apply(state, "r1");
	assert.equal(state.control.mode, "active", "an applied resume clears the pause");
});

test("BLOCKER 11: deriveControl defers a queued resume but replays it once applied", () => {
	let state = mkState();
	state = ingest(state, { eventId: "p1", seq: 1, text: "pause", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "p1");
	state = ingest(state, { eventId: "r1", seq: 2, text: "resume", messageId: "m2", arrivedAt: T0 });
	assert.equal(I.deriveControl(state, state.events).mode, "paused_by_owner", "a queued resume does not lift the pause in a recompute");
	const applied = apply(state, "r1");
	assert.equal(I.deriveControl(applied, applied.events).mode, "active", "the same event derives active once the resume is applied");
});

test("BLOCKER 11: withdrawing the queued resume keeps the pause; watermark and budget untouched", () => {
	const budget = { judgeCalls: 3, autoActions: 2, wakesSent: 1 };
	let state = mkState({ budget });
	state = ingest(state, { eventId: "p1", seq: 1, text: "pause", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "p1");
	state = ingest(state, { eventId: "r1", seq: 2, text: "resume", messageId: "m2", arrivedAt: T0 });
	const watermarkBefore = state.inputWatermark;
	const result = I.withdrawInputEvent(state, "r1");
	assert.equal(result.withdrawn, true);
	assert.equal(result.state.control.mode, "paused_by_owner", "withdrawing the resume itself keeps the pause");
	assert.equal(result.state.inputWatermark, watermarkBefore, "watermark unchanged: no applied event was added or removed");
	assert.equal(result.state.budget, budget, "budget carried through verbatim");
	assert.equal(I.applyInputEvent(result.state, "r1").applied, false, "a withdrawn event can never be re-applied");
});

test("BLOCKER 11: normal inputs queued behind a paused ledger stay blocked while the resume is only queued", () => {
	let state = mkState();
	state = ingest(state, { eventId: "p1", seq: 1, text: "pause", messageId: "m1", arrivedAt: T0 });
	state = apply(state, "p1");
	state = ingest(state, { eventId: "r1", seq: 2, text: "resume", messageId: "m2", arrivedAt: T0 });
	state = ingest(state, { eventId: "n1", seq: 3, text: "do work", messageId: "m3", arrivedAt: T0 });
	const blocked = I.applyInputEvent(state, "n1");
	assert.equal(blocked.applied, false, "a normal input stays blocked while paused");
	assert.match(blocked.reason, /control_barrier:paused_by_owner/);
});
