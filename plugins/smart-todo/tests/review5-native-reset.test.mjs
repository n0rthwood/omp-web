// Review-5 acceptance, coverage group 2 (node:t7.2.55.4): native draft
// drop, reset followed by a new draft, pending native completion across a
// reset boundary, and pre-reset authority exclusion.
//
// Real SDK-backed: a genuine AgentSession (createAgentSession +
// initializeExtensions, as in session.mjs) with the Smart TODO extension
// loaded as a built-in. Native goals are created/dropped through the SDK's
// own GoalRuntime (`session.goalRuntime.createGoal/dropGoal`), which emits
// the real `goal_updated` envelope; resets go through the real
// `session.resetSessionContext()` (`appendResetBoundary` + `session_clear`).
// Only the model call behind the judge is stubbed, as in session.mjs.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { assertIsolatedAgentDir, buildIsolatedHome } from "../../../lib/live-verification/harness-support.mjs";
import { readNewestSmartTodo } from "../../../lib/smart-todo-journal.ts";
import { mutate, mutateInternal, syncGoal } from "../src/state.ts";

const home = buildIsolatedHome("smart-todo-review5-native-reset");
const agentDir = join(home.home, ".omp", "agent");
assertIsolatedAgentDir(agentDir);
setAgentDir(agentDir);
writeFileSync(join(agentDir, "omp-web-smart-todo.json"), JSON.stringify({ enabled: true, maxStopContinues: 2 }));

const { createAssistantMessageEventStream } = await import("@oh-my-pi/pi-ai");
const { SessionManager, Settings, createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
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
const postReset = session => {
	const b = branch(session);
	return b.slice(b.findLastIndex(e => e.type === "reset_boundary") + 1);
};

async function offline(session) {
	session.modelRegistry.registerProvider("offline209", {
		api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-only-key",
		models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	});
	session.agent.streamFn = (model, context) => {
		const stream = createAssistantMessageEventStream();
		const message = {
			role: "assistant", content: [{ type: "text", text: "Inspection noted." }], api: model.api, provider: model.provider, model: model.id,
			usage: { input: 8, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			stopReason: "stop", timestamp: Date.now(),
		};
		queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
		return stream;
	};
	return session.setModelTemporary(session.modelRegistry.find("offline209", "fixture"));
}

async function tool(session, input) {
	const out = await session.getToolByName("smart_todo").execute("id", input, undefined, undefined, session.extensionRunner.createContext());
	assert.equal(out.isError, undefined, out.content[0].text);
	return out;
}

/** Drive the current native draft to draft_proposed (ground/plan/review/propose). */
async function proposeDraft(session, objective) {
	await tool(session, { op: "goal_ground", facts: [{ claim: objective, source: "repo", locator: "goal" }], assumptions: [] });
	await tool(session, {
		op: "goal_plan",
		vision: { original: objective, successCriteria: [`${objective} ships`], constraints: [] },
		phases: [{ title: "Ship", purpose: "Ship it", acceptance: `${objective} ships` }],
		requirements: [{ text: `${objective} ships`, quote: objective }],
	});
	await tool(session, { op: "goal_review", verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "fixture-plan-review" });
	await tool(session, { op: "goal_propose" });
	// Real SDK ordering: sendMessage is asynchronous — the proposal is
	// journalled as a custom_message and only a later reconcile
	// acknowledges it from the host journal, moving the draft to
	// draft_proposed (fixture sendMessage is synchronous, hence the
	// difference). Re-invoking goal_propose takes the reconcile path
	// (acknowledge from the journal, never re-send); retry until the
	// custom_message has landed.
	let draft = draftOf(session);
	for (let i = 0; i < 100 && draft?.status !== "draft_proposed"; i++) {
		await Bun.sleep(20);
		await tool(session, { op: "goal_propose" });
		draft = draftOf(session);
	}
	assert.equal(draft.status, "draft_proposed", JSON.stringify(draft));
	assert.equal(draft.proposal.deliveryState, "delivered");
	return draft;
}

async function slash(session, args) {
	const runner = session.extensionRunner;
	return runner.getCommand("smart-todo").handler(args, runner.createContext());
}

after(() => {
	rmSync(home.home, { recursive: true, force: true });
	rmSync(home.cwd, { recursive: true, force: true });
});

test("native draft drop: confirm after the goal is dropped must fail, before and after a rebuild", { timeout: 60000 }, async () => {
	const session = await start();
	try {
		const created = await session.goalRuntime.createGoal({ objective: "Ship the native thing" });
		const goalId = created.goal.id;
		const draft = await proposeDraft(session, "Ship the native thing");
		assert.equal(draft.draftId, `gd-native-${goalId}`);
		assert.equal(stateOf(session), undefined, "draft only before confirmation");

		// Real SDK drop: GoalRuntime emits goal_updated with the goal at
		// status "dropped" (never a null goal), then clears the runtime
		// goal. The acceptance is that confirmation must fail.
		await session.goalRuntime.dropGoal();
		assert.equal(stateOf(session), undefined, "no committed state from a dropped draft");

		// Confirm attempt with a fresh owner confirmation must not init.
		await slash(session, "confirm 确认，按这个计划开始");
		assert.equal(stateOf(session), undefined, "confirm after drop must not initialize");
		const direct = await session.getToolByName("smart_todo").execute("id",
			{ op: "goal_confirm", proposalId: draft.proposal.proposalId }, undefined, undefined, session.extensionRunner.createContext());
		assert.equal(direct.isError, true, direct.content[0].text);
		assert.equal(stateOf(session), undefined);

		// Rebuild must not resurrect the dropped draft's authority.
		await session.extensionRunner.emit({ type: "session_switch" });
		assert.equal(stateOf(session), undefined);
		await slash(session, "confirm 确认，按这个计划开始");
		assert.equal(stateOf(session), undefined, "confirm after drop + rebuild must still fail");
	} finally {
		await session.dispose();
	}
});

test("reset followed by a new initial onboarding draft: the post-reset draft is retained", { timeout: 60000 }, async () => {
	const session = await start();
	const sendsBefore = sends.length;
	let disposed = false;
	const dispose = async () => { if (!disposed) { disposed = true; await session.dispose(); } };
	try {
		const first = await session.goalRuntime.createGoal({ objective: "First native goal" });
		const firstDraftId = draftOf(session)?.draftId;
		assert.equal(firstDraftId, `gd-native-${first.goal.id}`, "first native draft created");
		assert.equal(stateOf(session), undefined);

		// Real SDK reset: appendResetBoundary + session_clear rebuild.
		const result = await session.resetSessionContext();
		assert.ok(result, "resetSessionContext must run when idle");
		assert.ok(branch(session).some(e => e.type === "reset_boundary"), "boundary recorded on the branch");

		// A new native goal after the reset opens a new initial draft.
		// The SDK GoalRuntime still holds the first goal, so drop it
		// (real SDK drop) before creating the post-reset goal.
		await session.goalRuntime.dropGoal();
		const second = await session.goalRuntime.createGoal({ objective: "Second native goal" });
		const expectedDraftId = `gd-native-${second.goal.id}`;
		const draft = draftOf(session);
		assert.equal(draft?.draftId, expectedDraftId, "post-reset draft is the new goal's");
		assert.equal(draft?.status, "draft_grounding", "new draft is initial, not restored from pre-reset");
		assert.equal(draft?.proposal, undefined);
		assert.equal(stateOf(session), undefined, "still draft-only after reset + new goal");
		assert.ok(sends.length >= sendsBefore);
		// The new draft entry sits after the boundary in branch order.
		const b = branch(session);
		const boundaryIdx = b.findLastIndex(e => e.type === "reset_boundary");
		const draftIdx = b.findLastIndex(e => e.customType === "smart-todo-onboarding");
		assert.ok(draftIdx > boundaryIdx, "new draft journalled after the reset boundary");

		// Journal-reader check: the SDK defers journal file creation
		// until the history holds an assistant message (draft-only
		// sessions stay fileless); run one offline turn, then flush.
		const file = session.sessionManager.getSessionFile?.() ?? session.sessionFile;
		await offline(session);
		await session.prompt("Hello.");
		await session.waitForIdle();
		await session.sessionManager.flush();
		await dispose();
		for (let i = 0; i < 100 && !(file && existsSync(file)); i++) await Bun.sleep(50);
		assert.ok(file && existsSync(file), "session journalled");
		const snapshot = await readNewestSmartTodo(file);
		assert.ok(snapshot, "journal readable");
		assert.equal(snapshot.state, null, "no committed state in the journal");
		assert.equal(snapshot.onboarding?.draftId, expectedDraftId,
			"journal reader retains the post-reset onboarding draft");
		assert.notEqual(snapshot.onboarding?.draftId, firstDraftId, "not the pre-reset draft");
		assert.equal(snapshot.onboarding?.status, "draft_grounding");
		const lines = readFileSync(file, "utf8").trim().split("\n").map(l => JSON.parse(l));
		const fileBoundaryIdx = lines.findLastIndex(e => e.type === "reset_boundary");
		const draftLines = lines.filter(e => e.customType === "smart-todo-onboarding");
		assert.ok(draftLines.length >= 2, "both drafts are in the journal");
		assert.ok(lines.indexOf(draftLines.at(-1)) > fileBoundaryIdx, "newest draft is post-reset in the file");
		assert.equal(draftLines.at(-1).data.draft.status, "draft_grounding");
	} finally {
		await dispose();
	}
});

test("pending native completion across a reset boundary must not authorize or redispatch", { timeout: 60000 }, async () => {
	const session = await start();
	try {
		await offline(session);
		// Seed a committed native goal whose summary attempt is waiting_ack,
		// as the plugin persists it before dispatching the summary run.
		let seeded = syncGoal(undefined, { id: "g-pending", objective: "Ship the pending thing", status: "active" });
		seeded = mutate(seeded, { op: "add", parentId: "t0", title: "Only task", kind: "task" }, { maxNodes: 96, maxDepth: 5 }, "agent");
		seeded = mutate(seeded, { op: "done", id: "t1", evidence: "e" }, { maxNodes: 96, maxDepth: 5 }, "agent");
		seeded = mutate(seeded, { op: "req_add", text: "Must be fast", quote: "make it fast", source: "goal" }, { maxNodes: 96, maxDepth: 5 }, "agent");
		seeded = {
			...seeded, revision: seeded.revision + 1,
			completion: { ...seeded.completion, summaryState: "waiting_ack", completionId: "completion-pending", completionVersion: (seeded.completion.completionVersion ?? 0) + 1, attemptId: "att-pending", runId: "run-pending", attempts: 0, acknowledged: false, summaryFailed: false, requestedAt: "2026-12-31T00:00:00Z" },
		};
		session.sessionManager.appendCustomEntry("smart-todo-state", seeded);
		const dispatchesBefore = sends.filter(s => s.payload?.customType === "smart-todo:complete").length;

		// Real SDK reset: rebuild must drop the pending attempt, not ack/resend it.
		const result = await session.resetSessionContext();
		assert.ok(result, "resetSessionContext must run when idle");
		assert.equal(postReset(session).filter(e => e.customType === "smart-todo-state").length, 0,
			"no pre-reset state entry is re-persisted after the boundary");
		assert.equal(sends.filter(s => s.payload?.customType === "smart-todo:complete").length, dispatchesBefore,
			"pending attempt must not redispatch after reset");
		assert.equal(branch(session).filter(e => e.customType === "smart-todo-completion").length, 0,
			"no native completion payload is authorized after reset");
		const view = await session.getToolByName("smart_todo").execute("id", { op: "view" }, undefined, undefined, session.extensionRunner.createContext());
		assert.equal(view.isError, true, "no committed goal survives the reset");

		// A further rebuild must not resurrect the pending attempt from history.
		await session.extensionRunner.emit({ type: "session_switch" });
		assert.equal(sends.filter(s => s.payload?.customType === "smart-todo:complete").length, dispatchesBefore,
			"rebuild after reset must not redispatch the pending attempt");
		assert.equal(postReset(session).filter(e => e.customType === "smart-todo-state").length, 0);
	} finally {
		await session.dispose();
	}
});

test("pre-reset authority is excluded: a pre-reset proposal cannot be confirmed after a reset", { timeout: 60000 }, async () => {
	const session = await start();
	try {
		await session.goalRuntime.createGoal({ objective: "Pre-reset native goal" });
		const draft = await proposeDraft(session, "Pre-reset native goal");
		assert.equal(draft.status, "draft_proposed");
		assert.equal(stateOf(session), undefined);

		// Real SDK reset: the draft, proposal and trusted native id are
		// pre-reset authority only.
		const result = await session.resetSessionContext();
		assert.ok(result, "resetSessionContext must run when idle");

		// A fresh owner confirmation after the reset must not confirm the
		// pre-reset proposal.
		await slash(session, "confirm 确认，按这个计划开始");
		assert.equal(stateOf(session), undefined, "pre-reset proposal must not initialize after reset");
		const direct = await session.getToolByName("smart_todo").execute("id",
			{ op: "goal_confirm", proposalId: draft.proposal.proposalId }, undefined, undefined, session.extensionRunner.createContext());
		assert.equal(direct.isError, true, direct.content[0].text);
		assert.equal(stateOf(session), undefined, "direct goal_confirm with a pre-reset proposalId must fail");

		// And the pre-reset draft must not block a fresh native goal:
		// a reset does not clear the runtime goal, so drop it first
		// (real SDK: createGoal refuses while any goal is active), then
		// a new goal after the reset opens its own initial draft.
		await session.goalRuntime.dropGoal();
		const second = await session.goalRuntime.createGoal({ objective: "Post-reset native goal" });
		const fresh = draftOf(session);
		assert.equal(fresh?.draftId, `gd-native-${second.goal.id}`, "post-reset draft is the new goal's, not the resurrected pre-reset one");
		assert.equal(fresh?.status, "draft_grounding");
		assert.equal(fresh?.proposal, undefined);
		assert.equal(stateOf(session), undefined);
	} finally {
		await session.dispose();
	}
});
