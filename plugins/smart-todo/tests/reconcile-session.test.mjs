// t9.3: reconcile acceptance on the REAL event path — a genuine AgentSession
// (createAgentSession + initializeExtensions, as in review5-native-reset /
// session.mjs) with the Smart TODO extension loaded as a built-in and only the
// model call behind the judge stubbed. State is seeded deterministically via
// the journal (appendCustomEntry + session_switch rebuild), then driven through
// real `smart_todo` tool calls. Proves owner rules R4/R5 end to end:
//   - child completions auto-close the parent via the commit-time reconcile,
//     with no model `done` call on the parent;
//   - adding new work under the closed parent reopens it (R5);
//   - a report harvested from a closed node reopens the closed source chain
//     and invalidates the stale verification/ack basis (R5, t9.1);
//   - a judge verdict gap from a report on a closed node lands under the
//     reopened source instead of bubbling past its closure (R5, t9.1);
//   - a bare report (nothing to harvest) on a closed node keeps it closed
//     and enqueues no judge on it (R5, t9.1).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { assertIsolatedAgentDir, buildIsolatedHome } from "../../../lib/live-verification/harness-support.mjs";
import { completionBlockers, goalVerificationForState, mutate, mutateInternal, syncGoal } from "../src/state.ts";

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

/** Same tree, but driven to a fully closed chain with a satisfied goal
 *  verification and an ACKED completion summary (all through reducer ops,
 *  deterministic): the exact stale basis a harvest report must invalidate. */
function seededVerifiedAckedState() {
	let state = seededState();
	state = mutate(state, { op: "done", id: "t1.1", evidence: "first child closed" }, LIMITS, "agent");
	state = mutate(state, { op: "done", id: "t1.2", evidence: "second child closed" }, LIMITS, "agent");
	state = mutate(state, { op: "req_met", id: "R1", evidence: "measured", nodes: ["t1.1"] }, LIMITS, "agent");
	state = mutateInternal(state, {
		op: "verification", requirementId: "R1", kind: "deliverable", status: "verified", verifiedBy: "evidence",
		verifiedAt: "2026-12-31T00:00:00Z",
		validForGoalVersion: state.versions.goalVersion,
		validForEvidenceVersion: state.versions.evidenceVersion,
		requirementVersion: state.versions.requirementVersion,
		evidenceRefs: [{ id: "bench", kind: "artifact", locator: "bench.log" }],
	}, LIMITS, "judge");
	state = mutateInternal(state, { op: "completion", action: "request", now: "2026-12-31T00:00:00Z" }, LIMITS, "judge");
	state = mutateInternal(state, { op: "completion", action: "host_accepted", attemptId: "a1", runId: "run-1" }, LIMITS, "judge");
	state = mutateInternal(state, { op: "completion", action: "ack", completionId: state.completion.completionId, attemptId: "a1", runId: "run-1", summaryMessageId: "s1" }, LIMITS, "judge");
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

test("a harvest report on a closed node reopens the chain and invalidates the stale verification/ack on the real tool path", { timeout: 60000 }, async () => {
	// The judge stays off (no budget): this test is about the reducer-backed
	// tool path only.
	writeFileSync(configFile, JSON.stringify({ enabled: true }));
	const session = await start();
	try {
		session.sessionManager.appendCustomEntry("smart-todo-state", seededVerifiedAckedState());
		await session.extensionRunner.emit({ type: "session_switch" });
		const before = stateOf(session);
		assert.ok(before, "the seeded state must load through the rebuild");
		// Sanity: the chain is closed and the basis is satisfied and acked.
		assert.equal(nodeOf(before, "t1.1").status, "completed");
		assert.equal(nodeOf(before, "t1").status, "completed");
		assert.equal(before.completion.summaryState, "acked");
		assert.equal(before.control.mode, "completed");
		assert.equal(goalVerificationForState(before).state, "satisfied");

		// R5 (t9.1): a report with caveats/discoveries filed on the completed
		// node harvests new work: the closed source chain reopens (root
		// excluded), the candidates land under the reopened source, and the
		// stale verification/ack basis is invalidated.
		await tool(session, { op: "report", id: "t1.1", result: "late finding", evidence: "bench.log", method: "rerun", caveats: ["stability not re-measured"], discoveries: ["a second surprise"] });
		const after = stateOf(session);
		assert.equal(nodeOf(after, "t1.1").status, "pending", "the completed source reopens");
		assert.equal(nodeOf(after, "t1").status, "pending", "the closed ancestor chain reopens too");
		const harvested = after.nodes.filter((n) => n.origin === "report" && n.status === "candidate");
		assert.equal(harvested.length, 2, "the caveat and the discovery become candidates");
		assert.ok(harvested.every((n) => n.parentId === "t1.1"), "the candidates land under the reopened source");
		assert.ok(after.versions.evidenceVersion > before.versions.evidenceVersion, "the harvest stales the evidence basis");
		assert.ok(after.verifications.every((v) => v.validForEvidenceVersion < after.versions.evidenceVersion), "no verification is bound to the current evidence version");
		assert.notEqual(goalVerificationForState(after).state, "satisfied", "the satisfied goal verification is invalidated");
		assert.notEqual(after.completion.summaryState, "acked", "the stale ack is cleared");
		assert.equal(after.completion.acknowledged, false);
		assert.equal(after.control.mode, "active", "the completed control reopens");
	} finally {
		await session.dispose();
	}
});

test("a judge verdict gap from a report on a closed node lands under the reopened source on the real path", { timeout: 60000 }, async () => {
	// The verdict leg needs the judge queue: enable it with a budget.
	writeFileSync(configFile, JSON.stringify({ enabled: true, judgeTokenBudget: 100000 }));
	const judged = [];
	judgeScript = legacyJudge((kind) => {
		judged.push(kind);
		return kind === "acceptance"
			? { achieved: false, reasoning: "late audit found drift", gaps: [{ title: "Re-measure with a warm cache", purpose: "Cold-start numbers mislead" }] }
			: { reasoning: "Nothing further." };
	});
	const session = await start();
	try {
		await seed(session);
		// Close the whole chain first: the report below is filed on a
		// completed node.
		await tool(session, { op: "done", id: "t1.1", evidence: "first child closed" });
		await tool(session, { op: "done", id: "t1.2", evidence: "second child closed" });
		let state = stateOf(session);
		assert.equal(nodeOf(state, "t1.1").status, "completed");
		assert.equal(nodeOf(state, "t1").status, "completed", "the whole chain is closed");

		// On the real event path the judge queue only applies a verdict whose
		// subject is still open (the freshness gate in enqueueReportJudges),
		// and a decomposed judge never emits a judge-named parentId: work
		// produced against a closed subject therefore reaches the map through
		// the harvest of the very report that reopens the closed source. The
		// verdict gap must land UNDER the reopened source, never past its
		// closure. (The completed-subject reopen inside applyAcceptance is
		// the reducer-level contract, covered in reconcile.test.mjs.)
		await tool(session, {
			op: "report", id: "t1.1",
			result: "late finding",
			evidence: "bench.log",
			method: "rerun",
			caveats: ["stability not re-measured"],
		});
		await until(() => {
			const current = stateOf(session);
			return current.verdicts.some((v) => v.kind === "acceptance");
		}, "the acceptance verdict to land");

		state = stateOf(session);
		assert.ok(judged.includes("acceptance"), "the acceptance judge ran");
		assert.equal(nodeOf(state, "t1.1").status, "pending", "the completed source reopens");
		assert.equal(nodeOf(state, "t1").status, "pending", "the closed ancestor chain reopens too");
		const gap = state.nodes.find((n) => n.origin === "judge" && n.status === "proposed");
		assert.ok(gap, "the verdict gap is proposed");
		assert.equal(gap.parentId, "t1.1", "the gap lands under the reopened source");
		assert.equal(gap.title, "Re-measure with a warm cache");
		const verdict = state.verdicts.find((v) => v.kind === "acceptance");
		assert.equal(verdict.subject, "t1.1");
		assert.match(verdict.conclusion, /not achieved/);
		assert.match(verdict.conclusion, /gap/);
	} finally {
		judgeScript = null;
		await session.dispose();
	}
});

test("a bare report on a closed node keeps it closed and enqueues no judge on the real path", { timeout: 60000 }, async () => {
	// The judge is ON here: the point includes that a report on a closed node
	// never reaches the judge queue.
	writeFileSync(configFile, JSON.stringify({ enabled: true, judgeTokenBudget: 100000 }));
	const judged = [];
	judgeScript = legacyJudge((kind) => {
		judged.push(kind);
		return { reasoning: "Nothing further." };
	});
	const session = await start();
	try {
		await seed(session);
		await tool(session, { op: "done", id: "t1.1", evidence: "first child closed" });
		await tool(session, { op: "done", id: "t1.2", evidence: "second child closed" });
		const closed = stateOf(session);
		assert.equal(nodeOf(closed, "t1").status, "completed");
		const nodeCount = closed.nodes.length;

		// R5 (t9.1): a bare report (nothing to harvest) leaves the closure
		// intact and stays flagged as an unhandled report on the closed node.
		await tool(session, { op: "report", id: "t1.1", result: "new finding", evidence: "rerun.log", method: "reran" });
		await Bun.sleep(300); // give any wrongly enqueued judge a chance to run
		const after = stateOf(session);
		assert.deepEqual(judged, [], "no judge runs on a report to a closed node");
		assert.equal(nodeOf(after, "t1.1").status, "completed", "nothing to harvest: the closure stays");
		assert.equal(nodeOf(after, "t1").status, "completed", "the ancestor stays closed too");
		assert.equal(after.nodes.length, nodeCount, "no candidate was created");
		assert.equal(nodeOf(after, "t1.1").report?.result, "new finding", "the report is still stored");
		assert.ok(completionBlockers(after).some((line) => line.includes("arrived after the node was completed")), "the late report stays an unhandled-report blocker");
	} finally {
		judgeScript = null;
		await session.dispose();
	}
});