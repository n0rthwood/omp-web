import assert from "node:assert/strict";
import test from "node:test";
import { mutate, mutateInternal, isState } from "../src/state.ts";
import { negativeResultSatisfies } from "../src/protocol.ts";
import {
	applyVerificationResults,
	coverageOf,
	dueRequirementsForCheck,
	goalVerificationForState,
	reopenExpiredDeliverables,
	waiveRequirement,
} from "../src/verify.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "judge") : mutate(state, params, LIMITS, "agent");
const user = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "user") : mutate(state, params, LIMITS, "user");
const snapshot = (state) => JSON.stringify(state);
const NOW = "2026-12-30T00:00:00Z";

function seed(count = 2) {
	let state = agent(undefined, { op: "init", goal: "Verify the port", items: [{ title: "Do the work" }] });
	for (let i = 1; i <= count; i++) {
		state = agent(state, { op: "req_add", text: `Requirement ${i}`, quote: `requirement ${i}`, source: "goal" });
	}
	return state;
}

const evidence = (id = "ev-1") => [{ id, kind: "artifact", locator: `${id}.log` }];
const verified = (requirementId, over = {}) => ({
	requirementId, kind: "deliverable", outcome: "verified", verifiedBy: "evidence",
	evidenceRefs: evidence(requirementId), verifiedAt: NOW, ...over,
});

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

test("dueRequirementsForCheck pages 25+ requirements deterministically beyond the 24 cap", () => {
	const state = seed(26);
	const page1 = dueRequirementsForCheck(state, { asked: false, page: 1 });
	const page2 = dueRequirementsForCheck(state, { asked: false, page: 2 });
	assert.equal(page1.requirements.length, 24);
	assert.equal(page1.pageSize, 24);
	assert.equal(page1.totalDue, 26);
	assert.equal(page1.totalPages, 2);
	assert.equal(page1.hasMore, true);
	assert.equal(page1.nextPage, 2);
	assert.deepEqual(page1.uncoveredIds, ["R25", "R26"]);
	assert.equal(page1.uncoveredReason, "cap_truncated");
	assert.equal(page2.requirements.length, 2);
	assert.equal(page2.hasMore, false);
	assert.equal(page2.nextPage, null);
	assert.deepEqual(page2.uncoveredIds, []);
	const union = [...page1.ids, ...page2.ids];
	assert.equal(new Set(union).size, 26, "pages are disjoint");
	assert.deepEqual(union, state.requirements.map((r) => r.id), "ledger order is stable");
	const page3 = dueRequirementsForCheck(state, { asked: false, page: 3 });
	assert.deepEqual(page3.requirements, []);
	assert.throws(() => dueRequirementsForCheck(state, { asked: false, page: 0 }), /positive integer/);
});

test("dueRequirementsForCheck: scope answer selects, no scope answer examines nothing", () => {
	const state = seed(5);
	const scoped = dueRequirementsForCheck(state, { asked: true, ids: ["R3", "R1", "R9"] });
	assert.deepEqual(scoped.ids, ["R1", "R3"], "ledger order, unknown ids dropped");
	assert.equal(scoped.totalDue, 2);
	const unasked = dueRequirementsForCheck(state, { asked: true });
	assert.deepEqual(unasked.requirements, []);
	assert.equal(unasked.uncoveredReason, "scope_not_selected");
});

// ---------------------------------------------------------------------------
// Strict verdict: satisfied / partial / claims / timeout / scope
// ---------------------------------------------------------------------------

test("all current verified records satisfy; a met claim without one does not", () => {
	const state = seed(2);
	const { state: done, applied } = applyVerificationResults(state, [verified("R1"), verified("R2")], { now: NOW });
	assert.deepEqual(applied, ["R1", "R2"]);
	assert.equal(goalVerificationForState(done).state, "satisfied");
	const claimed = agent(done, { op: "done", id: "t1", evidence: "e" });
	const met = agent(claimed, { op: "req_met", id: "R1", evidence: "e", nodes: ["t1"] });
	// req_met advances requirement/evidence versions: prior records go stale
	// and the requirement must be re-verified against the new claim.
	assert.equal(goalVerificationForState(met).state, "open");
	const reverified = applyVerificationResults(met, [verified("R1"), verified("R2")], { now: NOW });
	assert.deepEqual(reverified.applied, ["R1", "R2"]);
	assert.equal(goalVerificationForState(reverified.state).state, "satisfied");
	const unbacked = agent(seed(1), { op: "done", id: "t1", evidence: "e" });
	const unbackedMet = agent(unbacked, { op: "req_met", id: "R1", evidence: "e", nodes: ["t1"] });
	assert.equal(goalVerificationForState(unbackedMet).state, "open");
	assert.ok(goalVerificationForState(unbackedMet).unverifiedClaims.length > 0);
});

test("partial met/failed: one failed record blocks the goal", () => {
	const state = seed(2);
	const { state: next } = applyVerificationResults(state, [
		verified("R1"),
		{ requirementId: "R2", kind: "deliverable", outcome: "failed", verifiedBy: "evidence", verifiedAt: NOW, note: "regression" },
	], { now: NOW });
	const verdict = goalVerificationForState(next);
	assert.equal(verdict.state, "blocked");
	assert.deepEqual(verdict.failedTests.map((f) => f.requirementId), ["R2"]);
	assert.equal(verdict.coverage.failed, 1);
});

test("old-version results are rejected atomically and bump nothing", () => {
	const state = seed(2);
	const before = snapshot(state);
	const out = applyVerificationResults(state, [verified("R1"), verified("R2")], {
		now: NOW, validForGoalVersion: state.versions.goalVersion + 1,
	});
	assert.equal(out.applied.length, 0);
	assert.equal(out.rejected.length, 2);
	assert.match(out.rejected[0].reason, /stale/);
	assert.equal(snapshot(out.state), before);
	const staleEvidence = applyVerificationResults(state, [verified("R1")], {
		now: NOW, validForEvidenceVersion: state.versions.evidenceVersion + 1,
	});
	assert.equal(staleEvidence.rejected.length, 1);
	const ok = applyVerificationResults(state, [verified("R1")], { now: NOW });
	assert.equal(ok.state.versions.goalVersion, state.versions.goalVersion);
	assert.equal(ok.state.versions.evidenceVersion, state.versions.evidenceVersion);
	assert.equal(ok.state.versions.requirementVersion, state.versions.requirementVersion);
	assert.equal(ok.state.versions.businessVersion, state.versions.businessVersion + 1);
});

test("check timeout writes no record and makes the verdict inconclusive", () => {
	const state = seed(2);
	const out = applyVerificationResults(state, [verified("R1"), { requirementId: "R2", kind: "deliverable", outcome: "timeout", verifiedAt: NOW }], { now: NOW });
	assert.deepEqual(out.applied, ["R1"]);
	assert.deepEqual(out.timeouts, ["R2"]);
	assert.equal(out.state.verifications.length, 1);
	assert.equal(goalVerificationForState(out.state, { timeoutRequirementIds: ["R2"] }).state, "inconclusive");
	assert.equal(goalVerificationForState(out.state, { inProgressRequirementIds: ["R2"] }).state, "open");
});

test("scope omission: a pass that never examined a requirement cannot satisfy", () => {
	const state = seed(3);
	const { state: next } = applyVerificationResults(state, [verified("R1"), verified("R2"), verified("R3")], { now: NOW });
	const partial = goalVerificationForState(next, { checkedRequirementIds: ["R1", "R2"] });
	assert.equal(partial.state, "open", "a verified record the pass never examined does not count");
	assert.equal(partial.coverage.uncovered, 1);
	assert.equal(partial.coverage.uncoveredReason, "cap_truncated");
	const full = goalVerificationForState(next, { checkedRequirementIds: ["R1", "R2", "R3"] });
	assert.equal(full.state, "satisfied");
});

test("empty ledger is uninitialized, never satisfied", () => {
	const state = agent(undefined, { op: "init", goal: "Nothing yet", items: [{ title: "Work" }] });
	assert.equal(goalVerificationForState(state).state, "uninitialized");
	const coverage = coverageOf(state);
	assert.equal(coverage.due, 0);
	assert.equal(coverage.uncoveredReason, "no_open_items");
});

// ---------------------------------------------------------------------------
// Negative-result table
// ---------------------------------------------------------------------------

test("test_conclusion FAIL satisfies only when complete and method-valid", () => {
	const state = seed(1);
	const ok = applyVerificationResults(state, [{
		requirementId: "R1", kind: "test_conclusion", outcome: "failed", verifiedBy: "evidence",
		verifiedAt: NOW, result: "FAIL", methodValid: true, evidenceRefs: evidence("fail-report"),
	}], { now: NOW });
	assert.equal(ok.state.verifications[0].status, "verified");
	assert.equal(goalVerificationForState(ok.state).state, "satisfied");
	const bad = applyVerificationResults(state, [{
		requirementId: "R1", kind: "test_conclusion", outcome: "failed", verifiedBy: "evidence",
		verifiedAt: NOW, result: "FAIL", evidenceRefs: evidence("fail-report"),
	}], { now: NOW });
	assert.equal(bad.state.verifications[0].status, "failed");
	assert.equal(goalVerificationForState(bad.state).state, "blocked");
});

test("product_property FAIL never satisfies; method_compliance needs an inspected process", () => {
	const state = seed(1);
	const product = applyVerificationResults(state, [{
		requirementId: "R1", kind: "product_property", outcome: "failed", verifiedBy: "evidence",
		verifiedAt: NOW, result: "FAIL", evidenceRefs: evidence("bench"),
	}], { now: NOW });
	assert.equal(product.state.verifications[0].status, "failed");
	assert.equal(goalVerificationForState(product.state).state, "blocked");
	const uninspected = applyVerificationResults(state, [{
		requirementId: "R1", kind: "method_compliance", outcome: "verified", verifiedBy: "evidence",
		verifiedAt: NOW, result: "PASS", evidenceRefs: evidence("trace"),
	}], { now: NOW });
	assert.equal(uninspected.state.verifications[0].status, "inconclusive");
	assert.notEqual(goalVerificationForState(uninspected.state).state, "satisfied");
	const inspected = applyVerificationResults(state, [{
		requirementId: "R1", kind: "method_compliance", outcome: "verified", verifiedBy: "evidence",
		verifiedAt: NOW, result: "PASS", processVerified: true, evidenceRefs: evidence("trace"),
	}], { now: NOW });
	assert.equal(inspected.state.verifications[0].status, "verified");
});

test("authorization and subjective satisfaction require the owner, never a judge", () => {
	const state = seed(1);
	const byJudge = applyVerificationResults(state, [{
		requirementId: "R1", kind: "authorization", outcome: "verified", verifiedBy: "judge",
		verifiedAt: NOW, ownerConfirmed: true, evidenceRefs: evidence("m1"),
	}], { now: NOW });
	assert.equal(byJudge.rejected.length, 1);
	assert.equal(byJudge.state.verifications.length, 0);
	const byOwner = applyVerificationResults(state, [{
		requirementId: "R1", kind: "authorization", outcome: "verified", verifiedBy: "owner",
		verifiedAt: NOW, ownerConfirmed: true,
		evidenceRefs: [{ id: "m1", kind: "owner_message", locator: "m1" }],
	}], { now: NOW });
	assert.equal(byOwner.rejected.length, 0);
	assert.equal(goalVerificationForState(byOwner.state).state, "satisfied");
	assert.equal(negativeResultSatisfies("test_conclusion", { result: "FAIL", methodValid: true }), true);
	assert.equal(negativeResultSatisfies("product_property", { result: "FAIL", methodValid: true }), false);
});

// ---------------------------------------------------------------------------
// Waivers
// ---------------------------------------------------------------------------

test("waiveRequirement is owner-only and removes the requirement from the due set", () => {
	const state = seed(2);
	assert.throws(() => waiveRequirement(state, { id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: ["R1"] }, "agent"), /owner's call/);
	assert.throws(() => waiveRequirement(state, { id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: ["R1"] }, "judge"), /owner's call/);
	assert.throws(() => waiveRequirement(state, { id: "R1", action: "waive", scope: ["R1"] }, "owner"), /sourceOwnerMessageId is required/);
	assert.throws(() => waiveRequirement(state, { id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: [] }, "owner"), /non-empty scope/);
	const waived = waiveRequirement(state, { id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: ["R1"] }, "owner");
	assert.equal(waived.requirements.find((r) => r.id === "R1").status, "waived");
	assert.equal(waived.requirements.find((r) => r.id === "R1").waiver.version, 1);
	assert.deepEqual(dueRequirementsForCheck(waived, { asked: false }).ids, ["R2"]);
	const { state: done } = applyVerificationResults(waived, [verified("R2")], { now: NOW });
	assert.equal(goalVerificationForState(done).state, "satisfied");
});

test("sequential waivers do not invalidate each other (BLOCKER 13)", () => {
	const state = seed(2);
	const w1 = waiveRequirement(state, { id: "R1", sourceOwnerMessageId: "m1", action: "waive", scope: ["R1"] }, "owner");
	const w2 = waiveRequirement(w1, { id: "R2", sourceOwnerMessageId: "m2", action: "waive", scope: ["R2"] }, "owner");
	assert.deepEqual(dueRequirementsForCheck(w2, { asked: false }).ids, [], "both waivers stay valid after the second waive");
	assert.deepEqual(goalVerificationForState(w2).missing, [], "waived requirements never become due again");
	assert.equal(goalVerificationForState(w2).coverage.due, 0);
	assert.equal(w2.requirements.find((r) => r.id === "R1").waiver.version, 1);
	assert.equal(w2.requirements.find((r) => r.id === "R2").waiver.version, 1);
});

// ---------------------------------------------------------------------------
// Temporary-deliverable expiry
// ---------------------------------------------------------------------------

function temporaryState() {
	let state = agent(undefined, { op: "init", goal: "Show the VNC", items: [{ title: "Expose the VNC" }] });
	state = agent(state, { op: "req_add", text: "VNC reachable", quote: "vnc reachable", source: "goal" });
	state = agent(state, { op: "done", id: "t1", evidence: "e" });
	state = agent(state, { op: "req_met", id: "R1", evidence: "e", nodes: ["t1"] });
	const { state: verifiedState } = applyVerificationResults(state, [{
		requirementId: "R1", kind: "deliverable", outcome: "verified", verifiedBy: "evidence",
		verifiedAt: "2026-12-30T00:00:00Z", issuedAt: "2026-12-30T00:00:00Z",
		expiresAt: "2026-12-31T00:00:00Z", endpoint: "vnc://172.30.3.24:5901", profile: "desktop",
		evidenceRefs: evidence("vnc"),
	}], { now: "2026-12-30T00:00:00Z" });
	return verifiedState;
}

test("expired temporary deliverable reopens under an active scope", () => {
	const state = temporaryState();
	assert.equal(goalVerificationForState(state, { now: "2026-12-30T12:00:00Z" }).state, "satisfied");
	const before = snapshot(state);
	const out = reopenExpiredDeliverables(state, "2027-01-01T00:00:00Z");
	assert.deepEqual(out.reopened, ["R1"]);
	assert.deepEqual(out.recordedOnly, []);
	assert.equal(snapshot(state), before, "input is not mutated");
	assert.equal(out.state.requirements.find((r) => r.id === "R1").status, "open");
	const record = out.state.verifications.find((v) => v.requirementId === "R1");
	assert.equal(record.status, "unverified");
	assert.equal(record.endpoint, "vnc://172.30.3.24:5901");
	assert.equal(record.profile, "desktop");
	assert.equal(record.expiresAt, "2026-12-31T00:00:00Z");
	assert.equal(isState(out.state), true);
	assert.equal(goalVerificationForState(out.state, { now: "2027-01-01T00:00:00Z" }).state, "open");
	const again = reopenExpiredDeliverables(out.state, "2027-01-02T00:00:00Z");
	assert.deepEqual(again.reopened, [], "idempotent: unverified records are not reprocessed");
});

test("expired temporary deliverable is recorded only under a paused scope", () => {
	const paused = user(temporaryState(), { op: "control", mode: "paused_by_owner", reason: "owner stopped", inputId: "in-1" });
	const out = reopenExpiredDeliverables(paused, "2027-01-01T00:00:00Z");
	assert.deepEqual(out.reopened, []);
	assert.deepEqual(out.recordedOnly, ["R1"]);
	assert.equal(out.state, paused, "state is returned untouched");
	assert.equal(goalVerificationForState(paused, { now: "2027-01-01T00:00:00Z" }).state, "evaluating");
});

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

test("coverageOf reports checked, uncovered and a concrete reason", () => {
	const state = seed(3);
	const { state: next } = applyVerificationResults(state, [verified("R1")], { now: NOW });
	const coverage = coverageOf(next);
	assert.equal(coverage.due, 3);
	assert.equal(coverage.checked, 1);
	assert.equal(coverage.uncovered, 2);
	assert.equal(coverage.failed, 0);
	assert.equal(coverage.uncoveredReason, "unknown");
	const explicit = coverageOf(next, { checkedRequirementIds: ["R1"] });
	assert.equal(explicit.uncoveredReason, "scope_not_selected");
});
