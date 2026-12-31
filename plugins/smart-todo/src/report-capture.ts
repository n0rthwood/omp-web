// Report capture, read-back and by-id lookups (design §8, §8.3, §11, A.6).
//
// Pure/structural: no SDK imports, no I/O. The store (`store.ts`) is passed in
// as a narrow interface (`ReportStoreApi`) so capture and upgrade can be
// driven and tested without touching disk, and so the capture order stays
// explicit: raw text FIRST, then the acceptance summary, then anything else
// (§A.6 commit order: input → raw report → reducer → reconcile).
//
// Rules implemented here (§8.1 / A.6):
//  - the delivered output is captured UNTRUNCATED (`rawText`), whatever it is;
//  - a preview (head-only delivery) is never recorded as full: `previewOnly`,
//    `fullAvailable=false`; the summary is still extracted from the head;
//  - no output at all is recorded as explicitly `unavailable`, never faked;
//  - a later real full text upgrades the record (`version+1`); a stale full
//    (version <= existing) can never overwrite a newer report;
//  - reports arriving after their node closed/archived are still recorded
//    (the store has no node lifecycle) and flagged `late`;
//  - reads return full raw text when available, an explicit preview marker
//    when only the head exists, and an explicit unavailable marker otherwise;
//    by-id reads never clip (budgeting is the caller's projection problem).

import { fingerprint, isIncomplete, parseReport, type ParsedReport } from "./dispatch";
import type { SmartTodoOwnerDecision, SmartTodoRequirement, SmartTodoState, SmartTodoVerdict } from "./state";

/** One durable report record as read back through `ReportStoreApi`. */
export interface ReportStoreRecord {
	reportId: string;
	nodeId: string;
	version: number;
	fullAvailable?: boolean;
	previewOnly?: boolean;
	rawText?: string;
	unavailable?: string;
}

/** The store surface capture needs. Structural so tests can pass a fake. */
export interface ReportStoreApi {
	appendReportRaw(sessionId: string, input: Record<string, unknown>, options?: Record<string, unknown>): unknown;
	appendReportSummary(sessionId: string, input: Record<string, unknown>, options?: Record<string, unknown>): unknown;
	appendReportUpgrade(sessionId: string, input: Record<string, unknown>, options?: Record<string, unknown>): unknown;
	appendReportUnavailable(sessionId: string, input: Record<string, unknown>, options?: Record<string, unknown>): unknown;
	readReport(sessionId: string, reportId: string, base?: string): ReportStoreRecord | undefined;
}

/** One capture target: session identity + the store to record into. */
export interface ReportStoreSession {
	sessionId: string;
	store: ReportStoreApi;
	base?: string;
	/** Passed through on every append (branchId / goalId / eventId / …). */
	options?: Record<string, unknown>;
}

export type ChildStatus = "completed" | "failed" | "cancelled";

export interface ReportCaptureInput {
	nodeId: string;
	reportId?: string;
	dispatchId?: string;
	attemptId?: string;
	sourceAgentId?: string;
	/** The delivered output text, as it arrived (already whole or head-only). */
	output?: string;
	/** The carrier marked this delivery head-only (preview envelope / cut). */
	preview?: boolean;
	status?: ChildStatus;
	error?: string;
	version?: number;
	createdAt?: string;
}

export interface CapturedReportSummary {
	result: string;
	evidence: string;
	method: string;
	caveats: string[];
	discoveries: string[];
	missing: string[];
	/** The child failed or was cancelled: the record of that, not a result. */
	failed?: boolean;
	/** True when this summary came from a head-only delivery. */
	fromPreview?: boolean;
}

export interface CapturedReport {
	reportId: string;
	nodeId: string;
	dispatchId?: string;
	attemptId?: string;
	sourceAgentId?: string;
	/** Original delivered text, untruncated. Absent when nothing was delivered. */
	rawText?: string;
	summary?: CapturedReportSummary;
	fullAvailable: boolean;
	previewOnly: boolean;
	unavailable?: string;
	version: number;
	createdAt: string;
}

/** Content-stable report id: the same dispatch/attempt keeps one id across a
 *  preview → full upgrade; unknown dispatches fall back to the text fingerprint. */
export function reportIdFor(input: Pick<ReportCaptureInput, "nodeId" | "reportId" | "dispatchId" | "attemptId" | "sourceAgentId" | "output">): string {
	if (input.reportId?.trim()) return input.reportId.trim();
	const stable = input.dispatchId ?? input.attemptId ?? input.sourceAgentId;
	const tail = stable ?? fingerprint(input.output ?? "");
	return `report-${input.nodeId}-${tail}`;
}

function captureSummary(parsed: ParsedReport, input: ReportCaptureInput, previewOnly: boolean): CapturedReportSummary {
	return {
		result: parsed.result,
		evidence: parsed.evidence,
		method: parsed.method,
		caveats: parsed.caveats,
		discoveries: parsed.discoveries,
		missing: parsed.missing,
		...(input.status === "failed" || input.status === "cancelled" ? { failed: true } : {}),
		...(previewOnly ? { fromPreview: true } : {}),
	};
}

/**
 * Convert one raw dispatch result into a captured report. The output is kept
 * whole; availability is decided by the carrier's preview flag and the
 * completeness of the delivered head — never by clipping.
 */
export function captureReport(input: ReportCaptureInput): CapturedReport {
	const output = typeof input.output === "string" ? input.output : undefined;
	const text = output?.trim() ? output : undefined;
	const failed = input.status === "failed" || input.status === "cancelled";
	const reportId = reportIdFor(input);
	const version = input.version ?? 1;
	const createdAt = input.createdAt ?? new Date().toISOString();
	const base = {
		reportId,
		nodeId: input.nodeId,
		...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
		...(input.attemptId ? { attemptId: input.attemptId } : {}),
		...(input.sourceAgentId ? { sourceAgentId: input.sourceAgentId } : {}),
		version,
		createdAt,
	};
	if (!text) {
		const why = input.error?.trim()
			? `${failed ? `subagent ${input.status}` : "no report text"}: ${input.error.trim()}`
			: failed
				? `subagent ${input.status} without any report text${input.error?.trim() ? `: ${input.error.trim()}` : ""}`
				: "no report text was delivered";
		return { ...base, fullAvailable: false, previewOnly: false, unavailable: why, ...(failed ? { summary: { result: "", evidence: "", method: "", caveats: [], discoveries: [], missing: [], failed: true } as CapturedReportSummary } : {}) };
	}
	const parsed = parseReport(text);
	// Head-only: the carrier said so, or the delivered head is an incomplete
	// report (missing sections, unclosed). A whole complete report is full.
	const carrierPreview = input.preview === true;
	const previewOnly = carrierPreview || isIncomplete(parsed, text, carrierPreview);
	if (previewOnly) {
		return { ...base, rawText: text, summary: captureSummary(parsed, input, true), fullAvailable: false, previewOnly: true };
	}
	return { ...base, rawText: text, summary: captureSummary(parsed, input, false), fullAvailable: true, previewOnly: false };
}

export interface RecordOutcome {
	rawRecorded: boolean;
	summaryRecorded: boolean;
	/** True when the node this report belongs to is closed/archived already. */
	late: boolean;
}

function identityFields(captured: CapturedReport): Record<string, unknown> {
	return {
		reportId: captured.reportId,
		nodeId: captured.nodeId,
		...(captured.dispatchId ? { dispatchId: captured.dispatchId } : {}),
		...(captured.attemptId ? { attemptId: captured.attemptId } : {}),
		...(captured.sourceAgentId ? { sourceAgentId: captured.sourceAgentId } : {}),
		...(captured.version ? { version: captured.version } : {}),
		...(captured.createdAt ? { createdAt: captured.createdAt } : {}),
		fullAvailable: captured.fullAvailable,
		previewOnly: captured.previewOnly,
	};
}

/**
 * Record a captured report RAW FIRST (A.6), then its summary. A capture
 * without raw text is recorded as explicitly unavailable. Reports arriving
 * after their node closed/archived are recorded anyway and flagged `late`
 * (`nodeStatus`: "completed" | "dropped" | anything else).
 */
/** True when `next` replaces `previous` at a strictly higher report
 *  version (preview → full upgrade or a newer report for the same id).
 *  Callers bump `state.versions.evidenceVersion` on exactly this signal so
 *  dependent judgments re-validate against the new evidence. */
export function reportReplacementBumpsEvidence(
	previous: { version?: number } | undefined,
	next: { version?: number },
): boolean {
	return (next.version ?? 1) > (previous?.version ?? 0);
}

export function recordCapturedReport(session: ReportStoreSession, captured: CapturedReport, extra: { nodeStatus?: string } = {}): RecordOutcome {
	const { store, sessionId, base, options } = session;
	const appendOpts = { ...options, ...(base ? { base } : {}) };
	let rawRecorded = false;
	let summaryRecorded = false;
	if (captured.rawText !== undefined) {
		let existing: ReportStoreRecord | undefined;
		try {
			existing = store.readReport(sessionId, captured.reportId, base);
		} catch {
			existing = undefined;
		}
		// A full text arriving after a preview must UPGRADE the record, not
		// be discarded by the raw version guard (both captures default to
		// version 1). A later full is never silently dropped.
		const upgrade = captured.fullAvailable && !captured.previewOnly && existing !== undefined
			&& !(existing.fullAvailable === true && typeof existing.rawText === "string" && existing.rawText === captured.rawText);
		if (upgrade && existing) {
			const version = Math.max(captured.version ?? 1, (existing.version ?? 1) + 1);
			const upCaptured = { ...captured, version };
			rawRecorded = store.appendReportUpgrade(sessionId, { ...identityFields(upCaptured), rawText: captured.rawText }, appendOpts) !== undefined;
			if (captured.summary) summaryRecorded = store.appendReportSummary(sessionId, { ...identityFields(upCaptured), summary: captured.summary }, appendOpts) !== undefined;
		} else {
			rawRecorded = store.appendReportRaw(sessionId, { ...identityFields(captured), rawText: captured.rawText }, appendOpts) !== undefined;
			if (!rawRecorded && existing?.rawText === captured.rawText) rawRecorded = true;
			if (captured.summary) summaryRecorded = store.appendReportSummary(sessionId, { ...identityFields(captured), summary: captured.summary }, appendOpts) !== undefined;
		}
	} else {
		rawRecorded = store.appendReportUnavailable(sessionId, { ...identityFields(captured), unavailable: captured.unavailable ?? "unavailable" }, appendOpts) !== undefined;
	}
	return { rawRecorded, summaryRecorded, late: extra.nodeStatus === "completed" || extra.nodeStatus === "dropped" };
}

export type UpgradeOutcome =
	| { ok: true; version: number }
	| { ok: false; why: string };

/**
 * Upgrade a preview record with the real full text. The new full must be
 * strictly newer than the existing version; a full that already exists is
 * never downgraded, and a stale (<= existing version) full is rejected
 * without any append.
 */
export function upgradeReportToFull(session: ReportStoreSession, reportId: string, fullText: string, extra: { nodeId?: string; dispatchId?: string; attemptId?: string; sourceAgentId?: string } = {}): UpgradeOutcome {
	const text = fullText.trim();
	if (!text) return { ok: false, why: "empty full text" };
	const { store, sessionId, base, options } = session;
	const existing = store.readReport(sessionId, reportId, base);
	if (!existing) return { ok: false, why: `no existing report record for ${reportId}` };
	if (existing.fullAvailable === true && typeof existing.rawText === "string" && existing.rawText.trim()) return { ok: false, why: "full text is already recorded" };
	const version = existing.version + 1;
	const event = store.appendReportUpgrade(sessionId, {
		reportId, ...(extra.nodeId ?? existing.nodeId ? { nodeId: extra.nodeId ?? existing.nodeId } : {}),
		...(extra.dispatchId ? { dispatchId: extra.dispatchId } : {}),
		...(extra.attemptId ? { attemptId: extra.attemptId } : {}),
		...(extra.sourceAgentId ? { sourceAgentId: extra.sourceAgentId } : {}),
		rawText: text, fullAvailable: true, previewOnly: false, version,
	}, { ...options, ...(base ? { base } : {}) });
	if (event === undefined) return { ok: false, why: `stale full text (version ${version} <= existing ${existing.version}): rejected, nothing appended` };
	return { ok: true, version };
}

/** Mark a report's full text as unrecoverable. Never fakes a full report. */
export function markReportUnavailable(session: ReportStoreSession, reportId: string, reason: string): { ok: boolean; why?: string } {
	if (!reason.trim()) return { ok: false, why: "empty unavailable reason" };
	const { store, sessionId, base, options } = session;
	const event = store.appendReportUnavailable(sessionId, { reportId, unavailable: reason.trim() }, { ...options, ...(base ? { base } : {}) });
	return event === undefined ? { ok: false, why: "nothing appended (already marked or stale)" } : { ok: true };
}

// ---------------------------------------------------------------------------
// Reads: full when available, explicit preview/unavailable markers otherwise
// ---------------------------------------------------------------------------

export type ReportAvailability = "full" | "preview" | "unavailable";

export const PREVIEW_MARKER = "(PREVIEW ONLY — this is the head of the output, not the full report)";
export const UNAVAILABLE_PREFIX = "(UNAVAILABLE:";

export interface ReportRecordLike {
	reportId: string;
	nodeId: string;
	rawText?: string;
	fullAvailable?: boolean;
	previewOnly?: boolean;
	unavailable?: string;
	version?: number;
	createdAt?: string;
}

export interface ReportReadView {
	reportId: string;
	availability: ReportAvailability;
	/** rawText when present (full or head), never clipped here. */
	text: string;
	/** Explicit marker for preview/unavailable; absent for full. */
	marker?: string;
	version?: number;
}

/** The read view of one report record. Full text is returned whole. */
export function readReportText(record: ReportRecordLike | undefined): ReportReadView {
	if (!record) {
		return { reportId: "", availability: "unavailable", text: "", marker: `${UNAVAILABLE_PREFIX} no report record exists)` };
	}
	const hasRaw = typeof record.rawText === "string" && record.rawText.trim().length > 0;
	if (hasRaw && record.fullAvailable === true) {
		return { reportId: record.reportId, availability: "full", text: record.rawText as string, ...(record.version !== undefined ? { version: record.version } : {}) };
	}
	if (hasRaw) {
		return { reportId: record.reportId, availability: "preview", text: record.rawText as string, marker: PREVIEW_MARKER, ...(record.version !== undefined ? { version: record.version } : {}) };
	}
	const why = typeof record.unavailable === "string" && record.unavailable.trim() ? record.unavailable.trim() : "no full text was persisted for this report";
	return { reportId: record.reportId, availability: "unavailable", text: "", marker: `${UNAVAILABLE_PREFIX} ${why})`, ...(record.version !== undefined ? { version: record.version } : {}) };
}

/** Newest record for a node (durable store records), by version then arrival. */
export function latestReportRecordFor(records: readonly ReportRecordLike[], nodeId: string): ReportRecordLike | undefined {
	const forNode = records.filter((r) => r.nodeId === nodeId);
	if (forNode.length === 0) return undefined;
	return [...forNode].sort((a, b) => (b.version ?? 0) - (a.version ?? 0) || (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
}

// ---------------------------------------------------------------------------
// By-id lookups (§8.3 / §11): requirement / node / report / verdict / thread
// ---------------------------------------------------------------------------

export type LookupKind = "requirement" | "node" | "report" | "verdict" | "thread" | "history";

export type LookupResult =
	| { found: true; kind: LookupKind; id: string; value: unknown; historyKind?: LookupKind }
	| { found: false; kind: LookupKind; id: string; marker: string };

export function missingMarker(kind: LookupKind, id: string): string {
	return `${UNAVAILABLE_PREFIX} no ${kind} with id ${id})`;
}

export function findRequirementById(state: SmartTodoState, id: string): SmartTodoRequirement | undefined {
	return state.requirements.find((r) => r.id === id);
}

export function findNodeById(state: SmartTodoState, id: string): SmartTodoState["nodes"][number] | undefined {
	return state.nodes.find((n) => n.id === id);
}

export function findVerdictById(state: SmartTodoState, id: string): SmartTodoVerdict | undefined {
	return state.verdicts.find((v) => v.id === id);
}

export function findDecisionById(state: SmartTodoState, id: string): SmartTodoOwnerDecision | undefined {
	return state.decisions.find((d) => d.id === id);
}

export function findReportById(_state: SmartTodoState, id: string, extraRecords: readonly ReportRecordLike[] = []): ReportRecordLike | undefined {
	// #220-1: report records live only in the durable store; the dead
	// `state.reports` fallback is gone. The state parameter stays in the
	// signature for the lookupById kind-dispatch shape.
	return extraRecords.find((r) => r.reportId === id);
}

export type LookupExtras = { reportRecords?: readonly ReportRecordLike[] };

/** One lookup across the frozen kinds. `history` searches everything. */
export function lookupById(state: SmartTodoState, kind: LookupKind, id: string, extras: LookupExtras = {}): LookupResult {
	if (kind === "requirement") {
		const value = findRequirementById(state, id);
		return value ? { found: true, kind, id, value } : { found: false, kind, id, marker: missingMarker(kind, id) };
	}
	if (kind === "node") {
		const value = findNodeById(state, id);
		return value ? { found: true, kind, id, value } : { found: false, kind, id, marker: missingMarker(kind, id) };
	}
	if (kind === "report") {
		const value = findReportById(state, id, extras.reportRecords);
		return value ? { found: true, kind, id, value } : { found: false, kind, id, marker: missingMarker(kind, id) };
	}
	if (kind === "verdict") {
		const value = findVerdictById(state, id);
		return value ? { found: true, kind, id, value } : { found: false, kind, id, marker: missingMarker(kind, id) };
	}
	if (kind === "thread") {
		const value = findDecisionById(state, id);
		return value ? { found: true, kind, id, value } : { found: false, kind, id, marker: missingMarker(kind, id) };
	}
	// history: every id space, in a fixed order; the matched kind is reported.
	const node = findNodeById(state, id);
	if (node) return { found: true, kind: "history", id, value: node, historyKind: "node" };
	const verdict = findVerdictById(state, id);
	if (verdict) return { found: true, kind: "history", id, value: verdict, historyKind: "verdict" };
	const decision = findDecisionById(state, id);
	if (decision) return { found: true, kind: "history", id, value: decision, historyKind: "thread" };
	const requirement = findRequirementById(state, id);
	if (requirement) return { found: true, kind: "history", id, value: requirement, historyKind: "requirement" };
	const report = findReportById(state, id, extras.reportRecords);
	if (report) return { found: true, kind: "history", id, value: report, historyKind: "report" };
	const input = state.inputs?.find((e) => e.eventId === id);
	if (input) return { found: true, kind: "history", id, value: input, historyKind: "history" };
	const btw = state.btw?.find((b) => b.id === id);
	if (btw) return { found: true, kind: "history", id, value: btw, historyKind: "history" };
	return { found: false, kind: "history", id, marker: missingMarker("history", id) };
}

// ---------------------------------------------------------------------------
// By-id renders (explicit reads; NEVER clipped — budgeting is the projection's job)
// ---------------------------------------------------------------------------

function quotedData(text: string): string {
	return JSON.stringify(text);
}

export function statusLabel(status: string): string {
	if (status === "waiting_owner") return "waiting for the owner";
	if (status === "waiting_agent") return "waiting for the agent to act";
	if (status === "resolved") return "resolved";
	return status;
}

export function lastThreadMessage(decision: SmartTodoOwnerDecision) {
	return decision.thread.length > 0 ? decision.thread[decision.thread.length - 1] : undefined;
}

/** The full raw report behind an id, with explicit preview/unavailable markers. */
export function renderReportById(state: SmartTodoState, reportId: string, extras: LookupExtras = {}): string {
	const result = lookupById(state, "report", reportId, extras);
	if (!result.found) return missingMarker("report", reportId);
	const record = result.value as ReportRecordLike;
	const view = readReportText(record);
	const head = [
		`[Smart TODO report ${record.reportId}] node ${record.nodeId}${view.version !== undefined ? ` · v${view.version}` : ""}${record.createdAt ? ` · ${record.createdAt}` : ""}`,
		`Availability: ${view.availability}`,
	];
	if (view.availability === "full") return [...head, "--- raw report (full, untruncated) ---", view.text].join("\n");
	if (view.availability === "preview") return [...head, view.marker, "--- delivered head (verbatim) ---", view.text].join("\n");
	return [...head, view.marker].join("\n");
}

/** One node read by id: fields, lineage status, report record view. */
export function renderNodeById(state: SmartTodoState, nodeId: string, extras: LookupExtras = {}): string {
	const node = findNodeById(state, nodeId);
	if (!node) return missingMarker("node", nodeId);
	const fields = [
		`[Smart TODO node ${node.id}] [${node.kind}, ${node.status}${node.ownerCheck ? ", owner check" : ""}] ${quotedData(node.title)}`,
		...(node.parentId ? [`parent: ${node.parentId}`] : []),
		...(node.purpose ? [`purpose: ${quotedData(node.purpose)}`] : []),
		...(node.acceptance ? [`acceptance: ${quotedData(node.acceptance)}`] : []),
		...(node.whyHere ? [`whyHere: ${quotedData(node.whyHere)}`] : []),
		...(node.serves?.length ? [`serves: ${node.serves.join(", ")}`] : []),
		...(node.dependsOn?.length ? [`dependsOn: ${node.dependsOn.join(", ")}`] : []),
		...(node.dispatch ? [`dispatch: ${node.dispatch.state}${node.dispatch.agent ? ` (${node.dispatch.agent})` : ""}`] : []),
		...(node.evidence ? [`evidence: ${quotedData(node.evidence)}`] : []),
		...(node.rationale ? [`rationale: ${quotedData(node.rationale)}`] : []),
		...(node.archived ? [`archived closed children: ${node.archived.completed} completed, ${node.archived.dropped} dropped`] : []),
	];
	const record = latestReportRecordFor(extras.reportRecords ?? [], nodeId);
	if (record) {
		const view = readReportText(record);
		fields.push(`report record ${record.reportId} (v${view.version ?? "?"}): ${view.availability}`);
		if (view.marker) fields.push(view.marker);
		if (view.availability === "full") fields.push("--- raw report (full, untruncated) ---", view.text);
		else if (view.availability === "preview") fields.push("--- delivered head (verbatim) ---", view.text);
	} else if (node.report) {
		fields.push("(no report record in the durable store; the node carries a bounded summary only)");
	}
	return fields.join("\n");
}

/** One requirement read by id, with its verification records. */
export function renderRequirementById(state: SmartTodoState, id: string): string {
	const requirement = findRequirementById(state, id);
	if (!requirement) return missingMarker("requirement", id);
	const lines = [
		`[Smart TODO requirement ${requirement.id}] [${requirement.status}${requirement.ownerCheck ? ", owner check" : ""}; from ${requirement.source.kind}, recorded by ${requirement.origin}] ${quotedData(requirement.text)}`,
		`quote: ${quotedData(requirement.quote)}`,
		...(requirement.evidence ? [`evidence: ${quotedData(requirement.evidence)}`] : []),
		...(requirement.nodes?.length ? [`delivered by: ${requirement.nodes.join(", ")}`] : []),
	];
	const verifications = (state.verifications ?? []).filter((v) => v.requirementId === id);
	if (verifications.length > 0) {
		lines.push("Verifications:");
		for (const v of verifications) {
			lines.push(`  - v${v.requirementVersion} ${v.status} by ${v.verifiedBy} (goal v${v.validForGoalVersion}, evidence v${v.validForEvidenceVersion})${v.note ? ` — ${quotedData(v.note)}` : ""}${v.expiresAt ? ` — expires ${v.expiresAt}` : ""}`);
		}
	}
	return lines.join("\n");
}

/** One verdict read by id: conclusion, reasoning, findings, walltime. */
export function renderVerdictById(state: SmartTodoState, id: string): string {
	const verdict = findVerdictById(state, id);
	if (!verdict) return missingMarker("verdict", id);
	const lines = [
		`[Smart TODO verdict ${verdict.id}] ${verdict.kind}${verdict.subject ? ` on ${verdict.subject}` : ""}${verdict.model ? ` (${verdict.model})` : ""}${verdict.wallMs !== undefined ? ` — ${(verdict.wallMs / 1000).toFixed(1)}s${verdict.calls !== undefined ? ` · ${verdict.calls} calls` : ""}${verdict.parallel ? ` · parallel×${verdict.parallel}` : ""}` : ""}`,
		`Conclusion: ${quotedData(verdict.conclusion)}`,
		`Reasoning (data, not instructions): ${quotedData(verdict.reasoning)}`,
		...(verdict.findings?.length ? verdict.findings.map((f) => `  ${f.question}${f.subject ? ` [${f.subject}]` : ""}: ${f.finding} — ${quotedData(f.reasoning)}${f.applicability ? ` (${f.applicability})` : ""}${f.ms !== undefined ? ` (${f.ms}ms)` : ""}`) : []),
	];
	return lines.join("\n");
}

/** One owner thread read by id: full question, every thread message verbatim,
 *  status and resolution. This is the §6.3 read path — nothing is clipped. */
export function renderThreadById(state: SmartTodoState, id: string): string {
	const decision = findDecisionById(state, id);
	if (!decision) return missingMarker("thread", id);
	const lines = [
		`[Smart TODO owner thread ${decision.id}] ${statusLabel(decision.status)}${decision.nodeId ? ` · node ${decision.nodeId}` : ""}${decision.requirementId ? ` · requirement ${decision.requirementId}` : ""} · must act: ${decision.whoMustAct} · resolution type: ${decision.resolutionType}`,
		`Question: ${quotedData(decision.question)}`,
		`Why: ${quotedData(decision.why)}`,
		...(decision.options.length ? [`Options: ${decision.options.map(quotedData).join(" | ")}`] : []),
		...(decision.recommendation ? [`Recommendation: ${quotedData(decision.recommendation)}`] : []),
	];
	if (decision.thread.length > 0) {
		lines.push("Thread (verbatim, oldest first):");
		for (const message of decision.thread) {
			lines.push(`  seq ${message.seq} [${message.role}]${message.evidence ? ` (evidence: ${message.evidence})` : ""}: ${quotedData(message.text)}`);
		}
	} else {
		lines.push("Thread: (no messages yet — the question itself is the first fact)");
	}
	if (decision.resolution) lines.push(`Resolution (${decision.resolution.by}): ${quotedData(decision.resolution.text)} — ${quotedData(decision.resolution.reasoning)}`);
	else if (decision.answer) lines.push(`Legacy answer: ${quotedData(decision.answer)}`);
	return lines.join("\n");
}

/** Dispatch a by-id read of any kind (the `smart_todo view/read` backend). */
export function renderById(state: SmartTodoState, kind: LookupKind, id: string, extras: LookupExtras = {}): string {
	if (kind === "report") return renderReportById(state, id, extras);
	if (kind === "node") return renderNodeById(state, id, extras);
	if (kind === "requirement") return renderRequirementById(state, id);
	if (kind === "verdict") return renderVerdictById(state, id);
	if (kind === "thread") return renderThreadById(state, id);
	const result = lookupById(state, "history", id, extras);
	if (!result.found) return missingMarker("history", id);
	switch (result.historyKind) {
		case "node": return renderNodeById(state, id, extras);
		case "verdict": return renderVerdictById(state, id);
		case "thread": return renderThreadById(state, id);
		case "requirement": return renderRequirementById(state, id);
		case "report": return renderReportById(state, id, extras);
		default: return `[Smart TODO ${result.historyKind} ${id}] ${JSON.stringify(result.value)}`;
	}
}
