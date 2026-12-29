"use client";

import { useI18n } from "@/hooks/useI18n";

// #205 / #209: bounded, plain-text preview of the Smart TODO working state.
//
// A SmartTodoState-shaped snapshot in tool-result / custom-message `details`
// (not nested): the full state in older journals, the plugin's compact
// `uiProjection` since the #209 review (same field names, fewer of them),
// validated structurally without importing the plugin. Version 2 (#209) adds
// the requirements ledger, judge verdicts, owner decisions and the candidate /
// proposed statuses; version 1 snapshots in older journals still parse and
// render their tree, flag and proposals. Untrusted strings render as React
// text nodes only (never markdown / dangerouslySetInnerHTML); every collection
// is capped before mapping, and unknown or malformed fields are dropped rather
// than failing the whole card.

export type SmartTodoPreviewStatus = "candidate" | "proposed" | "pending" | "in_progress" | "blocked" | "completed" | "dropped";
export type SmartTodoPreviewKind = "goal" | "subgoal" | "task";
export type SmartTodoPreviewPriority = "now" | "next" | "later";
export type SmartTodoPreviewOrigin = "user" | "agent" | "reviewer" | "judge" | "report";
export type SmartTodoPreviewProgress = "on_track" | "stalled" | "off_track" | "done";
export type SmartTodoPreviewProposalOp = "done" | "drop" | "start" | "focus";
export type SmartTodoPreviewRequirementStatus = "open" | "met" | "waived";
export type SmartTodoPreviewVerdictKind = "ledger" | "triage" | "acceptance" | "stop";

export interface SmartTodoPreviewNode {
  id: string;
  parentId: string | null;
  title: string;
  kind: SmartTodoPreviewKind;
  status: SmartTodoPreviewStatus;
  priority?: SmartTodoPreviewPriority;
  origin: SmartTodoPreviewOrigin;
  rationale?: string;
  evidence?: string;
  purpose?: string;
  acceptance?: string;
  /** Requirement ids this node serves. */
  serves?: string[];
  ownerCheck?: boolean;
  /** `report.result`, when the node carries a structured report. */
  reportResult?: string;
  verdictId?: string;
  children: SmartTodoPreviewNode[];
}

export interface SmartTodoPreviewProposal {
  id: string;
  op: SmartTodoPreviewProposalOp;
  nodeId: string;
  evidence?: string;
}

export interface SmartTodoPreviewRequirement {
  id: string;
  text: string;
  status: SmartTodoPreviewRequirementStatus;
  quote?: string;
  evidence?: string;
  ownerCheck?: boolean;
}

export interface SmartTodoPreviewVerdict {
  id?: string;
  kind: SmartTodoPreviewVerdictKind;
  subject?: string;
  conclusion: string;
  reasoning?: string;
  model?: string;
}

export interface SmartTodoPreviewDecision {
  id: string;
  question: string;
  why?: string;
  options: string[];
  recommendation?: string;
  nodeId?: string;
}

export interface SmartTodoPreviewSpend {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface SmartTodoPreview {
  version: 1 | 2;
  goalText?: string;
  requestExcerpt?: string;
  focus: string | null;
  revision?: number;
  disabled?: boolean;
  lastProgress?: SmartTodoPreviewProgress; // v1 only
  flag?: { kind: "drift" | "blocker"; note: string }; // v1 only
  proposals: SmartTodoPreviewProposal[]; // v1 only
  requirements: SmartTodoPreviewRequirement[]; // open first, capped
  totalRequirements: number;
  metRequirements: number; // met or waived, over all valid requirements
  /** Newest judge verdict, if any. */
  verdict?: SmartTodoPreviewVerdict;
  /** Owner decisions still open. */
  decisions: SmartTodoPreviewDecision[];
  spend?: SmartTodoPreviewSpend;
  roots: SmartTodoPreviewNode[]; // capped at MAX_NODES / MAX_DEPTH
  totalNodes: number; // valid nodes seen, before caps
  renderedNodes: number;
  truncatedNodes: number; // valid nodes dropped by the caps
}

export const SMART_TODO_MAX_NODES = 96; // render cap (the plugin allows 64 open nodes by default, plus closed ones)
export const SMART_TODO_MAX_DEPTH = 8; // above the plugin maxDepth default
export const SMART_TODO_MAX_REQUIREMENTS = 48;
export const SMART_TODO_MAX_DECISIONS = 8;

const MAX_TITLE_CHARS = 200;
const MAX_DETAIL_CHARS = 400;
const MAX_GOAL_CHARS = 300;
const MAX_EXCERPT_CHARS = 1000;
const MAX_REASONING_CHARS = 1500;
const MAX_OPTION_CHARS = 160;
const MAX_OPTIONS = 6;
const MAX_SERVES = 12;
const MAX_INPUT_NODES = 256;
const MAX_INPUT_ITEMS = 128;
const MAX_PROPOSALS = 8;
/** Reasoning longer than this collapses behind a disclosure. */
const LONG_REASONING_CHARS = 240;

const STATUSES: readonly string[] = ["candidate", "proposed", "pending", "in_progress", "blocked", "completed", "dropped"];
const KINDS: readonly string[] = ["goal", "subgoal", "task"];
const PRIORITIES: readonly string[] = ["now", "next", "later"];
const ORIGINS: readonly string[] = ["user", "agent", "reviewer", "judge", "report"];
const PROPOSAL_OPS: readonly string[] = ["done", "drop", "start", "focus"];
const PROGRESS: readonly string[] = ["on_track", "stalled", "off_track", "done"];
const REQUIREMENT_STATUSES: readonly string[] = ["open", "met", "waived"];
const VERDICT_KINDS: readonly string[] = ["ledger", "triage", "acceptance", "stop"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === "string" && allowed.includes(value);
}

function truncateText(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  return `${chars.slice(0, max).join("")}…`;
}

/** A non-blank string field, truncated; undefined for anything else. */
function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? truncateText(value, max) : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

type RawNode = Omit<SmartTodoPreviewNode, "children">;

function parseNode(value: unknown): RawNode | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > 64) return null;
  if (typeof value.title !== "string") return null;
  if (!isOneOf(value.kind, KINDS)) return null;
  if (!isOneOf(value.status, STATUSES)) return null;
  if (!isOneOf(value.origin, ORIGINS)) return null;
  if (value.parentId !== null && typeof value.parentId !== "string") return null;
  const node: RawNode = {
    id: value.id,
    parentId: value.parentId ?? null,
    title: truncateText(value.title, MAX_TITLE_CHARS),
    kind: value.kind as SmartTodoPreviewKind,
    status: value.status as SmartTodoPreviewStatus,
    origin: value.origin as SmartTodoPreviewOrigin,
  };
  if (isOneOf(value.priority, PRIORITIES)) node.priority = value.priority as SmartTodoPreviewPriority;
  for (const field of ["rationale", "evidence", "purpose", "acceptance"] as const) {
    const parsed = text(value[field], MAX_DETAIL_CHARS);
    if (parsed) node[field] = parsed;
  }
  if (Array.isArray(value.serves)) {
    const serves = value.serves.slice(0, MAX_SERVES).flatMap((id) => (typeof id === "string" && id.trim() && id.length <= 64 ? [id] : []));
    if (serves.length > 0) node.serves = serves;
  }
  if (value.ownerCheck === true) node.ownerCheck = true;
  if (isRecord(value.report)) {
    const result = text(value.report.result, MAX_DETAIL_CHARS);
    if (result) node.reportResult = result;
  }
  const verdictId = text(value.verdictId, 64);
  if (verdictId) node.verdictId = verdictId;
  return node;
}

function buildTree(nodes: RawNode[]): { roots: SmartTodoPreviewNode[]; renderedNodes: number; truncatedNodes: number } {
  const ids = new Set(nodes.map((node) => node.id));
  const childrenOf = new Map<string | null, RawNode[]>();
  const seen = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    const parentKey = node.parentId !== null && ids.has(node.parentId) ? node.parentId : null;
    childrenOf.set(parentKey, [...(childrenOf.get(parentKey) ?? []), node]);
  }
  let renderedNodes = 0;
  const build = (raw: RawNode, depth: number, ancestors: ReadonlySet<string>): SmartTodoPreviewNode | null => {
    if (depth > SMART_TODO_MAX_DEPTH || ancestors.has(raw.id) || renderedNodes >= SMART_TODO_MAX_NODES) return null;
    renderedNodes += 1;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(raw.id);
    return { ...raw, children: (childrenOf.get(raw.id) ?? []).flatMap((child) => {
      const built = build(child, depth + 1, nextAncestors);
      return built ? [built] : [];
    }) };
  };
  const roots = (childrenOf.get(null) ?? []).flatMap((raw) => {
    const built = build(raw, 0, new Set());
    return built ? [built] : [];
  });
  return { roots, renderedNodes, truncatedNodes: seen.size - renderedNodes };
}

function parseRequirement(value: unknown): SmartTodoPreviewRequirement | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > 64) return null;
  const body = text(value.text, MAX_DETAIL_CHARS);
  if (!body) return null;
  const requirement: SmartTodoPreviewRequirement = {
    id: value.id,
    text: body,
    // An unknown status is still an unmet requirement, never a met one.
    status: isOneOf(value.status, REQUIREMENT_STATUSES) ? value.status as SmartTodoPreviewRequirementStatus : "open",
  };
  const quote = text(value.quote, MAX_DETAIL_CHARS);
  if (quote) requirement.quote = quote;
  const evidence = text(value.evidence, MAX_DETAIL_CHARS);
  if (evidence) requirement.evidence = evidence;
  if (value.ownerCheck === true) requirement.ownerCheck = true;
  return requirement;
}

function parseVerdict(value: unknown): (SmartTodoPreviewVerdict & { seq: number }) | null {
  if (!isRecord(value) || !isOneOf(value.kind, VERDICT_KINDS)) return null;
  const conclusion = text(value.conclusion, MAX_DETAIL_CHARS);
  const reasoning = text(value.reasoning, MAX_REASONING_CHARS);
  if (!conclusion && !reasoning) return null;
  const verdict: SmartTodoPreviewVerdict & { seq: number } = {
    kind: value.kind as SmartTodoPreviewVerdictKind,
    conclusion: conclusion ?? "",
    seq: typeof value.seq === "number" && Number.isFinite(value.seq) ? value.seq : -1,
  };
  const id = text(value.id, 64);
  if (id) verdict.id = id;
  const subject = text(value.subject, 64);
  if (subject) verdict.subject = subject;
  if (reasoning) verdict.reasoning = reasoning;
  const model = text(value.model, 120);
  if (model) verdict.model = model;
  return verdict;
}

function parseDecision(value: unknown): SmartTodoPreviewDecision | null {
  if (!isRecord(value)) return null;
  // Only `answered` closes a decision; a missing/unknown status still needs the owner.
  if (value.status === "answered") return null;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > 64) return null;
  const question = text(value.question, MAX_DETAIL_CHARS);
  if (!question) return null;
  const decision: SmartTodoPreviewDecision = {
    id: value.id,
    question,
    options: Array.isArray(value.options)
      ? value.options.slice(0, MAX_OPTIONS).flatMap((option) => {
        const parsed = text(option, MAX_OPTION_CHARS);
        return parsed ? [parsed] : [];
      })
      : [],
  };
  const why = text(value.why, MAX_DETAIL_CHARS);
  if (why) decision.why = why;
  const recommendation = text(value.recommendation, MAX_DETAIL_CHARS);
  if (recommendation) decision.recommendation = recommendation;
  const nodeId = text(value.nodeId, 64);
  if (nodeId) decision.nodeId = nodeId;
  return decision;
}

function parseItems<T>(value: unknown, parse: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_INPUT_ITEMS).flatMap((item) => {
    const parsed = parse(item);
    return parsed ? [parsed] : [];
  });
}

/**
 * Validate an untrusted `details` value as a SmartTodoState snapshot (v1 or
 * v2). Returns null when the shape is not recognisably a smart-todo state so
 * the caller falls back to generic rendering. Individual malformed nodes,
 * requirements, verdicts and decisions are dropped; a snapshot with no valid
 * nodes is rejected.
 */
export function parseSmartTodoState(details: unknown): SmartTodoPreview | null {
  if (!isRecord(details) || (details.version !== 1 && details.version !== 2) || !Array.isArray(details.nodes)) return null;
  // Cap the untrusted input before any mapping work.
  const nodes = details.nodes.slice(0, MAX_INPUT_NODES).flatMap((value) => {
    const parsed = parseNode(value);
    return parsed ? [parsed] : [];
  });
  if (nodes.length === 0) return null;

  const requirements = parseItems(details.requirements, parseRequirement);
  const preview: SmartTodoPreview = {
    version: details.version,
    focus: typeof details.focus === "string" && details.focus ? details.focus : null,
    proposals: [],
    // Open requirements first: they are what is still owed.
    requirements: [...requirements.filter((r) => r.status === "open"), ...requirements.filter((r) => r.status !== "open")]
      .slice(0, SMART_TODO_MAX_REQUIREMENTS),
    totalRequirements: requirements.length,
    metRequirements: requirements.filter((r) => r.status !== "open").length,
    decisions: parseItems(details.decisions, parseDecision).slice(0, SMART_TODO_MAX_DECISIONS),
    ...buildTree(nodes),
    totalNodes: nodes.length,
  };

  // Newest verdict: highest seq, the later entry winning ties.
  let newest: (SmartTodoPreviewVerdict & { seq: number }) | undefined;
  for (const verdict of parseItems(details.verdicts, parseVerdict)) {
    if (!newest || verdict.seq >= newest.seq) newest = verdict;
  }
  if (newest) {
    const { seq: _seq, ...verdict } = newest;
    void _seq;
    preview.verdict = verdict;
  }

  if (isRecord(details.spend)) {
    // v1 counted `reviews`; v2 counts judge `calls`.
    const spend = { calls: count(details.spend.calls ?? details.spend.reviews), inputTokens: count(details.spend.inputTokens), outputTokens: count(details.spend.outputTokens) };
    if (spend.calls > 0 || spend.inputTokens > 0 || spend.outputTokens > 0) preview.spend = spend;
  }

  if (isRecord(details.goal)) {
    if (typeof details.goal.text === "string" && details.goal.text.trim()) preview.goalText = truncateText(details.goal.text, MAX_GOAL_CHARS);
    if (typeof details.goal.requestExcerpt === "string" && details.goal.requestExcerpt.trim()) preview.requestExcerpt = truncateText(details.goal.requestExcerpt, MAX_EXCERPT_CHARS);
  }
  if (typeof details.revision === "number" && Number.isFinite(details.revision)) {
    preview.revision = details.revision;
  }
  if (typeof details.disabled === "boolean") preview.disabled = details.disabled;
  if (isOneOf(details.lastProgress, PROGRESS)) preview.lastProgress = details.lastProgress as SmartTodoPreviewProgress;

  if (isRecord(details.flag) && (details.flag.kind === "drift" || details.flag.kind === "blocker")
    && typeof details.flag.note === "string" && details.flag.note.trim()) {
    preview.flag = { kind: details.flag.kind, note: truncateText(details.flag.note, MAX_DETAIL_CHARS) };
  }

  if (Array.isArray(details.proposals)) {
    preview.proposals = details.proposals.slice(0, MAX_PROPOSALS).flatMap((value): SmartTodoPreviewProposal[] => {
      if (!isRecord(value) || typeof value.id !== "string" || !value.id
        || !isOneOf(value.op, PROPOSAL_OPS) || typeof value.nodeId !== "string" || !value.nodeId) return [];
      return [{
        id: value.id,
        op: value.op as SmartTodoPreviewProposalOp,
        nodeId: value.nodeId,
        ...(typeof value.evidence === "string" && value.evidence.trim()
          ? { evidence: truncateText(value.evidence, MAX_DETAIL_CHARS) } : {}),
      }];
    });
  }
  return preview;
}

/** Whether a tool id is the Smart TODO plugin tool (top-level or namespaced). */
export function isSmartTodoToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return normalized === "smart_todo" || normalized.endsWith(".smart_todo");
}

const STATUS_MARKERS: Record<SmartTodoPreviewStatus, string> = {
  completed: "✓",
  dropped: "✕",
  blocked: "!",
  in_progress: "▸",
  pending: "○",
  candidate: "?",
  proposed: "◆",
};
const STATUS_COLORS: Record<SmartTodoPreviewStatus, string> = {
  completed: "var(--success)",
  dropped: "var(--text-dim)",
  blocked: "var(--danger)",
  in_progress: "var(--accent)",
  pending: "var(--text-dim)",
  candidate: "var(--warning)",
  proposed: "var(--accent)",
};
const REQUIREMENT_MARKERS: Record<SmartTodoPreviewRequirementStatus, string> = { open: "○", met: "✓", waived: "–" };
const REQUIREMENT_COLORS: Record<SmartTodoPreviewRequirementStatus, string> = { open: "var(--warning)", met: "var(--success)", waived: "var(--text-dim)" };

const dimLine: React.CSSProperties = { marginBottom: 6, color: "var(--text-dim)", fontSize: 12, overflowWrap: "anywhere" };
const monoDim: React.CSSProperties = { fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)" };
const sectionStyle: React.CSSProperties = { marginTop: 8, borderTop: "1px solid var(--border)", paddingTop: 6 };
const sectionTitle: React.CSSProperties = { fontSize: 12, color: "var(--text-dim)", marginBottom: 3, fontWeight: 600 };
const detailText: React.CSSProperties = { fontSize: 12, color: "var(--text-dim)", overflowWrap: "anywhere", whiteSpace: "pre-wrap" };
const badge = (color: string): React.CSSProperties => ({
  flexShrink: 0,
  fontSize: 10,
  lineHeight: 1.5,
  padding: "0 5px",
  borderRadius: 999,
  border: `1px solid ${color}`,
  color,
  whiteSpace: "nowrap",
});

function isClosed(status: SmartTodoPreviewStatus): boolean {
  return status === "completed" || status === "dropped";
}

/** Awaiting accept / reject: shown with their purpose wherever they sit. */
function isUndecided(status: SmartTodoPreviewStatus): boolean {
  return status === "candidate" || status === "proposed";
}

function compactCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

function flattenNodes(nodes: SmartTodoPreviewNode[]): SmartTodoPreviewNode[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children)]);
}

/**
 * Nodes that render expanded: the focus node with its ancestors and
 * descendants, plus the ancestors of every candidate / proposed node — those
 * wait on a decision, so they are never hidden inside a collapsed count.
 */
function expandedIds(roots: SmartTodoPreviewNode[], focusId: string | null): ReadonlySet<string> {
  if (!focusId) return new Set(flattenNodes(roots).map(node => node.id));
  const ids = new Set<string>();
  const walk = (nodes: SmartTodoPreviewNode[], ancestors: string[]): void => {
    for (const node of nodes) {
      if (node.id === focusId) {
        for (const ancestor of ancestors) ids.add(ancestor);
        ids.add(node.id);
        for (const descendant of flattenNodes(node.children)) ids.add(descendant.id);
      }
      if (isUndecided(node.status)) for (const ancestor of ancestors) ids.add(ancestor);
      walk(node.children, [...ancestors, node.id]);
    }
  };
  walk(roots, []);
  return ids;
}

function OwnerCheckMark() {
  const { t } = useI18n();
  return <span data-smart-todo-owner-check="true" style={badge("var(--warning)")}>{t("smartTodo.ownerCheck")}</span>;
}

function SmartTodoNodeRow({ node, depth, focusId, expanded, pathIds }: { node: SmartTodoPreviewNode; depth: number; focusId: string | null; expanded: boolean; pathIds: ReadonlySet<string> }) {
  const { t } = useI18n();
  const isFocus = focusId === node.id;
  const closed = isClosed(node.status);
  const undecided = isUndecided(node.status);
  const subtree = expanded ? [] : flattenNodes(node.children);
  const collapsed = !expanded && subtree.length > 0;
  const indent = Math.min(depth, 6) * 14;
  // Rows on the expanded path show their details inline. Elsewhere they sit
  // behind a disclosure — except the purpose of a candidate / proposed node,
  // which is the material for the pending decision and always shows.
  const shown: [string, string][] = [];
  const more: [string, string][] = [];
  const rest = expanded ? shown : more;
  if (node.purpose) (undecided ? shown : rest).push([t("smartTodo.purpose"), node.purpose]);
  if (node.acceptance) rest.push([t("smartTodo.acceptance"), node.acceptance]);
  if (node.serves) rest.push([t("smartTodo.serves"), node.serves.join(", ")]);
  if (node.rationale) rest.push([t("smartTodo.rationale"), node.rationale]);
  if (node.evidence) rest.push([t("smartTodo.evidence"), node.evidence]);
  if (node.reportResult) rest.push([t("smartTodo.report"), node.reportResult]);
  const lines = (items: [string, string][]) => items.map(([label, value], index) => <div key={index}>{label}: {value}</div>);
  return (
    <div>
      <div
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={node.children.length > 0 ? expanded : undefined}
        data-smart-todo-node-id={node.id}
        data-smart-todo-status={node.status}
        data-smart-todo-collapsed={collapsed ? "true" : undefined}
        style={{
          display: "flex",
          alignItems: "baseline",
          flexWrap: "wrap",
          columnGap: 7,
          paddingLeft: indent,
          paddingTop: 2,
          paddingBottom: 2,
          color: closed ? "var(--text-dim)" : "var(--text-muted)",
          fontSize: 13,
          lineHeight: 1.45,
          fontWeight: isFocus ? 650 : undefined,
        }}
      >
        <span aria-hidden="true" title={t(`smartTodo.status.${node.status}`)} style={{ flexShrink: 0, width: 14, textAlign: "center", color: STATUS_COLORS[node.status] }}>
          {STATUS_MARKERS[node.status]}
        </span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)", flexShrink: 0 }}>{node.id}</span>
        <span style={{
          textDecoration: closed ? "line-through" : undefined,
          fontStyle: undecided ? "italic" : undefined,
          overflowWrap: "anywhere",
          minWidth: 0,
          flex: "1 1 8em",
        }}>
          {node.title}
        </span>
        {undecided && <span style={badge(STATUS_COLORS[node.status])}>{t(`smartTodo.status.${node.status}`)}</span>}
        {node.ownerCheck && <OwnerCheckMark />}
        <span style={{ fontSize: 11, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
          {t(`smartTodo.kind.${node.kind}`)}
          {node.priority ? ` · ${t(`smartTodo.priority.${node.priority}`)}` : ""}
          {` · ${t(`smartTodo.origin.${node.origin}`)}`}
          {!undecided && node.status === "blocked" ? ` · ${t("smartTodo.status.blocked")}` : ""}
          {isFocus ? ` · ${t("smartTodo.focusLabel")}` : ""}
          {collapsed && ` · ${t("smartTodo.subtreeSummary", {
            done: subtree.filter((child) => isClosed(child.status)).length,
            total: subtree.length,
            open: subtree.filter((child) => !isClosed(child.status)).length,
          })}`}
        </span>
      </div>
      {(shown.length > 0 || more.length > 0) && (
        <div style={{ ...dimLine, marginBottom: 0, paddingLeft: indent + 21, paddingTop: 1 }}>
          {lines(shown)}
          {more.length > 0 && (
            <details>
              <summary style={{ cursor: "pointer", fontSize: 11 }}>{t("smartTodo.details")}</summary>
              {lines(more)}
            </details>
          )}
        </div>
      )}
      {expanded && node.children.map((child) => (
        <SmartTodoNodeRow key={child.id} node={child} depth={depth + 1} focusId={focusId} expanded={pathIds.has(child.id)} pathIds={pathIds} />
      ))}
    </div>
  );
}

/** What the human must act on: rendered first and loudest. */
function DecisionsBlock({ decisions }: { decisions: SmartTodoPreviewDecision[] }) {
  const { t } = useI18n();
  return (
    <div
      role="group"
      aria-label={t("smartTodo.decisions", { count: decisions.length })}
      data-smart-todo-decisions={decisions.length}
      style={{
        margin: "6px 0 8px",
        padding: "7px 9px",
        borderRadius: 6,
        border: "1px solid var(--warning)",
        borderLeftWidth: 4,
        background: "var(--bg-subtle)",
        color: "var(--text)",
      }}
    >
      <div style={{ fontWeight: 700, fontSize: 13, color: "var(--warning)", marginBottom: 4 }}>
        {t("smartTodo.decisions", { count: decisions.length })}
      </div>
      {decisions.map((decision, index) => (
        <div key={`${decision.id}-${index}`} data-smart-todo-decision-id={decision.id} style={{ marginTop: index > 0 ? 8 : 0, overflowWrap: "anywhere" }}>
          <div style={{ fontWeight: 650, fontSize: 13 }}>
            <span style={{ ...monoDim, marginRight: 6 }}>{decision.id}{decision.nodeId ? ` · ${decision.nodeId}` : ""}</span>
            {decision.question}
          </div>
          {decision.why && <div style={{ ...detailText, color: "var(--text-muted)", marginTop: 2 }}>{t("smartTodo.decisionWhy")}: {decision.why}</div>}
          {decision.options.length > 0 && (
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
              {t("smartTodo.decisionOptions")}:
              <ol style={{ margin: "2px 0 0", paddingLeft: 20 }}>
                {decision.options.map((option, optionIndex) => <li key={optionIndex}>{option}</li>)}
              </ol>
            </div>
          )}
          {decision.recommendation && (
            <div style={{ fontSize: 12, marginTop: 3 }}>
              <span style={{ color: "var(--accent)", fontWeight: 650 }}>{t("smartTodo.decisionRecommendation")}: </span>
              {decision.recommendation}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function RequirementRow({ requirement }: { requirement: SmartTodoPreviewRequirement }) {
  const { t } = useI18n();
  const summary = (
    <>
      <span aria-hidden="true" style={{ display: "inline-block", width: 14, textAlign: "center", color: REQUIREMENT_COLORS[requirement.status] }}>
        {REQUIREMENT_MARKERS[requirement.status]}
      </span>
      <span style={{ ...monoDim, margin: "0 6px 0 4px" }}>{requirement.id}</span>
      <span style={{ textDecoration: requirement.status === "waived" ? "line-through" : undefined }}>{requirement.text}</span>
      <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{` · ${t(`smartTodo.reqStatus.${requirement.status}`)}`}</span>
      {requirement.ownerCheck && <>{" "}<OwnerCheckMark /></>}
    </>
  );
  const rowStyle: React.CSSProperties = {
    fontSize: 13,
    lineHeight: 1.45,
    padding: "1px 0",
    overflowWrap: "anywhere",
    color: requirement.status === "open" ? "var(--text-muted)" : "var(--text-dim)",
  };
  if (!requirement.quote && !requirement.evidence) {
    return <div data-smart-todo-requirement-id={requirement.id} data-smart-todo-requirement-status={requirement.status} style={rowStyle}>{summary}</div>;
  }
  return (
    <details data-smart-todo-requirement-id={requirement.id} data-smart-todo-requirement-status={requirement.status} style={rowStyle}>
      <summary style={{ cursor: "pointer" }}>{summary}</summary>
      <div style={{ padding: "2px 0 4px 24px" }}>
        {requirement.quote && (
          <div style={{ ...detailText, borderLeft: "2px solid var(--border)", paddingLeft: 7 }}>
            {t("smartTodo.quote")}: {requirement.quote}
          </div>
        )}
        {requirement.evidence && <div style={{ ...detailText, marginTop: 2 }}>{t("smartTodo.evidence")}: {requirement.evidence}</div>}
      </div>
    </details>
  );
}

function VerdictBlock({ verdict }: { verdict: SmartTodoPreviewVerdict }) {
  const { t } = useI18n();
  const long = (verdict.reasoning?.length ?? 0) > LONG_REASONING_CHARS;
  return (
    <div data-smart-todo-verdict={verdict.kind} style={sectionStyle}>
      <div style={sectionTitle}>
        {t("smartTodo.verdict")}
        <span style={{ fontWeight: 400 }}>
          {` · ${t(`smartTodo.verdictKind.${verdict.kind}`)}`}
          {verdict.subject ? ` · ${verdict.subject}` : ""}
          {verdict.model ? ` · ${t("smartTodo.model")}: ${verdict.model}` : ""}
        </span>
      </div>
      {verdict.conclusion && <div style={{ fontSize: 13, color: "var(--text)", overflowWrap: "anywhere" }}>{verdict.conclusion}</div>}
      {verdict.reasoning && (long ? (
        <details style={{ marginTop: 2 }}>
          <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--text-dim)" }}>{t("smartTodo.reasoning")}</summary>
          <div style={{ ...detailText, color: "var(--text-muted)", marginTop: 2 }}>{verdict.reasoning}</div>
        </details>
      ) : (
        <div style={{ ...detailText, color: "var(--text-muted)", marginTop: 2 }}>{t("smartTodo.reasoning")}: {verdict.reasoning}</div>
      ))}
    </div>
  );
}

export function SmartTodoPreview({ state }: { state: SmartTodoPreview }) {
  const { t } = useI18n();
  // Match the plugin status/widget: only non-root nodes count, and a node
  // counts as done once it is terminal (completed or dropped). The root
  // (parentId === null) is the goal itself, never part of done/total.
  const nonRoots = flattenNodes(state.roots).filter((node) => node.parentId !== null);
  const done = nonRoots.filter((node) => isClosed(node.status)).length;
  const pathIds = expandedIds(state.roots, state.focus);
  const hiddenRequirements = state.totalRequirements - state.requirements.length;
  return (
    <div
      className="smart-todo-preview"
      style={{
        border: "1px solid var(--border)",
        borderRadius: 8,
        padding: "9px 11px",
        background: "var(--bg)",
        color: "var(--text-muted)",
        fontSize: 13,
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        <span style={{ fontWeight: 700, color: "var(--text)" }}>{t("smartTodo.title")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--text-dim)" }}>
          {done}/{nonRoots.length}
        </span>
        {state.revision !== undefined && <span style={monoDim}>{t("smartTodo.revision", { revision: state.revision })}</span>}
        {state.disabled && <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("smartTodo.disabled")}</span>}
      </div>

      {state.decisions.length > 0 && <DecisionsBlock decisions={state.decisions} />}

      {state.goalText && (
        <div style={{ marginBottom: 6, overflowWrap: "anywhere" }}>
          <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("smartTodo.goal")}: </span>
          {state.goalText}
        </div>
      )}
      {state.requestExcerpt && <div style={dimLine}>{t("smartTodo.requestExcerpt")}: {state.requestExcerpt}</div>}
      {state.lastProgress && <div style={dimLine}>{t("smartTodo.lastProgress")}: {t(`smartTodo.progress.${state.lastProgress}`)}</div>}
      {state.flag && <div role="note" style={dimLine}>{t(`smartTodo.flag.${state.flag.kind}`)}: {state.flag.note}</div>}

      {state.totalRequirements > 0 && (
        <div data-smart-todo-requirements={state.totalRequirements} style={{ marginBottom: 8 }}>
          <div style={sectionTitle}>{t("smartTodo.requirements", { met: state.metRequirements, total: state.totalRequirements })}</div>
          {state.requirements.map((requirement, index) => <RequirementRow key={`${requirement.id}-${index}`} requirement={requirement} />)}
          {hiddenRequirements > 0 && <div style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("smartTodo.moreRequirements", { count: hiddenRequirements })}</div>}
        </div>
      )}

      <div role="tree" aria-label={t("smartTodo.title")}>
        {state.roots.map((node) => (
          <SmartTodoNodeRow key={node.id} node={node} depth={0} focusId={state.focus} expanded={pathIds.has(node.id)} pathIds={pathIds} />
        ))}
      </div>

      {state.truncatedNodes > 0 && <div style={{ marginTop: 6, color: "var(--text-dim)", fontSize: 12 }}>{t("smartTodo.moreNodes", { count: state.truncatedNodes })}</div>}
      {state.verdict && <VerdictBlock verdict={state.verdict} />}
      {state.proposals.length > 0 && (
        <div style={sectionStyle}>
          <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 3 }}>{t("smartTodo.proposals", { count: state.proposals.length })}</div>
          {state.proposals.map((proposal, index) => (
            <div key={`${proposal.id}-${index}`} style={{ fontSize: 12, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
              {t("smartTodo.proposal", { op: t(`smartTodo.proposalOp.${proposal.op}`), id: proposal.nodeId, proposalId: proposal.id })}
              {proposal.evidence ? ` — ${proposal.evidence}` : ""}
            </div>
          ))}
        </div>
      )}
      {state.spend && (
        <div data-smart-todo-spend="true" style={{ ...monoDim, marginTop: 8 }}>
          {t("smartTodo.spend", { calls: state.spend.calls, input: compactCount(state.spend.inputTokens), output: compactCount(state.spend.outputTokens) })}
        </div>
      )}
    </div>
  );
}
