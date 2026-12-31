// Review6 G2 independent verification (node:t7.2.61): host/transport/SDK
// queue identity — BLOCKERs 10/11/12.
//
// G2-A (BLOCKER 10): a queued message past the 1 KiB tap prefix produced a
//   response frame past the prefix too; before the QUEUE_RESPONSE_COMMANDS
//   exemption the transport tap never decoded it, so web-compat never saw the
//   removal/restore proof and the plugin withdrawal
//   (`/smart-todo withdraw <queueId>`) was skipped. Driven here through a
//   REAL session transport (the size-gated decode path) feeding a REAL
//   web-compat: >1 KiB responses for remove_queued_message /
//   promote_queued_message / abort_and_restore_queue / steer / follow_up must
//   be decoded in full and the withdrawal (or the equivalent host resolution)
//   must run. Unrelated large frames must stay OUT of the decode path.
// G2-B (BLOCKER 12): the host queueId must be unique across a simulated host
//   restart (per-instance random prefix) and deterministic within one
//   instance (serial).
// G2-C (BLOCKER 10, SDK side): the patched SDK's response trimming
//   (fitRemoveQueuedMessageResponse / fitAbortAndRestoreQueueResponse — the
//   exact functions the RPC handler calls with frameEncoder.maxIntactFrameBytes)
//   must preserve {removed, queueId} / {text, queueId} identity at every
//   fitting stage, including oversized-text identity stubs.
//
// Individually runnable:
//   bun test plugins/smart-todo/tests/review6-queue-transport.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "../../../ops/session-host/web-compat.ts";
import { fitRemoveQueuedMessageResponse, fitAbortAndRestoreQueueResponse } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";

// ---------------------------------------------------------------------------
// Harness: a real web-compat over a stub session/transport (queue-admission
// capture), plus a REAL session transport whose outbound tap feeds it — the
// exact size-gated decode path (TAP_PREFIX_BYTES / OUTBOUND_FULL_FRAME_TYPES /
// QUEUE_RESPONSE_COMMANDS) under test. The SDK side is simulated by writing
// response lines into the transport's stdout adapter.
// ---------------------------------------------------------------------------

function makeCompat(t, { commands = {} } = {}) {
	const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
	const runDir = mkdtempSync(join(tmpdir(), "review6-queue-transport-"));
	process.env.OMP_WEB_HOST_RUN_DIR = runDir;
	const frames = [];
	const forwarded = [];
	const settings = {
		revision: 0,
		valueCache: [],
		warnState: { invalid: new Map(), items: new Map() },
		rawValue: () => undefined,
		reloadFromDisk: async () => {},
	};
	const sessionManager = {
		getEntries: () => [],
		appendCustomEntry: (customType, data) => ({ type: "custom", customType, data }),
		getHeader: () => ({ id: "review6-session", cwd: runDir, timestamp: new Date().toISOString() }),
		getSessionName: () => undefined,
		getSessionFile: () => "",
		buildSessionContext: () => ({ messages: [] }),
	};
	const session = {
		agent: { state: { messages: [], systemPrompt: "", thinkingLevel: "off" } },
		extensionRunner: {
			getRegisteredCommands: () => [],
			getCommand: (name) => commands[name],
			createCommandContext: () => ({}),
			runScoped: (fn) => fn(),
		},
		isStreaming: false,
		isCompacting: false,
		isBashRunning: false,
		autoCompactionEnabled: true,
		autoRetryEnabled: true,
		queuedMessageCount: 0,
		steeringMode: "one-at-a-time",
		followUpMode: "one-at-a-time",
		interruptMode: "immediate",
		sessionName: undefined,
		wakeSources: undefined,
		systemPrompt: [],
		messages: [],
		model: null,
		getContextUsage: () => null,
		getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: [] }),
		getTodoPhases: () => [],
		getPlanModeState: () => undefined,
		isFastModeEnabled: () => false,
		getUsageLimitState: () => null,
		getGoalModeState: () => null,
		goalRuntime: undefined,
		tokenRate: { rate: () => null },
		sessionId: "review6-session",
		sessionFile: "",
		sessionManager,
		settings,
	};
	const compat = createWebCompat({
		session,
		sessionManager,
		settings,
		cwd: runDir,
		transport: {
			emitHostFrame: (frame) => frames.push(frame),
			forwardToSdk: (frame) => forwarded.push(frame),
			hasOpenPrompt: () => false,
			releasePrompt: () => {},
			currentSeq: () => 0,
			socketPath: join(runDir, "review6.sock"),
			socketKey: "review6",
		},
		eventBus: { on: () => () => {} },
		getDecoration: () => undefined,
		onShutdown: () => {},
	});
	t.after(() => {
		compat.dispose();
		if (savedRunDir === undefined) delete process.env.OMP_WEB_HOST_RUN_DIR;
		else process.env.OMP_WEB_HOST_RUN_DIR = savedRunDir;
		rmSync(runDir, { recursive: true, force: true });
	});
	compat.handleOutboundFrame({ type: "available_commands_update", commands: [] });
	return { compat, frames, forwarded };
}

let tapCounter = 0;
async function makeTap(t, compat, onDecoded) {
	const { createSessionTransport } = await import("../../../ops/session-host/transport.ts");
	const transport = await createSessionTransport({
		sessionId: `tap-review6-g2-${Date.now()}-${++tapCounter}`,
		helloSessionId: `real-tap-review6-g2-${Date.now()}-${tapCounter}`,
		sessionFile: "",
		cwd: process.env.OMP_WEB_HOST_RUN_DIR,
		onFrame: () => {},
		onOutboundFrame: (frame) => { onDecoded?.(frame); compat.handleOutboundFrame(frame); },
	});
	t.after(async () => { try { await transport.close(); } catch { /* run dir already gone */ } });
	return transport;
}

/** web-compat wired to a real transport tap, with the plugin's `/smart-todo`
 *  command stubbed to capture withdrawal invocations. */
async function harness(t) {
	const calls = [];
	const { compat, frames, forwarded } = makeCompat(t, {
		commands: { "smart-todo": { extensionPath: "test", handler: async (args) => { calls.push(args); } } },
	});
	const decoded = [];
	const transport = await makeTap(t, compat, (frame) => decoded.push(frame));
	return { calls, decoded, transport, compat, frames, forwarded };
}

const sdkLine = (frame) => `${JSON.stringify(frame)}\n`;

async function until(predicate, what) {
	const deadline = Date.now() + 3000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}

// ---------------------------------------------------------------------------
// G2-A: >1 KiB queue responses are decoded in full; withdrawal runs
// ---------------------------------------------------------------------------

test("G2/B10 remove: a >1KiB removal response through the real tap is decoded in full and the withdrawal runs", async (t) => {
	const h = await harness(t);
	const bigText = "x".repeat(1200);
	// 1) Admission of a >1KiB queued message.
	h.compat.handleInboundFrame({ type: "steer", id: "q1", message: bigText });
	await until(() => h.forwarded.length === 1, "steer forwarded");
	const queueId = h.forwarded[0].queueId;
	assert.equal(h.transport.stdoutAdapter.write(sdkLine({ id: "q1", type: "response", command: "steer", success: true, data: null })), true);
	// 2) Removal by exact identity.
	h.compat.handleInboundFrame({ type: "remove_queued_message", id: "rm1", message: bigText, queue: "steering", queueId });
	await until(() => h.forwarded.length === 2, "removal forwarded");
	assert.equal(h.forwarded[1].type, "remove_queued_message");
	assert.equal(h.forwarded[1].queueId, queueId, "the removal names the exact admission");
	// 3) The SDK's fitted removal response for a >1KiB message exceeds the
	// tap prefix: before the QUEUE_RESPONSE_COMMANDS exemption the host never
	// observed it and the plugin withdrawal was skipped.
	const line = sdkLine({ id: "rm1", type: "response", command: "remove_queued_message", success: true, data: { removed: true, queueId, text: bigText } });
	assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
	assert.equal(h.transport.stdoutAdapter.write(line), true);
	// 4) The tap decoded it in full and the withdrawal ran for the exact id.
	await until(() => h.calls.length === 1, "plugin withdrawal invoked through the tap");
	assert.deepEqual(h.calls, [`withdraw ${queueId}`], "the exact admission is withdrawn");
	const seen = h.decoded.find((f) => f && f.command === "remove_queued_message");
	assert.ok(seen, "the >1KiB response was decoded by the tap");
	assert.deepEqual(seen.data, { removed: true, queueId, text: bigText }, "the full body survived the decode");
	const status = h.frames.filter((f) => f.type === "queued_message_status").at(-1);
	assert.equal(status.status, "removed");
	assert.equal(status.queueId, queueId);
	assert.deepEqual(status.restorable, { queueId, message: bigText, queue: "steering" });
	// 5) The admission is consumed: a later removal of the same queueId is
	// not_found and withdraws nothing again.
	h.compat.handleInboundFrame({ type: "remove_queued_message", id: "rm2", message: bigText, queue: "steering", queueId });
	await until(() => h.forwarded.length === 3, "second removal forwarded");
	h.compat.handleOutboundFrame({ type: "response", id: "rm2", command: "remove_queued_message", success: true, data: { removed: false } });
	await Bun.sleep(10);
	assert.equal(h.calls.length, 1, "no duplicate withdrawal");
	assert.equal(h.frames.filter((f) => f.type === "queued_message_status").at(-1).status, "not_found");
});

test("G2/B10 promote: a >1KiB promotion response is decoded in full; promoted status published, admission retained", async (t) => {
	const h = await harness(t);
	h.compat.handleInboundFrame({ type: "follow_up", id: "f1", message: "later instruction" });
	await until(() => h.forwarded.length === 1, "follow_up forwarded");
	const queueId = h.forwarded[0].queueId;
	assert.equal(h.transport.stdoutAdapter.write(sdkLine({ id: "f1", type: "response", command: "follow_up", success: true, data: null })), true);
	h.compat.handleInboundFrame({ type: "promote_queued_message", id: "pm1", message: "later instruction", queueId });
	await until(() => h.forwarded.length === 2, "promote forwarded");
	assert.equal(h.forwarded[1].type, "promote_queued_message");
	assert.equal(h.forwarded[1].queueId, queueId);
	// A >1KiB promote response: the padded body stands in for any oversized
	// response body — the decode gate is per-command, and the host must see
	// the full frame to publish the promoted receipt.
	const line = sdkLine({ id: "pm1", type: "response", command: "promote_queued_message", success: true, data: { promoted: true, note: "y".repeat(1200) } });
	assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
	assert.equal(h.transport.stdoutAdapter.write(line), true);
	await until(() => h.frames.some((f) => f.type === "queued_message_status" && f.status === "promoted"), "promoted status published");
	const seen = h.decoded.find((f) => f && f.command === "promote_queued_message");
	assert.ok(seen, "the >1KiB promote response was decoded by the tap");
	assert.equal(seen.data.promoted, true);
	assert.equal(seen.data.note.length, 1200, "the full body survived the decode");
	const status = h.frames.filter((f) => f.type === "queued_message_status").at(-1);
	assert.equal(status.status, "promoted");
	assert.equal(status.queueId, queueId);
	assert.deepEqual(h.calls, [], "promotion withdraws nothing (the message moves to steering)");
	// The admission is retained after promotion: a later removal by the same
	// queueId still names it exactly.
	h.compat.handleInboundFrame({ type: "remove_queued_message", id: "rm1", message: "later instruction", queue: "followUp", queueId });
	await until(() => h.forwarded.length === 3, "removal after promotion forwarded");
	assert.equal(h.forwarded[2].queueId, queueId, "the promoted admission is still withdrawable by identity");
});

test("G2/B10 abort_and_restore: a >1KiB restore response is decoded in full; every restored entry is withdrawn by identity", async (t) => {
	const h = await harness(t);
	const bigText = "z".repeat(1200);
	// Two IDENTICAL steering texts + one follow-up: only queue identity tells
	// the first two apart.
	h.compat.handleInboundFrame({ type: "steer", id: "a1", message: bigText });
	h.compat.handleInboundFrame({ type: "steer", id: "a2", message: bigText });
	h.compat.handleInboundFrame({ type: "follow_up", id: "a3", message: "later" });
	await until(() => h.forwarded.length === 3, "admissions forwarded");
	const [q1, q2, q3] = h.forwarded.map((f) => f.queueId);
	assert.notEqual(q1, q2);
	assert.equal(h.transport.stdoutAdapter.write(sdkLine({ id: "a1", type: "response", command: "steer", success: true, data: null })), true);
	assert.equal(h.transport.stdoutAdapter.write(sdkLine({ id: "a2", type: "response", command: "steer", success: true, data: null })), true);
	assert.equal(h.transport.stdoutAdapter.write(sdkLine({ id: "a3", type: "response", command: "follow_up", success: true, data: null })), true);
	h.compat.handleInboundFrame({ type: "abort_and_restore_queue", id: "ar1" });
	await until(() => h.forwarded.some((f) => f.type === "abort_and_restore_queue"), "abort forwarded");
	const line = sdkLine({ id: "ar1", type: "response", command: "abort_and_restore_queue", success: true, data: {
		steering: [{ text: bigText, queueId: q1 }, { text: bigText, queueId: q2 }],
		followUp: [{ text: "later", queueId: q3 }],
	} });
	assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
	assert.equal(h.transport.stdoutAdapter.write(line), true);
	await until(() => h.calls.length === 3, "all restored admissions withdrawn through the tap");
	assert.deepEqual(h.calls, [`withdraw ${q1}`, `withdraw ${q2}`, `withdraw ${q3}`], "steering then follow-up, by exact identity");
	const seen = h.decoded.find((f) => f && f.command === "abort_and_restore_queue");
	assert.ok(seen, "the >1KiB restore response was decoded by the tap");
	assert.deepEqual(seen.data.steering.map((e) => e.queueId), [q1, q2], "both identical texts stay distinguishable in the decoded frame");
	const restored = h.frames.filter((f) => f.type === "queued_message_status" && f.status === "restored");
	assert.deepEqual(restored.map((f) => [f.kind, f.queueId]), [["steer", q1], ["steer", q2], ["follow_up", q3]]);
});

test("G2/B10 steer/follow_up: >1KiB admission responses are decoded in full; queued/failed receipts published", async (t) => {
	const h = await harness(t);
	h.compat.handleInboundFrame({ type: "steer", id: "s1", message: "queued instruction" });
	await until(() => h.forwarded.length === 1, "steer forwarded");
	const q1 = h.forwarded[0].queueId;
	// The padded body stands in for any oversized admission response; the
	// decode gate is per-command.
	const steerLine = sdkLine({ id: "s1", type: "response", command: "steer", success: true, data: { queued: true, echo: "x".repeat(1200) } });
	assert.ok(Buffer.byteLength(steerLine) > 1024, "fixture must exceed the 1 KiB tap prefix");
	assert.equal(h.transport.stdoutAdapter.write(steerLine), true);
	await until(() => h.frames.some((f) => f.type === "queued_message_status" && f.status === "queued"), "queued receipt");
	const seenSteer = h.decoded.find((f) => f && f.command === "steer");
	assert.ok(seenSteer, "the >1KiB steer response was decoded by the tap");
	assert.equal(seenSteer.data.echo.length, 1200, "the full body survived the decode");
	const queuedStatus = h.frames.filter((f) => f.type === "queued_message_status" && f.status === "queued").at(-1);
	assert.equal(queuedStatus.queueId, q1, "the receipt names the admission");
	// A failed follow_up admission with a long error string also exceeds the
	// prefix: the failed receipt must still reach the client.
	h.compat.handleInboundFrame({ type: "follow_up", id: "f1", message: "another" });
	await until(() => h.forwarded.length === 2, "follow_up forwarded");
	const q2 = h.forwarded[1].queueId;
	const failLine = sdkLine({ id: "f1", type: "response", command: "follow_up", success: false, error: "e".repeat(1200) });
	assert.ok(Buffer.byteLength(failLine) > 1024, "fixture must exceed the 1 KiB tap prefix");
	assert.equal(h.transport.stdoutAdapter.write(failLine), true);
	await until(() => h.frames.some((f) => f.type === "queued_message_status" && f.status === "failed"), "failed receipt");
	const seenFail = h.decoded.find((f) => f && f.command === "follow_up");
	assert.ok(seenFail, "the >1KiB follow_up response was decoded by the tap");
	const failedStatus = h.frames.filter((f) => f.type === "queued_message_status" && f.status === "failed").at(-1);
	assert.equal(failedStatus.queueId, q2);
	assert.equal(failedStatus.error.length, 1200, "the full error body survived the decode");
});

test("G2/B10 narrow gate: unrelated >1KiB responses stay out of the decode path", async (t) => {
	const h = await harness(t);
	const other = sdkLine({ id: "g1", type: "response", command: "get_state", success: true, data: { blob: "y".repeat(1200) } });
	assert.ok(Buffer.byteLength(other) > 1024);
	assert.equal(h.transport.stdoutAdapter.write(other), true);
	const bigMessage = sdkLine({ type: "message_update", message: { role: "assistant", content: "m".repeat(2000) } });
	assert.ok(Buffer.byteLength(bigMessage) > 1024);
	assert.equal(h.transport.stdoutAdapter.write(bigMessage), true);
	await Bun.sleep(20);
	assert.deepEqual(h.decoded, [], "no large non-queue frame is decoded");
	assert.equal(h.calls.length, 0, "no withdrawal from unrelated frames");
	assert.deepEqual(h.frames.filter((f) => f.type === "queued_message_status"), []);
});

// ---------------------------------------------------------------------------
// G2-B: queue identity uniqueness across host restarts
// ---------------------------------------------------------------------------

test("G2/B12: queue ids are unique across a host restart and deterministic within one instance", async (t) => {
	// Two web-compat instances = two consecutive host lifetimes. The plugin
	// persists owner-input records keyed by queueId across restarts, so a
	// reused id would re-apply the previous instance's withdrawn record.
	const first = makeCompat(t);
	const restarted = makeCompat(t);
	first.compat.handleInboundFrame({ type: "steer", id: "s1", message: "same text" });
	restarted.compat.handleInboundFrame({ type: "steer", id: "s1", message: "same text" });
	await until(() => first.forwarded.length === 1 && restarted.forwarded.length === 1, "both steers forwarded");
	assert.notEqual(first.forwarded[0].queueId, restarted.forwarded[0].queueId, "a restarted host never reuses the previous instance's queue id");
	assert.match(first.forwarded[0].queueId, /^host-queue-[0-9a-f]{10}-1$/, "instance-prefixed, deterministic serial");
	assert.match(restarted.forwarded[0].queueId, /^host-queue-[0-9a-f]{10}-1$/, "same serial shape in the new instance, different prefix");
	// Within one instance the serial increments; across the restart the ids
	// stay distinct for good.
	first.compat.handleInboundFrame({ type: "steer", id: "s2", message: "other" });
	restarted.compat.handleInboundFrame({ type: "steer", id: "s2", message: "other" });
	await until(() => first.forwarded.length === 2 && restarted.forwarded.length === 2, "second steers forwarded");
	assert.notEqual(first.forwarded[0].queueId, first.forwarded[1].queueId);
	assert.notEqual(restarted.forwarded[0].queueId, restarted.forwarded[1].queueId);
	assert.match(first.forwarded[1].queueId, /^host-queue-[0-9a-f]{10}-2$/);
	const all = [first.forwarded[0].queueId, first.forwarded[1].queueId, restarted.forwarded[0].queueId, restarted.forwarded[1].queueId];
	assert.equal(new Set(all).size, 4, "all four admissions carry distinct identities");
	// follow_up admissions share the same per-instance prefix and serial.
	first.compat.handleInboundFrame({ type: "follow_up", id: "f1", message: "later" });
	await until(() => first.forwarded.length === 3, "follow_up forwarded");
	assert.match(first.forwarded[2].queueId, /^host-queue-[0-9a-f]{10}-3$/, "one serial across steer/follow_up of one instance");
});

// ---------------------------------------------------------------------------
// G2-C: SDK response trimming preserves queue identity
// ---------------------------------------------------------------------------

test("G2/B10 SDK: fitRemoveQueuedMessageResponse preserves {removed, queueId} identity at every fitting stage", () => {
	const qid = "host-queue-abc123def4-7";
	// Fits whole: text + identity.
	const full = fitRemoveQueuedMessageResponse("rm1", { text: "short instruction", queueId: qid }, 1e9);
	assert.deepEqual(full.data, { removed: true, queueId: qid, text: "short instruction" });
	// Oversized without images: the identity survives, the text is dropped.
	const big = fitRemoveQueuedMessageResponse("rm1", { text: "x".repeat(4000), queueId: qid }, 256);
	assert.deepEqual(big.data, { removed: true, queueId: qid }, "identity-only fallback keeps the admission named");
	// Oversized with images: images dropped first, then identity-only.
	const withImages = fitRemoveQueuedMessageResponse("rm1", { text: "t".repeat(500), queueId: qid, images: [{ type: "image", data: "z".repeat(2000) }] }, 256);
	assert.deepEqual(withImages.data, { removed: true, queueId: qid });
	// Images-only overflow (text fits): imagesDropped, identity + text kept.
	const imagesDropped = fitRemoveQueuedMessageResponse("rm1", { text: "small", queueId: qid, images: [{ type: "image", data: "z".repeat(2000) }] }, 256);
	assert.equal(imagesDropped.data.imagesDropped, true);
	assert.equal(imagesDropped.data.images, undefined);
	assert.equal(imagesDropped.data.queueId, qid);
	assert.equal(imagesDropped.data.text, "small");
	// richText survives when it fits.
	const rich = fitRemoveQueuedMessageResponse("rm1", { text: "t", queueId: qid, richText: [{ type: "text", text: "t" }] }, 1e9);
	assert.deepEqual(rich.data.richText, [{ type: "text", text: "t" }]);
	// Nothing removed: no identity is fabricated.
	assert.deepEqual(fitRemoveQueuedMessageResponse("rm1", undefined, 1e9).data, { removed: false });
});

test("G2/B10 SDK: fitAbortAndRestoreQueueResponse keeps every queueId through every fitting stage", () => {
	const qa = "host-queue-aaa1112222-1";
	const qb = "host-queue-aaa1112222-2";
	// Fits whole: every entry names its admission.
	const full = fitAbortAndRestoreQueueResponse("ar1", {
		steering: [{ text: "first", queueId: qa }],
		followUp: [{ text: "second", queueId: qb }],
	}, 1e9);
	assert.deepEqual(full.data.steering, [{ text: "first", queueId: qa }]);
	assert.deepEqual(full.data.followUp, [{ text: "second", queueId: qb }]);
	// Images dropped first: identities kept.
	const noImages = fitAbortAndRestoreQueueResponse("ar1", {
		steering: [{ text: "first", queueId: qa, images: [{ type: "image", data: "z".repeat(2000) }] }],
		followUp: [],
	}, 256);
	assert.equal(noImages.data.imagesDropped, true);
	assert.deepEqual(noImages.data.steering, [{ text: "first", queueId: qa }]);
	// Oversized text: the identity stub keeps the admission named even when
	// its text cannot fit (the host withdraws by identity, never by text).
	const oversized = fitAbortAndRestoreQueueResponse("ar1", {
		steering: [{ text: "a".repeat(40), queueId: qa }, { text: "b".repeat(4000), queueId: qb }],
		followUp: [],
	}, 512);
	assert.equal(oversized.data.truncated, true);
	assert.equal(oversized.data.steering.length, 2, "the oversized entry is not silently dropped");
	assert.deepEqual(oversized.data.steering[0], { text: "a".repeat(40), queueId: qa });
	assert.deepEqual(oversized.data.steering[1], { text: "", queueId: qb }, "oversized entry degrades to its identity");
	// An identity-less overflow entry ends the listing (no fabricated ids).
	const endsAtIdentityLess = fitAbortAndRestoreQueueResponse("ar1", {
		steering: [{ text: "a".repeat(200), queueId: qa }, { text: "b".repeat(200) }],
		followUp: [],
	}, 512);
	assert.equal(endsAtIdentityLess.data.truncated, true);
	assert.equal(endsAtIdentityLess.data.steering.length, 1);
	assert.equal(endsAtIdentityLess.data.steering[0].queueId, qa);
});