// #209: the browser's view model of a Smart TODO state.
//
// One structural parser for every shape the UI can meet: the full
// `smart-todo-state` journal entry (served by GET /api/sessions/[id]/smart-todo),
// the plugin's compact `uiProjection` attached to tool results / cards, and
// version 1 snapshots in older journals. The plugin is never imported: the
// state is untrusted journal data, so every string is length-capped, every
// collection is count-capped and unknown or malformed fields are dropped
// instead of failing the whole view. Strings are only ever rendered as React
// text nodes.

export type SmartTodoStatus = "candidate" | "proposed" | "pending" | "in_progress" | "blocked" | "completed" | "dropped";
export type SmartTodoKind = "goal" | "subgoal" | "task" | "verify" | "question";
export type SmartTodoRequirementStatus = "open" | "met" | "waived";
/** The plugin's judge kinds; a kind this build does not know is kept and shown verbatim. */
export type SmartTodoVerdictKind = string;
export const SMART_TODO_VERDICT_KINDS: readonly string[] = ["ledger", "triage", "acceptance", "stop", "requirement", "audit", "owner_need"];
/** What is known about a node's subagent report. */
export type SmartTodoReportState = "running" | "stored" | "incomplete" | "failed";

export interface SmartTodoReport {
  result?: string;
  evidence?: string;
  method?: string;
  caveats: string[];
  discoveries: string[];
  incomplete: boolean;
  failed: boolean;
}

export interface SmartTodoNode {
  id: string;
  parentId: string | null;
  title: string;
  kind: SmartTodoKind;
  status: SmartTodoStatus;
  origin?: string;
  priority?: string;
  purpose?: string;
  acceptance?: string;
  serves: string[];
  evidence?: string;
  rationale?: string;
  ownerCheck: boolean;
  report?: SmartTodoReport;
  reportState?: SmartTodoReportState;
  verdictId?: string;
  /** Closed children compacted away by the plugin under size pressure. */
  archived: number;
  children: SmartTodoNode[];
  /** Descendant counts (the node itself excluded). */
  descendants: number;
  closedDescendants: number;
}

export interface SmartTodoRequirement {
  id: string;
  text: string;
  status: SmartTodoRequirementStatus;
  quote?: string;
  evidence?: string;
  ownerCheck: boolean;
  /** Node ids linked to it: its own `nodes` plus every node that `serves` it. */
  nodes: string[];
}

export interface SmartTodoFinding {
  question?: string;
  subject?: string;
  finding?: string;
  reasoning?: string;
}

export interface SmartTodoVerdict {
  id?: string;
  kind: SmartTodoVerdictKind;
  subject?: string;
  conclusion: string;
  reasoning?: string;
  model?: string;
  quotes: string[];
  findings: SmartTodoFinding[];
  seq: number;
  /** ISO time the verdict first appeared in the journal, when the server knows it. */
  time?: string;
}

export interface SmartTodoDecision {
  id: string;
  question: string;
  why?: string;
  options: string[];
  recommendation?: string;
  nodeId?: string;
  open: boolean;
  answer?: string;
}

export interface SmartTodoSpend {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface SmartTodoModel {
  version: 1 | 2;
  goalText?: string;
  requestExcerpt?: string;
  focus: string | null;
  revision?: number;
  disabled: boolean;
  /** v1 only: the reviewer's drift / blocker note. */
  flag?: { kind: "drift" | "blocker"; note: string };
  roots: SmartTodoNode[];
  /** Every rendered node by id. */
  nodes: Map<string, SmartTodoNode>;
  /** Non-root nodes: the root is the goal itself, never part of the progress. */
  totalNodes: number;
  closedNodes: number;
  undecidedNodes: number;
  blockedNodes: number;
  archivedNodes: number;
  /** Valid nodes dropped by the render caps. */
  truncatedNodes: number;
  /** Unmet first, in ledger order. */
  requirements: SmartTodoRequirement[];
  metRequirements: number;
  /** Newest first. */
  verdicts: SmartTodoVerdict[];
  /** Open first. */
  decisions: SmartTodoDecision[];
  openDecisions: number;
  spend?: SmartTodoSpend;
}

/** Extra facts the session route knows and the state does not carry. */
export interface SmartTodoExtras {
  /** Node ids with a subagent still running. */
  running?: readonly string[];
  /** verdict id → ISO timestamp of the journal entry it first appeared in. */
  verdictTimes?: Readonly<Record<string, string>>;
  /** Verdicts the newest state has already trimmed, recovered from older journal entries. */
  earlierVerdicts?: readonly unknown[];
}

export const SMART_TODO_MAX_NODES = 160;
export const SMART_TODO_MAX_DEPTH = 8;
export const SMART_TODO_MAX_REQUIREMENTS = 48;
export const SMART_TODO_MAX_VERDICTS = 12;
export const SMART_TODO_MAX_DECISIONS = 32;
export const SMART_TODO_MAX_FINDINGS = 12;

const MAX_INPUT_NODES = 512;
const MAX_INPUT_ITEMS = 128;
const MAX_ID_CHARS = 64;
const MAX_TITLE_CHARS = 240;
const MAX_DETAIL_CHARS = 700;
const MAX_GOAL_CHARS = 400;
const MAX_EXCERPT_CHARS = 1000;
const MAX_REASONING_CHARS = 1800;
const MAX_OPTION_CHARS = 200;
const MAX_OPTIONS = 6;
const MAX_SERVES = 12;
const MAX_LIST_ITEMS = 8;

const STATUSES: readonly string[] = ["candidate", "proposed", "pending", "in_progress", "blocked", "completed", "dropped"];
const KINDS: readonly string[] = ["goal", "subgoal", "task", "verify", "question"];
const REQUIREMENT_STATUSES: readonly string[] = ["open", "met", "waived"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max).join("")}…`;
}

/** A non-blank string field, truncated; undefined for anything else. */
function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? clip(value.trim(), max) : undefined;
}

function id(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= MAX_ID_CHARS ? value : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function strings(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).flatMap((item) => {
    const parsed = text(item, maxChars);
    return parsed ? [parsed] : [];
  });
}

function ids(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).flatMap((item) => {
    const parsed = id(item);
    return parsed ? [parsed] : [];
  });
}

export function isSmartTodoClosed(status: SmartTodoStatus): boolean {
  return status === "completed" || status === "dropped";
}

/** Candidate / proposed: discovered or suggested, not yet accepted into the plan. */
export function isSmartTodoUndecided(status: SmartTodoStatus): boolean {
  return status === "candidate" || status === "proposed";
}

type FlatNode = Omit<SmartTodoNode, "children" | "descendants" | "closedDescendants">;

function parseNode(value: unknown): FlatNode | null {
  if (!isRecord(value)) return null;
  const nodeId = id(value.id);
  if (!nodeId || typeof value.title !== "string") return null;
  if (typeof value.kind !== "string" || !KINDS.includes(value.kind)) return null;
  if (typeof value.status !== "string" || !STATUSES.includes(value.status)) return null;
  if (value.parentId !== null && value.parentId !== undefined && typeof value.parentId !== "string") return null;
  const node: FlatNode = {
    id: nodeId,
    parentId: typeof value.parentId === "string" ? value.parentId : null,
    title: clip(value.title, MAX_TITLE_CHARS),
    kind: value.kind as SmartTodoKind,
    status: value.status as SmartTodoStatus,
    serves: ids(value.serves, MAX_SERVES),
    ownerCheck: value.ownerCheck === true,
    archived: isRecord(value.archived) ? count(value.archived.completed) + count(value.archived.dropped) : 0,
  };
  const origin = text(value.origin, 16);
  if (origin) node.origin = origin;
  const priority = text(value.priority, 16);
  if (priority) node.priority = priority;
  for (const field of ["purpose", "acceptance", "evidence", "rationale"] as const) {
    const parsed = text(value[field], MAX_DETAIL_CHARS);
    if (parsed) node[field] = parsed;
  }
  if (isRecord(value.report)) {
    const report: SmartTodoReport = {
      caveats: strings(value.report.caveats, MAX_LIST_ITEMS, 300),
      discoveries: strings(value.report.discoveries, MAX_LIST_ITEMS, 300),
      incomplete: value.report.incomplete === true,
      failed: value.report.failed === true,
    };
    for (const field of ["result", "evidence", "method"] as const) {
      const parsed = text(value.report[field], MAX_DETAIL_CHARS);
      if (parsed) report[field] = parsed;
    }
    node.report = report;
    node.reportState = report.failed ? "failed" : report.incomplete ? "incomplete" : "stored";
  }
  const verdictId = id(value.verdictId);
  if (verdictId) node.verdictId = verdictId;
  return node;
}

function parseVerdict(value: unknown): SmartTodoVerdict | null {
  if (!isRecord(value) || typeof value.kind !== "string" || !/^[a-z_]{1,24}$/.test(value.kind)) return null;
  const conclusion = text(value.conclusion, MAX_DETAIL_CHARS);
  const reasoning = text(value.reasoning, MAX_REASONING_CHARS);
  if (!conclusion && !reasoning) return null;
  const verdict: SmartTodoVerdict = {
    kind: value.kind as SmartTodoVerdictKind,
    conclusion: conclusion ?? "",
    quotes: strings(value.quotes, 6, 300),
    findings: [],
    seq: typeof value.seq === "number" && Number.isFinite(value.seq) ? value.seq : -1,
  };
  const verdictId = id(value.id);
  if (verdictId) verdict.id = verdictId;
  const subject = text(value.subject, MAX_ID_CHARS);
  if (subject) verdict.subject = subject;
  if (reasoning) verdict.reasoning = reasoning;
  const model = text(value.model, 120);
  if (model) verdict.model = model;
  if (Array.isArray(value.findings)) {
    for (const raw of value.findings.slice(0, SMART_TODO_MAX_FINDINGS)) {
      if (!isRecord(raw)) continue;
      const finding: SmartTodoFinding = {};
      for (const field of ["question", "subject", "finding", "reasoning"] as const) {
        const parsed = text(raw[field], field === "subject" ? MAX_ID_CHARS : MAX_DETAIL_CHARS);
        if (parsed) finding[field] = parsed;
      }
      if (finding.question || finding.finding || finding.reasoning) verdict.findings.push(finding);
    }
  }
  return verdict;
}

function parseDecision(value: unknown): SmartTodoDecision | null {
  if (!isRecord(value)) return null;
  const decisionId = id(value.id);
  const question = text(value.question, MAX_DETAIL_CHARS);
  if (!decisionId || !question) return null;
  const decision: SmartTodoDecision = {
    id: decisionId,
    question,
    options: strings(value.options, MAX_OPTIONS, MAX_OPTION_CHARS),
    open: value.status !== "answered",
  };
  const why = text(value.why, MAX_DETAIL_CHARS);
  if (why) decision.why = why;
  const recommendation = text(value.recommendation, MAX_DETAIL_CHARS);
  if (recommendation) decision.recommendation = recommendation;
  const nodeId = id(value.nodeId);
  if (nodeId) decision.nodeId = nodeId;
  const answer = text(value.answer, MAX_DETAIL_CHARS);
  if (answer) decision.answer = answer;
  return decision;
}

function items<T>(value: unknown, parse: (item: unknown) => T | null, max = MAX_INPUT_ITEMS): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, max).flatMap((item) => {
    const parsed = parse(item);
    return parsed ? [parsed] : [];
  });
}

/**
 * Parse a Smart TODO state (full journal state, compact projection or a v1
 * snapshot) into the view model. Returns null for anything that is not a
 * state with a renderable task tree.
 */
export function parseSmartTodoModel(details: unknown, extras: SmartTodoExtras = {}): SmartTodoModel | null {
  if (!isRecord(details) || !Array.isArray(details.nodes)) return null;
  if (details.focus !== null && details.focus !== undefined && typeof details.focus !== "string") return null;
  const flat: FlatNode[] = [];
  const seen = new Set<string>();
  for (const raw of details.nodes.slice(0, MAX_INPUT_NODES)) {
    const node = parseNode(raw);
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);
    flat.push(node);
  }
  if (flat.length === 0) return null;

  const running = new Set(extras.running ?? []);
  const childrenOf = new Map<string | null, FlatNode[]>();
  for (const node of flat) {
    if (running.has(node.id) && !isSmartTodoClosed(node.status) && node.reportState !== "stored") node.reportState = "running";
    const parentKey = node.parentId !== null && seen.has(node.parentId) && node.parentId !== node.id ? node.parentId : null;
    const siblings = childrenOf.get(parentKey);
    if (siblings) siblings.push(node);
    else childrenOf.set(parentKey, [node]);
  }
  const nodes = new Map<string, SmartTodoNode>();
  const build = (raw: FlatNode, depth: number): SmartTodoNode | null => {
    if (depth > SMART_TODO_MAX_DEPTH || nodes.has(raw.id) || nodes.size >= SMART_TODO_MAX_NODES) return null;
    const node: SmartTodoNode = { ...raw, children: [], descendants: 0, closedDescendants: 0 };
    nodes.set(node.id, node);
    for (const child of childrenOf.get(raw.id) ?? []) {
      const built = build(child, depth + 1);
      if (!built) continue;
      node.children.push(built);
      node.descendants += 1 + built.descendants;
      node.closedDescendants += (isSmartTodoClosed(built.status) ? 1 : 0) + built.closedDescendants;
    }
    return node;
  };
  const roots = (childrenOf.get(null) ?? []).flatMap((raw) => {
    const built = build(raw, 0);
    return built ? [built] : [];
  });
  if (roots.length === 0) return null;

  const rendered = [...nodes.values()];
  const nonRoots = rendered.filter((node) => node.parentId !== null);

  const linked = new Map<string, string[]>();
  for (const node of rendered) {
    for (const requirementId of node.serves) linked.set(requirementId, [...(linked.get(requirementId) ?? []), node.id]);
  }
  const requirements = items(details.requirements, (value): SmartTodoRequirement | null => {
    if (!isRecord(value)) return null;
    const requirementId = id(value.id);
    const body = text(value.text, MAX_DETAIL_CHARS);
    if (!requirementId || !body) return null;
    const own = ids(value.nodes, MAX_SERVES).filter((nodeId) => nodes.has(nodeId));
    const requirement: SmartTodoRequirement = {
      id: requirementId,
      text: body,
      // An unknown status is still an unmet requirement, never a met one.
      status: typeof value.status === "string" && REQUIREMENT_STATUSES.includes(value.status) ? value.status as SmartTodoRequirementStatus : "open",
      ownerCheck: value.ownerCheck === true,
      nodes: [...new Set([...own, ...(linked.get(requirementId) ?? [])])].slice(0, 24),
    };
    const quote = text(value.quote, MAX_DETAIL_CHARS);
    if (quote) requirement.quote = quote;
    const evidence = text(value.evidence, MAX_DETAIL_CHARS);
    if (evidence) requirement.evidence = evidence;
    return requirement;
  }, SMART_TODO_MAX_REQUIREMENTS);
  const metRequirements = requirements.filter((requirement) => requirement.status !== "open").length;

  const verdictIdsSeen = new Set<string>();
  const verdicts = [...items(details.verdicts, parseVerdict), ...items(extras.earlierVerdicts ?? [], parseVerdict)]
    .filter((verdict) => {
      if (!verdict.id) return true;
      if (verdictIdsSeen.has(verdict.id)) return false;
      verdictIdsSeen.add(verdict.id);
      return true;
    })
    .map((verdict, index) => ({ verdict, index }))
    .sort((a, b) => b.verdict.seq - a.verdict.seq || b.index - a.index)
    .slice(0, SMART_TODO_MAX_VERDICTS)
    .map(({ verdict }) => {
      const time = verdict.id ? extras.verdictTimes?.[verdict.id] : undefined;
      return typeof time === "string" && time.length <= 40 ? { ...verdict, time } : verdict;
    });

  const decisions = items(details.decisions, parseDecision).slice(-SMART_TODO_MAX_DECISIONS);
  const openDecisions = decisions.filter((decision) => decision.open);

  const model: SmartTodoModel = {
    version: details.version === 1 ? 1 : 2,
    focus: typeof details.focus === "string" && nodes.has(details.focus) ? details.focus : null,
    disabled: details.disabled === true,
    roots,
    nodes,
    totalNodes: nonRoots.length,
    closedNodes: nonRoots.filter((node) => isSmartTodoClosed(node.status)).length,
    undecidedNodes: nonRoots.filter((node) => isSmartTodoUndecided(node.status)).length,
    blockedNodes: nonRoots.filter((node) => node.status === "blocked").length,
    archivedNodes: rendered.reduce((sum, node) => sum + node.archived, 0),
    truncatedNodes: seen.size - nodes.size,
    requirements: [...requirements.filter((r) => r.status === "open"), ...requirements.filter((r) => r.status !== "open")],
    metRequirements,
    verdicts,
    decisions: [...openDecisions, ...decisions.filter((decision) => !decision.open).reverse()],
    openDecisions: openDecisions.length,
  };
  if (isRecord(details.goal)) {
    const goalText = text(details.goal.text, MAX_GOAL_CHARS);
    if (goalText) model.goalText = goalText;
    const excerpt = text(details.goal.requestExcerpt, MAX_EXCERPT_CHARS);
    if (excerpt) model.requestExcerpt = excerpt;
  }
  if (typeof details.revision === "number" && Number.isFinite(details.revision)) model.revision = details.revision;
  if (isRecord(details.spend)) {
    // v1 counted `reviews`; v2 counts judge `calls`.
    const spend = { calls: count(details.spend.calls ?? details.spend.reviews), inputTokens: count(details.spend.inputTokens), outputTokens: count(details.spend.outputTokens) };
    if (spend.calls > 0 || spend.inputTokens > 0 || spend.outputTokens > 0) model.spend = spend;
  }
  if (isRecord(details.flag) && (details.flag.kind === "drift" || details.flag.kind === "blocker")) {
    const note = text(details.flag.note, MAX_DETAIL_CHARS);
    if (note) model.flag = { kind: details.flag.kind, note };
  }
  return model;
}

/** Ancestors of a node, root first (the node itself excluded). */
export function smartTodoAncestors(model: SmartTodoModel, nodeId: string): string[] {
  const path: string[] = [];
  let current = model.nodes.get(nodeId);
  for (let guard = 0; current && current.parentId !== null && guard <= SMART_TODO_MAX_DEPTH + 1; guard++) {
    path.unshift(current.parentId);
    current = model.nodes.get(current.parentId);
  }
  return path;
}

/** Whether a node itself asks for a human's or the agent's attention. */
export function smartTodoNeedsAttention(node: SmartTodoNode): boolean {
  return isSmartTodoUndecided(node.status) || node.status === "blocked" || node.status === "in_progress"
    || node.reportState === "failed" || node.reportState === "incomplete" || node.reportState === "running";
}

/**
 * Nodes whose children show by default: every node that still has open work
 * below it, plus the focus path and the path to anything needing attention.
 * A subtree that is entirely closed stays collapsed behind its `n/n` count.
 */
export function smartTodoDefaultExpanded(model: SmartTodoModel): Set<string> {
  const expanded = new Set<string>();
  for (const node of model.nodes.values()) {
    if (node.children.length > 0 && node.closedDescendants < node.descendants) expanded.add(node.id);
    if (smartTodoNeedsAttention(node)) for (const ancestor of smartTodoAncestors(model, node.id)) expanded.add(ancestor);
  }
  for (const decision of model.decisions) {
    if (decision.open && decision.nodeId) for (const ancestor of smartTodoAncestors(model, decision.nodeId)) expanded.add(ancestor);
  }
  if (model.focus) {
    for (const ancestor of smartTodoAncestors(model, model.focus)) expanded.add(ancestor);
    if (model.nodes.get(model.focus)?.children.length) expanded.add(model.focus);
  }
  for (const root of model.roots) if (root.children.length > 0) expanded.add(root.id);
  return expanded;
}

/** The newest verdict whose subject is this node (or that the node points at). */
export function smartTodoVerdictFor(model: SmartTodoModel, node: SmartTodoNode): SmartTodoVerdict | undefined {
  return model.verdicts.find((verdict) => verdict.subject === node.id)
    ?? (node.verdictId ? model.verdicts.find((verdict) => verdict.id === node.verdictId) : undefined);
}

export function compactCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

/** Whether a tool id is the Smart TODO plugin tool (top-level or namespaced). */
export function isSmartTodoToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return normalized === "smart_todo" || normalized.endsWith(".smart_todo");
}

export function isSmartTodoCustomType(customType: string | undefined): boolean {
  return typeof customType === "string" && customType.startsWith("smart-todo:");
}

/**
 * The newest transcript message that carries Smart TODO output (a card or a
 * `smart_todo` tool result): its position tells the panel when to refetch, its
 * `details` are the fallback state.
 */
export function newestSmartTodoMessage(messages: readonly { role: string; customType?: string; toolName?: string; details?: unknown }[]): { index: number; details: unknown } | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if ((message.role === "custom" && isSmartTodoCustomType(message.customType))
      || (message.role === "toolResult" && isSmartTodoToolName(message.toolName ?? ""))) {
      return { index, details: message.details };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Plugin-rendered text (card bodies, tool results) → labelled blocks
// ---------------------------------------------------------------------------

export interface SmartTodoTextBlock {
  /** The line after `[Smart TODO]`, or `rev N` for a recap block; empty for a preamble. */
  headline: string;
  /** Revision of a `[Smart TODO rev N]` recap block. */
  revision?: number;
  /** `Label: value` lines, in order. */
  fields: { label: string; value: string }[];
  /** Lines that are not `Label: value` (tree rows, ledger rows, free text). */
  lines: string[];
}

const MAX_TEXT_CHARS = 24_000;
const MAX_TEXT_BLOCKS = 12;
const MAX_BLOCK_LINES = 80;
const FIELD_LINE = /^([A-Z][A-Za-z ]{1,24}?)(?: \([^)]{0,60}\))?:\s+(.+)$/;
const BLOCK_HEAD = /^(?:rev \d+ · )?\[Smart TODO(?: rev (\d+))?\]\s*(.*)$/;

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

/**
 * Split a plugin-rendered body into its `[Smart TODO] …` blocks with their
 * `Label: value` lines, so a card can show a one-line summary and a labelled
 * breakdown instead of the raw text. Text before the first marker becomes a
 * headline-less preamble block.
 */
export function parseSmartTodoText(body: string): SmartTodoTextBlock[] {
  const blocks: SmartTodoTextBlock[] = [];
  let current: SmartTodoTextBlock | null = null;
  for (const rawLine of body.slice(0, MAX_TEXT_CHARS).split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const head = BLOCK_HEAD.exec(line.trim());
    if (head) {
      if (blocks.length >= MAX_TEXT_BLOCKS) break;
      current = { headline: head[1] ? `rev ${head[1]}` : clip(head[2], 300), fields: [], lines: [] };
      if (head[1]) current.revision = Number(head[1]);
      blocks.push(current);
      continue;
    }
    if (!line.trim()) continue;
    if (!current) {
      current = { headline: "", fields: [], lines: [] };
      blocks.push(current);
    }
    if (current.fields.length + current.lines.length >= MAX_BLOCK_LINES) continue;
    const field = /^\s/.test(line) ? null : FIELD_LINE.exec(line);
    if (field) current.fields.push({ label: field[1], value: clip(unquote(field[2]), 2000) });
    else current.lines.push(clip(line, 400));
  }
  return blocks;
}

function field(block: SmartTodoTextBlock, label: string): string | undefined {
  return block.fields.find((entry) => entry.label === label)?.value;
}

/** One line describing a plugin-rendered body: the headline and its conclusion or change. */
export function summarizeSmartTodoText(blocks: SmartTodoTextBlock[]): { revision?: number; summary: string; more: number } {
  const titled = blocks.filter((block) => block.headline);
  const first = titled[0] ?? blocks[0];
  if (!first) return { summary: "", more: 0 };
  const detail = field(first, "Conclusion") ?? field(first, "Changes") ?? field(first, "Changed") ?? field(first, "Next");
  const head = first.revision !== undefined ? "" : first.headline;
  const summary = [head, detail].filter(Boolean).join(" — ") || first.lines[0] || "";
  return {
    ...(blocks.find((block) => block.revision !== undefined)?.revision !== undefined && { revision: blocks.find((block) => block.revision !== undefined)!.revision }),
    summary: clip(summary, 220),
    more: Math.max(0, titled.length - 1),
  };
}

/** The `op` and target of a `smart_todo` tool call, from its (untrusted) arguments. */
export function describeSmartTodoCall(input: unknown): { op?: string; target?: string; items: number } {
  if (!isRecord(input)) return { items: 0 };
  const op = typeof input.op === "string" && /^[a-z_]{1,16}$/.test(input.op) ? input.op : undefined;
  const target = id(input.id) ?? id(input.decisionId) ?? id(input.nodeId) ?? id(input.parentId);
  const list = Array.isArray(input.items) ? input.items : Array.isArray(input.decisions) ? input.decisions : [];
  return { ...(op && { op }), ...(target && { target }), items: list.length };
}
