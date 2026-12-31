import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mutate, mutateInternal, syncGoal } from "../src/state.ts";
import { appendReportRaw, appendReportSummary, appendReportUpgrade, readReport } from "../src/store.ts";
import {
	captureReport, findReportById, latestReportRecordFor, lookupById, markReportUnavailable, readReportText,
	recordCapturedReport, renderById, renderReportById, renderThreadById, reportIdFor, reportReplacementBumpsEvidence,
	upgradeReportToFull,
} from "../src/report-capture.ts";

const LIMITS = { maxNodes: 96, maxDepth: 5 };
const INTERNAL_OPS = new Set(["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation"]);
const agent = (state, params) => INTERNAL_OPS.has(params.op) ? mutateInternal(state, params, LIMITS, "judge") : mutate(state, params, LIMITS, "agent");

function tree() {
	return agent(syncGoal(undefined, { id: "goal-1", objective: "Ship the Jetson port", status: "active" }), {
		op: "init",
		items: [{ title: "Benchmark both platforms" }],
	});
}

const FULL_REPORT = [
	"## Result\nThe Jetson benchmark finished in 42s.",
	"## Evidence\nlogs/bench.log shows 3 runs, median 42.1s.",
	"## Method\nRan the harness three times with the same config.",
	"## Caveats and unverified\n- Single machine only.",
	"## Discovered must-do work\n- None.",
].join("\n\n");

/** In-memory ReportStoreApi that records every append in order. */
function fakeStore(seed = []) {
	const records = new Map(seed.map((r) => [r.reportId, { ...r }]));
	const calls = [];
	const session = {
		calls,
		records,
		appendReportRaw(sessionId, input) {
			calls.push(["raw", input.reportId, input.version]);
			const existing = records.get(input.reportId);
			if (existing && (input.version ?? 1) <= existing.version) return undefined;
			const record = { ...input, version: input.version ?? 1, fullAvailable: input.fullAvailable ?? false, previewOnly: input.previewOnly ?? false };
			records.set(input.reportId, record);
			return { seq: calls.length, type: "report_raw", data: input };
		},
		appendReportSummary(sessionId, input) {
			calls.push(["summary", input.reportId, input.version]);
			const existing = records.get(input.reportId);
			records.set(input.reportId, { ...(existing ?? { reportId: input.reportId, version: input.version ?? 1 }), ...input });
			return { seq: calls.length, type: "report_summary", data: input };
		},
		appendReportUpgrade(sessionId, input) {
			calls.push(["upgrade", input.reportId, input.version]);
			const existing = records.get(input.reportId);
			if (!existing || (input.version ?? 0) <= existing.version) return undefined;
			records.set(input.reportId, { ...existing, ...input });
			return { seq: calls.length, type: "report_upgrade", data: input };
		},
		appendReportUnavailable(sessionId, input) {
			calls.push(["unavailable", input.reportId, input.version]);
			records.set(input.reportId, { ...(records.get(input.reportId) ?? { reportId: input.reportId }), ...input, fullAvailable: false, previewOnly: true });
			return { seq: calls.length, type: "report_raw", data: input };
		},
		readReport(sessionId, reportId) {
			return records.get(reportId);
		},
	};
	return session;
}

// ---------------------------------------------------------------------------
// Capture: raw-first, untruncated, preview ≠ full, unavailable explicit
// ---------------------------------------------------------------------------

test("captureReport keeps a complete report whole and marks it full", () => {
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-1", output: FULL_REPORT });
	assert.equal(captured.fullAvailable, true);
	assert.equal(captured.previewOnly, false);
	assert.equal(captured.rawText, FULL_REPORT, "raw text is untruncated");
	assert.equal(captured.summary.result, "The Jetson benchmark finished in 42s.");
	assert.equal(captured.summary.evidence, "logs/bench.log shows 3 runs, median 42.1s.");
	assert.equal(reportIdFor({ nodeId: "t1", dispatchId: "child-1", output: "anything" }), captured.reportId, "same dispatch → same report id across upgrades");
});

test("captureReport keeps a >48KiB raw report whole (read back unclipped)", () => {
	const big = `${FULL_REPORT}\n\n## Details\n${"long evidence line ".repeat(4000)}`;
	assert.ok(new TextEncoder().encode(big).length > 49152, "fixture exceeds 48 KiB");
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-big", output: big });
	assert.equal(captured.rawText, big, "capture does not clip");
	const state = tree();
	const rendered = renderReportById(state, captured.reportId, { reportRecords: [captured] });
	assert.ok(new TextEncoder().encode(rendered).length > 49152, "by-id read does not clip");
	assert.match(rendered, /Availability: full/);
	assert.ok(rendered.includes("long evidence line long evidence line"), "tail content present");
});

test("captureReport marks a preview head as previewOnly and never full", () => {
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-1", preview: true, output: "## Result\nhead only" });
	assert.equal(captured.previewOnly, true);
	assert.equal(captured.fullAvailable, false);
	assert.equal(captured.rawText, "## Result\nhead only", "head kept verbatim");
	const view = readReportText(captured);
	assert.equal(view.availability, "preview");
	assert.match(view.marker, /PREVIEW ONLY/);
	const rendered = renderReportById(tree(), captured.reportId, { reportRecords: [captured] });
	assert.match(rendered, /Availability: preview/);
	assert.match(rendered, /PREVIEW ONLY/);
	assert.doesNotMatch(rendered, /raw report \(full, untruncated\)/);
});

test("captureReport marks an incomplete head (missing sections) as preview", () => {
	const head = `## Result\n${"result text ".repeat(300)}`;
	assert.equal(head.length >= 2500, true, "head is in the preview size band");
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-1", output: head });
	assert.equal(captured.previewOnly, true);
	assert.equal(captured.fullAvailable, false);
	assert.deepEqual(captured.summary.missing.length > 0, true, "missing sections recorded");
});

test("captureReport: a carrier preview with a complete, closed five-section head is still previewOnly, never full", () => {
	// The summary block survives in the head, but the carrier delivered
	// only the head: fullAvailable must stay false until the full text lands.
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-1", preview: true, output: FULL_REPORT });
	assert.equal(captured.previewOnly, true);
	assert.equal(captured.fullAvailable, false);
	assert.equal(captured.rawText, FULL_REPORT, "head kept verbatim, untruncated");
	assert.equal(captured.summary.fromPreview, true);
	assert.equal(readReportText(captured).availability, "preview");
});

test("recordCapturedReport upgrades a preview to full with a version bump instead of discarding the full", () => {
	const store = fakeStore();
	const preview = captureReport({ nodeId: "t1", dispatchId: "child-1", preview: true, output: "## Result\nhead only" });
	assert.equal(recordCapturedReport({ sessionId: "s1", store }, preview).rawRecorded, true);
	assert.equal(store.records.get(preview.reportId).fullAvailable, false);
	const full = captureReport({ nodeId: "t1", dispatchId: "child-1", output: FULL_REPORT });
	assert.equal(full.reportId, preview.reportId, "same dispatch → same report id across the upgrade");
	const outcome = recordCapturedReport({ sessionId: "s1", store }, full);
	assert.equal(outcome.rawRecorded, true, "later full is not discarded by the raw version guard");
	assert.deepEqual(store.calls.map((c) => c[0]), ["raw", "summary", "upgrade", "summary"], "full lands via a version-bumped upgrade");
	const record = store.records.get(preview.reportId);
	assert.equal(record.version, 2);
	assert.equal(record.fullAvailable, true);
	assert.equal(record.previewOnly, false);
	assert.equal(record.rawText, FULL_REPORT);
});

test("reportReplacementBumpsEvidence signals only a strictly higher version", () => {
	assert.equal(reportReplacementBumpsEvidence(undefined, { version: 1 }), true);
	assert.equal(reportReplacementBumpsEvidence({ version: 1 }, { version: 2 }), true);
	assert.equal(reportReplacementBumpsEvidence({ version: 2 }, { version: 2 }), false, "same version is not a replacement");
	assert.equal(reportReplacementBumpsEvidence({ version: 2 }, { version: 1 }), false, "stale version never bumps evidence");
});

test("captureReport with no output is explicitly unavailable, never faked", () => {
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-1", status: "failed", error: "process exited 1" });
	assert.equal(captured.rawText, undefined);
	assert.equal(captured.fullAvailable, false);
	assert.match(captured.unavailable, /exited 1/);
	const view = readReportText(captured);
	assert.equal(view.availability, "unavailable");
	assert.equal(view.text, "");
	assert.match(view.marker, /UNAVAILABLE:/);
	assert.match(view.marker, /exited 1/);
	const rendered = renderReportById(tree(), captured.reportId, { reportRecords: [captured] });
	assert.match(rendered, /Availability: unavailable/);
	assert.match(rendered, /UNAVAILABLE:/);
});

test("recordCapturedReport writes raw BEFORE summary, and records late reports", () => {
	const store = fakeStore();
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-1", output: FULL_REPORT });
	const outcome = recordCapturedReport({ sessionId: "s1", store }, captured);
	assert.deepEqual(store.calls.map((c) => c[0]), ["raw", "summary"], "raw-first order");
	assert.equal(outcome.rawRecorded, true);
	assert.equal(outcome.summaryRecorded, true);
	assert.equal(outcome.late, false);
	const late = recordCapturedReport({ sessionId: "s1", store }, { ...captured, reportId: "report-t1-late", version: 1 }, { nodeStatus: "completed" });
	assert.equal(late.late, true, "node already closed: still recorded, flagged late");
	assert.ok(store.records.has("report-t1-late"), "late report reached the store");
});

test("recordCapturedReport without raw text marks unavailable instead of faking", () => {
	const store = fakeStore();
	const captured = captureReport({ nodeId: "t1", dispatchId: "child-1", status: "failed", error: "cancelled by owner" });
	const outcome = recordCapturedReport({ sessionId: "s1", store }, captured);
	assert.deepEqual(store.calls.map((c) => c[0]), ["unavailable"]);
	assert.equal(outcome.rawRecorded, true);
	assert.equal(outcome.summaryRecorded, false);
});

test("upgradeReportToFull upgrades a preview with version+1 and refuses stale/full", () => {
	const store = fakeStore([{ reportId: "report-t1-1", nodeId: "t1", rawText: "## Result\nhead", fullAvailable: false, previewOnly: true, version: 1, createdAt: "t" }]);
	assert.deepEqual(upgradeReportToFull({ sessionId: "s1", store }, "report-t1-1", FULL_REPORT), { ok: true, version: 2 });
	assert.equal(store.records.get("report-t1-1").fullAvailable, true);
	assert.equal(store.records.get("report-t1-1").rawText, FULL_REPORT);
	assert.deepEqual(upgradeReportToFull({ sessionId: "s1", store }, "report-t1-1", FULL_REPORT), { ok: false, why: "full text is already recorded" });
	assert.deepEqual(upgradeReportToFull({ sessionId: "s1", store }, "report-missing", FULL_REPORT), { ok: false, why: "no existing report record for report-missing" });
});

test("markReportUnavailable writes an explicit unavailable record", () => {
	const store = fakeStore();
	assert.deepEqual(markReportUnavailable({ sessionId: "s1", store }, "report-t1-9", "agent output was purged before capture"), { ok: true });
	assert.equal(store.records.get("report-t1-9").unavailable, "agent output was purged before capture");
	assert.equal(store.records.get("report-t1-9").fullAvailable, false);
});

// ---------------------------------------------------------------------------
// Reads and by-id lookups
// ---------------------------------------------------------------------------

test("readReportText distinguishes full / preview / unavailable / missing", () => {
	assert.equal(readReportText({ reportId: "r", rawText: "whole", fullAvailable: true, version: 1 }).availability, "full");
	assert.equal(readReportText({ reportId: "r", rawText: "head", fullAvailable: false, previewOnly: true, version: 1 }).availability, "preview");
	const unavailable = readReportText({ reportId: "r", unavailable: "host restart lost the output", version: 1 });
	assert.equal(unavailable.availability, "unavailable");
	assert.match(unavailable.marker, /host restart lost the output/);
	assert.equal(readReportText(undefined).availability, "unavailable");
});

test("latestReportRecordFor picks the newest version for a node", () => {
	const records = [
		{ reportId: "a", nodeId: "t1", version: 1, createdAt: "1" },
		{ reportId: "b", nodeId: "t1", version: 2, createdAt: "2" },
		{ reportId: "c", nodeId: "t2", version: 3, createdAt: "3" },
	];
	assert.equal(latestReportRecordFor(records, "t1").reportId, "b");
	assert.equal(latestReportRecordFor(records, "t9"), undefined);
});

test("lookupById covers requirement / node / report / verdict / thread / history", () => {
	let state = tree();
	state = { ...state, verdicts: [{ id: "v1", kind: "stop", conclusion: "ok", reasoning: "r", quotes: [], seq: 1 }] };
	const requirement = lookupById(state, "requirement", "R1");
	assert.equal(requirement.found, false, "no requirements in the plain init fixture");
	const node = lookupById(state, "node", "t1");
	assert.equal(node.found, true);
	assert.equal(node.value.id, "t1");
	assert.equal(lookupById(state, "node", "t99").found, false);
	assert.equal(lookupById(state, "node", "t99").marker, "(UNAVAILABLE: no node with id t99)");
	assert.equal(lookupById(state, "verdict", "v1").found, true);
	assert.equal(lookupById(state, "history", "v1").historyKind, "verdict");
	assert.equal(lookupById(state, "history", "t1").historyKind, "node");
	assert.equal(findReportById(state, "report-t1-1"), undefined);
	const report = { reportId: "report-t1-1", nodeId: "t1", rawText: FULL_REPORT, fullAvailable: true, previewOnly: false, version: 1, createdAt: "t" };
	assert.equal(findReportById(state, "report-t1-1", [report]).reportId, "report-t1-1");
	assert.equal(lookupById(state, "report", "report-t1-1", { reportRecords: [report] }).found, true);
	assert.equal(lookupById(state, "thread", "d1").found, false);
});

test("renderThreadById returns the full thread verbatim, including long messages", () => {
	const state = {
		...tree(),
		decisions: [{
			id: "d1", intentKey: "decision:::", question: "What is SERP?", why: "owner asked",
			options: [], nodeId: "t1", whoMustAct: "agent", resolutionType: "objective_evidence",
			status: "waiting_agent", seq: 1,
			thread: [
				{ seq: 2, role: "owner", text: "What do you mean by SERP?", createdAt: "" },
				{ seq: 3, role: "agent", text: `SERP = search engine results page. ${"Detail. ".repeat(400)}`, createdAt: "" },
			],
		}],
	};
	const rendered = renderThreadById(state, "d1");
	assert.match(rendered, /waiting for the agent to act/);
	assert.match(rendered, /What do you mean by SERP\?/);
	assert.ok(rendered.includes("Detail. Detail. Detail."), "long agent message is not clipped");
	assert.match(rendered, /Thread \(verbatim/);
});

test("renderById dispatches and marks missing ids unavailable", () => {
	const state = tree();
	assert.match(renderById(state, "node", "t1"), /\[Smart TODO node t1\]/);
	assert.match(renderById(state, "node", "t99"), /UNAVAILABLE: no node with id t99/);
	assert.match(renderById(state, "history", "t1"), /\[Smart TODO node t1\]/);
	assert.match(renderById(state, "requirement", "R9"), /UNAVAILABLE: no requirement with id R9/);
});

// ---------------------------------------------------------------------------
// Real store: raw-first, version guards, upgrade, stale rejection
// ---------------------------------------------------------------------------

test("real store: raw-first, summary never replaces raw, upgrade works, stale rejected", () => {
	const base = mkdtempSync(join(tmpdir(), "st-report-capture-"));
	const preview = captureReport({ nodeId: "t1", dispatchId: "child-1", preview: true, output: "## Result\nhead only" });
	assert.ok(appendReportRaw("rc-1", { reportId: preview.reportId, nodeId: "t1", dispatchId: "child-1", rawText: preview.rawText, fullAvailable: false, previewOnly: true, version: 1, createdAt: "t" }, { base }), "raw appended");
	assert.equal(readReport("rc-1", preview.reportId, base).rawText, "## Result\nhead only");
	assert.equal(readReport("rc-1", preview.reportId, base).summary, undefined, "summary is a separate event");
	assert.ok(appendReportSummary("rc-1", { reportId: preview.reportId, nodeId: "t1", summary: preview.summary, version: 1, createdAt: "t" }, { base }), "summary appended");
	assert.equal(readReport("rc-1", preview.reportId, base).rawText, "## Result\nhead only", "summary did not replace raw");

	assert.equal(appendReportRaw("rc-1", { reportId: preview.reportId, nodeId: "t1", rawText: "stale", fullAvailable: true, previewOnly: false, version: 1, createdAt: "t" }, { base }), undefined, "stale raw rejected");
	assert.ok(appendReportUpgrade("rc-1", { reportId: preview.reportId, nodeId: "t1", rawText: FULL_REPORT, fullAvailable: true, previewOnly: false, version: 2, createdAt: "t" }, { base }), "upgrade appended");
	const upgraded = readReport("rc-1", preview.reportId, base);
	assert.equal(upgraded.fullAvailable, true);
	assert.equal(upgraded.previewOnly, false);
	assert.equal(upgraded.rawText, FULL_REPORT, "upgrade installs the full text whole");
});
