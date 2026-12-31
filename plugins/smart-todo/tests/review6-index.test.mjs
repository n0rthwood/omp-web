import assert from "node:assert/strict";
import test from "node:test";
import { ownerInput, started, tick, fixture } from "./fixture.mjs";
import { mutateInternal } from "../src/state.ts";
import { ownerAffirms, ownerReplyAgreesWithQuestion } from "../src/index.ts";

// Review6 index.ts acceptance coverage. One focused test per blocker,
// driving the real extension through SDK-shaped event envelopes with only
// the model call scripted (fixture.mjs pattern).

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const GOAL = "Ship the Jetson port";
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

const lastDraft = (f) => f.entries.filter((e) => e.customType === "smart-todo-onboarding").at(-1)?.data.draft;
const stateEntries = (f) => f.entries.filter((e) => e.customType === "smart-todo-state");

// (B1) An agent-origin answer is rejected BEFORE any owner record or
// archive write: a forged inputEventId never becomes owner authority.
test("B1: agent-origin answer is rejected before any owner record is written", async () => {
	const f = await started({}, GOAL, [{ title: "Only task" }]);
	await tick();
	const before = f.entries.filter((e) => e.customType === "smart-todo-owner-input").length;
	const out = await f.tool({ op: "answer", id: "d1", answer: "yes, proceed", inputEventId: "forged-evt" });
	assert.equal(out.isError, true, "an agent-origin answer is rejected");
	assert.match(out.content[0].text, /owner/i, "the rejection names the owner's call");
	assert.equal(f.entries.filter((e) => e.customType === "smart-todo-owner-input").length, before, "no owner record was written for the agent answer");
	assert.equal(f.state().inputs.some((i) => i.eventId === "forged-evt"), false, "no state input record for the forged id");
});

// (B2) A reply must agree with the action the question asked about, not
// merely lack a negation. The review's exact case stays unauthorized.
test("B2: reply must agree with the asked action, not merely lack negation", () => {
	// The review's case: "同意写 issue" answering "批准上线部署吗？".
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意写 issue"), false);
	// A matching action agrees.
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意上线部署"), true);
	// A bare affirmation carries no action and agrees with any question.
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "同意"), true);
	assert.equal(ownerReplyAgreesWithQuestion("批准上线部署吗？", "ok"), true);
	// A different Latin action stays unauthorized (stopwords must not
	// create a false match).
	assert.equal(ownerReplyAgreesWithQuestion("approve the deployment?", "agree to write an issue"), false);
	assert.equal(ownerReplyAgreesWithQuestion("approve the deployment?", "approve the deployment"), true);
	// ownerAffirms still gates negation/ambiguity.
	assert.equal(ownerAffirms("不同意"), false);
	assert.equal(ownerAffirms("同意"), true);
});

// (B4 ordering) A confirmation committed BEFORE the proposal delivery
// message never confirms against it, even when its seq outranks the
// reserved deliveredSeq (the async-send race the review describes).
test("B4: a confirmation committed before the delivery message is rejected", async () => {
	const f = await started({}, GOAL, [{ title: "Only task" }]);
	await tick();
	const draft = lastDraft(f);
	assert.ok(draft?.proposal, "the fixture confirmed a proposal");
	// A real owner confirmation, recorded after the delivery.
	const evtId = await ownerInput(f, "确认，按这个计划开始");
	// Simulate the race: move the owner record ahead of the delivery
	// message in the journal while keeping its (higher) seq.
	const ownerIdx = f.entries.findIndex((e) => e.customType === "smart-todo-owner-input" && e.data?.event?.inputEventId === evtId);
	const deliveryIdx = f.entries.findIndex((e) => e.type === "custom_message" && e.customType === "smart-todo:goal-proposal");
	assert.ok(ownerIdx > -1 && deliveryIdx > -1 && ownerIdx > deliveryIdx, "the owner record lands after the delivery");
	const [ownerEntry] = f.entries.splice(ownerIdx, 1);
	f.entries.splice(deliveryIdx, 0, ownerEntry);
	const out = await f.tool({ op: "goal_confirm", proposalId: draft.proposal.proposalId, draftVersion: draft.draftVersion, draftId: draft.draftId, inputEventId: evtId });
	assert.equal(out.isError, true, "a pre-delivery confirmation is rejected");
	assert.match(out.content[0].text, /before the proposal delivery/i, "the rejection names the ordering violation");
});

// (B4 identity) Reusing a proposalId across a revision binds delivery to
// the CURRENT draft version's commit, never an older version's message.
test("B4: a reused proposalId binds delivery to the current draftVersion", async () => {
	const f = fixture();
	await f.emit("session_start");
	const inputEventId = await ownerInput(f, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	const must = async (input, label) => { const out = await f.tool(input); if (out.isError) throw new Error(`${label}: ${out.content[0].text}`); return out; };
	await must({ op: "goal_start", goalText: GOAL, ownerMessageId: inputEventId, inputEventId }, "start");
	await must({ op: "goal_ground", facts: [{ claim: GOAL, source: "document", locator: "fixture" }] }, "ground");
	await must({ op: "goal_plan", vision: { original: GOAL, successCriteria: [GOAL], constraints: [] }, phases: [{ title: GOAL, purpose: GOAL, acceptance: GOAL }], requirements: [{ text: GOAL, quote: GOAL }] }, "plan");
	await must({ op: "goal_review", verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "fixture" }, "review");
	await must({ op: "goal_propose", proposalId: "P", messageId: "M1" }, "propose v1");
	const v1 = lastDraft(f);
	assert.equal(v1.proposal.proposalId, "P");
	const v1Seq = v1.proposal.deliveredSeq;
	// Revise (a real owner change request), then re-propose reusing the
	// SAME proposalId under a new version and message id.
	const revId = await ownerInput(f, "改一下计划，先做基准测试");
	await must({ op: "goal_revise", reason: "先做基准测试", inputEventId: revId }, "revise");
	const v2base = lastDraft(f);
	assert.ok(v2base.draftVersion > v1.draftVersion, "the revision bumped the draft version");
	await must({ op: "goal_ground", facts: [{ claim: GOAL, source: "document", locator: "fixture" }] }, "ground2");
	await must({ op: "goal_plan", vision: { original: GOAL, successCriteria: [GOAL], constraints: [] }, phases: [{ title: GOAL, purpose: GOAL, acceptance: GOAL }], requirements: [{ text: GOAL, quote: GOAL }] }, "plan2");
	await must({ op: "goal_review", verdict: "accept", reasoning: "sound", reviewer: "judge", reviewEvidence: "fixture" }, "review2");
	await must({ op: "goal_propose", proposalId: "P", messageId: "M2" }, "propose v2");
	const v2 = lastDraft(f);
	assert.equal(v2.proposal.proposalId, "P");
	// Delivery must bind to the v2 commit (message M2), not the stale v1
	// message that reuses the same proposalId.
	const v2Delivery = f.entries.filter((e) => e.type === "custom_message" && e.customType === "smart-todo:goal-proposal" && e.details?.messageId === "M2").at(-1);
	assert.ok(v2Delivery, "a v2 delivery message was committed");
	assert.equal(v2.proposal.deliveredSeq, v2Delivery.details.deliveredSeq, "the draft binds the v2 delivery, not the stale v1 one");
	assert.ok(v2.proposal.deliveredSeq > v1Seq, "the bound delivery is the newer commit");
});

// (B5/B6) A report judgement with no usable output settles into ONE
// explicit terminal record with a reason — never silently dropped, never
// a blocking pending.
test("B5/B6: a failed report judgement leaves an explicit terminal record, not a blocking pending", async () => {
	const f = await started({ judge: () => undefined }, GOAL, [{ title: "Port the detector", kind: "subgoal" }]);
	await tick();
	const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c-b5", input: { agent: "task", task: "node:t1 bench", solutionSpace: "" } });
	const result = await f.emit("tool_result", {
		toolName: "task", toolCallId: "c-b5", input: call.input, isError: false, content: [],
		details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: EN_REPORT }] },
	});
	assert.match(result.additionalContext, /stored/i, "the report was stored");
	await tick(12);
	const obligations = f.state().obligations ?? [];
	const triage = obligations.filter((o) => o.kind === "triage");
	const acceptance = obligations.filter((o) => o.kind === "acceptance");
	assert.ok(triage.length >= 1 && acceptance.length >= 1, "triage and acceptance subjects were recorded");
	// The state-legal terminal mapping: inconclusive-family (triage)
	// settles stale, blocked-family (acceptance) settles failed.
	for (const o of triage) {
		assert.equal(o.status, "stale", "the triage record is terminal stale, not pending/running");
		assert.equal(o.terminalReason, "no_usable_output", "the record carries the no-output reason");
	}
	for (const o of acceptance) {
		assert.equal(o.status, "failed", "the acceptance record is terminal failed, not pending/running");
		assert.equal(o.terminalReason, "no_usable_output", "the record carries the no-output reason");
	}
	assert.equal(obligations.some((o) => o.status === "pending" || o.status === "running"), false, "no failed judgement leaves live work");
});

// (B5 ledger) A ledger judgement with no usable output RETRIES the exact
// owner subject durably (an owner requirement must reach the ledger) and
// settles terminal past the bound — never marked done on an empty result.
test("B5: a failed ledger judgement retries the owner subject then settles terminal", async () => {
	const f = await started({ judge: () => undefined }, GOAL, [{ title: "Only task" }]);
	await tick();
	await f.prompt("Also measure the power draw.");
	await tick(20);
	const ledger = (f.state().obligations ?? []).filter((o) => o.kind === "ledger");
	assert.ok(ledger.length >= 1, "the ledger subject was durably recorded");
	for (const o of ledger) {
		assert.notEqual(o.status, "done", "an empty ledger result is never marked done");
	}
	const settled = ledger.at(-1);
	assert.ok(settled.status === "failed" || settled.status === "stale", "the ledger record settles terminal past the bound");
	assert.match(settled.terminalReason ?? "", /retry_limit_reached|no_usable_output/, "the terminal record carries a reason");
});

// (B7) A pending obligation persisted before a restart is dispatched after
// tool activation on session_start — not skipped because the tool was not
// yet active when the rebuild ran.
test("B7: a pending obligation is dispatched on session_start after activation", async () => {
	const f = await started({ judge: (kind) => (kind === "ledger" ? { reasoning: "ok", add: [], modify: [], waive: [], answers: [] } : undefined) }, GOAL, [{ title: "Only task" }]);
	await tick();
	const inputId = await ownerInput(f, "Also measure the power draw.");
	const base = f.state();
	const deps = {
		kind: "committed", sessionId: base.sessionId ?? "s1", branchId: base.branchId ?? "b1",
		goalId: base.goalId, goalVersion: base.versions.goalVersion, controlVersion: base.versions.controlVersion,
		inputWatermark: base.versions.inputWatermark, requirementVersion: base.versions.requirementVersion,
		evidenceVersion: base.versions.evidenceVersion, threadVersion: base.versions.threadVersion,
		completionVersion: base.versions.completionVersion,
	};
	const seeded = mutateInternal(base, {
		op: "obligation", action: "enqueue", kind: "ledger", subjectId: "ledger", judgementId: "j-b7",
		dependencies: deps, subjectKey: `ledger:${inputId}`, ownerInputEventId: inputId, ownerMessageId: inputId,
	}, LIMITS, "judge");
	const pendingId = seeded.obligations.at(-1).id;
	f.pi.appendEntry("smart-todo-state", { ...seeded, revision: base.revision + 1 });
	assert.equal(f.state().obligations.find((o) => o.id === pendingId).status, "pending");
	const ledgerCallsBefore = f.calls.filter((c) => c.kind === "ledger").length;
	await f.emit("session_start");
	await tick(12);
	assert.ok(f.calls.filter((c) => c.kind === "ledger").length > ledgerCallsBefore, "the restart dispatched the pending obligation");
	const settled = f.state().obligations.find((o) => o.id === pendingId);
	assert.equal(settled.status, "done", "the replayed obligation settles, not stranded pending");
});

// (B8) A report on one node must not falsely stale an in-flight triage on
// a DIFFERENT node. The global evidence/node-version binding this review
// removed would have stale every unrelated judgement on any report; the
// fix binds the triage to its own source-report identity instead.
test("B8: a report on another node does not falsely stale an in-flight triage", async () => {
	const held = [];
	const f = await started({
		judge: (kind) => {
			if (kind === "triage") { const p = Promise.withResolvers(); held.push(p); return p.promise; }
			if (kind === "acceptance") return { achieved: true, method_ok: true, reasoning: "ok", quotes: [], gaps: [] };
			return undefined;
		},
	}, GOAL, [
		{ ref: "a", title: "Node A", kind: "subgoal", purpose: "First work" },
		{ ref: "b", title: "Node B", kind: "subgoal", purpose: "Second work" },
	]);
	await tick();
	const R1 = EN_REPORT;
	const R2 = EN_REPORT.replace("9.8 fps", "3.2 fps").replace("Calibrate the second camera", "Recalibrate the sensor");
	// Report on node A (t1): its triage goes in flight (held[0]).
	const call1 = await f.emit("tool_call", { toolName: "task", toolCallId: "c-b8a", input: { agent: "task", task: "node:t1 work-a", solutionSpace: "" } });
	await f.emit("tool_result", { toolName: "task", toolCallId: "c-b8a", input: call1.input, isError: false, content: [], details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: R1 }] } });
	await tick();
	const candidates = f.state().nodes.filter((n) => n.status === "candidate").map((n) => n.id);
	assert.ok(candidates.length > 0, "node A's report harvested candidates");
	// A report on a DIFFERENT node (t2) bumps the global evidence counter.
	const call2 = await f.emit("tool_call", { toolName: "task", toolCallId: "c-b8b", input: { agent: "task", task: "node:t2 work-b", solutionSpace: "" } });
	await f.emit("tool_result", { toolName: "task", toolCallId: "c-b8b", input: call2.input, isError: false, content: [], details: { results: [{ index: 0, id: "Bo", exitCode: 0, output: R2 }] } });
	await tick();
	// Resolve node A's in-flight triage: it must still apply — an
	// unrelated report on node B never staled it.
	held[0].resolve({ reasoning: "r", candidates: candidates.map((id) => ({ id, verdict: "required", reasoning: "needed", purpose: "p" })) });
	await tick(12);
	assert.equal(f.state().verdicts.filter((v) => v.kind === "triage").length, 1, "node A's triage verdict applied (no false stale)");
	assert.ok(candidates.every((id) => f.state().nodes.find((n) => n.id === id)?.status !== "candidate"), "the verdict applied to node A's candidates");
});

// (B9) An async thread resolution saves through commitReconciled: the
// decision resolves and the state stays reconciled (no manual revision
// bump, no skipped reconcile) — the save path every async resolution
// now routes through.
test("B9: an async thread resolution resolves the decision and persists a reconciled state", async () => {
	const f = await started({
		// objective_evidence resolves only with non-empty agent evidence.
		judge: (kind) => (kind === "thread" ? { verdict: "resolved", text: "The owner settled it.", reasoning: "resolved by the owner answer", evidence: "The owner's recorded answer: SERP means search engine results page." } : undefined),
	}, GOAL, [{ title: "Camera" }]);
	await tick();
	await f.tool({ op: "owner", question: "What is a SERP?", why: "Owner asked", options: [] });
	assert.equal(f.state().decisions.length, 1, "the decision was filed");
	const revBefore = f.state().revision;
	await f.slash("answer d1 SERP means search engine results page --input-event-id=evt-b9 --expected-thread-seq=0 --owner-message-id=m-b9");
	await tick(12);
	const d = f.state().decisions.find((x) => x.id === "d1");
	assert.equal(d.status, "resolved", "the async resolution resolved the decision");
	assert.ok(d.thread.some((m) => m.role === "owner"), "the owner answer was recorded on the thread");
	assert.ok(f.state().revision > revBefore, "the resolution advanced the persistent revision (commitReconciled committed)");
	// The committed state is decodable and carries no stranded obligation
	// for the resolved decision.
	assert.equal(f.state().obligations.some((o) => o.kind === "thread" && o.status === "running"), false, "no running thread obligation is stranded");
});
// (B11) Queued inputs are consumed by exact queueId: identical texts never
// cross-bind, and a withdrawn input is removed from the pending queue.
test("B11: queued inputs bind by exact queueId and withdraw removes them", async () => {
	const f = await started({}, GOAL, [{ title: "Only task" }]);
	await tick();
	// Two identical queued inputs with distinct queueIds.
	await f.emit("input", { type: "input", text: "same text", source: "rpc", queueId: "q1" });
	await f.emit("input", { type: "input", text: "same text", source: "rpc", queueId: "q2" });
	// Withdraw q1: it leaves the pending queue.
	const w = await f.slash("withdraw q1");
	void w;
	// A message_end carrying q2 consumes q2 — not q1 (already withdrawn,
	// and not the identical-text FIFO neighbour).
	await f.emit("message_end", { type: "message_end", message: { role: "user", content: "same text" }, queueId: "q2" });
	await tick();
	const inputs = f.state()?.inputs ?? [];
	const q2 = inputs.find((i) => i.eventId === "q2");
	assert.ok(q2, "q2 was consumed and recorded");
	assert.equal(q2.state, "applied", "q2 is applied as the owner event");
	const q1 = inputs.find((i) => i.eventId === "q1");
	assert.ok(!q1 || q1.state === "withdrawn", "the withdrawn q1 is not applied");
});

// (B13) Only a REAL native goal drop cancels a draft. A pure plugin draft
// survives a null goal (e.g. a plan-mode exit); a native draft is cancelled
// with durable provenance.
test("B13: only a real native goal drop cancels the draft", async () => {
	// (a) A pure plugin draft survives a null goal report.
	const a = fixture();
	await a.emit("session_start");
	const inputEventId = await ownerInput(a, `把以下作为 goal 启动 smart todo: ${GOAL}`);
	await a.tool({ op: "goal_start", goalText: GOAL, ownerMessageId: inputEventId, inputEventId });
	await tick();
	assert.ok(lastDraft(a), "a plugin draft exists");
	await a.emit("goal_updated", { goal: null });
	await tick();
	assert.notEqual(lastDraft(a)?.status, "draft_cancelled", "a pure plugin draft survives a null goal");
	// (b) A native draft is cancelled when its native goal is dropped.
	const b = fixture();
	await b.emit("session_start");
	await b.emit("goal_updated", { goal: { id: "g1", objective: "Native goal", status: "active" } });
	await tick();
	assert.ok(lastDraft(b), "adopting a native goal creates a draft");
	await b.emit("goal_updated", { goal: { id: "g1", objective: "Native goal", status: "dropped" } });
	await tick();
	assert.equal(lastDraft(b)?.status, "draft_cancelled", "a native draft is cancelled on drop");
	assert.ok(b.entries.some((e) => e.customType === "smart-todo-native-goal-invalidated"), "the drop is durably recorded");
});

// (B14) A late counterevidence delivery with no affected serves still
// advances the persistent revision, so the completion invalidation reaches
// the journal and a restart cannot restore the stale ack.
test("B14: late counterevidence persists the completion invalidation", async () => {
	const f = await started({}, GOAL, [{ title: "Only task" }]);
	await tick();
	// Bind a dispatch id to the task node so a post-closure delivery
	// resolves to it.
	f.pi.appendEntry("smart-todo-dispatch", { jobs: { "job-late": "t1" } });
	// Put completion in an open state and close t0 (not running).
	const base = f.state();
	const opened = {
		...base,
		completion: { ...base.completion, summaryState: "requested" },
		nodes: base.nodes.map((n) => (n.id === "t0" ? { ...n, status: "completed" } : n)),
	};
	f.pi.appendEntry("smart-todo-state", { ...opened, revision: base.revision + 1 });
	await f.emit("session_start");
	await tick();
	assert.equal(f.state().completion.summaryState, "requested", "the open completion state was restored");
	const before = stateEntries(f).length;
	// A post-closure delivery with no counterevidence body to serve.
	await f.emit("message_end", {
		type: "message_end",
		message: { role: "custom", customType: "async-result", content: `<task-result id="job-late" status="completed">\n<output>\n## Result\nLate note.\n</output>\n</task-result>\n`, details: { jobs: [{ jobId: "job-late", agentId: "task", status: "completed" }] } },
	});
	await tick();
	assert.ok(stateEntries(f).length > before, "the invalidation transaction wrote a journal entry (revision advanced)");
	assert.notEqual(f.state().completion.summaryState, "requested", "the stale ack was invalidated");
});