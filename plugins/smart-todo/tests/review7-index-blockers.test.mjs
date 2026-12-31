// Seventh review index.ts acceptance coverage (Review7Index). One focused
// test per blocker, driving the real extension through SDK-shaped event
// envelopes with only the model call scripted (fixture.mjs pattern).
import assert from "node:assert/strict";
import test from "node:test";
import { confirmDraft, fixture, ownerInput, started, tick } from "./fixture.mjs";
import { ownerReplyAgreesWithQuestion } from "../src/index.ts";
import { readStoreForBranch } from "../src/store.ts";

const GOAL = "Ship the Jetson port";
const GOAL2 = "Ship the parser rewrite";
const EN_REPORT = `## Result
The detector runs on the Jetson at 9.8 fps.

## Evidence
\`bench.py --device jetson\` on build 4f2a, three runs.

## Method
Timed the full pipeline end to end on the target board.

## Caveats and unverified
- Only tested for 60 s

## Discovered must-do work
- Calibrate the second camera
`;
const EN_REPORT_2 = EN_REPORT.replace("9.8 fps", "3.2 fps").replace("Calibrate the second camera", "Recalibrate the sensor");

const lastDraft = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
const ownerInputEvents = (f) => f.entries.filter((e) => e.customType === "smart-todo-owner-input").map((e) => e.data.event);
const dispatchEntries = (f) => f.entries.filter((e) => e.customType === "smart-todo-dispatch");

// (Seventh review 1) Authorization must agree on the target/scope, not
// just any shared verb: "部署" shared between a 生产环境 question and a
// 测试环境 reply never authorizes the asked production deploy.
test("Seventh-1: a reply naming a different scope never authorizes the asked action", () => {
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到生产环境吗？", "同意部署到测试环境"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到生产环境吗？", "同意部署到生产环境"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准部署到生产环境吗？", "同意"), true, "a bare affirmation still stands");
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to production?", "agree to deploy to staging"), false);
	assert.equal(ownerReplyAgreesWithQuestion("approve deploying to production?", "approve deploying to production"), true);
	// The Review6 B2 contract still holds unchanged.
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意写 issue"), false);
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意上线部署"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意"), true);
});

// (Seventh review 2) A natural-language owner event recorded while an
// onboarding draft is active carries the CURRENT draft binding at RECORD
// time; an event recorded before any draft exists carries none. Without
// this the skip-review authority of a natural-language answer dies at a
// restart (the rejection demands a full draft binding on every path).
test("Seventh-2: natural-language owner events carry the active draft binding at record time", async () => {
	const f = fixture();
	await f.emit("session_start");
	const startId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	const startEvent = ownerInputEvents(f).find((e) => e.inputEventId === startId);
	assert.equal(startEvent?.draftId, undefined, "an event recorded before the draft carries no binding");
	await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	await tick();
	const draft = lastDraft(f);
	assert.ok(draft, "a draft exists");
	await ownerInput(f, "继续推进这个计划");
	const followUp = ownerInputEvents(f).at(-1);
	assert.equal(followUp.draftId, draft.draftId, "the event records the active draft's id");
	assert.equal(followUp.draftVersion, draft.draftVersion, "the event records the active draft's version");
});

// (Seventh review 14, re-scoped by #218-13/B2f) The admission's queueId
// is the authoritative delivery identity AT THE CONSUMPTION RECEIPT:
// before_agent_start records no owner authority at all (an abandoned
// run's message never reaches the transcript), and the message_end
// receipt binds by the queueId exactly — no text fallback while a
// queueId is present, so an identical stale announcement never
// cross-binds.
test("Seventh-14: queueId is authoritative at the receipt — no text fallback, no ambiguous FIFO binding", async () => {
	const f = await started({}, GOAL);
	await tick();
	await f.emit("input", { type: "input", text: "继续推进", source: "rpc", queueId: "QA" });
	await f.emit("input", { type: "input", text: "继续推进", source: "rpc", queueId: "QB" });
	// A before_agent_start — even one carrying an unknown queueId —
	// records no owner authority: the hook layer only pre-binds.
	await f.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: "继续推进", systemPrompt: [], queueId: "QZ" });
	assert.equal(ownerInputEvents(f).some((e) => e.text === "继续推进"), false, "the run-start hook records no owner authority");
	// The exact identity binds at the receipt and records under its own
	// admission id.
	await f.emit("message_end", { type: "message_end", message: { role: "user", content: "继续推进" }, queueId: "QA" });
	await tick();
	assert.equal(ownerInputEvents(f).at(-1)?.inputEventId, "QA", "the exact admission records the owner event at its receipt");
	assert.equal(ownerInputEvents(f).some((e) => e.text === "继续推进" && e.inputEventId === "QB"), false, "the stale identical announcement was never bound");
	// A queueId-less start with two identical announcements pending is
	// ambiguous at the FIFO layer: it records nothing either.
	await f.emit("input", { type: "input", text: "同样的话", source: "rpc", queueId: "QC" });
	await f.emit("input", { type: "input", text: "同样的话", source: "rpc", queueId: "QD" });
	await f.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: "同样的话", systemPrompt: [] });
	assert.equal(ownerInputEvents(f).some((e) => e.text === "同样的话"), false, "an ambiguous queueId-less start records no owner authority");
	// With the delivery identity present at the receipt, the exact
	// admission binds even though an identical stale one exists.
	await f.emit("message_end", { type: "message_end", message: { role: "user", content: "同样的话" }, queueId: "QD" });
	await tick();
	assert.equal(ownerInputEvents(f).at(-1)?.inputEventId, "QD", "the exact admission binds over the stale sibling");
});

// (Seventh review 7) Never summarize over an unfinished ledger: an
// admitted-but-unconsumed owner input has not been judged, so its
// requirements may still land after a summary goes out.
test("Seventh-7: a queued owner input blocks the summary request until consumed", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "Met.", gaps: [], decisions: [] }) }, GOAL, [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	// An admitted-but-unconsumed owner input: its ledger judgement has
	// not run, so the ledger may still grow while the summary goes out.
	await f.emit("input", { type: "input", text: "继续", source: "rpc", queueId: "QG1" });
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	await tick();
	assert.equal(f.state().completion.summaryState, "none", "the queued input blocks the summary request");
	// Consume the admission (its message_end applies it), drain the
	// judgement queue, then the summary is requested.
	await f.emit("message_end", { type: "message_end", message: { role: "user", content: "继续" }, queueId: "QG1" });
	await tick(12);
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	await tick();
	assert.equal(f.state().completion.summaryState, "requested", "once the input is consumed the summary is requested");
});

// (Seventh review 9) The live agent_end ACK path saves applySummaryAck's
// result directly; the reducer's ack action sets the completed control,
// so the direct path must sync it — otherwise a completed goal keeps
// `active` control and /smart-todo start can re-trigger it.
test("Seventh-9: the live ACK path syncs the completed control", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "Met.", gaps: [], decisions: [] }) }, GOAL, [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	await tick();
	assert.equal(f.state().completion.summaryState, "requested", "the summary is requested");
	const dispatch = f.sent.find((s) => s.payload.customType === "smart-todo:complete");
	assert.ok(dispatch, "the summary dispatch was sent");
	const marker = dispatch.payload.details.smartTodoSummary;
	assert.ok(marker?.attemptId, "the dispatch carries the attempt marker");
	// The bound summary run starts; the host receipt binds the attempt.
	await f.emit("agent_start", {});
	await f.emit("message_start", { type: "message_start", message: { role: "custom", customType: "smart-todo:complete", details: { smartTodoSummary: { attemptId: marker.attemptId } } } });
	assert.equal(f.state().completion.summaryState, "waiting_ack", "the dispatch run binds the attempt");
	// The run's final assistant text: journaled, then the terminal
	// agent_end acks it through the direct-save path.
	const text = "Goal complete: the Jetson port ships.";
	f.entries.push({ type: "message", id: "msg-final-ack", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
	await f.emit("message_end", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
	await f.emit("agent_end", {});
	await tick();
	assert.equal(f.state().completion.summaryState, "acked", "the bound final text acks");
	assert.equal(f.state().control.mode, "completed", "the ack syncs the completed control");
});

// (Seventh review 6) A node closed while its acceptance judgement is in
// flight must settle the obligation, never persist a pending record: the
// closed node's requeue is a no-op, so the pending record would block
// completion forever.
test("Seventh-6: a closed node's stale acceptance settles instead of stranding pending", async () => {
	const held = [];
	const f = await started({ judge: (kind) => { if (kind === "acceptance") { const p = Promise.withResolvers(); held.push(p); return p.promise; } return undefined; } }, GOAL, [{ title: "Only task" }]);
	await tick();
	// Report on t1: its acceptance judgement goes in flight.
	const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c-b6", input: { agent: "task", task: "node:t1 work", solutionSpace: "" } });
	await f.emit("tool_result", { toolName: "task", toolCallId: "c-b6", input: call.input, isError: false, content: [], details: { results: [{ index: 0, id: "W6", exitCode: 0, output: EN_REPORT }] } });
	await tick();
	assert.ok(held.length > 0, "the acceptance judgement went in flight");
	// Close the node while the judgement is in flight.
	await f.tool({ op: "drop", id: "t1", rationale: "superseded by the replacement" });
	// Resolve the in-flight acceptance: its node is closed now.
	for (const p of held) p.resolve({ achieved: true, method_ok: true, reasoning: "ok", quotes: [], gaps: [] });
	await tick(12);
	const stranded = f.state().obligations.filter((o) => o.kind === "acceptance" && (o.status === "pending" || o.status === "running"));
	assert.equal(stranded.length, 0, "a closed node's acceptance obligation is settled, never stranded pending");
});

// (Seventh review 5) A thread judgement lost to a restart strands its
// decision forever: the owner's answer is in the thread, the decision is
// open, and nothing re-dispatches the judge. The restore path re-runs it.
test("Seventh-5: a restart re-dispatches a waiting thread judgement", async () => {
	const f = await started({ judge: (kind) => kind === "thread" ? { verdict: "needs_agent", text: "Agent must act.", reasoning: "needs agent" } : undefined }, GOAL, [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "Which target board?", why: "Owner must choose", options: [] });
	await f.slash("answer d1 Use the Orin nano");
	await tick(12);
	const decision = f.state().decisions.find((d) => d.id === "d1");
	assert.equal(decision.status, "waiting_agent", "the deferred answer leaves the decision waiting for agent action");
	// Crash window (#218-3): the judge's classification never landed —
	// strip it from the persisted state so the thread carries the owner
	// reply with no judge note behind it. #218-3 re-judges ONLY such
	// unconsumed replies; a reply the judge already classified is never
	// re-judged (pinned by issue218-b2ab.test.mjs B2b).
	const st = structuredClone(f.state());
	const crashed = st.decisions.find((x) => x.id === "d1");
	crashed.thread = crashed.thread.filter((m) => m.role !== "judge");
	f.entries[f.entries.findLastIndex((e) => e.customType === "smart-todo-state")] = { type: "custom", customType: "smart-todo-state", data: st };
	const before = f.state().obligations.filter((o) => o.kind === "thread" && o.subjectId === "d1").length;
	// Restart: the restored decision carries the owner reply but no live
	// thread record — the judge must be re-dispatched.
	await f.emit("session_start");
	await tick(12);
	const after = f.state().obligations.filter((o) => o.kind === "thread" && o.subjectId === "d1").length;
	assert.ok(after > before, `the restart re-dispatched the lost thread judgement (obligations ${before} -> ${after})`);
});

// (Seventh review 12) Goal replacement isolates the dispatch epoch:
// old-goal children still bound in jobs/captured would write their late
// reports onto the new goal's same-named nodes.
test("Seventh-12: goal replacement isolates the dispatch epoch", async () => {
	const f = await started({}, GOAL, [{ title: "Old task" }]);
	await tick();
	// Bind an old-goal child to t1 through the async-spawn tracking.
	const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c-12", input: { agent: "task", task: "node:t1 old work", solutionSpace: "" } });
	await f.emit("tool_result", { toolName: "task", toolCallId: "c-12", input: call.input, isError: false, content: [], details: { async: {}, progress: [{ index: 0, id: "OldWorker" }] } });
	await tick();
	assert.ok(dispatchEntries(f).at(-1)?.data.jobs?.OldWorker, "the old child is bound before replacement");
	// Replace the goal through onboarding confirm.
	const startId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL2}`);
	await f.tool({ op: "goal_start", goalText: GOAL2, ownerMessageId: startId, inputEventId: startId });
	await tick();
	await confirmDraft(f, GOAL2, [{ title: "New task" }]);
	await tick();
	assert.deepEqual(dispatchEntries(f).at(-1)?.data.jobs ?? {}, {}, "goal replacement clears the dispatch map");
	// A fresh dispatch under the new goal rebinds its own child.
	const call2 = await f.emit("tool_call", { toolName: "task", toolCallId: "c-12n", input: { agent: "task", task: "node:t1 new work", solutionSpace: "" } });
	await f.emit("tool_result", { toolName: "task", toolCallId: "c-12n", input: call2.input, isError: false, content: [], details: { async: {}, progress: [{ index: 0, id: "NewWorker" }] } });
	await tick();
	// The late old-goal delivery finds no binding and is ignored: it must
	// never write into the new goal's t1.
	await f.emit("tool_result", { toolName: "wait", toolCallId: "c-12w", input: {}, isError: false, content: [], details: { jobs: [{ id: "OldWorker", status: "completed", resultText: EN_REPORT }] } });
	await tick();
	const dispatchAfter = dispatchEntries(f).at(-1);
	assert.deepEqual(Object.keys(dispatchAfter?.data.jobs ?? {}).sort(), ["NewWorker"], "only the new goal's child stays bound");
	assert.equal(f.state().nodes.find((n) => n.id === "t1")?.report, undefined, "a late old-goal delivery never writes into the new goal's t1");
});

// (Seventh review 13, A.7) A draft plan review that fails gets a bounded
// retry per draft version, then lands an explicit draft_blocked — never
// a silent strand in draft_planning, never an init.
test("Seventh-13: draft review failure lands draft_blocked after bounded retries", async () => {
	const f = fixture({ judge: (kind) => { if (kind === "plan") return Promise.reject(new Error("judge down")); } });
	await f.emit("session_start");
	const startId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	await f.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: startId, inputEventId: startId });
	await tick();
	await f.tool({ op: "goal_ground", facts: [{ claim: GOAL, source: "document", locator: "fixture" }] });
	await f.tool({ op: "goal_plan", vision: { original: GOAL, successCriteria: [GOAL], constraints: [] }, phases: [{ title: GOAL, purpose: GOAL, acceptance: GOAL }], requirements: [{ text: GOAL, quote: GOAL }] });
	await tick(6);
	// Each failure schedules exactly one bounded retry (2 s); after the
	// bound the draft is blocked explicitly, never stranded.
	for (let i = 0; i < 4; i++) {
		f.fire((t) => t.delay === 2000);
		await tick(6);
	}
	assert.equal(lastDraft(f)?.status, "draft_blocked", "exhausted review retries block the draft explicitly (A.7)");
});

// (Seventh review 11) A withdrawal-driven recomputation must match the
// fixed input.ts semantics: the pause stands (queued resume deferred) and
// a queued resume is never pre-applied — it takes effect only when the
// host actually consumes it.
test("Seventh-11: withdrawal during pause keeps the pause and never pre-applies a queued resume", async () => {
	const f = await started({ settings: { judgeTokenBudget: 0 } }, GOAL, [{ title: "Camera" }]);
	await tick();
	await f.prompt("停下来，先别动");
	assert.equal(f.state().control.mode, "paused_by_owner", "the pause stands");
	// A queued resume announcement (admitted, not consumed).
	await f.emit("input", { type: "input", text: "继续", source: "rpc", queueId: "QR1" });
	assert.equal(f.state().inputs.find((e) => e.eventId === "QR1")?.state, "queued", "the resume admission is queued");
	await f.prompt("先记录这件事");
	const unrelated = f.state().inputs.find((e) => /先记录/.test(e.text) && e.state === "applied");
	assert.ok(unrelated, "an unrelated applied input exists");
	await f.slash(`withdraw ${unrelated.eventId}`);
	await tick();
	assert.equal(f.state().control.mode, "paused_by_owner", "withdrawing an unrelated input never lifts the pause");
	assert.equal(f.state().inputs.find((e) => e.eventId === "QR1")?.state, "queued", "the queued resume stays queued — it applies only when the host consumes it");
	assert.equal(f.state().inputs.find((e) => e.eventId === unrelated.eventId)?.state, "withdrawn", "the unrelated input is withdrawn");
});

// (Seventh review 4) Triage binds the actually-captured durable report
// version: state.reports is never populated by the reducer, so the binding
// must read the store's snapshot reports. A report B on the same node
// after report A stales A's in-flight triage, and the durable replacement
// record carries a real store report identity.
test("Seventh-4: triage binds the durable report identity; a second report stales the first", async () => {
	const held = [];
	const f = await started({ judge: (kind) => { if (kind === "triage") { const p = Promise.withResolvers(); held.push(p); return p.promise; } if (kind === "acceptance") return { achieved: true, method_ok: true, reasoning: "ok", quotes: [], gaps: [] }; return undefined; } }, GOAL, [{ title: "Only task" }]);
	await tick();
	// Report A on t1: its triage goes in flight (held[0]).
	const call1 = await f.emit("tool_call", { toolName: "task", toolCallId: "c-b4a", input: { agent: "task", task: "node:t1 work-a", solutionSpace: "" } });
	await f.emit("tool_result", { toolName: "task", toolCallId: "c-b4a", input: call1.input, isError: false, content: [], details: { results: [{ index: 0, id: "A4", exitCode: 0, output: EN_REPORT }] } });
	await tick();
	// Report B on the SAME node supersedes A.
	const call2 = await f.emit("tool_call", { toolName: "task", toolCallId: "c-b4b", input: { agent: "task", task: "node:t1 work-b", solutionSpace: "" } });
	await f.emit("tool_result", { toolName: "task", toolCallId: "c-b4b", input: call2.input, isError: false, content: [], details: { results: [{ index: 0, id: "B4", exitCode: 0, output: EN_REPORT_2 }] } });
	await tick();
	// Resolve A's in-flight triage: it must go stale (B superseded it),
	// and its durable replacement record binds a REAL store report id.
	held[0].resolve({ reasoning: "r", candidates: [] });
	await tick(12);
	const bound = f.state().obligations.filter((o) => o.kind === "triage" && o.reportId);
	assert.ok(bound.length > 0, "the staled triage's durable replacement binds the report identity");
	const stored = readStoreForBranch(f.session, { goalId: f.state().goalId });
	const durable = new Set((stored?.snapshot.reports ?? []).map((r) => r.reportId));
	assert.ok(bound.every((o) => durable.has(o.reportId)), "every bound report id names a real durable store record");
});