import assert from "node:assert/strict";
import test from "node:test";
import { mutate, mutateInternal, syncGoal } from "../src/state.ts";
import {
	answeredDecisionsText, buildProjection, decisionsText, ownerCard, ownerMessagesText, ownerPending,
	reportTextForNode, verdictCard,
} from "../src/render.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params, limits = LIMITS) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, limits, "judge") : mutate(state, params, limits, "agent");
const user = (state, params, limits = LIMITS) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, limits, "user") : mutate(state, params, limits, "user");

function tree() {
	return agent(syncGoal(undefined, { id: "goal-1", objective: "Evaluate moving to Jetson", status: "active" }), {
		op: "init",
		items: [
			{ ref: "bench", title: "Benchmark both platforms", kind: "subgoal", purpose: "Know the real gap", whyHere: "Phase 1: measure before optimizing" },
			{ title: "Run Jetson benchmark", parentId: "bench" },
			{ title: "Check result parity" },
		],
	});
}

const patched = (state, fn) => {
	const copy = structuredClone(state);
	fn(copy);
	return copy;
};

const ask = (state, question = "Which module do we buy?") => user(state, { op: "owner", question, why: "owner must choose", options: ["A", "B"] });

// ---------------------------------------------------------------------------
// Decision status (v3: waiting_owner / waiting_agent / resolved)
// ---------------------------------------------------------------------------

test("decisionsText shows waiting_owner; answeredDecisionsText shows only resolved", () => {
	const asked = ask(tree());
	const answered = user(asked, { op: "answer", id: "d1", answer: "Buy B." });
	const askedAgain = ask(answered, "Which bench budget?");

	assert.match(decisionsText(asked), /d1: Which module do we buy\?/);
	assert.doesNotMatch(decisionsText(asked), /owner answer:/);
	assert.equal(answeredDecisionsText(asked), "(none)");

	assert.match(decisionsText(askedAgain), /d2: Which bench budget\?/);
	assert.doesNotMatch(decisionsText(askedAgain), /Which module do we buy\?/);
	assert.match(answeredDecisionsText(askedAgain), /d1: Which module do we buy\?/);
	assert.match(answeredDecisionsText(askedAgain), /owner answer: Buy B\./);
});

test("waiting_agent threads are listed as agent-action, not owner questions", () => {
	const deferred = user(ask(tree()), { op: "answer", id: "d1", answer: "What do you mean by SERP?", deferResolution: true });
	assert.equal(deferred.decisions[0].status, "waiting_agent");

	const text = decisionsText(deferred);
	assert.match(text, /Owner threads waiting on the agent/);
	assert.match(text, /the owner answered; the agent must act/);
	assert.match(text, /owner said: "What do you mean by SERP\?"/);
	assert.doesNotMatch(text, /d1: Which module do we buy\?\n  why:/);
	assert.equal(answeredDecisionsText(deferred), "(none)", "deferred is not resolved yet");
});

test("ownerPending blocks only on waiting_owner, not waiting_agent or resolved", () => {
	assert.equal(ownerPending(tree()), false);
	const asked = ask(tree());
	assert.equal(ownerPending(asked), true);
	assert.equal(ownerPending(user(asked, { op: "answer", id: "d1", answer: "Buy B." })), false, "resolved does not block");
	assert.equal(ownerPending(user(asked, { op: "answer", id: "d1", answer: "Explain first.", deferResolution: true })), false, "waiting_agent does not block closure");
});

test("ownerCheck alone does not block; stored report material does", () => {
	const base = tree();
	const checkedNode = patched(base, (s) => { s.nodes.find((n) => n.id === "t1").ownerCheck = true; });
	assert.equal(ownerPending(checkedNode), false, "ownerCheck without a report is not blocking");
	const withReport = patched(checkedNode, (s) => {
		s.nodes.find((n) => n.id === "t1").report = { result: "r", evidence: "e", method: "m", caveats: [], discoveries: [] };
	});
	assert.equal(ownerPending(withReport), true, "ownerCheck with a stored report is material to judge");
});

test("ownerCard splits waiting_owner from waiting_agent", () => {
	const asked = ask(tree());
	const card = ownerCard(asked);
	assert.match(card, /Waiting for the owner/);
	assert.match(card, /d1: "Which module do we buy\?"/);

	const deferred = user(asked, { op: "answer", id: "d1", answer: "What is a SERP?", deferResolution: true });
	const deferredCard = ownerCard(deferred);
	assert.match(deferredCard, /Owner answered: the agent must act/);
	assert.match(deferredCard, /Waiting on the agent/);
	assert.match(deferredCard, /owner said: "What is a SERP\?"/);
	assert.doesNotMatch(deferredCard, /Waiting for the owner\. Answer with/);
});

// ---------------------------------------------------------------------------
// Projection budget priority
// ---------------------------------------------------------------------------

function loadedState() {
	let state = tree();
	for (let i = 0; i < 40; i++) state = agent(state, { op: "add", parentId: "t1", title: `Child ${i} with a long name to consume projection budget`, purpose: "p" });
	state = patched(state, (s) => {
		s.verdicts = Array.from({ length: 12 }, (_, i) => ({
			id: `v${i + 1}`, kind: "stop", conclusion: `conclusion ${i + 1} ${"x".repeat(180)}`, reasoning: "r", quotes: [], seq: i + 1, wallMs: 1000,
		}));
		s.control = { mode: "paused_by_owner", setBy: "owner", inputId: "in-1", seq: 1, reason: "stop and explain first", allowedActions: [], forbiddenActions: ["do not fix code"] };
		s.vision = { original: "Evaluate moving to Jetson", successCriteria: ["Real gap measured", "Parity shown"], constraints: ["No production change"], ownerMessages: [], updatedSeq: 1 };
		s.onboarding = null;
		s.cycle = { cycleId: "cycle-1", startedBy: "owner_input", maxAutoWakes: 8, maxJudgeRetries: 2, noProgressLimit: 3, noProgress: 1, wakesSent: 3, judgeRetries: 0, judgeCalls: 0, rejudgeCalls: 0, autoActions: 2, actionsSent: [] };
		s.obligations = [{ id: "ob1", kind: "stop", subjectId: "t1", judgementId: "j1", dependencies: {}, status: "pending", attempts: 0 }];
		s.authorizations = [{ id: "auth1", ownerMessageId: "m1", inputEventId: "in-1", action: "merge", target: "PR 12", scope: ["merge"], grantedAtSeq: 1, grantedAt: "t" }];
		s.completion = { summaryState: "none", completionVersion: 0, attempts: 0, acknowledged: false, summaryFailed: false };
	});
	state = ask(state);
	state = ask(state, "What is SERP?");
	state = patched(state, (s) => {
		const d = s.decisions.at(-1);
		d.thread = [{ seq: 2, role: "owner", text: "The last reply was long and specific: SERP means search engine results page, and the VNC panel is blank.", createdAt: "" }];
	});
	return state;
}

test("buildProjection keeps goal, control, active thread, blocking decision, cycle and obligations under budget", () => {
	const { text, archived, earlierVerdicts, truncated } = buildProjection(loadedState(), "main", 2048);
	assert.ok(new TextEncoder().encode(text).length <= 2048, "within budget");
	assert.equal(archived, 0);
	assert.equal(earlierVerdicts, 10);
	assert.match(text, /Goal: "Evaluate moving to Jetson"/, "goal present");
	assert.match(text, /Success criteria \(2\):/, "vision present");
	assert.match(text, /Control: paused_by_owner/, "control present");
	assert.match(text, /forbidden: do not fix code/);
	assert.match(text, /Cycle cycle-1.*wakes 3\/8/, "cycle budget present");
	assert.match(text, /Obligations in flight \(1\):/, "obligations present");
	assert.match(text, /Owner thread d2 \[waiting for the owner\]/, "most recent open thread present");
	assert.match(text, /SERP means search engine results page/, "thread last message present");
	assert.match(text, /Blocking owner decisions \(1\):/, "blocking decision present");
	assert.match(text, /d1: "Which module do we buy\?"/);
	assert.match(text, /History: \d+ nodes total/, "history counts present");
	assert.equal(truncated, true, "trimming is reported");
	assert.match(text, /\(truncated:/, "truncation is marked explicitly");
});

test("buildProjection on a quiet state does not report truncation", () => {
	const { text, truncated } = buildProjection(tree(), "main");
	assert.equal(truncated, false);
	assert.match(text, /Goal: "Evaluate moving to Jetson"/);
	assert.match(text, /Open requirements: none|Open requirements:/);
	assert.match(text, /History: \d+ nodes total/);
});

test("buildProjection hard-caps a tiny budget and marks the cap", () => {
	const tight = buildProjection(loadedState(), "main", 120);
	assert.ok(new TextEncoder().encode(tight.text).length <= 120);
	assert.match(tight.text, /Goal:/);
	assert.equal(tight.truncated, true);
});

test("verdictCard carries control state when paused", () => {
	const state = patched(loadedState(), (s) => {
		s.verdicts = [{ id: "v1", kind: "stop", conclusion: "continue", reasoning: "gap remains", quotes: [], seq: 1 }];
	});
	assert.match(verdictCard(state, "v1", [], []), /Control: paused_by_owner/);
});

// ---------------------------------------------------------------------------
// Owner messages: full text within the byte bound
// ---------------------------------------------------------------------------

test("ownerMessagesText keeps a single huge message whole and marks dropped ones", () => {
	const huge = `owner instruction ${"z".repeat(5000)} end`;
	assert.ok(ownerMessagesText([huge]).includes("end"), "single message is never clipped");
	const many = Array.from({ length: 200 }, (_, i) => `message ${i} ${"x".repeat(300)}`);
	const rendered = ownerMessagesText(many, 2000);
	assert.match(rendered, /earlier owner messages omitted/);
	assert.match(rendered, /message 199/, "newest kept");
	assert.doesNotMatch(rendered, /message 0\b/);
});

// ---------------------------------------------------------------------------
// Report records in judge materials: preview vs full
// ---------------------------------------------------------------------------

test("reportTextForNode renders the caller-supplied full report, else the bounded node summary (#220-1)", () => {
	const base = tree();
	const fullText = reportTextForNode(base, "t1", "## Result\nthe whole report");
	assert.match(fullText, /the whole report/, "full report text is rendered whole");
	// The dead state.reports record fallback is gone: without a caller-supplied
	// full report only the node's bounded summary renders, never record markers.
	const summary = reportTextForNode(base, "t1");
	assert.ok(summary.length > 0, "the bounded node summary renders");
	assert.doesNotMatch(summary, /PREVIEW ONLY|raw report \(full, untruncated\)/, "no record markers without a record");
	// A legacy-injected reports key no longer influences rendering.
	const withLegacy = patched(base, (s) => {
		s.reports = [{ reportId: "report-t1-1", nodeId: "t1", rawText: "## Result\nhead only", summary: null, fullAvailable: false, previewOnly: true, version: 1, createdAt: "t" }];
	});
	assert.equal(reportTextForNode(withLegacy, "t1"), summary, "the dead field is ignored");
});

test("projection renders every constraint and every authorization with its status", () => {
	const state = patched(tree(), (s) => {
		s.vision = { original: "Evaluate", successCriteria: ["C1"], constraints: Array.from({ length: 12 }, (_, i) => `constraint-${i + 1}`), ownerMessages: [], updatedSeq: 1 };
		s.authorizations = [
			{ id: "a-old", ownerMessageId: "m1", inputEventId: "in-1", action: "merge", target: "PR 1", scope: [], grantedAtSeq: 1, status: "active", version: 1 },
			{ id: "a-revoked", ownerMessageId: "m2", inputEventId: "in-2", action: "deploy", target: "prod", scope: ["prod"], grantedAtSeq: 2, status: "revoked", revokedBy: "m3", version: 1 },
			{ id: "a-expired", ownerMessageId: "m4", inputEventId: "in-4", action: "release", target: "v1", scope: [], grantedAtSeq: 4, status: "expired", version: 1 },
			{ id: "a-judge", ownerMessageId: "m5", inputEventId: "in-5", action: "merge", target: "PR 2", scope: [], grantedAtSeq: 5, status: "active", source: "judge", version: 1 },
		];
	});
	const { text, truncated } = buildProjection(state, "main", 65536);
	assert.equal(truncated, false);
	for (let i = 1; i <= 12; i++) assert.match(text, new RegExp(`constraint-${i}"`), `constraint ${i} rendered`);
	assert.match(text, /a-old: merge on PR 1 \[active, granted/);
	assert.match(text, /a-revoked: deploy on prod.*\[revoked — NOT GRANTED/, "revoked is never shown as granted");
	assert.match(text, /revokedBy m3/);
	assert.match(text, /a-expired: release on v1 \[expired — NOT GRANTED/);
	assert.match(text, /a-judge: merge on PR 2 \[active, granted at seq 5, message m5\] source=judge \(never authorizes\)/);
	assert.doesNotMatch(text, /Authorizations \(4.*\)[\s\S]*?a-old[\s\S]*a-revoked/, "newest first");
});
