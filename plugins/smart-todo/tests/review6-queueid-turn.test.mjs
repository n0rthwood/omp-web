// Review6 BLOCKER 11 end-to-end (node:t7.2.61.5): REAL AgentSession turns
// consuming queued/steered messages.
//
// queue-withdraw-rpc.test.mjs proves the session→extension mapping lifts the
// admission stamp onto message_end by calling extensionEventFromSessionEvent
// DIRECTLY with a synthetic event. This file drives a genuine agent turn
// instead: the real loop dequeues the queued steer (the loop pushes the same
// stamped message object), the real mapping lifts the identity, and the real
// plugin handler consumes it. It proves:
//
// (a) the `message_end` extension event emitted when a queued message is
//     consumed carries the same `queueId` (host-queue-…) assigned at
//     admission; a normal (unqueued) message's `message_end` carries no such
//     field — the field is absent, not undefined-valued.
// (b) with two IDENTICAL messages queued and one withdrawn, the plugin's
//     pending-input consumption binds to the surviving admission's queueId —
//     text-FIFO order cannot tell identical messages apart.
//
// Only the judge/model call behind the plugin is stubbed (the legacyJudge
// bridge, as in session.mjs); the agent loop, queue admission stamping, the
// extension event mapping and every plugin handler are the real ones.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { assertIsolatedAgentDir, buildIsolatedHome } from "../../../lib/live-verification/harness-support.mjs";
import { legacyJudge, questionOf } from "./legacy-judge.mjs";

const home = buildIsolatedHome("smart-todo-review6-queueid-turn");
const agentDir = join(home.home, ".omp", "agent");
assertIsolatedAgentDir(agentDir);
setAgentDir(agentDir);
writeFileSync(join(agentDir, "omp-web-smart-todo.json"), JSON.stringify({ enabled: true, maxStopContinues: 2 }));

const { SessionManager, Settings, createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const { createAssistantMessageEventStream } = await import("@oh-my-pi/pi-ai");
const { createSmartTodo } = await import("../src/index.ts");

const usage = { input: 40, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 49, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
// The judge: a scripted stand-in for the model call, nothing else is stubbed.
function script(kind) {
	if (kind === "ledger") return { reasoning: "Fixture.", add: [], modify: [], waive: [], answers: [] };
	if (kind === "stop") return { verdict: "done", reasoning: "Nothing further in this fixture.", gaps: [], decisions: [] };
	return { reasoning: "nothing" };
}
const answer = legacyJudge(script);
async function complete(_model, context) {
	const system = context.systemPrompt.join("\n");
	const user = context.messages[0].content;
	const question = questionOf(user);
	const kind = system.includes("Maintain the requirements ledger") ? "ledger" : system.includes("review the initial plan") ? "plan" : question ? question.type : "other";
	const output = await answer(kind, user, {});
	return { role: "assistant", content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }], api: "stub", provider: "stub", model: "judge", usage, stopReason: "stop", timestamp: Date.now() };
}
const deps = { complete, resolveModel: spec => (["@task", "@smol", "@default", "@judge"].includes(spec) ? { provider: "stub", id: "judge" } : undefined), getAuth: async () => ({ ok: true, apiKey: "test-only" }) };

const errors = [];
const sends = [];

async function start(captureExtension) {
	const settings = await Settings.loadIsolated({ cwd: home.cwd, agentDir, inMemory: true });
	const manager = SessionManager.create(home.cwd);
	const { session } = await createAgentSession({
		cwd: home.cwd, agentDir, settings, sessionManager: manager,
		enableMCP: false, enableLsp: false,
		extensions: [createSmartTodo({ builtin: true, deps }), captureExtension],
	});
	await initializeExtensions(session, {
		mode: "rpc", trackExtensionSend: s => sends.push(s),
		reportRuntimeError: e => errors.push(e), reportSendError: (_, e) => errors.push(String(e)),
	});
	assert.deepEqual(errors, []);
	return session;
}

const branch = session => session.sessionManager.getBranch();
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
	let draft = branch(session).filter(e => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	for (let i = 0; i < 100 && draft?.status !== "draft_proposed"; i++) {
		await Bun.sleep(20);
		await tool(session, { op: "goal_propose" });
		draft = branch(session).filter(e => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
	}
	assert.equal(draft.status, "draft_proposed", JSON.stringify(draft));
	await slash(session, "confirm 确认，按这个计划开始");
	assert.ok(stateOf(session), "goal confirmed into state");
}

async function until(check, label, timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await Bun.sleep(10);
	}
}

function textOfMessage(message) {
	if (!message) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.filter(part => part && part.type === "text").map(part => part.text).join("");
	return "";
}

/** A second, plain extension that observes the EXACT mapped extension events
 *  the plugin consumes (same extensionEventFromSessionEvent output). */
function captureExtensionFor(captured) {
	return (pi) => {
		pi.on("message_end", (event) => {
			captured.push({
				kind: "message_end",
				role: event.message?.role,
				text: textOfMessage(event.message),
				queueId: "queueId" in event && typeof event.queueId === "string" ? event.queueId : undefined,
				hasQueueIdKey: "queueId" in event,
			});
		});
		pi.on("before_agent_start", (event) => {
			captured.push({ kind: "before_agent_start", reason: event.reason, prompt: typeof event.prompt === "string" ? event.prompt : undefined, queueId: "queueId" in event && typeof event.queueId === "string" ? event.queueId : undefined, hasQueueIdKey: "queueId" in event });
		});
	};
}

function deferred() {
	let resolve;
	const promise = new Promise((r) => { resolve = r; });
	return { promise, resolve };
}

/** The real agent loop with a scripted offline model: every model call waits
 *  on a gate the test controls, so steers are admitted while the run is
 *  genuinely active and get queued; releasing the gate lets the loop reach
 *  its turn boundary and consume them. Only the transport is stubbed — queue
 *  admission, the turn boundary, the steering dequeue and every extension
 *  event are the real ones. */
async function gatedOffline(session, gate) {
	session.modelRegistry.registerProvider("qturn209", {
		api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-only-key",
		models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	});
	const modelState = { calls: 0, gateOpen: false };
	session.agent.streamFn = (model) => {
		modelState.calls++;
		const stream = createAssistantMessageEventStream();
		const message = {
			role: "assistant", content: [{ type: "text", text: `Turn ${modelState.calls} complete.` }],
			api: model.api, provider: model.provider, model: model.id,
			usage: { input: 8, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop", timestamp: Date.now(),
		};
		const finish = () => { stream.push({ type: "done", reason: "stop", message }); stream.end(); };
		if (modelState.gateOpen) queueMicrotask(finish);
		else void gate.promise.then(finish);
		return stream;
	};
	await session.setModelTemporary(session.modelRegistry.find("qturn209", "fixture"));
	return modelState;
}

after(() => {
	rmSync(home.home, { recursive: true, force: true });
	rmSync(home.cwd, { recursive: true, force: true });
});

test("real turn: the consumed queued steer's message_end carries its admission queueId; unstamped paths carry none", { timeout: 120000 }, async () => {
	const captured = [];
	const session = await start(captureExtensionFor(captured));
	const gate = deferred();
	let modelState;
	try {
		await confirmGoal(session, "Ship the queue identity turn");
		modelState = await gatedOffline(session, gate);
		const TEXT = "identical queued steer for the real turn";
		const PROMPT = "initial instruction for the real turn";
		const q1 = "host-queue-turn-a1";
		const q2 = "host-queue-turn-b2";
		const promptDone = session.prompt(PROMPT).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
		await until(() => modelState.calls >= 1, "the run's first model call to start");
		// The patched rpc-mode dispatch order (dispatchOrderedUserInput):
		// plugin input admission first, then the queue stamp.
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", q1);
		await session.steer(TEXT, undefined, { queueId: q1 });
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", q2);
		await session.steer(TEXT, undefined, { queueId: q2 });
		assert.equal(session.agent.peekSteeringQueue().length, 2, "both identical steers queued");
		await until(() => stateOf(session)?.inputs.filter(e => e.state === "queued").length === 2, "both admissions recorded");
		// Withdraw the SECOND admission: SDK-side removal by queueId plus the
		// plugin-side withdrawal, exactly as the host does.
		const removed = session.takeQueuedMessage(TEXT, "steering", q2);
		assert.ok(removed && removed.queueId === q2, "second admission removed by queueId");
		await slash(session, `withdraw ${q2}`);
		await until(() => stateOf(session)?.inputs.find(e => e.eventId === q2)?.state === "withdrawn", "withdrawal recorded");
		assert.equal(session.agent.peekSteeringQueue().length, 1, "only the first steer remains queued");
		// Release the run: the loop reaches its turn boundary, dequeues the
		// queued steer and emits its message_end through the real mapping.
		modelState.gateOpen = true;
		gate.resolve();
		const settled = await promptDone;
		assert.ok(settled.ok, `the run settled: ${settled.error}`);
		await session.waitForIdle();
		// (a) The consumed queued steer's message_end names the admission.
		const steerEnds = captured.filter(e => e.kind === "message_end" && e.role === "user" && e.text === TEXT);
		assert.equal(steerEnds.length, 1, "exactly one message_end for the consumed queued steer");
		assert.equal(steerEnds[0].queueId, q1, "the real loop's message_end carries the admission queueId");
		// The withdrawn message was never consumed: no event names q2.
		assert.ok(!captured.some(e => e.kind === "message_end" && e.queueId === q2), "the withdrawn admission was never consumed");
		// Unstamped paths carry no queue identity at all: the field is absent.
		const others = captured.filter(e => e.kind === "message_end" && e !== steerEnds[0]);
		assert.ok(others.length >= 1, "other message_end events were emitted");
		for (const e of others) {
			assert.equal(e.queueId, undefined, `message_end for the ${e.role} message carries no queueId`);
			assert.equal(e.hasQueueIdKey, false, "the queueId field is absent on unstamped message_end events");
		}
		// (b) The plugin's consumption bound to the SURVIVING admission.
		await until(() => {
			const s = stateOf(session);
			return s?.inputs.find(e => e.eventId === q1)?.state === "applied" && s?.inputs.find(e => e.eventId === q2)?.state === "withdrawn";
		}, "consumption bound to the surviving admission");
		const ownerInputs = branch(session).filter(e => e.customType === "smart-todo-owner-input");
		assert.ok(ownerInputs.some(e => e.data?.event?.inputEventId === q1 && e.data?.event?.text === TEXT), "the owner-input journal names the surviving admission");
		assert.ok(!ownerInputs.some(e => e.data?.event?.inputEventId === q2 && e.data?.event?.state === "applied"), "the withdrawn admission was never applied");
	} finally {
		if (modelState) modelState.gateOpen = true;
		gate.resolve();
		await session.dispose();
	}
});

test("real turn: consumption binds by queueId, not FIFO text order, when a stale identical announcement remains", { timeout: 120000 }, async () => {
	const captured = [];
	const session = await start(captureExtensionFor(captured));
	const gate = deferred();
	let modelState;
	try {
		await confirmGoal(session, "Ship the queue identity fix (stale window)");
		modelState = await gatedOffline(session, gate);
		const TEXT = "identical queued steer (stale window)";
		const q1 = "host-queue-stale-1";
		const q2 = "host-queue-stale-2";
		const promptDone = session.prompt("initial instruction (stale window)").then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
		await until(() => modelState.calls >= 1, "the run's first model call to start");
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", q1);
		await session.steer(TEXT, undefined, { queueId: q1 });
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", q2);
		await session.steer(TEXT, undefined, { queueId: q2 });
		// The host removes the FIRST message from the SDK queue (the
		// remove_queued_message RPC is SDK-side). The plugin-side withdrawal
		// is a separate host action that has NOT landed: the first admission's
		// announcement stays live but stale — the exact window BLOCKER 11's
		// identity matching defends.
		const removed = session.takeQueuedMessage(TEXT, "steering", q1);
		assert.ok(removed && removed.queueId === q1, "first admission removed SDK-side");
		assert.equal(session.agent.peekSteeringQueue().length, 1, "only the second steer remains");
		modelState.gateOpen = true;
		gate.resolve();
		const settled = await promptDone;
		assert.ok(settled.ok, `the run settled: ${settled.error}`);
		await session.waitForIdle();
		// The consumed message_end is the SECOND admission's message: the
		// per-message identity rides the event even with a stale identical
		// announcement live, and the removed message's id appears nowhere.
		const steerEnds = captured.filter(e => e.kind === "message_end" && e.role === "user" && e.text === TEXT);
		assert.equal(steerEnds.length, 1, "only the surviving message was delivered");
		assert.equal(steerEnds[0].queueId, q2, "the consumed message_end names the second admission");
		assert.ok(!captured.some(e => e.kind === "message_end" && e.queueId === q1), "the removed message was never delivered");
		await until(() => stateOf(session)?.inputs.find(e => e.eventId === q2)?.state === "applied", "consumption applied the second admission");
		// Observed separately (node:t7.2.61.5 diagnostics): the stale first
		// admission is ALSO applied by the plugin's before_agent_start
		// handler. That event carries no queueId — the SDK lifts the stamp
		// only onto message_end and input — so the handler's FIFO text match
		// binds the delivered steer's text to the stale q1 announcement and
		// records/applies it (OWNER_INPUT host-queue-stale-1). That cross-bind
		// is a before_agent_start-layer gap, reported to Main; the
		// message_end layer asserted above binds by queueId as designed.
	} finally {
		if (modelState) modelState.gateOpen = true;
		gate.resolve();
		await session.dispose();
	}
});

test("real turn: message_end consumption matches by queueId where FIFO text order would bind the wrong admission", { timeout: 120000 }, async () => {
	const captured = [];
	const session = await start(captureExtensionFor(captured));
	const gate = deferred();
	let modelState;
	try {
		await confirmGoal(session, "Ship the queue identity fix (fifo discrimination)");
		modelState = await gatedOffline(session, gate);
		const TEXT = "identical queued steer (fifo discrimination)";
		const q1 = "host-queue-fifo-1";
		const q2 = "host-queue-fifo-2";
		const q3 = "host-queue-fifo-3";
		const promptDone = session.prompt("initial instruction (fifo discrimination)").then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
		await until(() => modelState.calls >= 1, "the run's first model call to start");
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", q1);
		await session.steer(TEXT, undefined, { queueId: q1 });
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", q2);
		await session.steer(TEXT, undefined, { queueId: q2 });
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", q3);
		await session.steer(TEXT, undefined, { queueId: q3 });
		// Remove the first two messages SDK-side (the host
		// remove_queued_message RPC); the plugin-side withdrawals have not
		// landed, so the first two announcements stay live but stale. At
		// consumption, text-FIFO order over the remaining announcements would
		// bind the delivered third message to the stale SECOND announcement.
		assert.equal(session.takeQueuedMessage(TEXT, "steering", q1)?.queueId, q1, "first admission removed SDK-side");
		assert.equal(session.takeQueuedMessage(TEXT, "steering", q2)?.queueId, q2, "second admission removed SDK-side");
		assert.equal(session.agent.peekSteeringQueue().length, 1, "only the third steer remains");
		modelState.gateOpen = true;
		gate.resolve();
		const settled = await promptDone;
		assert.ok(settled.ok, `the run settled: ${settled.error}`);
		await session.waitForIdle();
		const steerEnds = captured.filter(e => e.kind === "message_end" && e.role === "user" && e.text === TEXT);
		assert.equal(steerEnds.length, 1, "only the third message was delivered");
		assert.equal(steerEnds[0].queueId, q3, "the consumed message_end names the third admission");
		assert.ok(!captured.some(e => e.kind === "message_end" && (e.queueId === q1 || e.queueId === q2)), "the removed messages were never delivered");
		// The consumption bound q3 by identity, not by FIFO text position.
		await until(() => stateOf(session)?.inputs.find(e => e.eventId === q3)?.state === "applied", "consumption applied the third admission");
		assert.notEqual(stateOf(session)?.inputs.find(e => e.eventId === q2)?.state, "applied", "the stale second announcement was not bound by FIFO text order");
	} finally {
		if (modelState) modelState.gateOpen = true;
		gate.resolve();
		await session.dispose();
	}
});

// Seventh review 14 (BAS gap): a queued message delivered as a NEW run
// fires before_agent_start — the SDK lifts the queued message's admission
// stamp onto that event, so the plugin binds the run start to the exact
// admission it consumes instead of FIFO-matching identical announcements.
test("real turn: the queued follow-up's before_agent_start carries its admission queueId", { timeout: 120000 }, async () => {
	const captured = [];
	const session = await start(captureExtensionFor(captured));
	const gate = deferred();
	let modelState;
	try {
		await confirmGoal(session, "Ship the BAS queue identity");
		modelState = await gatedOffline(session, gate);
		const TEXT = "queued follow-up for the BAS lift";
		const qf = "host-queue-bas-f1";
		const promptDone = session.prompt("initial instruction for the BAS lift").then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
		await until(() => modelState.calls >= 1, "the run's first model call to start");
		// Admission exactly as the host does it (dispatchOrderedUserInput):
		// plugin input admission first, then the queue stamp.
		await session.extensionRunner.emitInput(TEXT, undefined, "rpc", qf);
		await session.followUp(TEXT, undefined, { queueId: qf });
		await until(() => stateOf(session)?.inputs.some(e => e.eventId === qf && e.state === "queued"), "the admission recorded as queued");
		// Release the run: it settles, then the queued follow-up is
		// delivered as a NEW run — its before_agent_start must carry the
		// admission identity, not guess by FIFO text.
		modelState.gateOpen = true;
		gate.resolve();
		const settled = await promptDone;
		assert.ok(settled.ok, `the run settled: ${settled.error}`);
		await session.waitForIdle();
		const basStarts = captured.filter(e => e.kind === "before_agent_start" && e.queueId === qf);
		assert.ok(basStarts.length >= 1, "the queued follow-up's before_agent_start carries its admission queueId");
		assert.ok(basStarts.some(e => typeof e.prompt === "string" && e.prompt.includes(TEXT)), "the start's prompt is the delivered follow-up");
		// The plugin bound the delivery to the exact admission.
		await until(() => stateOf(session)?.inputs.find(e => e.eventId === qf)?.state === "applied", "the follow-up admission applied by identity");
		const ownerInputs = branch(session).filter(e => e.customType === "smart-todo-owner-input");
		assert.ok(ownerInputs.some(e => e.data?.event?.inputEventId === qf), "the owner-input journal names the admission");
	} finally {
		if (modelState) modelState.gateOpen = true;
		gate.resolve();
		await session.dispose();
	}
});