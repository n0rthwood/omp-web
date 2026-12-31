// #218-13 (B2f): receipt-bound owner-input commit.
//
// The authoritative commit — recordOwnerEvent authority, queued→applied,
// ledger judgment — binds at the `message_end` consumption receipt (the
// point after which the SDK has committed the message to the transcript
// and withdrawn/abandoned messages never get one), NEVER at
// `before_agent_start`, which only pre-binds. A receipt carrying a
// queueId binds by exact identity: the queueId binds even after the
// announcement window expired, and no text fallback runs while a
// queueId is present.
import assert from "node:assert/strict";
import test from "node:test";
import { started, tick } from "./fixture.mjs";

const GOAL = "Ship the Jetson port";
const LEDGER_OK = { reasoning: "No new requirement in this message.", add: [], modify: [], waive: [], answers: [] };
const ownerInputEvents = (f) => f.entries.filter((e) => e.customType === "smart-todo-owner-input").map((e) => e.data.event);

// (1) Abandon-after-prepare: input + before_agent_start fire, then the
// run is abandoned before the message is committed — no message_end
// ever arrives (abort / claim change / queue restore). The admission
// stays queued; no owner authority and no ledger judgment may exist for
// a message that never reached the transcript. A later receipt binds
// under its own identity, never the abandoned id.
test("B2f (#218-13): an abandoned prepare leaves the owner input queued — no authority, no judgment", async () => {
	const f = await started({}, GOAL);
	await tick();
	const TXT = "继续推进";
	await f.emit("input", { type: "input", text: TXT, source: "rpc", queueId: "QA" });
	await f.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: TXT, systemPrompt: [], queueId: "QA" });
	await tick(12);
	assert.equal(ownerInputEvents(f).some((e) => e.text === TXT), false, "no owner authority for a message that never reached the transcript");
	assert.equal(f.state().inputs.find((e) => e.eventId === "QA")?.state, "queued", "the admission record stays queued");
	assert.equal(f.calls.filter((c) => c.kind === "ledger").length, 0, "no ledger judgment was dispatched");
	// The abandoned run's pre-binding must not resurrect: the next
	// queueId-less receipt binds under its own identity.
	const NEXT = "换一个话题";
	await f.emit("input", { type: "input", text: NEXT, source: "rpc" });
	await f.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: NEXT, systemPrompt: [] });
	const msg = { role: "user", content: NEXT };
	f.entries.push({ type: "message", message: msg });
	await f.emit("message_end", { type: "message_end", message: msg });
	await tick(12);
	assert.ok(ownerInputEvents(f).some((e) => e.text === NEXT), "the next owner input is recorded at its receipt");
	assert.ok(!ownerInputEvents(f).some((e) => e.inputEventId === "QA"), "the abandoned id is never recorded");
	assert.equal(f.state().inputs.find((e) => e.eventId === "QA")?.state, "queued", "QA stays queued — never applied by the abandoned run");
});

// (2) Consume q2 of two identical queued inputs whose announcements have
// BOTH expired: the receipt's queueId binds unconditionally past the
// 120 s window — no text-FIFO fallback while a queueId is present. q2
// is applied; q1 stays queued and untouched.
test("B2f (#218-13): an expired announcement still binds by queueId at the receipt", async () => {
	const f = await started({ judge: () => LEDGER_OK }, GOAL);
	await tick();
	const TXT = "继续推进";
	await f.emit("input", { type: "input", text: TXT, source: "rpc", queueId: "QA" });
	await f.emit("input", { type: "input", text: TXT, source: "rpc", queueId: "QB" });
	// Expire both announcements (the window is 120 s).
	f.clock.t += 200_000;
	await f.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: TXT, systemPrompt: [], queueId: "QB" });
	const msg = { role: "user", content: TXT };
	f.entries.push({ type: "message", message: msg });
	await f.emit("message_end", { type: "message_end", message: msg, queueId: "QB" });
	await tick(12);
	assert.equal(f.state().inputs.find((e) => e.eventId === "QB")?.state, "applied", "the consumed admission is applied at the receipt");
	assert.equal(f.state().inputs.find((e) => e.eventId === "QA")?.state, "queued", "the sibling admission stays queued");
	assert.equal(ownerInputEvents(f).some((e) => e.text === TXT && e.inputEventId === "QB"), true, "authority is recorded under the consumed queueId");
	assert.equal(ownerInputEvents(f).some((e) => e.text === TXT && e.inputEventId === "QA"), false, "the sibling was never bound");
	assert.ok(f.state().obligations.some((o) => o.kind === "ledger" && o.subjectKey === "ledger:QB"), "the ledger judgment is bound to the consumed input identity");
});

// (3) The synchronous ordering guarantee is intentionally dropped: the
// run start does NOT wait for the first ledger judgment. With the
// judgment held open, before_agent_start returns immediately and the
// judgment is dispatched fire-and-forget from the message_end receipt.
// (Old code: this prompt() hangs — the run start awaited a 20 s ledger
// race that never resolves under the fixture's manual timers.)
test("B2f (#218-13): the run start does not block on the ledger judgment — the receipt dispatches it fire-and-forget", async () => {
	const held = Promise.withResolvers();
	const f = await started({ judge: (kind) => kind === "ledger" ? held.promise : undefined }, GOAL);
	await tick();
	const TXT = "Also measure the power draw.";
	await f.prompt(TXT);
	await tick(12);
	assert.ok(f.calls.some((c) => c.kind === "ledger"), "the ledger judgment was dispatched from the consumption receipt");
	assert.ok(ownerInputEvents(f).some((e) => e.text === TXT), "the receipt recorded the owner authority");
	assert.equal(f.state().inputs.find((e) => e.text === TXT)?.state, "applied", "the receipt applied the owner input");
	held.resolve(LEDGER_OK);
	await tick(12);
}, { timeout: 20_000 });