import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyReport, applyVerdict, detectLanguage, isState, mutate, mutateInternal, rootPlanGaps, syncGoal,
} from "../src/state.ts";
import { dispatchTitle, scoutValidationClaim, taskItems } from "../src/dispatch.ts";
import { parseJudgeOutput } from "../src/judge.ts";
import * as Q from "../src/questions.ts";
import { acceptanceDelivery, buildProjection } from "../src/render.ts";
import { appendStoreEvent, collectHistory, migrateJournalSnapshots, readStore } from "../src/store.ts";
import { readNewestSmartTodo } from "../../../lib/smart-todo-journal.ts";
import { fixture, started, tick } from "./fixture.mjs";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params, limits = LIMITS) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, limits, "judge") : mutate(state, params, limits, "agent");
const user = (state, params, limits = LIMITS) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, limits, "user") : mutate(state, params, limits, "user");
const node = (state, id) => state.nodes.find((n) => n.id === id);
const verdict = (state, kind, output, meta = {}, limits = LIMITS) => applyVerdict(state, kind, output, meta, limits);

function tree() {
	return agent(syncGoal(undefined, { id: "goal-1", objective: "Evaluate moving to Jetson", status: "active" }), {
		op: "init",
		items: [
			{ ref: "bench", title: "Benchmark both platforms", kind: "subgoal", purpose: "Know the real gap", whyHere: "Phase 1: measure before optimizing", serves: [] },
			{ title: "Run Jetson benchmark", parentId: "bench" },
			{ title: "Check result parity", serves: [] },
		],
	});
}

// ---------------------------------------------------------------------------
// Durable store / history
// ---------------------------------------------------------------------------

test("store: events append, snapshot materializes, verdicts dedupe by id", () => {
	const base = mkdtempSync(join(tmpdir(), "st-store-"));
	const state = tree();
	appendStoreEvent("s1", "state", state, base);
	const v = { id: "v1", kind: "stop", conclusion: "done", reasoning: "r", quotes: [], seq: 2 };
	appendStoreEvent("s1", "verdict", v, base);
	appendStoreEvent("s1", "verdict", { ...v, conclusion: "continue: 1 gap" }, base);
	const store = readStore("s1", base);
	assert.equal(store.events.length, 3);
	assert.equal(store.snapshot.verdicts.length, 1, "same id, newest wins");
	assert.equal(store.snapshot.verdicts[0].conclusion, "continue: 1 gap");
	assert.equal(store.snapshot.totals.events, 3);
});

test("store: collectHistory unions nodes and verdicts across snapshots, newest wins", () => {
	const a = tree();
	const b = agent(a, { op: "drop", id: "t2", rationale: "no" });
	const v1 = { id: "v1", kind: "ledger", conclusion: "2 added", reasoning: "r", quotes: [], seq: 1 };
	const v2 = { id: "v2", kind: "stop", conclusion: "done", reasoning: "r", quotes: [], seq: 2 };
	const history = collectHistory([{ ...a, verdicts: [v1] }, { ...b, verdicts: [v2] }]);
	assert.deepEqual(history.verdicts.map((v) => v.id), ["v2", "v1"]);
	assert.equal(history.totals.nodes, b.nodes.length);
	assert.equal(node(history, "t2").status, "dropped");
});

test("store: migrateJournalSnapshots backfills once and is non-destructive", () => {
	const base = mkdtempSync(join(tmpdir(), "st-migrate-"));
	const a = tree();
	const withVerdict = { ...a, verdicts: [{ id: "v9", kind: "ledger", conclusion: "ok", reasoning: "r", quotes: [], seq: 1 }] };
	assert.equal(migrateJournalSnapshots("s2", [withVerdict], base), 2, "verdict + state");
	assert.equal(migrateJournalSnapshots("s2", [withVerdict], base), 0, "second run appends nothing");
	const store = readStore("s2", base);
	assert.equal(store.snapshot.verdicts.length, 1);
	assert.equal(store.snapshot.state.revision, withVerdict.revision);
});

test("journal reader: history keeps verdicts the newest state trimmed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "st-journal-"));
	process.env.SMART_TODO_STORE_DIR = join(dir, "store");
	const file = join(dir, "sess-1.jsonl");
	const entry = (data, ts) => JSON.stringify({ type: "custom", customType: "smart-todo-state", data, timestamp: ts }) + "\n";
	const old = { version: 2, goal: { source: "plugin", text: "g" }, nodes: [{ id: "t0" }], verdicts: [{ id: "v1", kind: "ledger", conclusion: "old", reasoning: "r", quotes: [], seq: 1 }], decisions: [], requirements: [] };
	const newest = { ...old, verdicts: [{ id: "v2", kind: "stop", conclusion: "new", reasoning: "r", quotes: [], seq: 2 }], nodes: [{ id: "t0" }, { id: "t1", archived: { completed: 3, dropped: 2 } }] };
	writeFileSync(file, entry(old, "2026-12-30T00:00:00Z") + entry(newest, "2026-12-30T01:00:00Z"));
	const snap = await readNewestSmartTodo(file);
	assert.equal(snap.state.verdicts[0].id, "v2");
	assert.deepEqual(snap.history.verdicts.map((v) => v.id), ["v2", "v1"], "newest first");
	assert.deepEqual(snap.history.earlierVerdicts.map((v) => v.id), ["v1"]);
	assert.deepEqual(snap.history.archived, { completed: 3, dropped: 2 });
	assert.equal(snap.history.totals.verdicts, 2);
	delete process.env.SMART_TODO_STORE_DIR;
});

// ---------------------------------------------------------------------------
// Projection bounds
// ---------------------------------------------------------------------------

test("buildProjection is byte-bounded, keeps the spine, reports history counts", () => {
	let state = tree();
	for (let i = 0; i < 30; i++) state = agent(state, { op: "add", parentId: "t1", title: `Child ${i} with a long name`, purpose: "p" });
	const { text, archived } = buildProjection(state, "main", 2048);
	assert.ok(new TextEncoder().encode(text).length <= 2048);
	assert.match(text, /Goal:/);
	assert.match(text, /History: \d+ nodes total/);
	assert.equal(archived, 0);
	const tight = buildProjection(state, "main", 120);
	assert.ok(new TextEncoder().encode(tight.text).length <= 120);
});

// ---------------------------------------------------------------------------
// Planning: whyHere / dependsOn / root gaps / plan review
// ---------------------------------------------------------------------------

test("whyHere and dependsOn are stored; dependsOn resolves batch refs and rejects unknowns", () => {
	const state = tree();
	const next = agent(state, {
		op: "init",
		items: [
			{ ref: "opt", title: "Optimize", kind: "subgoal", purpose: "Faster", whyHere: "Phase 2 after measurement", dependsOn: ["t1"] },
		],
	});
	assert.equal(node(next, "t3").whyHere, "Phase 2 after measurement");
	assert.deepEqual(node(next, "t3").dependsOn, ["t1"]);
	assert.throws(() => agent(state, { op: "add", title: "x", dependsOn: ["t99"] }), /unknown dependsOn/);
	assert.deepEqual(rootPlanGaps(state).map((n) => n.id), ["t2"], "root task without whyHere is flagged");
	assert.deepEqual(rootPlanGaps(next).map((n) => n.id), ["t2"]);
});

test("plan review: parse + apply record accept and revise verdicts", () => {
	const materials = { goal: "g", docs: [{ label: "Task map", text: "t1 Benchmark" }] };
	const accepted = parseJudgeOutput("plan", JSON.stringify({ reasoning: "sound", verdict: "accept" }), materials);
	assert.equal(accepted.ok, true);
	assert.equal(accepted.output.verdict, "accept");
	const revised = parseJudgeOutput("plan", JSON.stringify({
		reasoning: "root tasks need reasons", verdict: "revise",
		issues: [{ nodeId: "t2", issue: "no whyHere", suggestion: "move under t1 or explain" }],
	}), materials);
	assert.equal(revised.ok, true);
	const state = tree();
	const out = verdict(state, "plan", revised.output, {});
	assert.equal(out.state.verdicts.at(-1).kind, "plan");
	assert.match(out.state.verdicts.at(-1).conclusion, /plan needs revision: 1 issue/);
	const bad = verdict(state, "plan", { reasoning: "r", verdict: "maybe" }, {});
	assert.match(bad.state.verdicts.at(-1).conclusion, /not applied/);
});

test("draft review gates the plan before confirm creates the tree (no post-init plan review)", async () => {
	const f = await started({}, "Ship the Jetson port", [
		{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Run on Jetson" },
		{ title: "Benchmark", parentId: "port" },
	]);
	await tick(20);
	// §2A.5: plan review now happens on the draft (goal_review) before
	// confirm, not as a post-init verdict over a task tree that does not
	// exist yet. The committed draft carries the passed review and the
	// phase tree it produced.
	assert.equal(f.state().onboarding.review.status, "passed");
	assert.equal(f.state().onboarding.review.draftVersion, f.state().onboarding.draftVersion);
	assert.equal(f.state().verdicts.some((v) => v.kind === "plan"), false, "no post-init plan verdict");
	assert.deepEqual(f.state().nodes.map((n) => [n.id, n.title, n.parentId]), [
		["t0", "Ship the Jetson port", null],
		["t1", "Port the detector", "t0"],
		["t1.1", "Benchmark", "t1"],
	]);
});

// ---------------------------------------------------------------------------
// Hierarchy: follow-ups under the source node
// ---------------------------------------------------------------------------

test("hierarchy: report candidates nest under a root task, not t0; stop gaps prefer focus", () => {
	const state = agent(tree(), { op: "start", id: "t2" });
	const reported = applyReport(state, "t2", { result: "r", caveats: ["parity drift on clip 3"] }, LIMITS);
	assert.deepEqual(reported.candidates, ["t2.1"]);
	assert.equal(node(reported.state, "t2.1").parentId, "t2");
	const focused = agent(reported.state, { op: "focus", id: "t1" });
	const stop = verdict(focused, "stop", { verdict: "continue", reasoning: "work remains", gaps: [{ title: "Gap under focus", purpose: "p" }] }, {});
	assert.equal(node(stop.state, "t1.2").parentId, "t1", "stop gap attaches to the focus branch");
});

test("hierarchy: applyGap respects the judge's explicit parentId", () => {
	const state = agent(tree(), { op: "start", id: "t1.1" });
	const out = verdict(state, "acceptance", {
		achieved: false, method_ok: true, reasoning: "r",
		gaps: [{ title: "Filed under parity", purpose: "p", parentId: "t2" }],
	}, { subject: "t1.1" });
	assert.equal(node(out.state, "t2.1").parentId, "t2");
	assert.match(out.applied[0], /proposed t2\.1 under t2/);
});

// ---------------------------------------------------------------------------
// dispatchTitle / taskItems
// ---------------------------------------------------------------------------

test("dispatchTitle skips scaffold headings and falls back to name", () => {
	assert.equal(dispatchTitle({ index: 0, task: "# Target\n核查 X" }), "核查 X");
	assert.equal(dispatchTitle({ index: 0, task: "## Context\nSomething real" }), "Something real");
	assert.equal(dispatchTitle({ index: 0, task: "Target:\nDo the thing" }), "Do the thing");
	assert.equal(dispatchTitle({ index: 0, task: "", name: "Ada" }), "Ada");
	assert.equal(dispatchTitle({ index: 0, task: "# Target" }), "Delegated task");
	assert.equal(dispatchTitle({ index: 0, task: "node:t9 a node that does not exist" }), "node:t9 a node that does not exist");
});

test("taskItems retains the requested agent kind", () => {
	assert.deepEqual(taskItems({ agent: "scout", task: "inspect", solutionSpace: "" }), [{ index: 0, task: "inspect", agent: "scout" }]);
	assert.equal(scoutValidationClaim("Build and verify the image"), true);
	assert.equal(scoutValidationClaim("部署到测试机并验证"), true);
	assert.equal(scoutValidationClaim("Read the README and summarize"), false);
});

test("scout with a verification claim is blocked at tool_call; read-only scout passes", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port");
	const blocked = await f.emit("tool_call", { toolName: "task", toolCallId: "c1", input: { agent: "scout", task: "node:t1 Build and verify the image", solutionSpace: "" } });
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /scout is read-only/);
	const ok = await f.emit("tool_call", { toolName: "task", toolCallId: "c2", input: { agent: "scout", task: "node:t1 Inspect the driver README", solutionSpace: "" } });
	assert.equal(ok?.block, undefined);
});

// ---------------------------------------------------------------------------
// Walltime / applicability / language
// ---------------------------------------------------------------------------

test("audit findings carry applicability; aggregate findings carry type and ms", () => {
	const parsed = parseJudgeOutput("audit", JSON.stringify({
		finding: "none", applicability: "not_applicable", reasoning: "no comparison was asked for",
	}), { goal: "g", docs: [{ label: "d", text: "delivery" }] });
	assert.equal(parsed.ok, true);
	assert.equal(parsed.output.applicability, "not_applicable");
	const delivery = { goal: "g", docs: [{ label: "d", text: "delivery" }], requirements: [{ id: "R1", text: "runs" }], subject: "delivery", purpose: "runs" };
	const answer = {
		key: "M3", type: "audit", subject: "two-sided comparison and parity", tier: "deep", state: "ok",
		output: { finding: "none", applicability: "not_applicable", reasoning: "nothing compared" },
		ms: 123, queuedMs: 0, spend: { calls: 1, inputTokens: 1, outputTokens: 1 },
	};
	const judgement = Q.aggregate({ id: "j", requirements: delivery.requirements, questions: Q.audits(delivery, { judgement: "j" }), answers: [answer] });
	const finding = judgement.findings.find((f) => f.question === "M3");
	assert.deepEqual({ type: finding.type, ms: finding.ms, applicability: finding.applicability }, { type: "audit", ms: 123, applicability: "not_applicable" });
});

test("verdicts are stamped with walltime/calls/parallel/language; detectLanguage follows the owner", () => {
	assert.equal(detectLanguage("把检测器移植到 Jetson"), "zh");
	assert.equal(detectLanguage("Port the detector to Jetson"), "en");
	assert.equal(detectLanguage("انقل الكاشف إلى Jetson"), "ar");
	const out = verdict(tree(), "stop", { verdict: "done", reasoning: "done" }, { timing: { wallMs: 38400, calls: 9, parallel: 4, language: "zh" } });
	const v = out.state.verdicts.at(-1);
	assert.deepEqual({ wallMs: v.wallMs, calls: v.calls, parallel: v.parallel, language: v.language }, { wallMs: 38400, calls: 9, parallel: 4, language: "zh" });
	assert.equal(isState(out.state), true);
});

test("owner_need question carries environment/permission context and demands a concrete reason", () => {
	const delivery = { goal: "g", docs: [], requirements: [], subject: "delivery", purpose: "deploy", language: "zh" };
	const question = Q.ownerNeed(delivery, [{ n: 1, title: "Deploy to test LXC", purpose: "verify the image" }], "j", 1);
	assert.match(question.materials.question, /Environment and permissions/);
	assert.match(question.materials.question, /test deployment the agent can run itself/);
	assert.match(question.materials.question, /why the agent cannot do it/);
	assert.match(question.materials.question, /Answered owner decisions/);
	assert.equal(question.materials.language, "zh");
});

test("acceptance delivery carries answered owner decisions so a resolved blocker is not asked again", () => {
	let state = tree();
	state = agent(state, { op: "owner", question: "Login to Taobao?", why: "owner login", nodeId: "t1" });
	state = user(state, { op: "answer", id: "d1", answer: "Logged in" });
	const delivery = acceptanceDelivery(state, "t1");
	assert.ok(delivery, "delivery exists");
	const doc = delivery.docs.find((d) => d.label.includes("Answered owner decisions"));
	assert.ok(doc, "answered decisions document present");
	assert.match(doc.text, /Login to Taobao\?/);
	assert.match(doc.text, /Logged in/);
});

// ---------------------------------------------------------------------------
// Owner answers, progress, start
// ---------------------------------------------------------------------------

test("owner answer via /smart-todo answer appends to the thread and defers to the thread judge", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port");
	await f.tool({ op: "owner", question: "Ship without the second camera?", why: "cost" });
	await f.slash("answer d1 Ship without it");
	// Plain free text never resolves directly: it appends and waits for
	// the thread judge (disabled here, so a bounded needs_agent note).
	assert.equal(f.state().decisions[0].status, "waiting_agent");
	assert.equal(f.state().decisions[0].answer, "Ship without it");
	const ownerEntry = f.state().decisions[0].thread.find((m) => m.role === "owner");
	assert.equal(ownerEntry.text, "Ship without it");
	assert.equal(f.state().decisions[0].resolution, undefined);
});

test("agent_end emits a deterministic progress event", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port");
	await f.emit("agent_end", { willContinue: false });
	assert.ok(f.sent.some((s) => s.payload.customType === "smart-todo:progress"), "progress event present");
});

test("/smart-todo start triggers a turn; plain goal (even --no-start) sends none", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", [
		{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Run on Jetson" },
	]);
	// The onboarding flow itself never starts a mainline turn: only the
	// proposal delivery (triggerTurn) is sent, never a smart-todo:start.
	assert.equal(f.sent.some((s) => s.payload.customType === "smart-todo:start"), false, "confirm does not start a turn");
	const before = f.sent.length;
	await f.slash("start");
	const start = f.sent.slice(before).find((s) => s.options?.triggerTurn && s.payload.customType === "smart-todo:start");
	assert.ok(start, "start triggered a turn");
	// A fresh plain goal is draft-only: no turn, no state.
	const g = fixture({ settings: { judgeTokenBudget: 0 } });
	await g.emit("session_start");
	const gBefore = g.sent.length;
	await g.slash("goal Ship the Jetson port --no-start");
	assert.equal(g.state(), undefined);
	assert.equal(g.sent.slice(gBefore).some((s) => s.options?.triggerTurn), false, "--no-start sends no turn");
});
