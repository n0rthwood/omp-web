"use client";

import { useCallback, useRef, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  formatSmartTodoDuration,
  isSmartTodoAwaitingReport,
  isSmartTodoClosed,
  isSmartTodoRunning,
  isSmartTodoStartedNoSubagent,
  isSmartTodoUndecided,
  smartTodoAuditStatus,
  smartTodoFindingSection,
  smartTodoThreadSeq,
  smartTodoTriageCounts,
  smartTodoVerdictFor,
  smartTodoVerdictStats,
  type SmartTodoFinding,
  type SmartTodoModel,
  type SmartTodoNode,
  type SmartTodoStatus,
  type SmartTodoVerdict,
  SMART_TODO_VERDICT_KINDS,
} from "@/lib/smart-todo-model";

// #209: the Smart TODO task tree — a real `role="tree"`: nested groups, one
// tab stop with roving focus, arrow-key navigation, per-node disclosure of the
// children (twisty / ←→) and of the node's details (click / Enter).
//
// Everything shown is untrusted journal text: React text nodes only.

const STATUS_COLOR: Record<SmartTodoStatus, string> = {
  completed: "var(--success)",
  dropped: "var(--text-dim)",
  blocked: "var(--danger)",
  in_progress: "var(--accent)",
  pending: "var(--text-dim)",
  candidate: "var(--warning)",
  proposed: "var(--warning)",
};

/** Status glyph: shape and colour both carry the status. */
export function SmartTodoStatusIcon({ status, label }: { status: SmartTodoStatus; label: string }) {
  const color = STATUS_COLOR[status];
  const common = { fill: "none", stroke: color, strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  let glyph: ReactNode;
  switch (status) {
    case "completed":
      glyph = <><circle cx="7" cy="7" r="6" fill={color} stroke="none" /><path d="M4.2 7.2l2 2 3.6-4" fill="none" stroke="var(--bg)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></>;
      break;
    case "dropped":
      glyph = <><circle cx="7" cy="7" r="5.5" {...common} /><path d="M4.8 4.8l4.4 4.4M9.2 4.8l-4.4 4.4" {...common} /></>;
      break;
    case "blocked":
      glyph = <><path d="M4.6 1.5h4.8l3.1 3.1v4.8l-3.1 3.1H4.6L1.5 9.4V4.6z" fill={color} stroke="none" /><path d="M7 4v3.6M7 9.8v.2" fill="none" stroke="var(--bg)" strokeWidth="1.6" strokeLinecap="round" /></>;
      break;
    case "in_progress":
      glyph = <><circle cx="7" cy="7" r="5.5" {...common} /><path d="M7 1.5a5.5 5.5 0 0 1 0 11z" fill={color} stroke="none" /></>;
      break;
    case "candidate":
      glyph = <><circle cx="7" cy="7" r="5.5" {...common} strokeDasharray="2.2 2.2" /><path d="M5.6 5.6a1.5 1.5 0 1 1 2.2 1.3c-.5.3-.8.6-.8 1.1M7 9.9v.1" {...common} strokeWidth="1.3" /></>;
      break;
    case "proposed":
      glyph = <><path d="M7 1.4l5.6 5.6L7 12.6 1.4 7z" {...common} strokeDasharray="2.4 2" /><circle cx="7" cy="7" r="1.3" fill={color} stroke="none" /></>;
      break;
    default:
      glyph = <circle cx="7" cy="7" r="5.5" {...common} />;
  }
  return (
    <span className="stodo-status" role="img" aria-label={label} title={label}>
      <svg viewBox="0 0 14 14" aria-hidden="true">{glyph}</svg>
    </span>
  );
}

export function SmartTodoCaret({ className, open }: { className?: string; open?: boolean }) {
  return (
    <svg className={className} data-open={open ? "true" : undefined} viewBox="0 0 10 10" aria-hidden="true">
      <path d="M3.2 1.6L6.8 5 3.2 8.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function formatClock(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function findingStatusKey(finding: SmartTodoFinding): string {
  const value = (finding.status ?? finding.finding ?? "").toLowerCase().replace(/-/g, "_");
  return value;
}

function statusTone(status: string): string | undefined {
  if (status === "satisfied" || status === "required" || status === "pass" || status === "passed") return "ok";
  if (status === "not_satisfied" || status === "failed") return "danger";
  if (status === "cannot_tell" || status === "pending" || status === "timeout") return "warn";
  if (status === "owner" || status === "for_owner") return "accent";
  return undefined;
}

const KNOWN_FINDING_STATUSES: readonly string[] = ["satisfied", "not_satisfied", "cannot_tell", "not_in_scope", "owner", "failed", "timeout", "pending", "required", "not_required", "for_owner"];

function FindingStatus({ finding }: { finding: SmartTodoFinding }) {
  const { t } = useI18n();
  const key = findingStatusKey(finding);
  const label = key === "none" ? t("smartTodo.finding.none") : KNOWN_FINDING_STATUSES.includes(key) ? t(`smartTodo.findingStatus.${key}`) : key;
  return <span className="stodo-badge" data-tone={statusTone(key)} data-smart-todo-finding-status={key}>{label}</span>;
}

/** Structured verdict body: requirement checks, M1–M7 audits, owner
 *  questions and triage as tables/chips; raw reasoning collapsed. */
export function SmartTodoVerdictBody({ verdict }: { verdict: SmartTodoVerdict }) {
  const { t } = useI18n();
  const requirements = verdict.findings.filter((finding) => smartTodoFindingSection(finding) === "requirement");
  const audits = verdict.findings.filter((finding) => smartTodoFindingSection(finding) === "audit")
    .sort((a, b) => (a.auditId ?? "").localeCompare(b.auditId ?? ""));
  const ownerFindings = verdict.findings.filter((finding) => smartTodoFindingSection(finding) === "owner");
  const triageFindings = verdict.findings.filter((finding) => smartTodoFindingSection(finding) === "triage");
  const other = verdict.findings.filter((finding) => {
    const section = smartTodoFindingSection(finding);
    return section === "other";
  });
  const showRequirements = requirements.length > 0 || ["requirement", "ledger", "acceptance", "stop"].includes(verdict.kind);
  const showTriage = verdict.kind === "triage" || triageFindings.length > 0 || Boolean(verdict.triageCounts);
  const triage = smartTodoTriageCounts(verdict);
  const ownerQuestions = [...verdict.ownerQuestions];
  for (const finding of ownerFindings) {
    const question = finding.finding ?? finding.question ?? finding.subject;
    if (question && !ownerQuestions.some((entry) => entry.question === question)) {
      ownerQuestions.push({ question, options: [], ...(finding.reasoning && { why: finding.reasoning }), ...(finding.subject && { from: finding.subject }) });
    }
  }
  return (
    <>
      {showRequirements && (() => {
        const stats = smartTodoVerdictStats(verdict);
        return (
        <div style={{ marginTop: 6 }} data-smart-todo-checks="requirements">
          <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.checks.requirements")}</div>
          <div className="stodo-check-stats" data-smart-todo-verdict-stats="true">
            <span data-smart-todo-stat="checked">{t("smartTodo.checks.checked", { count: stats.checked })}</span>
            <span data-smart-todo-stat="satisfied">{t("smartTodo.checks.satisfied", { count: stats.satisfied })}</span>
            <span data-smart-todo-stat="not_satisfied">{t("smartTodo.checks.notSatisfied", { count: stats.notSatisfied })}</span>
            <span data-smart-todo-stat="cannot_tell">{t("smartTodo.checks.cannotTell", { count: stats.cannotTell })}</span>
            <span data-smart-todo-stat="owner">{t("smartTodo.checks.owner", { count: stats.owner })}</span>
            <span data-smart-todo-stat="not_in_scope">{t("smartTodo.checks.notInScope", { count: stats.notInScope })}</span>
            <span data-smart-todo-stat="failed">{t("smartTodo.checks.failed", { count: stats.failed })}</span>
            <span data-smart-todo-stat="timeout">{t("smartTodo.checks.timeout", { count: stats.timeout })}</span>
            <span data-smart-todo-stat="pending">{t("smartTodo.checks.pending", { count: stats.pending })}</span>
            <span data-smart-todo-stat="audit_gaps">{t("smartTodo.checks.auditGaps", { count: stats.auditGaps, total: stats.auditTotal })}</span>
          </div>
          {requirements.length === 0 ? (
            <div className="stodo-dim" data-smart-todo-coverage-reason={stats.coverageReason ?? "unknown"}>
              {t("smartTodo.checks.none")}
              {": "}
              {t(`smartTodo.checks.coverage.${stats.coverageReason ?? "unknown"}`)}
            </div>
          ) : (
            <table className="stodo-table">
              <thead><tr><th scope="col">{t("smartTodo.linkedNodes")}</th><th scope="col">{t("smartTodo.checks.status")}</th><th scope="col">{t("smartTodo.checks.reason")}</th></tr></thead>
              <tbody>
                {requirements.map((finding, index) => (
                  <tr key={index} data-smart-todo-check={finding.subject ?? index}>
                    <td className="stodo-mono">{finding.subject ?? finding.question ?? ""}</td>
                    <td><FindingStatus finding={finding} /></td>
                    <td>
                      {finding.missing ? <span><b>{t("smartTodo.checks.missing")}:</b> {finding.missing}</span> : finding.reasoning}
                      {finding.ms ? <span className="stodo-dim" style={{ marginLeft: 6 }}>⏱ {formatSmartTodoDuration(finding.ms)}</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        );
      })()}
      {audits.length > 0 && (
        <div style={{ marginTop: 6 }} data-smart-todo-audits="true">
          <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.audit.section")}</div>
          {audits.map((finding, index) => {
            const status = smartTodoAuditStatus(finding);
            const tone = status === "pass" ? "ok" : status === "gap" || status === "failed" ? "danger" : status === "owner" ? "accent" : status === "pending" ? "warn" : undefined;
            const auditId = finding.auditId;
            return (
              <div key={index} className="stodo-audit-row" data-smart-todo-audit={auditId ?? finding.question ?? index} data-smart-todo-audit-status={status}>
                <span className="stodo-mono">{auditId ?? finding.question ?? ""}</span>
                {auditId && <span title={t(`smartTodo.auditDesc.${auditId}`)}>{t(`smartTodo.audit.${auditId}`)}</span>}
                {finding.applicability && <span className="stodo-badge" data-smart-todo-audit-applicability={finding.applicability}>{t(finding.applicability === "not_applicable" ? "smartTodo.audit.notApplicable" : "smartTodo.audit.applies")}</span>}
                <span className="stodo-badge" data-tone={tone}>{t(`smartTodo.auditStatus.${status}`)}</span>
                {finding.subject && !auditId && <span className="stodo-dim">{finding.subject}</span>}
                {finding.reasoning && <span style={{ flex: "1 1 12em" }}>{finding.reasoning}</span>}
                {finding.ms ? <span className="stodo-mono stodo-dim">⏱ {formatSmartTodoDuration(finding.ms)}</span> : null}
              </div>
            );
          })}
        </div>
      )}
      {ownerQuestions.length > 0 && (
        <div style={{ marginTop: 6 }} data-smart-todo-owner-questions="true">
          <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.ownerQuestions")}</div>
          {ownerQuestions.map((question, index) => (
            <div key={index} className="stodo-finding">
              <div className="stodo-finding-q">{question.question}</div>
              {question.why && <div><span className="stodo-dim">{t("smartTodo.ownerWhy")}: </span>{question.why}</div>}
              {question.options.length > 0 && <div className="stodo-links">{question.options.map((option, optionIndex) => <span key={optionIndex} className="stodo-badge">{option}</span>)}</div>}
              {question.from && <div className="stodo-mono stodo-dim">{question.from}</div>}
            </div>
          ))}
        </div>
      )}
      {showTriage && (
        <div style={{ marginTop: 6 }} data-smart-todo-triage="true">
          <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.triage.section")}</div>
          {(triage.required || triage.notRequired || triage.forOwner || triageFindings.length > 0) ? (
            <>
              <div className="stodo-links">
                <span className="stodo-badge" data-tone="ok">{t("smartTodo.triage.required", { count: triage.required })}</span>
                <span className="stodo-badge">{t("smartTodo.triage.notRequired", { count: triage.notRequired })}</span>
                <span className="stodo-badge" data-tone="accent">{t("smartTodo.triage.forOwner", { count: triage.forOwner })}</span>
              </div>
              {triageFindings.map((finding, index) => (
                <div key={index} className="stodo-finding">
                  {(finding.subject || finding.question) && <div className="stodo-finding-q">{finding.subject && <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{finding.subject}</span>}{finding.question}</div>}
                  <FindingStatus finding={finding} />
                  {finding.reasoning && <div style={{ marginTop: 3 }}>{finding.reasoning}</div>}
                </div>
              ))}
            </>
          ) : (
            <div className="stodo-dim">{t("smartTodo.triage.none")}</div>
          )}
        </div>
      )}
      {other.length > 0 && (
        <div style={{ marginTop: 6 }}>
          <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.findings")}</div>
          {other.map((finding, index) => (
            <div key={index} className="stodo-finding" data-smart-todo-finding={index}>
              {(finding.question || finding.subject) && (
                <div className="stodo-finding-q">
                  {finding.subject && <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{finding.subject}</span>}
                  {finding.question}
                </div>
              )}
              {finding.finding && finding.finding !== "none" && <div style={{ color: "var(--text)" }}>{finding.finding}</div>}
              {finding.finding === "none" && <div>{t("smartTodo.finding.none")}</div>}
              {finding.reasoning && <div>{finding.reasoning}</div>}
            </div>
          ))}
        </div>
      )}
      {verdict.reasoning && (
        <details className="stodo-reasoning-wrap" data-smart-todo-reasoning-wrap="true">
          <summary className="stodo-dim" style={{ fontSize: 11, cursor: "pointer" }}>{t("smartTodo.reasoning")}</summary>
          <div className="stodo-reasoning">{verdict.reasoning}</div>
        </details>
      )}
      {verdict.quotes.length > 0 && (
        <div style={{ marginTop: 6 }}>
          <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.quotes")}</div>
          {verdict.quotes.map((quote, index) => <blockquote key={index} className="stodo-quote" style={{ marginTop: 3 }}>{quote}</blockquote>)}
        </div>
      )}
    </>
  );
}

export function SmartTodoVerdictMeta({ verdict }: { verdict: SmartTodoVerdict }) {
  const { t } = useI18n();
  const time = formatClock(verdict.time);
  return (
    <>
      {verdict.id && <span className="stodo-mono">{verdict.id}</span>}
      <span className="stodo-badge" data-tone="accent">{SMART_TODO_VERDICT_KINDS.includes(verdict.kind) ? t(`smartTodo.verdictKind.${verdict.kind}`) : verdict.kind}</span>
      {verdict.subject && <span className="stodo-mono">{verdict.subject}</span>}
      {verdict.wallMs !== undefined ? (
        <span className="stodo-walltime" data-smart-todo-walltime={verdict.wallMs} title={t("smartTodo.verdict.walltime", { duration: formatSmartTodoDuration(verdict.wallMs) })}>
          {t("smartTodo.verdict.walltime", { duration: formatSmartTodoDuration(verdict.wallMs) })}
        </span>
      ) : (
        <span className="stodo-walltime" data-smart-todo-walltime-unknown="true" title={t("smartTodo.verdict.walltimeUnknown")}>
          {t("smartTodo.verdict.walltimeUnknown")}
        </span>
      )}
      {verdict.calls !== undefined && <span data-smart-todo-verdict-calls={verdict.calls}>{t("smartTodo.verdict.calls", { count: verdict.calls })}</span>}
      {verdict.parallel !== undefined && <span data-smart-todo-verdict-parallel={verdict.parallel}>{t("smartTodo.verdict.parallel", { count: verdict.parallel })}</span>}
      {verdict.lagMs !== undefined && <span data-smart-todo-verdict-lag={verdict.lagMs}>{t("smartTodo.verdict.lag", { duration: formatSmartTodoDuration(verdict.lagMs) })}</span>}
      {verdict.partial && <span className="stodo-badge" data-tone="warn">{t("smartTodo.verdict.partial")}</span>}
      {verdict.model && <span title={t("smartTodo.model")}>{verdict.model}</span>}
      {time && <span data-smart-todo-journal-time={verdict.time}>{t("smartTodo.verdict.recordedAt", { time })}</span>}
    </>
  );
}

function NodeDetail({ model, node }: { model: SmartTodoModel; node: SmartTodoNode }) {
  const { t } = useI18n();
  const verdict = smartTodoVerdictFor(model, node);
  const report = node.report;
  const rows: [string, ReactNode][] = [];
  if (node.purpose) rows.push([t("smartTodo.purpose"), node.purpose]);
  if (node.acceptance) rows.push([t("smartTodo.acceptance"), node.acceptance]);
  if (node.whyHere) rows.push([t("smartTodo.whyHere"), node.whyHere]);
  if (node.dependsOn.length > 0) rows.push([t("smartTodo.dependsOn"), node.dependsOn.join(", ")]);
  if (node.dispatchState) rows.push([t("smartTodo.dispatch.state"), t(`smartTodo.dispatch.${node.dispatchState}`)]);
  const threadDecisions = model.decisions.filter((decision) => decision.nodeId === node.id);
  if (threadDecisions.length > 0) {
    rows.push([t("smartTodo.thread.decisions"), threadDecisions.map((decision) => `${decision.id} · ${t(`smartTodo.decisionStatus.${decision.status}`)} · ${t("smartTodo.thread.seq", { seq: smartTodoThreadSeq(decision) })}`).join("; ")]);
  }
  for (const requirementId of node.serves) {
    const verification = [...model.verifications].reverse().find((entry) => entry.requirementId === requirementId);
    if (verification) rows.push([t("smartTodo.verification", { id: requirementId }), t(`smartTodo.verificationStatus.${verification.status}`)]);
  }
  if (node.rationale) rows.push([t("smartTodo.rationale"), node.rationale]);
  if (node.evidence) rows.push([t("smartTodo.evidence"), node.evidence]);
  const origin = node.origin && ORIGINS.includes(node.origin) ? t(`smartTodo.origin.${node.origin}`) : node.origin;
  const meta = [t(`smartTodo.status.${node.status}`), origin, node.priority && PRIORITIES.includes(node.priority) ? t(`smartTodo.priority.${node.priority}`) : node.priority].filter(Boolean).join(" · ");
  const reportRows: [string, ReactNode][] = [];
  if (report?.result) reportRows.push([t("smartTodo.report.result"), report.result]);
  if (report?.method) reportRows.push([t("smartTodo.report.method"), report.method]);
  if (report?.evidence) reportRows.push([t("smartTodo.evidence"), report.evidence]);
  if (report && report.caveats.length > 0) reportRows.push([t("smartTodo.report.caveats"), <ul key="c">{report.caveats.map((item, index) => <li key={index}>{item}</li>)}</ul>]);
  if (report && report.discoveries.length > 0) reportRows.push([t("smartTodo.report.discoveries"), <ul key="d">{report.discoveries.map((item, index) => <li key={index}>{item}</li>)}</ul>]);
  const list = (items: [string, ReactNode][]) => (
    <dl className="stodo-dl">
      {items.map(([label, value], index) => <div key={index} style={{ display: "contents" }}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  );
  return (
    <div className="stodo-detail" data-smart-todo-detail={node.id}>
      <div className="stodo-dim" style={{ fontSize: 11, marginBottom: rows.length > 0 ? 5 : 0 }}>{meta}</div>
      {rows.length > 0 && list(rows)}
      {node.reportState && (
        <>
          <div className="stodo-subhead">
            {t("smartTodo.report")}
            <span className="stodo-badge" data-tone={REPORT_TONE[node.reportState]}>{t(`smartTodo.report.${node.reportState}`)}</span>
          </div>
          {reportRows.length > 0 && list(reportRows)}
        </>
      )}
      {verdict && (
        <div data-smart-todo-node-verdict={verdict.id ?? ""}>
          <div className="stodo-subhead">
            {t("smartTodo.verdict")}
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}><SmartTodoVerdictMeta verdict={verdict} /></span>
          </div>
          {verdict.conclusion && <div style={{ color: "var(--text)", fontWeight: 600, marginBottom: 4 }}>{verdict.conclusion}</div>}
          {(() => {
            const earlierCount = model.verdicts.filter((entry) => entry !== verdict && (entry.subject === node.id || (node.verdictId && entry.id === node.verdictId))).length;
            return earlierCount > 0 ? <div className="stodo-dim" data-smart-todo-earlier-verdicts={earlierCount}>{t("smartTodo.earlierVerdictsForNode", { count: earlierCount })}</div> : null;
          })()}
          <SmartTodoVerdictBody verdict={verdict} />
        </div>
      )}
    </div>
  );
}

const ORIGINS: readonly string[] = ["user", "agent", "reviewer", "judge", "report"];
const PRIORITIES: readonly string[] = ["now", "next", "later"];
const REPORT_TONE = { running: "accent", stored: "ok", incomplete: "warn", failed: "danger" } as const;

/** Runs of closed leaves fold into one row once a level holds more than this many. */
const CLOSED_GROUP_MIN = 4;

interface TreeProps {
  model: SmartTodoModel;
  /** Node ids whose children are shown. */
  expanded: ReadonlySet<string>;
  /** Node ids whose detail pane is open. */
  detailed: ReadonlySet<string>;
  /** Roving tab stop. */
  activeId: string | null;
  flashId?: string | null;
  /** When set, only these nodes (and their ancestors) are rendered. */
  visibleIds?: ReadonlySet<string> | null;
  onToggleExpand: (id: string) => void;
  onToggleDetail: (id: string) => void;
  onActivate: (id: string) => void;
  onShowRequirement?: (id: string) => void;
}

function NodeBranch({ node, level, tree }: { node: SmartTodoNode; level: number; tree: TreeProps }) {
  const { t } = useI18n();
  const { model, expanded, detailed, activeId } = tree;
  const children = tree.visibleIds ? node.children.filter((child) => tree.visibleIds!.has(child.id)) : node.children;
  const hasChildren = children.length > 0;
  const open = hasChildren && expanded.has(node.id);
  const closed = isSmartTodoClosed(node.status);
  const undecided = isSmartTodoUndecided(node.status);
  const showDetail = detailed.has(node.id);
  const isFocus = model.focus === node.id;
  const statusLabel = t(`smartTodo.status.${node.status}`);

  // Closed leaves fold behind one count row when they would bury the open work.
  const closedLeaves = children.filter((child) => isSmartTodoClosed(child.status) && child.children.length === 0);
  const foldId = `${node.id}#closed`;
  const fold = closedLeaves.length >= CLOSED_GROUP_MIN && closedLeaves.length < children.length;
  const foldOpen = expanded.has(foldId);
  const visibleChildren = fold ? children.filter((child) => !closedLeaves.includes(child)) : children;

  return (
    <>
      <div
        role="treeitem"
        id={`stodo-node-${node.id}`}
        aria-level={level}
        aria-expanded={hasChildren ? open : undefined}
        aria-selected={showDetail}
        tabIndex={activeId === node.id ? 0 : -1}
        className={`stodo-row${tree.flashId === node.id ? " stodo-flash" : ""}`}
        data-smart-todo-node-id={node.id}
        data-status={node.status}
        data-kind={node.kind}
        data-running={isSmartTodoRunning(node) ? "true" : undefined}
        data-smart-todo-dispatch={node.dispatchState}
        data-awaiting-report={isSmartTodoAwaitingReport(node) ? "true" : undefined}
        data-started-no-subagent={isSmartTodoStartedNoSubagent(node) ? "true" : undefined}
        data-closed={closed ? "true" : undefined}
        data-undecided={undecided ? "true" : undefined}
        data-focus={isFocus ? "true" : undefined}
        onClick={() => { tree.onActivate(node.id); tree.onToggleDetail(node.id); }}
        onFocus={() => tree.onActivate(node.id)}
      >
        {hasChildren ? (
          <button
            type="button"
            className="stodo-twisty"
            data-open={open ? "true" : undefined}
            tabIndex={-1}
            aria-hidden="true"
            onClick={(event) => { event.stopPropagation(); tree.onToggleExpand(node.id); }}
          >
            <SmartTodoCaret />
          </button>
        ) : <span className="stodo-twisty" aria-hidden="true" style={{ cursor: "default" }} />}
        <SmartTodoStatusIcon status={node.status} label={statusLabel} />
        <span className="stodo-id">{node.id}</span>
        <span className="stodo-title">{node.title}</span>
        {(node.parentId === null || node.parentId === "t0") && node.whyHere && <span className="stodo-why-here" data-smart-todo-why-here={node.id}>{t("smartTodo.whyHere")}: {node.whyHere}</span>}
        <span className="stodo-meta">
          {undecided && <span className="stodo-badge" data-tone="dashed" title={t("smartTodo.notAccepted")}>{statusLabel}</span>}
          {node.status === "blocked" && <span className="stodo-badge" data-tone="danger">{statusLabel}</span>}
          {isFocus && <span className="stodo-badge" data-tone="accent">{t("smartTodo.focusLabel")}</span>}
          {node.ownerCheck && <span className="stodo-badge" data-tone="warn" data-smart-todo-owner-check="true">{t("smartTodo.ownerCheck")}</span>}
          {isSmartTodoRunning(node) && <span className="stodo-badge" data-tone="accent" data-smart-todo-report="running">{t("smartTodo.report.running")}</span>}
          {isSmartTodoAwaitingReport(node) && <span className="stodo-badge" data-tone="warn" data-smart-todo-report="awaiting_report">{t("smartTodo.dispatch.awaitingReport")}</span>}
          {isSmartTodoStartedNoSubagent(node) && <span className="stodo-badge" data-smart-todo-report="started">{t("smartTodo.dispatch.startedNoSubagent")}</span>}
          {node.dependsOn.length > 0 && <span className="stodo-badge" data-smart-todo-depends-on={node.dependsOn.join(",")}>{t("smartTodo.dependsOnShort", { count: node.dependsOn.length })}</span>}
          {model.decisions.some((decision) => decision.nodeId === node.id && decision.status === "waiting_agent") && (
            <span className="stodo-badge" data-tone="warn" data-smart-todo-waiting-agent="true">{t("smartTodo.decisionStatus.waiting_agent")}</span>
          )}
          {model.decisions.some((decision) => decision.nodeId === node.id && decision.status === "waiting_owner") && (
            <span className="stodo-badge" data-tone="warn" data-smart-todo-waiting-owner="true">{t("smartTodo.decisionStatus.waiting_owner")}</span>
          )}
          {!isSmartTodoRunning(node) && node.reportState && node.reportState !== "running" && (
            <span className="stodo-badge" data-tone={REPORT_TONE[node.reportState]} data-smart-todo-report={node.reportState}>
              {t(`smartTodo.report.${node.reportState}`)}
            </span>
          )}
          {node.serves.map((requirementId) => {
            const met = model.requirements.find((requirement) => requirement.id === requirementId)?.status;
            return (
              <button
                key={requirementId}
                type="button"
                tabIndex={-1}
                className="stodo-chip-btn"
                data-met={met && met !== "open" ? "true" : undefined}
                title={t("smartTodo.showRequirement", { id: requirementId })}
                onClick={(event) => { event.stopPropagation(); tree.onShowRequirement?.(requirementId); }}
              >
                {requirementId}
              </button>
            );
          })}
          {node.kind !== "task" && <span className="stodo-badge">{t(`smartTodo.kind.${node.kind}`)}</span>}
          {hasChildren && (
            <span className="stodo-count" title={t("smartTodo.childProgress", { done: node.closedDescendants, total: node.descendants })}>
              {node.closedDescendants}/{node.descendants}
            </span>
          )}
          {node.archived > 0 && (
            <span className="stodo-count" data-smart-todo-archived={node.archived} data-smart-todo-archived-completed={node.archivedCompleted} data-smart-todo-archived-dropped={node.archivedDropped}
              title={node.archivedCompleted !== undefined || node.archivedDropped !== undefined ? t("smartTodo.archivedBreakdown", { completed: node.archivedCompleted ?? 0, dropped: node.archivedDropped ?? 0 }) : undefined}>
              {t("smartTodo.archived", { count: node.archived })}
            </span>
          )}
        </span>
      </div>
      {showDetail && <NodeDetail model={model} node={node} />}
      {open && (
        <div role="group" className="stodo-children">
          {visibleChildren.map((child) => <NodeBranch key={child.id} node={child} level={level + 1} tree={tree} />)}
          {fold && (
            <>
              <div
                role="treeitem"
                aria-level={level + 1}
                aria-expanded={foldOpen}
                aria-selected={false}
                tabIndex={activeId === foldId ? 0 : -1}
                className="stodo-row stodo-group-row"
                data-smart-todo-closed-group={closedLeaves.length}
                onClick={() => { tree.onActivate(foldId); tree.onToggleExpand(foldId); }}
                onFocus={() => tree.onActivate(foldId)}
              >
                <span className="stodo-twisty" data-open={foldOpen ? "true" : undefined} aria-hidden="true"><SmartTodoCaret /></span>
                <span className="stodo-title">
                  {t("smartTodo.closedGroup", {
                    count: closedLeaves.length,
                    done: closedLeaves.filter((child) => child.status === "completed").length,
                    dropped: closedLeaves.filter((child) => child.status === "dropped").length,
                  })}
                </span>
              </div>
              {foldOpen && (
                <div role="group" className="stodo-children" data-smart-todo-closed-children="true">
                  {closedLeaves.map((child) => <NodeBranch key={child.id} node={child} level={level + 2} tree={tree} />)}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

export function SmartTodoTree(props: TreeProps) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const { model, activeId, onToggleExpand } = props;
  // The tab stop falls back to the first row when the active node is hidden.
  const fallbackId = model.roots[0]?.id ?? null;
  const effectiveActive = activeId ?? fallbackId;

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.getAttribute("role") !== "treeitem") return;
    const rows = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
    const index = rows.indexOf(target);
    if (index < 0) return;
    const nodeId = target.dataset.smartTodoNodeId;
    const expandable = target.hasAttribute("aria-expanded");
    const isOpen = target.getAttribute("aria-expanded") === "true";
    const focus = (row: HTMLElement | undefined) => row?.focus();
    switch (event.key) {
      case "ArrowDown": focus(rows[index + 1]); break;
      case "ArrowUp": focus(rows[index - 1]); break;
      case "Home": focus(rows[0]); break;
      case "End": focus(rows[rows.length - 1]); break;
      case "ArrowRight":
        if (expandable && !isOpen) {
          if (nodeId) onToggleExpand(nodeId);
          else target.click();
        } else if (expandable) focus(rows[index + 1]);
        break;
      case "ArrowLeft": {
        if (expandable && isOpen) {
          if (nodeId) onToggleExpand(nodeId);
          else target.click();
          break;
        }
        const level = Number(target.getAttribute("aria-level"));
        for (let i = index - 1; i >= 0; i--) {
          if (Number(rows[i].getAttribute("aria-level")) < level) { focus(rows[i]); break; }
        }
        break;
      }
      case "Enter":
      case " ":
        target.click();
        break;
      default:
        return;
    }
    event.preventDefault();
  }, [onToggleExpand]);

  return (
    <div ref={ref} role="tree" aria-label={t("smartTodo.panel.tasks")} className="stodo-tree" onKeyDown={onKeyDown}>
      {model.roots.filter((root) => !props.visibleIds || props.visibleIds.has(root.id)).map((root) => <NodeBranch key={root.id} node={root} level={1} tree={{ ...props, activeId: effectiveActive }} />)}
      {model.truncatedNodes > 0 && <div className="stodo-empty">{t("smartTodo.moreNodes", { count: model.truncatedNodes })}</div>}
    </div>
  );
}
