import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendCommitSequence, appendReportRaw, appendReportSummary, appendReportUnavailable, appendReportUpgrade,
	appendStoreEvent, appendStoreEventOnce, appendWakeIntent, collectReports, filterStoreEvents, isStoreDegraded,
	materialize, readCheckpoint, readReport, readReportByNode, readStore, readStoreEvents, readStoreForBranch,
	recordWakeReceipt, scopedId, storeStatus, storeWatermark, writeCheckpoint,
} from "../src/store.ts";

function base() {
	return mkdtempSync(join(tmpdir(), "st-store-v3-"));
}

test("report: raw and summary are stored separately, raw first", () => {
	const b = base();
	const raw = appendReportRaw("s-raw", { reportId: "r1", nodeId: "t1", dispatchId: "d1", attemptId: "a1", sourceAgentId: "agent-1", rawText: "FULL RAW REPORT\nline 2" }, { base: b });
	assert.ok(raw);
	assert.equal(raw.type, "report_raw");
	const summary = appendReportSummary("s-raw", { reportId: "r1", nodeId: "t1", dispatchId: "d1", attemptId: "a1", summary: { result: "done", evidence: "test" } }, { base: b });
	assert.ok(summary);
	const report = readReport("s-raw", "r1", b);
	assert.equal(report.rawText, "FULL RAW REPORT\nline 2");
	assert.deepEqual(report.summary, { result: "done", evidence: "test" });
	assert.equal(report.fullAvailable, true);
	assert.equal(report.previewOnly, false);
	assert.equal(report.version, 1);
	assert.equal(report.dispatchId, "d1");
	assert.equal(report.attemptId, "a1");
	assert.equal(report.sourceAgentId, "agent-1");
});

test("report: preview then full upgrade increments version and flips availability", () => {
	const b = base();
	appendReportRaw("s-up", { reportId: "r2", nodeId: "t2", rawText: "preview head only", previewOnly: true }, { base: b });
	let report = readReport("s-up", "r2", b);
	assert.equal(report.previewOnly, true);
	assert.equal(report.fullAvailable, false);
	assert.equal(report.version, 1);
	const upgraded = appendReportUpgrade("s-up", { reportId: "r2", nodeId: "t2", rawText: "FULL TEXT AFTER PREVIEW" }, { base: b });
	assert.ok(upgraded);
	assert.equal(upgraded.type, "report_upgrade");
	report = readReport("s-up", "r2", b);
	assert.equal(report.version, 2);
	assert.equal(report.fullAvailable, true);
	assert.equal(report.previewOnly, false);
	assert.equal(report.rawText, "FULL TEXT AFTER PREVIEW");
});

test("report: >48KiB raw report is retained untruncated", () => {
	const b = base();
	const rawText = `${"x".repeat(60 * 1024)}TAIL-MARKER`;
	appendReportRaw("s-big", { reportId: "r-big", nodeId: "t1", rawText }, { base: b });
	const report = readReport("s-big", "r-big", b);
	assert.equal(report.rawText.length, rawText.length);
	assert.ok(report.rawText.endsWith("TAIL-MARKER"));
	const store = readStore("s-big", b);
	assert.equal(store.snapshot.reports.find((r) => r.reportId === "r-big")?.rawText.length, rawText.length);
});

test("report: an older full cannot overwrite a newer version", () => {
	const b = base();
	appendReportRaw("s-stale", { reportId: "r3", nodeId: "t1", rawText: "preview", previewOnly: true }, { base: b });
	appendReportUpgrade("s-stale", { reportId: "r3", nodeId: "t1", rawText: "NEWEST FULL" }, { base: b });
	const before = readReport("s-stale", "r3", b);
	assert.equal(before.version, 2);
	assert.equal(appendReportUpgrade("s-stale", { reportId: "r3", nodeId: "t1", rawText: "STALE FULL", version: 1 }, { base: b }), undefined);
	assert.equal(appendReportUpgrade("s-stale", { reportId: "r3", nodeId: "t1", rawText: "STALE FULL 2", version: 2 }, { base: b }), undefined);
	assert.equal(appendReportRaw("s-stale", { reportId: "r3", nodeId: "t1", rawText: "STALE RAW", version: 1 }, { base: b }), undefined);
	const after = readReport("s-stale", "r3", b);
	assert.equal(after.version, 2);
	assert.equal(after.rawText, "NEWEST FULL");
	assert.equal(readStore("s-stale", b).events.length, 2, "rejected stale writes append nothing");
});

test("report: unavailable history is marked, never faked as full", () => {
	const b = base();
	appendReportUnavailable("s-unavail", { reportId: "r4", nodeId: "t9", unavailable: "journal trimmed before v3" }, { base: b });
	const report = readReport("s-unavail", "r4", b);
	assert.equal(report.fullAvailable, false);
	assert.equal(report.previewOnly, true);
	assert.equal(report.unavailable, "journal trimmed before v3");
	assert.equal(report.rawText, undefined);
});

test("report: multiple dispatches for one node are ordered by dispatchId/attemptId", () => {
	const b = base();
	appendReportRaw("s-multi", { reportId: "r-b", nodeId: "t1", dispatchId: "d2", attemptId: "a1", rawText: "second dispatch" }, { base: b });
	appendReportRaw("s-multi", { reportId: "r-a", nodeId: "t1", dispatchId: "d1", attemptId: "a2", rawText: "first dispatch, later attempt" }, { base: b });
	appendReportRaw("s-multi", { reportId: "r-c", nodeId: "t1", dispatchId: "d1", attemptId: "a1", rawText: "first dispatch, first attempt" }, { base: b });
	appendReportRaw("s-multi", { reportId: "r-other", nodeId: "t2", dispatchId: "d1", attemptId: "a1", rawText: "other node" }, { base: b });
	assert.deepEqual(readReportByNode("s-multi", "t1", b).map((r) => r.reportId), ["r-c", "r-a", "r-b"]);
	assert.equal(readReportByNode("s-multi", "t1", b)[0].rawText, "first dispatch, first attempt");
});

test("report: a report arriving after the node closed is still recorded", () => {
	const b = base();
	appendStoreEvent("s-late", "state", { version: 2, nodes: [{ id: "t1", status: "completed", archived: { completed: 1, dropped: 0 } }], verdicts: [], decisions: [], requirements: [] }, b);
	appendReportRaw("s-late", { reportId: "r-late", nodeId: "t1", rawText: "late counter-evidence" }, { base: b });
	assert.equal(readReport("s-late", "r-late", b)?.rawText, "late counter-evidence");
});

test("idempotency: duplicate appendOnce returns the original event without appending", () => {
	const b = base();
	const first = appendStoreEventOnce("s-idem", "key-1", "input", { text: "hello" }, b);
	const second = appendStoreEventOnce("s-idem", "key-1", "input", { text: "hello" }, b);
	assert.equal(first.seq, second.seq);
	assert.equal(readStore("s-idem", b).events.length, 1);
	const intent1 = appendWakeIntent("s-idem", "attempt-7", { nodeId: "t1" }, b);
	const intent2 = appendWakeIntent("s-idem", "attempt-7", { nodeId: "t1" }, b);
	assert.equal(intent1.seq, intent2.seq);
	const receipt1 = recordWakeReceipt("s-idem", "attempt-7", { accepted: true }, b);
	const receipt2 = recordWakeReceipt("s-idem", "attempt-7", { accepted: true }, b);
	assert.equal(receipt1.seq, receipt2.seq);
	assert.equal(readStore("s-idem", b).events.length, 3, "intent and receipt deduped");
});

test("branch/goal: history filters to one branch and goal, never mixes goals", () => {
	const b = base();
	appendStoreEvent("s-branch", "input", { text: "goal A" }, b, { branchId: "main", goalId: "g1", eventId: "e1" });
	appendStoreEvent("s-branch", "input", { text: "goal B" }, b, { branchId: "main", goalId: "g2", eventId: "e2" });
	appendStoreEvent("s-branch", "input", { text: "other branch" }, b, { branchId: "feature", goalId: "g1", eventId: "e3" });
	appendStoreEvent("s-branch", "input", { text: "no identity" }, b);
	const g1 = readStoreForBranch("s-branch", { branchId: "main", goalId: "g1" }, b);
	// Events carrying branch/goal are enforced; the legacy unscoped record
	// stays readable in the scoped view (it predates branch/goal scoping).
	assert.deepEqual(g1.events.map((e) => e.data.text), ["goal A", "no identity"]);
	assert.equal(g1.events[0].eventId, "e1");
	assert.deepEqual(readStoreForBranch("s-branch", { goalId: "g2" }, b).events.map((e) => e.data.text), ["goal B", "no identity"]);
	assert.equal(scopedId("g1", "t1"), "g1:t1");
	assert.notEqual(scopedId("g1", "t1"), scopedId("g2", "t1"), "goal change does not reuse local ids");
	const all = readStore("s-branch", b).events;
	assert.deepEqual(filterStoreEvents(all, { goalId: "g1" }).map((e) => e.data.text), ["goal A", "other branch", "no identity"]);
	assert.deepEqual(filterStoreEvents(all, { branchId: "feature", goalId: "g1" }).map((e) => e.data.text), ["other branch", "no identity"]);
});

test("degraded: disk write failure sets the flag, warns once, recovers", () => {
	const root = base();
	const blocker = join(root, "blocker");
	writeFileSync(blocker, "not a directory");
	const badBase = join(blocker, "store");
	const warns = [];
	const originalWarn = console.warn;
	console.warn = (...args) => warns.push(args.join(" "));
	try {
		assert.equal(appendStoreEvent("s-degraded", "input", { text: "x" }, badBase), undefined);
		assert.equal(appendStoreEvent("s-degraded", "input", { text: "y" }, badBase), undefined);
		assert.equal(isStoreDegraded("s-degraded", badBase), true);
		assert.equal(storeStatus("s-degraded", badBase).degraded, true);
		assert.equal(warns.length, 1, "warns once per failure episode");
	} finally {
		console.warn = originalWarn;
	}
	rmSync(blocker, { force: true });
	assert.ok(appendStoreEvent("s-degraded", "input", { text: "recovered" }, badBase));
	assert.equal(isStoreDegraded("s-degraded", badBase), false);
	assert.equal(readStore("s-degraded", badBase).events.length, 1);
});

test("checkpoint: rebuild equivalence and snapshot loss recovery", () => {
	const b = base();
	appendStoreEvent("s-ckpt", "state", { version: 2, nodes: [{ id: "t0" }, { id: "t1", archived: { completed: 2, dropped: 1 } }], verdicts: [{ id: "v1", kind: "stop", conclusion: "c", reasoning: "r", quotes: [], seq: 1 }], decisions: [], requirements: [] }, b);
	appendStoreEvent("s-ckpt", "verdict", { id: "v2", kind: "stop", conclusion: "c2", reasoning: "r", quotes: [], seq: 2 }, b);
	appendReportRaw("s-ckpt", { reportId: "r1", nodeId: "t1", rawText: "body" }, { base: b });
	const checkpoint = writeCheckpoint("s-ckpt", b);
	assert.ok(checkpoint);
	assert.equal(checkpoint.watermark, 3);
	assert.equal(storeWatermark("s-ckpt", b), 3);
	const store = readStore("s-ckpt", b);
	assert.deepEqual(checkpoint.snapshot, materialize(store.events, "s-ckpt"));
	// Losing snapshot.json must not lose the snapshot: checkpoint covers it.
	const dir = join(b, "s-ckpt");
	assert.ok(existsSync(join(dir, "snapshot.json")));
	unlinkSync(join(dir, "snapshot.json"));
	const recovered = readStore("s-ckpt", b);
	assert.equal(recovered.snapshot.verdicts.length, 2);
	assert.equal(recovered.snapshot.reports.length, 1);
	assert.equal(readCheckpoint("s-ckpt", b)?.seq, 3);
});

test("commit order: input → raw report → state → wake intent → receipt; out-of-order throws", () => {
	const b = base();
	const events = appendCommitSequence("s-commit", [
		{ phase: "input", type: "input", data: { text: "do it" } },
		{ phase: "report_raw", type: "report_raw", data: { reportId: "rc", nodeId: "t1", rawText: "raw first" } },
		{ phase: "state", type: "state", data: { version: 1, nodes: [], verdicts: [], decisions: [], requirements: [] } },
		{ phase: "wake_intent", type: "wake_intent", data: { attemptId: "w1" }, idempotencyKey: "wake-intent:w1" },
		{ phase: "wake_receipt", type: "wake_receipt", data: { attemptId: "w1" }, idempotencyKey: "wake-receipt:w1" },
	], b);
	assert.deepEqual(events.map((e) => e?.type), ["input", "report_raw", "state", "wake_intent", "wake_receipt"]);
	assert.deepEqual(readStore("s-commit", b).events.map((e) => e.seq), [1, 2, 3, 4, 5]);
	assert.throws(() => appendCommitSequence("s-commit", [
		{ phase: "state", type: "state", data: {} },
		{ phase: "input", type: "input", data: {} },
	], b), /out of canonical order/);
});

test("owner_message: full thread text is stored without the 2000-char clip", () => {
	const b = base();
	const text = `owner decision: ${"z".repeat(5_000)}`;
	appendStoreEvent("s-owner", "owner_message", { text }, b);
	assert.equal(readStore("s-owner", b).events[0].data.text, text);
});

test("readStoreEvents: bounded streaming read honours limit and fromSeq", () => {
	const b = base();
	for (let i = 0; i < 5; i++) appendStoreEvent("s-stream", "progress", { i }, b);
	const page = readStoreEvents("s-stream", { fromSeq: 2, limit: 2 }, b);
	assert.deepEqual(page.events.map((e) => e.seq), [2, 3]);
	assert.equal(page.truncated, true);
	assert.equal(page.nextSeq, 4);
	assert.equal(readStoreEvents("s-stream", {}, b).events.length, 5);
});

test("readStoreEvents: multibyte character split across a 64KiB chunk boundary decodes intact", () => {
	const b = base();
	// The JSON prefix before `data.text` is ~84 bytes, so 65451 ASCII bytes
	// place the first byte of the 3-byte Chinese character at file offset
	// 65535: its bytes straddle the first 64 KiB chunk boundary.
	const text = `${"a".repeat(65451)}中文报告${"b".repeat(200)}`;
	appendStoreEvent("s-utf8", "progress", { text }, b);
	const page = readStoreEvents("s-utf8", {}, b);
	assert.equal(page.events.length, 1);
	assert.equal(page.events[0].data.text, text, "streaming decoder reassembles the split character");
	assert.doesNotMatch(page.events[0].data.text, /�/, "no U+FFFD replacement characters");
});

test("torn tail: append after a crash-torn trailing line isolates it and keeps the new event", () => {
	const b = base();
	appendStoreEvent("s-torn", "input", { text: "first" }, b);
	// Simulate a crash mid-write: partial JSON, no trailing newline.
	appendFileSync(join(b, "s-torn", "events.jsonl"), '{"seq":2,"type":"input","data":{"text":"torn');
	const next = appendStoreEvent("s-torn", "input", { text: "second" }, b);
	assert.ok(next, "append succeeds after a torn tail");
	assert.equal(next.seq, 2);
	const stored = readStore("s-torn", b);
	assert.deepEqual(stored.events.map((e) => e.data.text), ["first", "second"], "new event survives reread, torn tail skipped");
	assert.deepEqual(readStoreEvents("s-torn", {}, b).events.map((e) => e.data.text), ["first", "second"]);
});

test("checkpoint: stale checkpoint after a crash replays the committed tail instead of restoring superseded state", () => {
	const b = base();
	appendStoreEvent("s-crash", "state", { version: 2, nodes: [{ id: "t0" }], verdicts: [{ id: "v1", kind: "stop", conclusion: "old", reasoning: "r", quotes: [], seq: 1 }], decisions: [], requirements: [] }, b);
	const stale = writeCheckpoint("s-crash", b);
	assert.equal(stale.seq, 1);
	// Committed after the checkpoint was written (crash before the next
	// snapshot/checkpoint replacement).
	appendStoreEvent("s-crash", "verdict", { id: "v2", kind: "stop", conclusion: "new", reasoning: "r", quotes: [], seq: 2 }, b);
	// Restore the pre-crash checkpoint + snapshot on disk.
	const dir = join(b, "s-crash");
	writeFileSync(join(dir, "checkpoint.json"), `${JSON.stringify(stale)}\n`);
	writeFileSync(join(dir, "snapshot.json"), `${JSON.stringify(stale.snapshot)}\n`);
	const recovered = readStore("s-crash", b);
	assert.equal(recovered.events.length, 2);
	assert.deepEqual(recovered.snapshot.verdicts.map((v) => v.id), ["v2", "v1"], "tail event replayed onto the stale checkpoint");
	assert.equal(recovered.snapshot.verdicts[0].conclusion, "new");
});

test("report scope: readReport enforces carried branch/goal, legacy records stay readable", () => {
	const b = base();
	appendReportRaw("s-scope", { reportId: "r-g1", nodeId: "t1", rawText: "g1 body", branchId: "main", goalId: "g1" }, { base: b });
	appendReportRaw("s-scope", { reportId: "r-legacy", nodeId: "t1", rawText: "legacy body" }, { base: b });
	assert.equal(readReport("s-scope", "r-g1", b, { branchId: "main", goalId: "g1" })?.rawText, "g1 body");
	assert.equal(readReport("s-scope", "r-g1", b, { goalId: "g2" }), undefined, "mismatched goal is filtered out");
	assert.equal(readReport("s-scope", "r-g1", b, { branchId: "feature" }), undefined, "mismatched branch is filtered out");
	assert.equal(readReport("s-scope", "r-legacy", b, { goalId: "g1" })?.rawText, "legacy body", "legacy record has no identity to enforce");
	assert.deepEqual(readReportByNode("s-scope", "t1", b, { goalId: "g2" }).map((r) => r.reportId), ["r-legacy"]);
});

test("collectReports: stale summary and upgrade do not clobber newer raw state", () => {
	const events = [
		{ seq: 1, type: "report_raw", at: 1, sessionId: "s", data: { reportId: "r", nodeId: "t1", rawText: "preview", previewOnly: true, version: 1 } },
		{ seq: 2, type: "report_upgrade", at: 2, sessionId: "s", data: { reportId: "r", nodeId: "t1", rawText: "FULL", version: 2 } },
		{ seq: 3, type: "report_summary", at: 3, sessionId: "s", data: { reportId: "r", nodeId: "t1", summary: { result: "ok" }, version: 1 } },
		{ seq: 4, type: "report_upgrade", at: 4, sessionId: "s", data: { reportId: "r", nodeId: "t1", rawText: "OLDER", version: 1 } },
	];
	const [report] = collectReports(events);
	assert.equal(report.rawText, "FULL");
	assert.equal(report.version, 2);
	assert.equal(report.summary, undefined, "summary for version 1 is stale after upgrade");
});
