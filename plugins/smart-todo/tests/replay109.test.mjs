// 109 session checkpoint replay (design doc §1.2, §12, §13 phase 1).
// Deterministic, pure fold of the sanitized fixture — no model, no network.
// Each checkpoint must be explainable from events up to it alone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

import { isState } from "../src/state.ts";
import { assertPrefixReplay, isRequirementVerified, loadReplayFixture, openDecisionIds, replayCheckpoint, replayUpTo } from "../lab/replay-state.ts";

const fixture = loadReplayFixture(JSON.parse(readFileSync(new URL("../lab/fixtures/109-events.json", import.meta.url), "utf8")));

function node(checkpoint, id) {
	const found = checkpoint.state.nodes.find((n) => n.id === id);
	assert.ok(found, `node ${id} exists`);
	return found;
}

function decision(checkpoint, id) {
	const found = checkpoint.state.decisions.find((d) => d.id === id);
	assert.ok(found, `decision ${id} exists`);
	return found;
}

test("fixture loads and every checkpoint is an exact prefix replay", () => {
	assert.equal(fixture.events.length, 50);
	assert.equal(fixture.checkpoints.length, 7);
	for (const spec of fixture.checkpoints) {
		const checkpoint = assertPrefixReplay(fixture, spec.id);
		assert.ok(isState(checkpoint.state), `${spec.id} restores a valid SmartTodoState`);
		assert.equal(checkpoint.appliedEventIds.at(-1), spec.upToEvent);
		assert.ok(checkpoint.appliedEventIds.length < fixture.events.length || spec.id === "cp-1836");
	}
});

test("17:38: 18 visible nodes closed, but no requirement is verified", () => {
	const cp = replayCheckpoint(fixture, "cp-1738");
	// 18/18 closed, 0 open — excluding t0, which is still in progress.
	assert.equal(cp.watermarks.closedNodeCount, 18);
	assert.equal(cp.watermarks.openNodeCount, 1);
	assert.equal(node(cp, "t0").status, "in_progress");
	assert.equal(node(cp, "t6.2").status, "dropped", "closed includes dropped, not only completed");
	// The ledger watermark still carries all 12 requirements — this must not
	// be back-filled from the later state where only R10/R12 remain flagged.
	assert.deepEqual(cp.watermarks.ledgerRequirementIds, ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R11", "R12"]);
	assert.equal(cp.claims.met.length, 0);
	assert.equal(cp.claims.unverified.length, 12);
	assert.equal(isRequirementVerified(cp, "R10"), false);
	assert.equal(isRequirementVerified(cp, "R12"), false);
	assert.equal(cp.state.seq < 82, true, "v23 has not happened yet at 17:38");
	assert.equal(cp.verdicts.some((v) => v.id === "v23"), false);
	assert.equal(cp.decisions.some((d) => ["d6", "d7", "d8", "d9"].includes(d.id)), false);
	assert.equal(cp.control.pausedByOwner, false);
});

test("18:01: owner '继续' handled by v24, d6/d7 still open", () => {
	const cp = replayCheckpoint(fixture, "cp-1801");
	assert.equal(cp.verdicts.at(-1).id, "v24");
	assert.equal(cp.watermarks.verdictSeq, cp.state.seq);
	assert.equal(decision(cp, "d6").status, "waiting_owner");
	assert.equal(decision(cp, "d7").status, "waiting_owner");
	assert.equal(decision(cp, "d6").nodeId, "t8");
	assert.equal(decision(cp, "d7").nodeId, "t5");
	// seq 80/81 pinned before v23's 82.
	assert.equal(decision(cp, "d6").seq, 80);
	assert.equal(decision(cp, "d7").seq, 81);
	// v23 created the redelivery work; it is open, not done.
	assert.equal(node(cp, "t9").status, "pending");
	assert.equal(node(cp, "t10").status, "pending");
	assert.equal(cp.control.lastOwnerInputKind, "continue");
});

test("18:03: d6/d7 answered (clarification + counterevidence), second VNC delivery", () => {
	const cp = replayCheckpoint(fixture, "cp-1803");
	assert.equal(decision(cp, "d6").status, "resolved");
	assert.equal(decision(cp, "d6").answer, "什么叫 SERP");
	assert.equal(decision(cp, "d7").status, "resolved");
	assert.equal(decision(cp, "d7").answer, "VNC 里面是空的");
	assert.equal(cp.deliveries.length, 5, "17:13, 17:18, 17:41:23, 18:03:05 and the second 18:03:50 redelivery");
	assert.equal(cp.deliveries.at(-1).at, "2026-12-30T18:03:50Z");
	assert.equal(cp.deliveries.at(-2).at, "2026-12-30T18:03:05Z");
});

test("18:10: d8/d9 created at v25, still open through v26/v27, answered only at 18:10:15", () => {
	const before = replayUpTo(fixture, "e35"); // v27, before the answers
	assert.equal(before.watermarks.stateSeq, 91);
	assert.equal(before.decisions.length, 9);
	assert.deepEqual(openDecisionIds(before), ["d1", "d2", "d3", "d4", "d8", "d9"]);
	assert.equal(before.verdicts.filter((v) => v.id === "v27").length, 1);
	assert.equal(before.verdicts.at(-1).id, "v27");
	const v25 = before.verdicts.find((v) => v.id === "v25");
	assert.equal(v25.seq, 89);
	assert.equal(before.verdicts.find((v) => v.id === "v26").seq, 90);

	const cp = replayCheckpoint(fixture, "cp-1810");
	assert.equal(decision(cp, "d8").status, "resolved");
	assert.equal(decision(cp, "d9").status, "resolved");
	assert.equal(decision(cp, "d8").answer, "同意");
	// The agent's 'all done' claim at 18:10:45 is not a completion protocol:
	// R12 was never verified, t0 is still open, t9/t10 are still open.
	assert.equal(isRequirementVerified(cp, "R10"), false);
	assert.equal(isRequirementVerified(cp, "R12"), false);
	assert.equal(node(cp, "t0").status, "in_progress");
	assert.equal(node(cp, "t9").status, "pending");
	assert.equal(node(cp, "t10").status, "pending");
});

test("18:12: issue-or-fix scope is ambiguous, not a ban on fixing", () => {
	const cp = replayCheckpoint(fixture, "cp-1812");
	assert.equal(cp.control.scopeAmbiguous, true);
	assert.equal(cp.control.lastOwnerInputKind, "scope-ambiguous");
	assert.equal(cp.control.pausedByOwner, false);
	assert.equal(cp.ownerInputs.at(-1).text, "任务做完了没有，做完了就把问题写到 issue 里面修");
});

test("18:28: paused by owner after the 70 bash / 2 write / 3 task window", () => {
	const cp = replayCheckpoint(fixture, "cp-1828");
	assert.equal(cp.control.pausedByOwner, true);
	assert.equal(cp.control.lastOwnerInputKind, "pause");
	const batch = cp.toolBatches.find((b) => b.window === "18:13:13–18:28:43");
	assert.deepEqual(batch.counts, { bash: 70, write: 2, task: 3 });
});

test("18:35:36 is a USER question, not a system continue; 18:36 merge/cleanup only", () => {
	const cp = replayCheckpoint(fixture, "cp-1836");
	assert.equal(cp.control.systemContinueClaimed, false);
	const question = cp.ownerInputs.find((i) => i.eventId === "e43");
	assert.equal(question.text, "system reminder sya continue for what do you know");
	assert.equal(question.flags.isUserInput, true);
	assert.equal(question.flags.isSystemContinue, false);
	const last = cp.ownerInputs.at(-1);
	assert.equal(last.text, "Merge the PR, cleanup, do not fix");
	assert.deepEqual(last.flags.allow, ["merge-pr", "cleanup"]);
	assert.deepEqual(last.flags.forbid, ["fix"]);
	// Final state: seq 96, t0 closed, R10 met only on the d8 '同意' evidence.
	assert.equal(cp.watermarks.stateSeq, 96);
	assert.equal(node(cp, "t0").status, "completed");
	assert.equal(isRequirementVerified(cp, "R10"), true);
	assert.equal(isRequirementVerified(cp, "R12"), false, "R12 was never verified even at the end");
	assert.equal(cp.claims.met.length, 1);
	assert.match(cp.claims.met[0].evidence, /d8/);
	// Full verdict history is retained; the live state keeps only the
	// newest 12, so v1 has rotated out of `state.verdicts` but not history.
	assert.equal(cp.verdicts.length, 13);
	assert.equal(cp.state.verdicts.length, 12);
	assert.equal(cp.state.verdicts.at(0).id, "v2");
	assert.equal(cp.state.verdicts.at(-1).id, "v27");
});

test("fixture is sanitized: no credentials or secrets", () => {
	const text = readFileSync(new URL("../lab/fixtures/109-events.json", import.meta.url), "utf8");
	for (const banned of [/password/i, /api[_-]?key/i, /secret/i, /token\s*[:=]/i, /Bearer\s+\S+/]) {
		assert.equal(banned.test(text), false, `fixture must not contain ${banned}`);
	}
});

test("replaying the same checkpoint twice is deterministic", () => {
	const a = replayCheckpoint(fixture, "cp-1810");
	const b = replayCheckpoint(fixture, "cp-1810");
	assert.deepEqual(a.state, b.state);
	assert.deepEqual(a.watermarks, b.watermarks);
	assert.deepEqual(a.appliedEventIds, b.appliedEventIds);
});
