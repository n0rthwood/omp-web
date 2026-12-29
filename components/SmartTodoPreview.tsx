"use client";

import { useI18n } from "@/hooks/useI18n";

// #205 Phase 1: bounded, plain-text preview of the Smart TODO task map.
//
// Exact SmartTodoState in tool-result / custom-message `details` (not nested),
// validated structurally without importing the plugin. Untrusted strings render
// as React text nodes only (never markdown / dangerouslySetInnerHTML); every
// collection is capped before mapping.

export type SmartTodoPreviewStatus = "pending" | "in_progress" | "blocked" | "completed" | "dropped";
export type SmartTodoPreviewKind = "goal" | "subgoal" | "task";
export type SmartTodoPreviewPriority = "now" | "next" | "later";
export type SmartTodoPreviewOrigin = "user" | "agent" | "reviewer";
export type SmartTodoPreviewProgress = "on_track" | "stalled" | "off_track" | "done";
export type SmartTodoPreviewProposalOp = "done" | "drop" | "start" | "focus";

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
  children: SmartTodoPreviewNode[];
}

export interface SmartTodoPreviewProposal {
  id: string;
  op: SmartTodoPreviewProposalOp;
  nodeId: string;
  evidence?: string;
}

export interface SmartTodoPreview {
  goalText?: string;
  requestExcerpt?: string;
  focus: string | null;
  revision?: number;
  disabled?: boolean;
  lastProgress?: SmartTodoPreviewProgress;
  flag?: { kind: "drift" | "blocker"; note: string };
  proposals: SmartTodoPreviewProposal[];
  roots: SmartTodoPreviewNode[]; // capped at MAX_NODES / MAX_DEPTH
  totalNodes: number; // valid nodes seen, before caps
  renderedNodes: number;
  truncatedNodes: number; // valid nodes dropped by the caps
}

export const SMART_TODO_MAX_NODES = 64; // plugin maxNodes default
export const SMART_TODO_MAX_DEPTH = 8; // plugin maxDepth default + 1

const MAX_TITLE_CHARS = 200;
const MAX_DETAIL_CHARS = 200;
const MAX_GOAL_CHARS = 300;
const MAX_EXCERPT_CHARS = 1000;
const MAX_INPUT_NODES = 256;
const MAX_PROPOSALS = 8;

const STATUSES: readonly string[] = ["pending", "in_progress", "blocked", "completed", "dropped"];
const KINDS: readonly string[] = ["goal", "subgoal", "task"];
const PRIORITIES: readonly string[] = ["now", "next", "later"];
const ORIGINS: readonly string[] = ["user", "agent", "reviewer"];
const PROPOSAL_OPS: readonly string[] = ["done", "drop", "start", "focus"];
const PROGRESS: readonly string[] = ["on_track", "stalled", "off_track", "done"];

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

interface RawNode {
  id: string;
  parentId: string | null;
  title: string;
  kind: SmartTodoPreviewKind;
  status: SmartTodoPreviewStatus;
  priority?: SmartTodoPreviewPriority;
  origin: SmartTodoPreviewOrigin;
  rationale?: string;
  evidence?: string;
}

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
  for (const field of ["rationale", "evidence"] as const) {
    if (typeof value[field] === "string" && value[field].trim()) {
      node[field] = truncateText(value[field], MAX_DETAIL_CHARS);
    }
  }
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

/**
 * Validate an untrusted `details` value as a SmartTodoState snapshot.
 * Returns null when the shape is not recognisably a smart-todo state so the
 * caller falls back to generic rendering. Individual malformed nodes are
 * dropped; a snapshot with no valid nodes is rejected.
 */
export function parseSmartTodoState(details: unknown): SmartTodoPreview | null {
  if (!isRecord(details) || details.version !== 1 || !Array.isArray(details.nodes)) return null;
  // Cap the untrusted input before any mapping work.
  const nodes = details.nodes.slice(0, MAX_INPUT_NODES).flatMap((value) => {
    const parsed = parseNode(value);
    return parsed ? [parsed] : [];
  });
  if (nodes.length === 0) return null;

  const preview: SmartTodoPreview = {
    focus: typeof details.focus === "string" && details.focus ? details.focus : null,
    proposals: [],
    ...buildTree(nodes),
    totalNodes: nodes.length,
  };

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
};
const dimLine: React.CSSProperties = { marginBottom: 6, color: "var(--text-dim)", fontSize: 12, overflowWrap: "anywhere" };
const monoDim: React.CSSProperties = { fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)" };

function flattenNodes(nodes: SmartTodoPreviewNode[]): SmartTodoPreviewNode[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children)]);
}

/** Focus node + ancestors + descendants: only these render expanded. */
function focusPathIds(roots: SmartTodoPreviewNode[], focusId: string | null): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!focusId) return new Set(flattenNodes(roots).map(node => node.id));
  const walk = (nodes: SmartTodoPreviewNode[], ancestors: string[]): boolean => {
    for (const node of nodes) {
      if (node.id === focusId) {
        for (const ancestor of ancestors) ids.add(ancestor);
        ids.add(node.id);
        for (const descendant of flattenNodes(node.children)) ids.add(descendant.id);
        return true;
      }
      if (walk(node.children, [...ancestors, node.id])) return true;
    }
    return false;
  };
  walk(roots, []);
  return ids;
}

function SmartTodoNodeRow({ node, depth, focusId, expanded, pathIds }: { node: SmartTodoPreviewNode; depth: number; focusId: string | null; expanded: boolean; pathIds: ReadonlySet<string> }) {
  const { t } = useI18n();
  const isFocus = focusId === node.id;
  const subtree = expanded ? [] : flattenNodes(node.children);
  const collapsed = !expanded && subtree.length > 0;
  return (
    <div>
      <div
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={node.children.length > 0 ? expanded : undefined}
        data-smart-todo-node-id={node.id}
        data-smart-todo-collapsed={collapsed ? "true" : undefined}
        style={{
          display: "flex",
          alignItems: "baseline",
          gap: 7,
          paddingLeft: depth * 18,
          paddingTop: 2,
          paddingBottom: 2,
          color: node.status === "completed" || node.status === "dropped" ? "var(--text-dim)" : "var(--text-muted)",
          fontSize: 13,
          lineHeight: 1.45,
          fontWeight: isFocus ? 650 : undefined,
        }}
      >
        <span aria-hidden="true" style={{ flexShrink: 0, width: 14, textAlign: "center", color: "var(--text-dim)" }}>
          {STATUS_MARKERS[node.status]}
        </span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)", flexShrink: 0 }}>{node.id}</span>
        <span style={{
          textDecoration: node.status === "completed" || node.status === "dropped" ? "line-through" : undefined,
          overflowWrap: "anywhere",
          minWidth: 0,
        }}>
          {node.title}
        </span>
        <span style={{ fontSize: 11, color: "var(--text-dim)", flexShrink: 0 }}>
          {t(`smartTodo.kind.${node.kind}`)}
          {node.priority ? ` · ${t(`smartTodo.priority.${node.priority}`)}` : ""}
          {` · ${t(`smartTodo.origin.${node.origin}`)}`}
          {isFocus ? ` · ${t("smartTodo.focusLabel")}` : ""}
          {collapsed && ` · ${t("smartTodo.subtreeSummary", {
            done: subtree.filter((child) => child.status === "completed" || child.status === "dropped").length,
            total: subtree.length,
            open: subtree.filter((child) => child.status !== "completed" && child.status !== "dropped").length,
          })}`}
        </span>
      </div>
      {expanded && (node.rationale || node.evidence) && (
        <div style={{ ...dimLine, marginBottom: 0, paddingLeft: depth * 18 + 22, paddingTop: 1 }}>
          {[node.rationale && `${t("smartTodo.rationale")}: ${node.rationale}`, node.evidence && `${t("smartTodo.evidence")}: ${node.evidence}`].filter(Boolean).join(" · ")}
        </div>
      )}
      {expanded && node.children.map((child) => (
        <SmartTodoNodeRow key={child.id} node={child} depth={depth + 1} focusId={focusId} expanded={pathIds.has(child.id)} pathIds={pathIds} />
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
  const done = nonRoots.filter((node) => node.status === "completed" || node.status === "dropped").length;
  const pathIds = focusPathIds(state.roots, state.focus);
  return (
    <div
      className="smart-todo-preview"
      role="tree"
      aria-label={t("smartTodo.title")}
      style={{
        border: "1px solid var(--border)",
        borderRadius: 8,
        padding: "9px 11px",
        background: "var(--bg)",
        color: "var(--text-muted)",
        fontSize: 13,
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

      {state.goalText && (
        <div style={{ marginBottom: 6, overflowWrap: "anywhere" }}>
          <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("smartTodo.goal")}: </span>
          {state.goalText}
        </div>
      )}
      {state.requestExcerpt && <div style={dimLine}>{t("smartTodo.requestExcerpt")}: {state.requestExcerpt}</div>}
      {state.lastProgress && <div style={dimLine}>{t("smartTodo.lastProgress")}: {t(`smartTodo.progress.${state.lastProgress}`)}</div>}
      {state.flag && <div role="note" style={dimLine}>{t(`smartTodo.flag.${state.flag.kind}`)}: {state.flag.note}</div>}

      {state.roots.map((node) => (
        <SmartTodoNodeRow key={node.id} node={node} depth={0} focusId={state.focus} expanded={pathIds.has(node.id)} pathIds={pathIds} />
      ))}

      {state.truncatedNodes > 0 && <div style={{ marginTop: 6, color: "var(--text-dim)", fontSize: 12 }}>{t("smartTodo.moreNodes", { count: state.truncatedNodes })}</div>}
      {state.proposals.length > 0 && (
        <div style={{ marginTop: 8, borderTop: "1px solid var(--border)", paddingTop: 6 }}>
          <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 3 }}>{t("smartTodo.proposals", { count: state.proposals.length })}</div>
          {state.proposals.map((proposal, index) => (
            <div key={`${proposal.id}-${index}`} style={{ fontSize: 12, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
              {t("smartTodo.proposal", { op: t(`smartTodo.proposalOp.${proposal.op}`), id: proposal.nodeId, proposalId: proposal.id })}
              {proposal.evidence ? ` — ${proposal.evidence}` : ""}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
