import assert from "node:assert/strict";
import test from "node:test";
import { fixture, lastOwnerInputId, started, tick } from "./fixture.mjs";
import { scripted } from "./legacy-judge.mjs";

// FifthReview required acceptance coverage, group 5:
//  (a) provisional and final judgments with identical gaps promote findings
//  (b) restart with pending obligations dispatches/replays them
//  (c) stale report triage preserves subject and requeues
//  (d) verification-only progress does not increment noProgress
// All cases drive the real extension through SDK-shaped event envelopes
// (session_start / session_stop / input / before_agent_start / message_end /
// tool_call / tool_result) in the order the SDK emits them, with only the
// model call scripted (fixture.mjs pattern).

const GOAL = "Make the detector run on the Jetson";
const TWO_TIERS = { "@smol": { provider: "stub", id: "fast" }, "@task": { provider: "stub", id: "deep" } };
const LEDGER = { reasoning: "The owner wants it running on the board.", add: [{ text: "Must run on the Jetson", quote: "run on the Jetson" }], modify: [], waive: [], answers: [] };
const GAP = { finding: "gap", reasoning: "Only speed was compared: the results were never checked for parity.", gap: { title: "Compare the results on both boards", purpose: "Speed without parity proves nothing", acceptance: "Same images, labels and scores compared" } };

const stopEvent = (text) => ({
	messages: [], turn_id: 0, session_id: "s", stop_hook_active: false, signal: new AbortController().signal,
	last_assistant_message: { role: "assistant", content: [{ type: "text", text }] },
});

async function stopSession({ answers = {}, items = [] } = {}) {
	const f = await started({ raw: true, judge: scripted(answers, (kind) => (kind === "ledger" ? LEDGER : undefined)), models: TWO_TIERS }, GOAL, items);
	if (items.length === 0) await f.tool({ op: "drop", id: "t1", rationale: "fixture: no work nodes" });
	await tick(12);
	f.setIdle(false);
	await f.emit("agent_start");
	await tick(12);
	await f.emit("turn_start");
	return f;
}

/** Stop with the questions in `held` unanswered when the hook's 25 s run out. */
async function budgetOut(f, text = "All done.") {
	const pending = f.emit("session_stop", stopEvent(text));
	await tick(40);
	assert.equal(f.fire((t) => t.delay === 25000), 1, "the hook's budget");
	return pending;
}

const stopVerdicts = (f) => f.state().verdicts.filter((v) => v.kind === "stop");

// (a) A provisional judgement that already found a gap, completed by a
// final judgement with the SAME gap set, must promote the provisional
// finding to an authoritative node and clear the provisional bucket.
// (FifthReview #8: an unchanged complete final used to early-return and
// leave findings permanently provisional.)
test("provisional then final with identical gaps: final creates the authoritative node and clears provisional", async () => {
	const held = Promise.withResolvers();
	const f = await stopSession({ answers: { M2: GAP, M7: () => held.promise } });
	const out = await budgetOut(f);
	assert.equal(out.continue, true, "provisional gap continues the session at once");
	assert.equal(f.state().nodes.some((n) => n.title === GAP.gap.title), false, "provisional gap creates no authoritative node");
	assert.equal(f.state().provisionalFindings.filter((x) => x.type === "gap" && x.raw.title === GAP.gap.title).length, 1, "the gap is stored provisionally");
	assert.match(stopVerdicts(f).at(-1).conclusion, /^provisional continue/);

	// The run settles, then the held question answers "nothing": the
	// complete final carries exactly the same gap set as the provisional.
	await f.emit("agent_end", { messages: [] });
	f.setIdle(true);
	held.resolve({ finding: "none", reasoning: "A usable deliverable is there." });
	await tick(20);

	const node = f.state().nodes.find((n) => n.title === GAP.gap.title);
	assert.ok(node, "final judgement promotes the identical gap to an authoritative node");
	assert.equal(node.status, "proposed");
	assert.equal(f.state().provisionalFindings.length, 0, "final supersedes and clears the provisional bucket");
	assert.equal(stopVerdicts(f).length, 2, "a second (final) stop verdict lands");
	assert.equal(stopVerdicts(f)[0].partial, true, "first verdict is the budget-cut provisional");
	assert.equal(stopVerdicts(f).at(-1).partial, undefined, "second verdict is the complete final, not another provisional");
	assert.match(stopVerdicts(f).at(-1).conclusion, /^continue/);
});

// (b) A pending obligation persisted before a restart is live work: a
// fresh session_start over the same journal replays the exact subject
// (owner input identity included), not a reconstruction from history.
// #218-6 (B1d) changed how that pending record comes to exist: the
// system persists the first ledger judgement at dispatch itself, so
// the scenario holds that judgement open across the restart instead of
// seeding a record by hand (which would now duplicate the auto-persist).
test("restart with a pending ledger obligation replays the exact owner-input subject", async () => {
	const held = Promise.withResolvers();
	const f = await started({
		judge: (kind) => kind === "ledger" ? held.promise : undefined,
	}, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	// An unannounced human message (fire-and-forget ledger — no
	// before_agent_start block) dispatches the judgement and it is held
	// open; its record is persisted at dispatch (B1d).
	const msg = { role: "user", content: "Also measure the power draw." };
	f.entries.push({ type: "message", message: msg });
	await f.emit("message_end", { message: msg });
	await tick(12);
	const inputId = lastOwnerInputId(f);
	assert.ok(inputId, "the owner message recorded an input identity");
	const rec = f.state().obligations.find((o) => o.kind === "ledger" && o.status === "pending");
	assert.ok(rec, "the dispatch-persisted ledger record is pending while the judgement runs");
	assert.equal(rec.subjectKey, `ledger:${inputId}`, "the record carries the owner-input identity");

	// Restart: a fresh process over the same journal. The pending record
	// is live work — the recovery dispatch replays its EXACT subject:
	// the recorded owner text, not a reconstruction from history.
	const b = fixture({
		sessionId: f.session,
		judge: (kind) => kind === "ledger" ? { reasoning: "owner demand", add: [{ text: "Power draw must be measured", quote: "measure the power" }], modify: [], waive: [], answers: [] } : undefined,
	});
	b.entries.push(...f.entries);
	await b.emit("session_start");
	await tick(24);

	const replay = b.calls.filter((c) => c.kind === "ledger").at(-1);
	assert.ok(replay, "restart dispatches the pending obligation");
	assert.match(replay.user, /Also measure the power draw\./, "the replayed judgement reads the exact recorded owner input");
	const settled = b.state().obligations.find((o) => o.id === rec.id);
	assert.equal(settled?.status, "done", "the replayed obligation settles, not stranded pending");
	assert.ok(b.state().requirements.some((r) => r.text === "Power draw must be measured"), "the replayed ledger verdict lands for the original owner input");
	assert.equal(b.state().obligations.filter((o) => o.subjectKey === `ledger:${inputId}`).length, 1, "no duplicate obligation for the same input");
});

// (c) A triage result that goes stale while in flight (owner input moves
// the watermark) must not be applied, but its exact subject — node,
// candidate list, retry accounting — is preserved on a durable
// replacement and requeued; the requeued triage then decides.
const TREE = [
	{ ref: "port", title: "Port the detector", kind: "subgoal", purpose: "Find a way to run on the Jetson" },
	{ ref: "bench", title: "Benchmark on the Jetson", parentId: "port", acceptance: "fps measured on the board" },
];
const EN_REPORT = `## Result
The detector runs on the Jetson at 9.8 fps.

## Evidence
\`bench.py --device jetson\` on build 4f2a, three runs.

## Method
Timed the full pipeline end to end on the target board.

## Caveats and unverified
- Only tested for 60 s
- The optimisation branch is not merged

## Discovered must-do work
- Calibrate the second camera
1. Update the deployment script
`;

test("stale report triage: stale verdict discarded, subject preserved on a durable replacement and requeued", async () => {
	const held = [];
	const f = await started({
		judge: (kind) => {
			if (kind === "triage") {
				const p = Promise.withResolvers();
				held.push(p);
				return p.promise;
			}
			if (kind === "acceptance") return { achieved: true, method_ok: true, reasoning: "ok", quotes: [], gaps: [] };
			return undefined;
		},
	}, "Ship the Jetson port", TREE);
	await tick();
	const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c-stale", input: { agent: "task", task: "node:t1.1 benchmark", solutionSpace: "" } });
	const result = await f.emit("tool_result", {
		toolName: "task", toolCallId: "c-stale", input: call.input, isError: false, content: [],
		details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: EN_REPORT }] },
	});
	assert.match(result.additionalContext, /Report from Ada stored on t1\.1/);
	await tick();
	assert.equal(held.length, 1, "triage is in flight");
	const candidates = f.state().nodes.filter((n) => n.status === "candidate").map((n) => n.id);
	assert.equal(candidates.length, 4);

	// Owner input while triage is in flight moves the input watermark:
	// the in-flight triage is stale at apply, candidates untouched.
	await f.prompt("Actually, also check the camera first.");
	assert.equal(f.state().nodes.filter((n) => n.status === "candidate").length, 4, "candidates untouched while triage is stale");
	held[0].resolve({ reasoning: "late", candidates: candidates.map((id) => ({ id, verdict: "required", reasoning: "needed", purpose: "p" })) });
	await tick(12);

	assert.equal(f.state().verdicts.some((v) => v.kind === "triage"), false, "stale triage verdict is discarded");
	assert.ok(candidates.every((id) => f.state().nodes.find((n) => n.id === id).status === "candidate"), "stale verdict changed no candidate");
	const replacement = f.state().obligations.find((o) => o.kind === "triage" && o.status === "pending");
	assert.ok(replacement, "a durable replacement obligation persists");
	assert.equal(replacement.subjectId, "t1.1", "replacement keeps the report subject");
	assert.equal(replacement.subjectKey, "triage:t1.1", "replacement keeps the durable subject key");
	assert.deepEqual(replacement.candidates, candidates, "replacement keeps the original candidate list");
	assert.equal(replacement.retryCount, 1, "retry accounting is persisted on the replacement");
	assert.equal(held.length, 2, "the requeued triage is actually dispatched, not just persisted");

	// The requeued triage decides on the preserved subject.
	held[1].resolve({ reasoning: "none needed", candidates: candidates.map((id) => ({ id, verdict: "not_required", reasoning: "out of scope" })) });
	await tick(12);
	assert.equal(f.state().verdicts.filter((v) => v.kind === "triage").length, 1, "requeued triage lands");
	assert.ok(candidates.every((id) => f.state().nodes.find((n) => n.id === id).status === "dropped"), "requeued verdict applies to the preserved candidates");
});

// (d) A stop judgement that newly verifies met requirements but files no
// gap/decision applies nothing — yet it is real verification progress and
// must reset, not increment, noProgress.
test("verification-only stop progress resets noProgress instead of incrementing it", async () => {
	const f = await started({ judge: () => ({ verdict: "done", reasoning: "Met.", gaps: [], decisions: [] }) }, "Ship the Jetson port", [{ title: "Only task" }]);
	await tick();
	await f.tool({ op: "done", id: "t1", evidence: "e" });
	await f.tool({ op: "req_met", id: "R1", evidence: "port runs", nodes: ["t1"] });
	const base = f.state();
	// Two no-progress charges already on the cycle: a third would exhaust
	// the budget, so verification-only progress must reset, not add one.
	const cycle = { cycleId: "cycle-verify-only", startedBy: "owner_input", maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3, maxJudgeCalls: 12, maxRejudge: 4, maxAutoActions: 8, noProgress: 2, wakesSent: 0, judgeRetries: 0, judgeCalls: 0, rejudgeCalls: 0, autoActions: 0, actionsSent: [] };
	f.pi.appendEntry("smart-todo-state", { ...base, cycle, revision: base.revision + 1 });

	const out = await f.emit("session_stop", { last_assistant_message: { role: "assistant", content: "All done." } });
	assert.equal(out, undefined);
	assert.ok(f.state().verifications.some((v) => v.requirementId === "R1" && v.status === "verified"), "judge satisfaction created the verification record");
	assert.equal(f.state().cycle.noProgress, 0, "verification-only progress resets noProgress (2 -> 0), it does not increment it");
});
