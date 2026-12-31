// t9.3: reconcile acceptance on the REAL event path — a genuine AgentSession
// (createAgentSession + initializeExtensions, as in review5-native-reset /
// session.mjs) with the Smart TODO extension loaded as a built-in and only the
// model call behind the judge stubbed. State is seeded deterministically via
// the journal (appendCustomEntry + session_switch rebuild), then driven through
// real `smart_todo` tool calls. Proves owner rules R4/R5 end to end:
//   - child completions auto-close the parent via the commit-time reconcile,
//     with no model `done` call on the parent;
//   - adding new work under the closed parent reopens it (R5).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { assertIsolatedAgentDir, buildIsolatedHome } from "../../../lib/live-verification/harness-support.mjs";
import { mutate, mutateInternal, syncGoal } from "../src/state.ts";

const home = buildIsolatedHome("smart-todo-reconcile-session");
const agentDir = join(home.home, ".omp", "agent");
assertIsolatedAgentDir(agentDir);
setAgentDir(agentDir);
const configFile = join(agentDir, "omp-web-smart-todo.json");
writeFileSync(configFile, JSON.stringify({ enabled: true }));

const { SessionManager, Settings, createAgentSession } = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const { createSmartTodo } = await import("../src/index.ts");
const { legacyJudge, questionOf } = await import("./legacy-judge.mjs");

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const usage = { input: 40, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 49, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
// The verdict-leg test installs a scripted judge here; without one, the stub
// answers "{}" (judges are off by default anyway: judgeTokenBudget 0).
let judgeScript = null;
async function complete(_model, context) {
	if (!judgeScript) {
		return { role: "assistant", content: [{ type: "text", text: "{}" }], api: "stub", provider: "stub", model: "judge", usage, stopReason: "stop", timestamp: Date.now() };
	}
	const system = context.systemPrompt.join("\n");
	const user = context.messages[0].content;
	const question = questionOf(user);
	const kind = system.includes("Maintain the requirements ledger") ? "ledger" : system.includes("review the initial plan") ? "plan" : question ? question.type : "other";
	const output = await judgeScript(kind, user, {});
	return { role: "assistant", content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }], api: "stub", provider: "stub", model: "judge", usage, stopReason: "stop", timestamp: Date.now() };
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

const stateOf = session => session.sessionManager.getBranch().filter(e => e.customType === "smart-todo-state").at(-1)?.data;
const nodeOf = (state, id) => state.nodes.find((n) => n.id === id);

async function tool(session, input) {
	const out = await session.getToolByName("smart_todo").execute("id", input, undefined, undefined, session.extensionRunner.createContext());
	assert.equal(out.isError, undefined, out.content[0].text);
	return out;
}

/** Deterministic seed: an active goal, one requirement, and a subgoal `t1`
 *  with two open task children (t1.1, t1.2) plus nothing else. `init` is an
 *  internal state-machine op, so it runs with the judge origin as in the
 *  reducer tests. */
function seededState() {
	let state = syncGoal(undefined, { id: "goal-1", objective: "Prove the reconcile event path", status: "active" });
	state = mutate(state, { op: "req_add", text: "The proof must be deterministic", quote: "deterministic", source: "goal" }, LIMITS, "agent");
	state = mutateInternal(state, {
		op: "init",
		items: [
			{ ref: "reconcile", title: "Prove reconcile on the real event path", kind: "subgoal", purpose: "Real tool events must drive auto-close and reopen", serves: ["R1"] },
			{ title: "Close the first child", parentId: "reconcile" },
			{ title: "Close the second child", parentId: "reconcile" },
		],
	}, LIMITS, "judge");
	return state;
}

async function seed(session) {
	session.sessionManager.appendCustomEntry("smart-todo-state", seededState());
	await session.extensionRunner.emit({ type: "session_switch" });
	const state = stateOf(session);
	assert.ok(state, "the seeded state must load through the rebuild");
	assert.equal(nodeOf(state, "t1").status, "pending");
	return state;
}

async function until(check, label) {
	for (let i = 0; i < 300; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`timed out waiting for ${label}`);
}

after(() => {
	rmSync(home.home, { recursive: true, force: true });
	rmSync(home.cwd, { recursive: true, force: true });
});

test("child completions auto-close the parent on the real event path, and new work reopens it", { timeout: 60000 }, async () => {
	const session = await start();
	try {
		const seeded = await seed(session);
		assert.equal(nodeOf(seeded, "t1.1").status, "pending");
		assert.equal(nodeOf(seeded, "t1.2").status, "pending");

		// Real tool events close each child. The parent must NOT close after
		// the first child — one open child remains.
		await tool(session, { op: "done", id: "t1.1", evidence: "first child closed" });
		let state = stateOf(session);
		assert.equal(nodeOf(state, "t1.1").status, "completed");
		assert.equal(nodeOf(state, "t1").status, "pending", "one open child keeps the parent open");

		// Closing the last child auto-closes the parent through the
		// commit-time reconcile (R4): no model `done` call on the parent.
		await tool(session, { op: "done", id: "t1.2", evidence: "second child closed" });
		state = stateOf(session);
		assert.equal(nodeOf(state, "t1").status, "completed", "the parent auto-closes without a done call");
		assert.match(nodeOf(state, "t1").evidence, /all children closed/);
		const closedEvidenceVersion = state.versions.evidenceVersion;

		// R5: opening new work under the closed parent reopens it and the
		// whole closed chain, invalidating the stale evidence basis.
		await tool(session, { op: "add", parentId: "t1", title: "Follow-up probe", kind: "task" });
		state = stateOf(session);
		assert.equal(nodeOf(state, "t1").status, "pending", "new work reopens the closed parent");
		const added = state.nodes.find((n) => n.parentId === "t1" && n.title === "Follow-up probe");
		assert.ok(added, "the new child exists under the reopened parent");
		assert.equal(added.status, "pending");
		assert.ok(state.versions.evidenceVersion > closedEvidenceVersion, "the reopen invalidates the stale evidence basis");
	} finally {
		await session.dispose();
	}
});

test("a judge acceptance conclusion closes the node and cascades to the parent on the real event path", { timeout: 60000 }, async () => {
	// The verdict leg needs the judge queue: enable it with a budget.
	writeFileSync(configFile, JSON.stringify({ enabled: true, judgeTokenBudget: 100000 }));
	const judged = [];
	judgeScript = legacyJudge((kind) => {
		judged.push(kind);
		return kind === "acceptance"
			? { achieved: true, reasoning: "The report evidence establishes the purpose." }
			: { reasoning: "Nothing further." };
	});
	const session = await start();
	try {
		await seed(session);
		// Close the sibling first so the subject is the parent's only open
		// child; then a real `report` tool call must drive the acceptance
		// judge, whose achieved=true conclusion closes the node — no model
		// `done` call — and the commit-time reconcile cascades to the parent.
		await tool(session, { op: "done", id: "t1.2", evidence: "sibling closed" });
		let state = stateOf(session);
		assert.equal(nodeOf(state, "t1.2").status, "completed");
		assert.equal(nodeOf(state, "t1").status, "pending", "the open subject keeps the parent open");

		await tool(session, {
			op: "report", id: "t1.1",
			result: "Both platforms measured; the gap is established.",
			evidence: "bench.log",
			method: "ran the full benchmark suite on the board",
		});
		await until(() => {
			const current = stateOf(session);
			return nodeOf(current, "t1.1")?.status === "completed" && nodeOf(current, "t1")?.status === "completed";
		}, "the acceptance verdict to close the subject and cascade to the parent");

		state = stateOf(session);
		assert.ok(judged.includes("acceptance"), "the acceptance judge ran");
		assert.equal(nodeOf(state, "t1.1").status, "completed", "the verdict conclusion closed the node");
		assert.match(nodeOf(state, "t1.1").evidence ?? "", /method audits/, "the closure records the judgement aggregate");
		assert.equal(nodeOf(state, "t1").status, "completed", "the parent auto-closes on its last open child");
		assert.match(nodeOf(state, "t1").evidence, /all children closed/);
		assert.ok(state.verdicts.at(-1), "the verdict is recorded");
	} finally {
		judgeScript = null;
		await session.dispose();
	}
});