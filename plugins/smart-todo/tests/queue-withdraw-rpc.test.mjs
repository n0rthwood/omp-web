// Real-SDK RPC queue-identity acceptance (node:t7.2.55.4.18).
//
// Drives the patched SDK RPC dispatch path directly on a genuine
// AgentSession: `extensionRunner.emitInput(..., "rpc", queueId)` then
// `session.steer(text, undefined, { queueId })` — exactly what
// rpc-mode.ts `dispatchOrderedUserInput` does for a `steer` command —
// and removes the second of two IDENTICAL queued messages by queueId
// through the real `session.takeQueuedMessage`. The plugin's queued
// input record for the removed queueId must withdraw through the real
// `/smart-todo withdraw` command handler, while the first admission
// stays queued. Only the judge/model call behind the plugin is stubbed,
// as in session.mjs / review5-native-reset.test.mjs.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { assertIsolatedAgentDir, buildIsolatedHome } from "../../../lib/live-verification/harness-support.mjs";

const home = buildIsolatedHome("smart-todo-queue-withdraw-rpc");
const agentDir = join(home.home, ".omp", "agent");
assertIsolatedAgentDir(agentDir);
setAgentDir(agentDir);
writeFileSync(join(agentDir, "omp-web-smart-todo.json"), JSON.stringify({ enabled: true, maxStopContinues: 2 }));

const { SessionManager, Settings, createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const { extensionEventFromSessionEvent } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/lifecycle-mirror");
const { readQueuedMessageQueueId } = await import("@oh-my-pi/pi-coding-agent/session/queued-messages");
const { createSmartTodo } = await import("../src/index.ts");

const usage = { input: 40, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 49, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
async function complete() {
	return { role: "assistant", content: [{ type: "text", text: "{}" }], api: "stub", provider: "stub", model: "judge", usage, stopReason: "stop", timestamp: Date.now() };
}
const deps = { complete, resolveModel: spec => (["@task", "@smol", "@default", "@judge"].includes(spec) ? { provider: "stub", id: "judge" } : undefined), getAuth: async () => ({ ok: true, apiKey: "test-only" }) };

const errors = [];
const sends = [];

async function start() {
	const settings = await Settings.loadIsolated({ cwd: home.cwd, agentDir, inMemory: true });
	const manager = SessionManager.create(home.cwd);
	const { session } = await createAgentSession({
		cwd: home.cwd, agentDir, settings, sessionManager: manager,
		enableMCP: false, enableLsp: false,
		extensions: [createSmartTodo({ builtin: true, deps })],
	});
	await initializeExtensions(session, {
		mode: "rpc", trackExtensionSend: s => sends.push(s),
		reportRuntimeError: e => errors.push(e), reportSendError: (_, e) => errors.push(String(e)),
	});
	assert.deepEqual(errors, []);
	return session;
}

const branch = session => session.sessionManager.getBranch();
const draftOf = session => branch(session).filter(e => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
const stateOf = session => branch(session).filter(e => e.customType === "smart-todo-state").at(-1)?.data;

async function slash(session, args) {
	const runner = session.extensionRunner;
	return runner.getCommand("smart-todo").handler(args, runner.createContext());
}

async function tool(session, input) {
	const out = await session.getToolByName("smart_todo").execute("id", input, undefined, undefined, session.extensionRunner.createContext());
	assert.equal(out.isError, undefined, out.content[0].text);
	return out;
}

/** Commit a goal so the plugin has state and `input` admissions persist as queued records. */
async function confirmGoal(session, objective) {
	await slash(session, `goal ${objective} --no-start`);
	await tool(session, { op: "goal_ground", facts: [{ claim: objective, source: "repo", locator: "goal" }], assumptions: [] });
	await tool(session, {
		op: "goal_plan",
		vision: { original: objective, successCriteria: [`${objective} ships`], constraints: [] },
		phases: [{ title: "Ship", purpose: "Ship it", acceptance: `${objective} ships` }],
		requirements: [{ text: `${objective} ships`, quote: objective }],
	});
	await tool(session, { op: "goal_review", verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
	await tool(session, { op: "goal_propose" });
	let draft = draftOf(session);
	for (let i = 0; i < 100 && draft?.status !== "draft_proposed"; i++) {
		await Bun.sleep(20);
		await tool(session, { op: "goal_propose" });
		draft = draftOf(session);
	}
	assert.equal(draft.status, "draft_proposed", JSON.stringify(draft));
	await slash(session, "confirm 确认，按这个计划开始");
	assert.ok(stateOf(session), "goal confirmed into state");
}

/** Hold the queue "busy" so steers queue instead of the idle drain delivering
 *  them. Only the streaming flag is set directly (no run is started, so the
 *  judge never fires); steer / takeQueuedMessage / clearQueue / emitInput
 *  all run the real patched SDK paths. */
function holdStreaming(session) {
	session.agent.state.isStreaming = true;
	assert.equal(session.isStreaming, true);
}

async function until(check, label, timeoutMs = 10000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await Bun.sleep(10);
	}
}

after(() => {
	rmSync(home.home, { recursive: true, force: true });
	rmSync(home.cwd, { recursive: true, force: true });
});

test("real SDK: removing the second of two identical steers by queueId keeps the first and withdraws the plugin record", { timeout: 60000 }, async () => {
	const session = await start();
	try {
		await confirmGoal(session, "Ship the queue identity fix");
		holdStreaming(session);
		const text = "identical queued instruction";
		const q1 = "host-queue-1";
		const q2 = "host-queue-2";
		// The patched rpc-mode dispatch order: plugin input admission first,
		// then the queue stamp.
		await session.extensionRunner.emitInput(text, undefined, "rpc", q1);
		await session.steer(text, undefined, { queueId: q1 });
		await session.extensionRunner.emitInput(text, undefined, "rpc", q2);
		await session.steer(text, undefined, { queueId: q2 });
		assert.equal(session.agent.peekSteeringQueue().length, 2, "both identical steers queued");
		await until(() => stateOf(session)?.inputs.filter(e => e.state === "queued").length === 2, "both admissions recorded as queued inputs");

		// Remove by queueId only: text matching would take the first.
		const removed = session.takeQueuedMessage(text, "steering", q2);
		assert.ok(removed, "second admission removed by queueId");
		assert.equal(removed.queueId, q2);
		assert.equal(removed.text, text);
		assert.equal(session.agent.peekSteeringQueue().length, 1, "first identical steer remains queued");

		// Host-side withdrawal, through the real extension command.
		await slash(session, `withdraw ${q2}`);
		await until(() => stateOf(session)?.inputs.find(e => e.eventId === q2)?.state === "withdrawn", "removed queueId withdrawn in plugin state");
		const inputs = stateOf(session).inputs.filter(e => e.eventId === q1 || e.eventId === q2);
		assert.deepEqual(Object.fromEntries(inputs.map(e => [e.eventId, e.state])), { [q1]: "queued", [q2]: "withdrawn" },
			"first admission still queued, second withdrawn");
		// clearQueue (abort_and_restore_queue) carries the surviving queueId too.
		const restored = session.clearQueue({ forInterrupt: true });
		assert.deepEqual(restored.steering.map(e => e.queueId), [q1], "abort-restore result names the surviving admission");
		assert.equal(session.agent.peekSteeringQueue().length, 0, "clearQueue emptied the steering queue");
	} finally {
		session.agent.state.isStreaming = false;
		await session.dispose();
	}
});

// Review6 BLOCKER 11: the consumption event must carry the admission's
// queueId. The queued message is stamped at admission (non-enumerable, so
// the journal stays clean) and the real session→extension mapping lifts
// the identity onto the `message_end` event the plugin consumes — two
// identical queued messages stay distinguishable at consumption time,
// where text FIFO matching cannot tell them apart.
test("real SDK: a consumed queued message's message_end event carries the original queueId", { timeout: 60000 }, async () => {
	const session = await start();
	try {
		holdStreaming(session);
		const text = "queued identity consumption";
		const qx = "host-queue-0123456789ab-7";
		// The real patched admission path: steer with a queueId.
		await session.steer(text, undefined, { queueId: qx });
		const queued = session.agent.peekSteeringQueue();
		assert.equal(queued.length, 1, "the steer queued on the real patched SDK path");
		const message = queued[0];
		// Admission stamped the non-enumerable identity onto the queued message.
		assert.equal(readQueuedMessageQueueId(message), qx, "the queued message carries its admission identity");
		// The stamp never leaks into serialized (persisted/wire) content.
		assert.equal(JSON.parse(JSON.stringify(message)).queueId, undefined, "no enumerable queueId leaks into serialization");
		// The real session→extension mapping lifts it onto the message_end event.
		const mapped = extensionEventFromSessionEvent({ type: "message_end", message }, 0);
		assert.equal(mapped.type, "message_end");
		assert.equal(mapped.queueId, qx, "the consumption event names the exact admission");
		// The detached message clone stays clean: identity rides the event.
		assert.equal(readQueuedMessageQueueId(mapped.message), undefined, "the cloned payload carries no stamp");
		// An unstamped message maps without a queueId — no guessing.
		const plain = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
		const plainMapped = extensionEventFromSessionEvent({ type: "message_end", message: plain }, 0);
		assert.ok(!("queueId" in plainMapped), "plain messages carry no queue identity");
		// Removal identity still flows through the real take path.
		const removed = session.takeQueuedMessage(text, "steering", qx);
		assert.equal(removed?.queueId, qx, "takeQueuedMessage still names the admission");
	} finally {
		session.agent.state.isStreaming = false;
		await session.dispose();
	}
});
