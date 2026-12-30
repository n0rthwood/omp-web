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
/** Dispatch lifecycle, distinct from a node's plan status: only `running`
 *  means a subagent is actually in flight. `awaiting_report` means the
 *  dispatch finished but no report is stored yet. */
export type SmartTodoDispatchState = "running" | "awaiting_report" | "done" | "lost";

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
  /** Breakdown of `archived` when the payload carries completed/dropped counts. */
  archivedCompleted?: number;
  archivedDropped?: number;
  /** Planning rationale for why this node sits at its level (whyHere / planRationale). */
  whyHere?: string;
  /** Node ids this node depends on, when the payload carries them. */
  dependsOn: string[];
  /** Subagent dispatch state, when the payload carries one. */
  dispatchState?: SmartTodoDispatchState;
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
  /** Structured kind when present: requirement | audit | owner_need | scope | triage. */
  type?: string;
  /** Normalised status when present (satisfied, not_satisfied, required, …). */
  status?: string;
  /** Audit applicability: applies | not_applicable. */
  applicability?: "applies" | "not_applicable";
  /** M1–M7 audit id, extracted from question/subject when present. */
  auditId?: "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M7";
  /** Per-question wall time in ms, when present. */
  ms?: number;
  /** What evidence/work is missing (requirement checks). */
  missing?: string;
  /** Who has to act (agent | owner) for owner-need findings. */
  who?: string;
}

export interface SmartTodoOwnerQuestion {
  question: string;
  why?: string;
  options: string[];
  from?: string;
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
  /** Judge wall time in ms — distinct from `time` (journal appearance). */
  wallMs?: number;
  /** Number of judge calls behind this verdict. */
  calls?: number;
  /** Peak calls in flight inside one judgement. */
  parallel?: number;
  /** Async lag in ms (report captured → verdict applied). */
  lagMs?: number;
  /** A partial judgement: some questions got no answer. */
  partial?: boolean;
  /** Stored language of this verdict's free text, when present. */
  language?: string;
  /** Owner questions raised by this verdict, when structured. */
  ownerQuestions: SmartTodoOwnerQuestion[];
  /** Why a verdict checked zero requirements (design §11): never read as “all OK”. */
  coverageReason?: "no_open_items" | "scope_not_selected" | "decomposition_pending" | "cap_truncated" | "unknown";
  /** Triage tallies when structured (required / not required / for the owner). */
  triageCounts?: { required: number; notRequired: number; forOwner: number };
}

/** Owner-thread decision statuses (design §6.1). Legacy v1/v2 snapshots
 *  spell the same two answerable/closed states `open` / `answered`. */
export type SmartTodoDecisionStatus = "waiting_owner" | "waiting_agent" | "resolved" | "open" | "answered";

export interface SmartTodoThreadMessage {
  seq: number;
  role: "judge" | "owner" | "agent";
  text: string;
  evidence?: string;
  createdAt?: string;
}

export interface SmartTodoDecision {
  id: string;
  question: string;
  why?: string;
  options: string[];
  recommendation?: string;
  nodeId?: string;
  /** Normalized thread status; `open`/`answered` only from legacy snapshots. */
  status: SmartTodoDecisionStatus;
  /** Awaiting an owner answer (waiting_owner / legacy open). This is the
   *  only state a panel may offer an answer for. */
  awaitingAnswer: boolean;
  /** Back-compat alias of `awaitingAnswer`: false for waiting_agent and
   *  resolved decisions, which never await an answer. */
  open: boolean;
  answer?: string;
  intentKey?: string;
  requirementId?: string;
  sourceVerdictId?: string;
  whoMustAct?: "agent" | "owner";
  resolutionType?: "objective_evidence" | "explicit_authorization" | "owner_action" | "subjective_judgement";
  thread: SmartTodoThreadMessage[];
  resolution?: { by: "owner" | "judge"; text: string; reasoning: string; seq: number };
  seq?: number;
}

/** Only `waiting_owner` (legacy `open`) decisions await an answer. */
export function smartTodoAwaitingAnswer(decision: Pick<SmartTodoDecision, "status">): boolean {
  return decision.status === "waiting_owner" || decision.status === "open";
}

/** Inline-note control/owner props derived from the authoritative model. */
export function smartTodoInlineState(
  model: Pick<SmartTodoModel, "control" | "openDecisions"> | null | undefined,
): { controlMode?: SmartTodoControl["mode"]; pendingOwnerDecisions?: number } {
  if (!model) return {};
  return {
    ...(model.control ? { controlMode: model.control.mode } : {}),
    ...(model.openDecisions > 0 ? { pendingOwnerDecisions: model.openDecisions } : {}),
  };
}

export type SmartTodoVerificationStatus = "unverified" | "verified" | "failed" | "waived" | "inconclusive";
export type SmartTodoVerificationKind = "deliverable" | "test_conclusion" | "product_property" | "method_compliance" | "authorization" | "subjective";

export interface SmartTodoVerification {
  requirementId: string;
  requirementVersion: number;
  kind: SmartTodoVerificationKind;
  status: SmartTodoVerificationStatus;
  evidenceRefs: { id: string; kind: "report" | "verdict" | "owner_message" | "artifact"; locator: string }[];
  counterEvidenceRefs: string[];
  verifiedBy: "judge" | "owner" | "evidence";
  verifiedAt: string;
  validForGoalVersion: number;
  validForEvidenceVersion: number;
  note?: string;
}

export interface SmartTodoControl {
  mode: "active" | "paused_by_owner" | "scope_uncertain" | "completed";
  setBy: "owner" | "system";
  inputId: string;
  seq: number;
  reason: string;
  allowedActions: string[];
  forbiddenActions: string[];
}

export interface SmartTodoOnboardingDraft {
  draftId: string;
  draftVersion: number;
  goalText: string;
  status: string;
  grounding?: {
    facts: { claim: string; source: string; locator: string }[];
    assumptions: string[];
    unresolved: string[];
  };
  vision?: { original: string; successCriteria: string[]; constraints: string[]; nonGoals: string[] };
  plan?: {
    phases: { title: string; purpose: string; acceptance: string; tasks: string[] }[];
    requirements: { text: string; quote?: string; kind?: string }[];
    risks: string[];
  };
  proposal?: {
    proposalId: string;
    deliveryState: "pending" | "delivered" | "failed" | "indeterminate";
    deliveredSeq?: number;
    draftVersion?: number;
    text?: string;
    /** Branch the proposal was made on (from the journal draft). */
    branchId?: string;
    draftId?: string;
  };
  confirmation?: { proposalId: string; draftVersion: number; confirmedAt: string };
  ownerQuestions: { id: string; question: string; why: string; answer?: string }[];
}

export interface SmartTodoCompletion {
  summaryState: "none" | "requested" | "waiting_ack" | "acked" | "failed";
  completionVersion: number;
  attempts: number;
  acknowledged: boolean;
  summaryFailed: boolean;
  completionId?: string;
  summaryMessageId?: string;
}

export interface SmartTodoCycle {
  cycleId: string;
  startedBy: "owner_input" | "goal_change" | "reopen";
  maxAutoWakes: number;
  maxJudgeRetries: number;
  noProgressLimit: number;
  noProgress: number;
  wakesSent: number;
  judgeRetries: number;
  judgeCalls: number;
  rejudgeCalls: number;
  autoActions: number;
}

export interface SmartTodoObligation {
  id: string;
  kind: string;
  subjectId: string;
  status: "pending" | "running" | "done" | "stale" | "failed" | "timeout";
  attempts: number;
  reportId?: string;
  judgementId?: string;
}

export interface SmartTodoInput {
  eventId: string;
  seq: number;
  text: string;
  state: "queued" | "applied" | "withdrawn";
  messageId?: string;
}

export interface SmartTodoReportRecord {
  reportId: string;
  nodeId: string;
  version: number;
  fullAvailable: boolean;
  previewOnly: boolean;
  dispatchId?: string;
  attemptId?: string;
  sourceAgentId?: string;
}

export interface SmartTodoAuthorization {
  id: string;
  ownerMessageId: string;
  inputEventId: string;
  action: string;
  target: string;
  scope: string[];
  grantedAtSeq: number;
  version: number;
  status: "active" | "revoked" | "expired";
  revokedBy?: string;
}

export interface SmartTodoVision {
  original: string;
  successCriteria: string[];
  constraints: string[];
  updatedSeq?: number;
  ownerMessages: { seq: number; text: string; quote?: string }[];
}

export type SmartTodoVersionKey =
  | "inputSeq" | "inputWatermark" | "businessVersion" | "goalVersion" | "requirementVersion"
  | "evidenceVersion" | "threadVersion" | "controlVersion" | "completionVersion" | "projectionVersion" | "goalDraftVersion";
export type SmartTodoVersions = Partial<Record<SmartTodoVersionKey, number>>;

export interface SmartTodoSpend {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export type SmartTodoBtwStatus = "open" | "answered" | "promoted" | "superseded";

export interface SmartTodoBtw {
  id: string;
  question: string;
  answer?: string;
  status: SmartTodoBtwStatus;
  createdSeq?: number;
  updatedSeq?: number;
  promotedFrom?: string;
  model?: string;
}

export interface SmartTodoModel {
  version: 1 | 2 | 3;
  /** v3 only: version counters (thread/control/completion versions). */
  versions?: SmartTodoVersions;
  vision?: SmartTodoVision;
  verifications: SmartTodoVerification[];
  control?: SmartTodoControl;
  onboarding?: SmartTodoOnboardingDraft;
  completion?: SmartTodoCompletion;
  cycle?: SmartTodoCycle;
  obligations: SmartTodoObligation[];
  inputs: SmartTodoInput[];
  reports: SmartTodoReportRecord[];
  authorizations: SmartTodoAuthorization[];
  goalText?: string;
  /** Exactly one mainline (v2): the current direction of work. */
  mainline?: { text: string; seq?: number; btwId?: string };
  /** BTW side-track entries: off the task tree, never blocking. */
  btw: SmartTodoBtw[];
  requestExcerpt?: string;
  focus: string | null;
  revision?: number;
  disabled: boolean;
  /** Scope of the committed goal, when the state carries it. The panel
   *  echoes it on answers so a stale tab cannot answer on a replacement goal. */
  branchId?: string;
  goalId?: string;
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
  /** Total verdicts known (state + history), when the API exposes it; else `verdicts.length`. */
  totalVerdicts: number;
  /** Whether the API reports more verdict history than `verdicts` holds. */
  hasMoreVerdicts: boolean;
  /** Archived node payloads, when the API provides them (read-only history). */
  archivedNodeList: SmartTodoNode[];
  /** Non-root nodes with a subagent actually running. */
  runningNodeIds: string[];
  /** Non-root nodes whose dispatch finished without a stored report. */
  awaitingReportNodeIds: string[];
  /** Awaiting-answer first, then waiting_agent, then resolved (newest first). */
  decisions: SmartTodoDecision[];
  /** Decisions awaiting an owner answer only (waiting_owner / legacy open). */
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
  /** Archived (closed) node payloads, when the API provides them. */
  archivedNodes?: readonly unknown[];
  /** Node ids whose dispatch finished without a stored report. */
  awaitingReport?: readonly string[];
  /** Total verdict count known to the server, when exposed. */
  totalVerdicts?: number;
  verdictTotal?: number;
  /** Whether more verdict history exists beyond what was returned. */
  hasMoreVerdicts?: boolean;
}

export const SMART_TODO_MAX_NODES = 160;
export const SMART_TODO_MAX_DEPTH = 8;
export const SMART_TODO_MAX_REQUIREMENTS = 48;
export const SMART_TODO_MAX_VERDICTS = 64;
export const SMART_TODO_MAX_DECISIONS = 32;
export const SMART_TODO_MAX_FINDINGS = 64;

const MAX_INPUT_NODES = 512;
const MAX_INPUT_ITEMS = 256;
const MAX_ARCHIVED_NODES = 200;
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

/** A non-negative integer field, or undefined. */
function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** A duration in ms from any of the shapes verdicts use, or undefined. */
function msField(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
    if (isRecord(value)) {
      const nested = msField(value, ["wallMs", "ms", "durationMs", "lagMs"]);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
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
  const archivedDetail = isRecord(value.archived) ? value.archived : undefined;
  const archivedCompleted = archivedDetail ? num(archivedDetail.completed) : undefined;
  const archivedDropped = archivedDetail ? num(archivedDetail.dropped) : undefined;
  const node: FlatNode = {
    id: nodeId,
    parentId: typeof value.parentId === "string" ? value.parentId : null,
    title: clip(value.title, MAX_TITLE_CHARS),
    kind: value.kind as SmartTodoKind,
    status: value.status as SmartTodoStatus,
    serves: ids(value.serves, MAX_SERVES),
    dependsOn: ids(value.dependsOn, MAX_SERVES),
    ownerCheck: value.ownerCheck === true,
    archived: archivedDetail ? (archivedCompleted ?? 0) + (archivedDropped ?? 0) : num(value.archived) ?? 0,
    ...(archivedCompleted !== undefined && { archivedCompleted }),
    ...(archivedDropped !== undefined && { archivedDropped }),
  };
  const dispatchState = (() => {
    const raw = isRecord(value.dispatch) ? value.dispatch.state : (value.dispatchState ?? value.dispatch);
    return raw === "running" || raw === "awaiting_report" || raw === "done" || raw === "lost" ? raw as SmartTodoDispatchState : undefined;
  })();
  if (dispatchState) node.dispatchState = dispatchState;
  const origin = text(value.origin, 16);
  if (origin) node.origin = origin;
  const priority = text(value.priority, 16);
  if (priority) node.priority = priority;
  for (const field of ["purpose", "acceptance", "evidence", "rationale"] as const) {
    const parsed = text(value[field], MAX_DETAIL_CHARS);
    if (parsed) node[field] = parsed;
  }
  const whyHere = text(value.whyHere ?? value.planRationale ?? value.plan_rationale, MAX_DETAIL_CHARS);
  if (whyHere) node.whyHere = whyHere;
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

export function smartTodoAuditIdFrom(raw: Record<string, unknown>): SmartTodoFinding["auditId"] | undefined {
  const haystack = `${typeof raw.question === "string" ? raw.question : ""} ${typeof raw.subject === "string" ? raw.subject : ""}`;
  const match = /(?:^|[^A-Za-z0-9])(M[1-7])(?:[^0-9]|$)/.exec(haystack);
  return match ? (match[1] as SmartTodoFinding["auditId"]) : undefined;
}

function parseOwnerQuestions(value: unknown): SmartTodoOwnerQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).flatMap((raw) => {
    if (typeof raw === "string") {
      const question = text(raw, MAX_DETAIL_CHARS);
      return question ? [{ question, options: [] }] : [];
    }
    if (!isRecord(raw)) return [];
    const question = text(raw.question ?? raw.title, MAX_DETAIL_CHARS);
    if (!question) return [];
    const why = text(raw.why ?? raw.reasoning, MAX_DETAIL_CHARS);
    const from = id(raw.from);
    return [{ question, options: strings(raw.options, MAX_OPTIONS, MAX_OPTION_CHARS), ...(why && { why }), ...(from && { from }) }];
  });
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
    ownerQuestions: parseOwnerQuestions(value.ownerQuestions ?? value.owner ?? value.ownerQuestionsList),
  };
  const verdictId = id(value.id);
  if (verdictId) verdict.id = verdictId;
  const subject = text(value.subject, MAX_ID_CHARS);
  if (subject) verdict.subject = subject;
  if (reasoning) verdict.reasoning = reasoning;
  const model = text(value.model, 120);
  if (model) verdict.model = model;
  const wallMs = msField(value, ["wallMs", "ms", "durationMs", "judgement", "timing", "stats"]);
  if (wallMs !== undefined) verdict.wallMs = wallMs;
  const calls = num(value.calls) ?? (isRecord(value.spend) ? num(value.spend.calls) : undefined) ?? (isRecord(value.judgement) ? num(value.judgement.calls) : undefined);
  if (calls !== undefined && calls > 0) verdict.calls = calls;
  const parallel = num(value.parallel) ?? num(value.maxParallel) ?? (isRecord(value.judgement) ? num(value.judgement.parallel) : undefined);
  if (parallel !== undefined && parallel > 0) verdict.parallel = parallel;
  const lagMs = msField(value, ["lagMs", "lag", "timing"]);
  if (lagMs !== undefined) verdict.lagMs = lagMs;
  if (value.partial === true || (isRecord(value.judgement) && value.judgement.partial === true)) verdict.partial = true;
  const coverageReason = value.coverageReason ?? value.checksReason ?? (isRecord(value.coverage) ? value.coverage.reason : undefined);
  if (coverageReason === "no_open_items" || coverageReason === "scope_not_selected" || coverageReason === "decomposition_pending" || coverageReason === "cap_truncated" || coverageReason === "unknown") {
    verdict.coverageReason = coverageReason;
  }
  const language = text(value.language, 16);
  if (language) verdict.language = language;
  const triage = isRecord(value.triage) ? value.triage : undefined;
  const triageCounts = triage ? {
    required: num(triage.required) ?? 0,
    notRequired: num(triage.notRequired ?? triage.not_required) ?? 0,
    forOwner: num(triage.forOwner ?? triage.for_owner ?? triage.owner) ?? 0,
  } : undefined;
  if (triageCounts && (triageCounts.required || triageCounts.notRequired || triageCounts.forOwner)) verdict.triageCounts = triageCounts;
  if (Array.isArray(value.findings)) {
    for (const raw of value.findings.slice(0, SMART_TODO_MAX_FINDINGS)) {
      if (!isRecord(raw)) continue;
      const finding: SmartTodoFinding = {};
      for (const field of ["question", "subject", "finding", "reasoning"] as const) {
        const parsed = text(raw[field], field === "subject" ? 120 : MAX_DETAIL_CHARS);
        if (parsed) finding[field] = parsed;
      }
      const type = text(raw.type, 24);
      if (type) finding.type = type;
      const status = text(raw.status ?? raw.verdict, 24);
      if (status) finding.status = status;
      if (raw.applicability === "applies" || raw.applicability === "not_applicable") finding.applicability = raw.applicability;
      const auditId = smartTodoAuditIdFrom(raw);
      if (auditId) finding.auditId = auditId;
      const ms = num(raw.ms ?? raw.durationMs ?? raw.wallMs);
      if (ms !== undefined && ms > 0) finding.ms = ms;
      const missing = text(raw.missing, MAX_DETAIL_CHARS);
      if (missing) finding.missing = missing;
      const who = text(raw.who, 16);
      if (who) finding.who = who;
      if (finding.question || finding.finding || finding.reasoning || finding.status) verdict.findings.push(finding);
    }
  }
  return verdict;
}

const BTW_STATUSES: readonly string[] = ["open", "answered", "promoted", "superseded"];

function parseBtw(value: unknown): SmartTodoBtw | null {
  if (!isRecord(value)) return null;
  const btwId = id(value.id);
  const question = text(value.question, 400);
  if (!btwId || !question) return null;
  const entry: SmartTodoBtw = { id: btwId, question, status: BTW_STATUSES.includes(value.status as string) ? (value.status as SmartTodoBtwStatus) : "open" };
  const answer = text(value.answer, 1000);
  if (answer) entry.answer = answer;
  const createdSeq = num(value.createdSeq);
  if (createdSeq !== undefined) entry.createdSeq = createdSeq;
  const updatedSeq = num(value.updatedSeq);
  if (updatedSeq !== undefined) entry.updatedSeq = updatedSeq;
  const promotedFrom = id(value.promotedFrom);
  if (promotedFrom) entry.promotedFrom = promotedFrom;
  const model = text(value.model, 120);
  if (model) entry.model = model;
  return entry;
}

const DECISION_STATUSES: readonly SmartTodoDecisionStatus[] = ["waiting_owner", "waiting_agent", "resolved", "open", "answered"];
const THREAD_ROLES: readonly string[] = ["judge", "owner", "agent"];

function parseThread(value: unknown): SmartTodoThreadMessage[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_LIST_ITEMS).flatMap((raw) => {
    if (!isRecord(raw)) return [];
    const seq = num(raw.seq);
    const messageText = text(raw.text, MAX_DETAIL_CHARS);
    if (seq === undefined || seq === 0 || !messageText) return [];
    const role = typeof raw.role === "string" && THREAD_ROLES.includes(raw.role) ? raw.role as SmartTodoThreadMessage["role"] : undefined;
    if (!role) return [];
    const message: SmartTodoThreadMessage = { seq, role, text: messageText };
    const evidence = id(raw.evidence);
    if (evidence) message.evidence = evidence;
    const createdAt = text(raw.createdAt, 40);
    if (createdAt) message.createdAt = createdAt;
    return [message];
  });
}

function parseDecision(value: unknown): SmartTodoDecision | null {
  if (!isRecord(value)) return null;
  const decisionId = id(value.id);
  const question = text(value.question, MAX_DETAIL_CHARS);
  if (!decisionId || !question) return null;
  // An unknown/missing status degrades to the legacy spelling the UI
  // already understood (unanswered questions stayed renderable), never
  // to a resolved one.
  const status: SmartTodoDecisionStatus = typeof value.status === "string" && DECISION_STATUSES.includes(value.status as SmartTodoDecisionStatus)
    ? value.status as SmartTodoDecisionStatus
    : "open";
  const thread = parseThread(value.thread);
  const resolution = isRecord(value.resolution) && (value.resolution.by === "owner" || value.resolution.by === "judge")
    && text(value.resolution.text, MAX_DETAIL_CHARS) && text(value.resolution.reasoning, MAX_REASONING_CHARS)
    && num(value.resolution.seq) !== undefined
    ? {
      by: value.resolution.by as "owner" | "judge",
      text: text(value.resolution.text, MAX_DETAIL_CHARS) as string,
      reasoning: text(value.resolution.reasoning, MAX_REASONING_CHARS) as string,
      seq: num(value.resolution.seq) as number,
    }
    : undefined;
  const decision: SmartTodoDecision = {
    id: decisionId,
    question,
    options: strings(value.options, MAX_OPTIONS, MAX_OPTION_CHARS),
    status,
    awaitingAnswer: smartTodoAwaitingAnswer({ status }),
    open: smartTodoAwaitingAnswer({ status }),
    thread,
    ...(resolution ? { resolution } : {}),
  };
  const why = text(value.why, MAX_DETAIL_CHARS);
  if (why) decision.why = why;
  const recommendation = text(value.recommendation, MAX_DETAIL_CHARS);
  if (recommendation) decision.recommendation = recommendation;
  const nodeId = id(value.nodeId);
  if (nodeId) decision.nodeId = nodeId;
  const answer = text(value.answer, MAX_DETAIL_CHARS)
    // v3: the owner's latest thread text (or the resolution) plays the
    // legacy `answer` role so panels keep rendering the reply.
    ?? [...thread].reverse().find((message) => message.role === "owner")?.text
    ?? resolution?.text;
  if (answer) decision.answer = answer;
  const intentKey = typeof value.intentKey === "string" && value.intentKey.trim() ? clip(value.intentKey.trim(), 200) : undefined;
  if (intentKey) decision.intentKey = intentKey;
  const requirementId = id(value.requirementId);
  if (requirementId) decision.requirementId = requirementId;
  const sourceVerdictId = id(value.sourceVerdictId);
  if (sourceVerdictId) decision.sourceVerdictId = sourceVerdictId;
  if (value.whoMustAct === "agent" || value.whoMustAct === "owner") decision.whoMustAct = value.whoMustAct;
  if (value.resolutionType === "objective_evidence" || value.resolutionType === "explicit_authorization"
    || value.resolutionType === "owner_action" || value.resolutionType === "subjective_judgement") {
    decision.resolutionType = value.resolutionType;
  }
  const seq = num(value.seq);
  if (seq !== undefined && seq > 0) decision.seq = seq;
  return decision;
}

const VERIFICATION_KINDS: readonly SmartTodoVerificationKind[] = ["deliverable", "test_conclusion", "product_property", "method_compliance", "authorization", "subjective"];
const VERIFICATION_STATUSES: readonly SmartTodoVerificationStatus[] = ["unverified", "verified", "failed", "waived", "inconclusive"];
const EVIDENCE_REF_KINDS: readonly string[] = ["report", "verdict", "owner_message", "artifact"];

function parseVerification(value: unknown): SmartTodoVerification | null {
  if (!isRecord(value)) return null;
  const requirementId = id(value.requirementId);
  if (!requirementId) return null;
  // An unknown kind means the entry is not a verification record this
  // build understands; drop it instead of mislabelling it deliverable.
  if (!VERIFICATION_KINDS.includes(value.kind as SmartTodoVerificationKind)) return null;
  return {
    requirementId,
    requirementVersion: num(value.requirementVersion) ?? 0,
    kind: value.kind as SmartTodoVerificationKind,
    status: VERIFICATION_STATUSES.includes(value.status as SmartTodoVerificationStatus) ? value.status as SmartTodoVerificationStatus : "unverified",
    evidenceRefs: Array.isArray(value.evidenceRefs)
      ? value.evidenceRefs.slice(0, MAX_LIST_ITEMS).flatMap((raw) => {
        if (!isRecord(raw) || !id(raw.id) || !EVIDENCE_REF_KINDS.includes(raw.kind as string) || typeof raw.locator !== "string") return [];
        return [{
          id: id(raw.id) as string,
          kind: raw.kind as SmartTodoVerification["evidenceRefs"][number]["kind"],
          locator: clip(raw.locator, 200),
        }];
      })
      : [],
    counterEvidenceRefs: ids(value.counterEvidenceRefs, MAX_LIST_ITEMS),
    verifiedBy: value.verifiedBy === "judge" || value.verifiedBy === "owner" || value.verifiedBy === "evidence" ? value.verifiedBy : "evidence",
    verifiedAt: typeof value.verifiedAt === "string" ? clip(value.verifiedAt, 40) : "",
    validForGoalVersion: num(value.validForGoalVersion) ?? 0,
    validForEvidenceVersion: num(value.validForEvidenceVersion) ?? 0,
    ...(text(value.note, MAX_DETAIL_CHARS) ? { note: text(value.note, MAX_DETAIL_CHARS) } : {}),
  };
}

const CONTROL_MODES: readonly string[] = ["active", "paused_by_owner", "scope_uncertain", "completed"];

function parseControl(value: unknown): SmartTodoControl | undefined {
  if (!isRecord(value) || !CONTROL_MODES.includes(value.mode as string)
    || (value.setBy !== "owner" && value.setBy !== "system") || typeof value.inputId !== "string") return undefined;
  return {
    mode: value.mode as SmartTodoControl["mode"],
    setBy: value.setBy,
    inputId: clip(value.inputId, 200),
    seq: num(value.seq) ?? 0,
    reason: typeof value.reason === "string" ? clip(value.reason, MAX_DETAIL_CHARS) : "",
    allowedActions: strings(value.allowedActions, MAX_LIST_ITEMS, 120),
    forbiddenActions: strings(value.forbiddenActions, MAX_LIST_ITEMS, 120),
  };
}

const DRAFT_STATUSES: readonly string[] = [
  "draft_grounding", "draft_clarifying", "draft_planning", "draft_review",
  "draft_publishing", "draft_proposed", "draft_confirmed", "draft_blocked", "draft_cancelled",
];
const DELIVERY_STATES: readonly string[] = ["pending", "delivered", "failed", "indeterminate"];

function parseOnboarding(value: unknown): SmartTodoOnboardingDraft | undefined {
  if (!isRecord(value)) return undefined;
  const draftId = id(value.draftId);
  const goalText = text(value.goalText, MAX_GOAL_CHARS);
  if (!draftId || typeof goalText !== "string") return undefined;
  const draft: SmartTodoOnboardingDraft = {
    draftId,
    draftVersion: num(value.draftVersion) ?? 0,
    goalText,
    status: typeof value.status === "string" && DRAFT_STATUSES.includes(value.status) ? value.status : "draft_grounding",
    ownerQuestions: items(value.ownerQuestions, (raw) => {
      if (!isRecord(raw)) return null;
      const questionId = id(raw.id);
      const question = text(raw.question, MAX_DETAIL_CHARS);
      const why = text(raw.why, MAX_DETAIL_CHARS);
      if (!questionId || !question || !why) return null;
      const answer = text(raw.answer, MAX_DETAIL_CHARS);
      return { id: questionId, question, why, ...(answer ? { answer } : {}) };
    }, MAX_LIST_ITEMS),
  };
  if (isRecord(value.proposal) && id(value.proposal.proposalId) && DELIVERY_STATES.includes(value.proposal.deliveryState as string)) {
    draft.proposal = {
      proposalId: id(value.proposal.proposalId) as string,
      deliveryState: value.proposal.deliveryState as "pending" | "delivered" | "failed" | "indeterminate",
      ...(num(value.proposal.deliveredSeq) !== undefined ? { deliveredSeq: num(value.proposal.deliveredSeq) } : {}),
      ...(num(value.proposal.draftVersion) !== undefined ? { draftVersion: num(value.proposal.draftVersion) as number } : {}),
      ...(text(value.proposal.text, MAX_EXCERPT_CHARS) ? { text: text(value.proposal.text, MAX_EXCERPT_CHARS) as string } : {}),
      ...(id(value.proposal.branchId) ? { branchId: id(value.proposal.branchId) as string } : {}),
      ...(id(value.proposal.draftId) ? { draftId: id(value.proposal.draftId) as string } : {}),
    };
  }
  if (isRecord(value.grounding)) {
    draft.grounding = {
      facts: items(value.grounding.facts, (raw) => {
        if (!isRecord(raw)) return null;
        const claim = text(raw.claim, MAX_DETAIL_CHARS);
        const source = text(raw.source, 32);
        const locator = text(raw.locator, 300);
        return claim && source && locator ? { claim, source, locator } : null;
      }, MAX_LIST_ITEMS),
      assumptions: strings(value.grounding.assumptions, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
      unresolved: strings(value.grounding.unresolved, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
    };
  }
  if (isRecord(value.vision)) {
    const original = text(value.vision.original, MAX_EXCERPT_CHARS);
    if (original) draft.vision = {
      original,
      successCriteria: strings(value.vision.successCriteria, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
      constraints: strings(value.vision.constraints, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
      nonGoals: strings(value.vision.nonGoals, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
    };
  }
  if (isRecord(value.plan)) {
    draft.plan = {
      phases: items(value.plan.phases, (raw) => {
        if (!isRecord(raw)) return null;
        const title = text(raw.title, 200);
        if (!title) return null;
        return { title, purpose: text(raw.purpose, MAX_DETAIL_CHARS) ?? "", acceptance: text(raw.acceptance, MAX_DETAIL_CHARS) ?? "", tasks: strings(raw.tasks, MAX_LIST_ITEMS, 200) };
      }, MAX_LIST_ITEMS),
      requirements: items(value.plan.requirements, (raw) => {
        if (!isRecord(raw)) return null;
        const body = text(raw.text, MAX_DETAIL_CHARS);
        if (!body) return null;
        const quote = text(raw.quote, MAX_DETAIL_CHARS);
        const kind = text(raw.kind, 24);
        return { text: body, ...(quote ? { quote } : {}), ...(kind ? { kind } : {}) };
      }, SMART_TODO_MAX_REQUIREMENTS),
      risks: strings(value.plan.risks, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
    };
  }
  if (isRecord(value.confirmation) && id(value.confirmation.proposalId)) {
    draft.confirmation = {
      proposalId: id(value.confirmation.proposalId) as string,
      draftVersion: num(value.confirmation.draftVersion) ?? 0,
      confirmedAt: typeof value.confirmation.confirmedAt === "string" ? value.confirmation.confirmedAt : "",
    };
  }
  return draft;
}

const SUMMARY_STATES: readonly string[] = ["none", "requested", "waiting_ack", "acked", "failed"];

function parseCompletion(value: unknown): SmartTodoCompletion | undefined {
  if (!isRecord(value) || !SUMMARY_STATES.includes(value.summaryState as string)) return undefined;
  return {
    summaryState: value.summaryState as SmartTodoCompletion["summaryState"],
    completionVersion: num(value.completionVersion) ?? 0,
    attempts: num(value.attempts) ?? 0,
    acknowledged: value.acknowledged === true,
    summaryFailed: value.summaryFailed === true,
    ...(id(value.completionId) ? { completionId: id(value.completionId) } : {}),
    ...(id(value.summaryMessageId) ? { summaryMessageId: id(value.summaryMessageId) } : {}),
  };
}

const CYCLE_STARTED_BY: readonly string[] = ["owner_input", "goal_change", "reopen"];

function parseCycle(value: unknown): SmartTodoCycle | undefined {
  if (!isRecord(value) || !id(value.cycleId) || !CYCLE_STARTED_BY.includes(value.startedBy as string)) return undefined;
  return {
    cycleId: id(value.cycleId) as string,
    startedBy: value.startedBy as SmartTodoCycle["startedBy"],
    maxAutoWakes: num(value.maxAutoWakes) ?? 0,
    maxJudgeRetries: num(value.maxJudgeRetries) ?? 0,
    noProgressLimit: num(value.noProgressLimit) ?? 0,
    noProgress: num(value.noProgress) ?? 0,
    wakesSent: num(value.wakesSent) ?? 0,
    judgeRetries: num(value.judgeRetries) ?? 0,
    judgeCalls: num(value.judgeCalls) ?? 0,
    rejudgeCalls: num(value.rejudgeCalls) ?? 0,
    autoActions: num(value.autoActions) ?? 0,
  };
}

const OBLIGATION_STATUSES: readonly string[] = ["pending", "running", "done", "stale", "failed", "timeout"];

function parseObligation(value: unknown): SmartTodoObligation | null {
  if (!isRecord(value)) return null;
  const obligationId = id(value.id);
  const subjectId = id(value.subjectId);
  if (!obligationId || !subjectId) return null;
  // Statuses are a closed set; an unknown one is malformed data, not a
  // pending obligation (which would read as open work).
  if (!OBLIGATION_STATUSES.includes(value.status as string)) return null;
  return {
    id: obligationId,
    kind: typeof value.kind === "string" ? clip(value.kind, 40) : "unknown",
    subjectId,
    status: value.status as SmartTodoObligation["status"],
    attempts: num(value.attempts) ?? 0,
    ...(id(value.reportId) ? { reportId: id(value.reportId) as string } : {}),
    ...(typeof value.judgementId === "string" && value.judgementId.trim() ? { judgementId: clip(value.judgementId.trim(), 200) } : {}),
  };
}

const INPUT_STATES: readonly string[] = ["queued", "applied", "withdrawn"];

function parseInput(value: unknown): SmartTodoInput | null {
  if (!isRecord(value)) return null;
  const eventId = typeof value.eventId === "string" && value.eventId.trim() ? clip(value.eventId.trim(), 200) : undefined;
  if (!eventId) return null;
  return {
    eventId,
    seq: num(value.seq) ?? 0,
    text: typeof value.text === "string" ? clip(value.text, MAX_DETAIL_CHARS) : "",
    state: INPUT_STATES.includes(value.state as string) ? value.state as SmartTodoInput["state"] : "queued",
    ...(typeof value.messageId === "string" && value.messageId.trim() ? { messageId: clip(value.messageId.trim(), 200) } : {}),
  };
}

function parseReportRecord(value: unknown): SmartTodoReportRecord | null {
  if (!isRecord(value)) return null;
  const reportId = id(value.reportId);
  const nodeId = id(value.nodeId);
  const version = num(value.version);
  if (!reportId || !nodeId || version === undefined) return null;
  return {
    reportId,
    nodeId,
    version,
    fullAvailable: value.fullAvailable === true,
    previewOnly: value.previewOnly === true,
    ...(id(value.dispatchId) ? { dispatchId: id(value.dispatchId) as string } : {}),
    ...(id(value.attemptId) ? { attemptId: id(value.attemptId) as string } : {}),
    ...(id(value.sourceAgentId) ? { sourceAgentId: id(value.sourceAgentId) as string } : {}),
  };
}

function parseAuthorization(value: unknown): SmartTodoAuthorization | null {
  if (!isRecord(value)) return null;
  const authId = typeof value.id === "string" && value.id.trim() ? clip(value.id.trim(), 64) : undefined;
  const ownerMessageId = typeof value.ownerMessageId === "string" && value.ownerMessageId.trim() ? clip(value.ownerMessageId.trim(), 200) : undefined;
  const inputEventId = typeof value.inputEventId === "string" && value.inputEventId.trim() ? clip(value.inputEventId.trim(), 200) : undefined;
  const action = typeof value.action === "string" && value.action.trim() ? clip(value.action.trim(), MAX_DETAIL_CHARS) : undefined;
  const target = typeof value.target === "string" && value.target.trim() ? clip(value.target.trim(), 200) : undefined;
  if (!authId || !ownerMessageId || !inputEventId || !action || !target) return null;
  const status = value.status === "revoked" || value.status === "expired" ? value.status : "active";
  return {
    id: authId,
    ownerMessageId,
    inputEventId,
    action,
    target,
    scope: strings(value.scope, MAX_LIST_ITEMS, 120),
    grantedAtSeq: num(value.grantedAtSeq) ?? 0,
    version: num(value.version) ?? 0,
    status,
    ...(id(value.revokedBy) ? { revokedBy: id(value.revokedBy) as string } : {}),
  };
}

const VERSION_KEYS: readonly SmartTodoVersionKey[] = [
  "inputSeq", "inputWatermark", "businessVersion", "goalVersion", "requirementVersion",
  "evidenceVersion", "threadVersion", "controlVersion", "completionVersion", "projectionVersion", "goalDraftVersion",
];

function parseVersions(value: unknown): SmartTodoVersions | undefined {
  if (!isRecord(value)) return undefined;
  const versions: SmartTodoVersions = {};
  let any = false;
  for (const key of VERSION_KEYS) {
    const parsed = num(value[key]);
    if (parsed !== undefined) {
      versions[key] = parsed;
      any = true;
    }
  }
  return any ? versions : undefined;
}

function parseVision(value: unknown): SmartTodoVision | undefined {
  if (!isRecord(value)) return undefined;
  const original = text(value.original, MAX_EXCERPT_CHARS);
  if (!original) return undefined;
  return {
    original,
    successCriteria: strings(value.successCriteria, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
    constraints: strings(value.constraints, MAX_LIST_ITEMS, MAX_DETAIL_CHARS),
    ...(num(value.updatedSeq) !== undefined ? { updatedSeq: num(value.updatedSeq) } : {}),
    ownerMessages: items(value.ownerMessages, (raw) => {
      if (!isRecord(raw)) return null;
      const seq = num(raw.seq);
      const messageText = text(raw.text, MAX_DETAIL_CHARS);
      if (seq === undefined || seq === 0 || !messageText) return null;
      const quote = text(raw.quote, MAX_DETAIL_CHARS);
      return { seq, text: messageText, ...(quote ? { quote } : {}) };
    }, MAX_LIST_ITEMS),
  };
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
 * state with a renderable task tree — except a draft-only onboarding
 * state (no nodes / no t0 yet), which renders the draft and proposal
 * alone so the owner can confirm before anything is initialized.
 */
export function parseSmartTodoModel(details: unknown, extras: SmartTodoExtras = {}): SmartTodoModel | null {
  if (!isRecord(details)) return null;
  if (!Array.isArray(details.nodes)) {
    const onboarding = parseOnboarding(details.onboarding);
    if (!onboarding) return null;
    return draftOnlyModel(details, onboarding, extras);
  }
  if (details.focus !== null && details.focus !== undefined && typeof details.focus !== "string") return null;
  const flat: FlatNode[] = [];
  const seen = new Set<string>();
  for (const raw of details.nodes.slice(0, MAX_INPUT_NODES)) {
    const node = parseNode(raw);
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);
    flat.push(node);
  }
  if (flat.length === 0) {
    const onboarding = parseOnboarding(details.onboarding);
    if (onboarding) return draftOnlyModel(details, onboarding, extras);
    return null;
  }

  const running = new Set(extras.running ?? []);
  const awaitingReport = new Set(extras.awaitingReport ?? []);
  const childrenOf = new Map<string | null, FlatNode[]>();
  for (const node of flat) {
    if (running.has(node.id) && !isSmartTodoClosed(node.status) && node.reportState !== "stored") node.reportState = "running";
    if (awaitingReport.has(node.id) && !isSmartTodoClosed(node.status) && node.dispatchState !== "running" && node.dispatchState !== "done") node.dispatchState = "awaiting_report";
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
  // Only waiting_owner (legacy open) decisions await an answer; a
  // waiting_agent decision is mid-judgement and must never be shown with
  // an answer box, a resolved one is closed.
  const openDecisions = decisions.filter(smartTodoAwaitingAnswer);

  const archivedSource = extras.archivedNodes ?? (Array.isArray(details.archivedNodes) ? details.archivedNodes : undefined) ?? (Array.isArray(details.archived) ? details.archived : undefined);
  const archivedSeen = new Set<string>();
  const archivedNodeList: SmartTodoNode[] = [];
  for (const raw of Array.isArray(archivedSource) ? archivedSource.slice(0, MAX_ARCHIVED_NODES) : []) {
    const parsed = parseNode(raw);
    if (!parsed || archivedSeen.has(parsed.id) || seen.has(parsed.id)) continue;
    archivedSeen.add(parsed.id);
    archivedNodeList.push({ ...parsed, children: [], descendants: 0, closedDescendants: 0 });
  }
  const totalVerdicts = Math.max(
    verdicts.length,
    num(extras.totalVerdicts) ?? 0,
    num(extras.verdictTotal) ?? 0,
    num(details.totalVerdicts) ?? 0,
    num(details.verdictTotal) ?? 0,
    num(details.verdictsTotal) ?? 0,
  );
  const model: SmartTodoModel = {
    version: details.version === 1 ? 1 : details.version === 3 ? 3 : 2,
    verifications: items(details.verifications, parseVerification, 64),
    obligations: items(details.obligations, parseObligation, 64),
    inputs: items(details.inputs, parseInput, 64),
    reports: items(details.reports, parseReportRecord, 64),
    authorizations: items(details.authorizations, parseAuthorization, 32),
    // The core shape below (tree, ledger, verdicts, decisions) fills the
    // remaining required fields via Object.assign.
    focus: null,
    disabled: false,
    roots: [],
    nodes: new Map(),
    totalNodes: 0,
    closedNodes: 0,
    undecidedNodes: 0,
    blockedNodes: 0,
    archivedNodes: 0,
    truncatedNodes: 0,
    requirements: [],
    metRequirements: 0,
    verdicts: [],
    totalVerdicts: 0,
    hasMoreVerdicts: false,
    archivedNodeList: [],
    runningNodeIds: [],
    awaitingReportNodeIds: [],
    decisions: [],
    openDecisions: 0,
    btw: [],
  };
  if (id(details.branchId)) model.branchId = id(details.branchId) as string;
  if (id(details.goalId)) model.goalId = id(details.goalId) as string;
  else if (isRecord(details.goal) && id(details.goal.nativeGoalId)) model.goalId = id(details.goal.nativeGoalId) as string;
  const versions = parseVersions(details.versions);
  if (versions) model.versions = versions;
  const vision = parseVision(details.vision);
  if (vision) model.vision = vision;
  const control = parseControl(details.control);
  if (control) model.control = control;
  const onboarding = parseOnboarding(details.onboarding);
  if (onboarding) {
    model.onboarding = onboarding;
    if (!model.branchId && onboarding.proposal?.branchId) model.branchId = onboarding.proposal.branchId;
  }
  const completion = parseCompletion(details.completion);
  if (completion) model.completion = completion;
  const cycle = parseCycle(details.cycle);
  if (cycle) model.cycle = cycle;
  const legacyModel = {
    focus: typeof details.focus === "string" && nodes.has(details.focus) ? details.focus : null,
    disabled: details.disabled === true,
    roots,
    nodes,
    totalNodes: nonRoots.length,
    closedNodes: nonRoots.filter((node) => isSmartTodoClosed(node.status)).length,
    undecidedNodes: nonRoots.filter((node) => isSmartTodoUndecided(node.status)).length,
    blockedNodes: nonRoots.filter((node) => node.status === "blocked").length,
    archivedNodes: Math.max(rendered.reduce((sum, node) => sum + node.archived, 0), archivedNodeList.length),
    truncatedNodes: seen.size - nodes.size,
    requirements: [...requirements.filter((r) => r.status === "open"), ...requirements.filter((r) => r.status !== "open")],
    metRequirements,
    verdicts,
    totalVerdicts,
    hasMoreVerdicts: extras.hasMoreVerdicts === true || totalVerdicts > verdicts.length,
    archivedNodeList,
    runningNodeIds: nonRoots.filter((node) => isSmartTodoRunning(node)).map((node) => node.id),
    awaitingReportNodeIds: nonRoots.filter((node) => isSmartTodoAwaitingReport(node)).map((node) => node.id),
    decisions: [...openDecisions, ...decisions.filter((decision) => !decision.open).reverse()],
    openDecisions: openDecisions.length,
    btw: items(details.btw, parseBtw, 64),
  };
  Object.assign(model, legacyModel);
  if (isRecord(details.mainline)) {
    const mainlineText = text(details.mainline.text, 400);
    if (mainlineText) {
      const seq = num(details.mainline.seq);
      const btwId = id(details.mainline.btwId);
      model.mainline = { text: mainlineText, ...(seq !== undefined && { seq }), ...(btwId && { btwId }) };
    }
  }
  if (isRecord(details.goal)) {
    const goalText = text(details.goal.text, MAX_GOAL_CHARS);
    if (goalText) model.goalText = goalText;
    const excerpt = text(details.goal.requestExcerpt, MAX_EXCERPT_CHARS);
    if (excerpt) model.requestExcerpt = excerpt;
  }
  // Stale scaffold root titles ("Target" / "# Target") are not a goal: fall
  // back to the goal text so the bar/tree never show a placeholder label.
  for (const root of model.roots) {
    if (isSmartTodoScaffoldTitle(root.title) && model.goalText) root.title = model.goalText;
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

/** Draft-only model: an onboarding draft with no committed state yet
 *  (no nodes, no t0). Empty tree/ledger; the draft, its phase, questions
 *  and proposal identity are all the panel needs to show. */
function draftOnlyModel(details: Record<string, unknown>, onboarding: SmartTodoOnboardingDraft, extras: SmartTodoExtras): SmartTodoModel {
  const model: SmartTodoModel = {
    version: details.version === 3 ? 3 : 2,
    verifications: [],
    obligations: [],
    inputs: [],
    reports: [],
    authorizations: [],
    onboarding,
    goalText: onboarding.goalText,
    btw: [],
    focus: null,
    disabled: details.disabled === true,
    roots: [],
    nodes: new Map(),
    totalNodes: 0,
    closedNodes: 0,
    undecidedNodes: 0,
    blockedNodes: 0,
    archivedNodes: 0,
    truncatedNodes: 0,
    requirements: [],
    metRequirements: 0,
    verdicts: [],
    totalVerdicts: 0,
    hasMoreVerdicts: false,
    archivedNodeList: [],
    runningNodeIds: [],
    awaitingReportNodeIds: [],
    decisions: [],
    openDecisions: 0,
  };
  if (id(details.branchId)) model.branchId = id(details.branchId) as string;
  else if (onboarding.proposal?.branchId) model.branchId = onboarding.proposal.branchId;
  if (id(details.goalId)) model.goalId = id(details.goalId) as string;
  const versions = parseVersions(details.versions);
  if (versions) model.versions = versions;
  const control = parseControl(details.control);
  if (control) model.control = control;
  if (typeof details.revision === "number" && Number.isFinite(details.revision)) model.revision = details.revision;
  void extras;
  return model;
}

/** A scaffold/heading word left over from a template, not a real title. */
export function isSmartTodoScaffoldTitle(title: string): boolean {
  return /^\s*#*\s*(target|goal|context)\s*:?\s*$/i.test(title);
}

/** The last committed thread seq a client should echo as expectedThreadSeq (0 when empty). */
export function smartTodoThreadSeq(decision: Pick<SmartTodoDecision, "thread">): number {
  let max = 0;
  for (const message of decision.thread) if (message.seq > max) max = message.seq;
  return max;
}

/** Owner-language detection for the panel chrome: CJK text is zh-CN, else en. */
export function detectSmartTodoLanguage(text: string | undefined): "zh-CN" | "en" {
  return text && /[\u4e00-\u9fff]/.test(text) ? "zh-CN" : "en";
}

export interface SmartTodoVerdictStats {
  total: number;
  checked: number;
  satisfied: number;
  notSatisfied: number;
  cannotTell: number;
  owner: number;
  notInScope: number;
  failed: number;
  timeout: number;
  pending: number;
  auditTotal: number;
  auditGaps: number;
  coverageReason?: SmartTodoVerdict["coverageReason"];
}

/** Structured counts for a verdict's requirement checks and method audits (design §11). */
export function smartTodoVerdictStats(verdict: SmartTodoVerdict): SmartTodoVerdictStats {
  const stats: SmartTodoVerdictStats = {
    total: verdict.findings.length, checked: 0, satisfied: 0, notSatisfied: 0, cannotTell: 0,
    owner: 0, notInScope: 0, failed: 0, timeout: 0, pending: 0, auditTotal: 0, auditGaps: 0,
    ...(verdict.coverageReason ? { coverageReason: verdict.coverageReason } : {}),
  };
  for (const finding of verdict.findings) {
    const section = smartTodoFindingSection(finding);
    const value = (finding.status ?? finding.finding ?? "").toLowerCase().replace(/-/g, "_");
    if (value === "failed") stats.failed += 1;
    if (value === "timeout") stats.timeout += 1;
    if (value === "pending") stats.pending += 1;
    if (section === "audit") {
      stats.auditTotal += 1;
      const auditStatus = smartTodoAuditStatus(finding);
      if (auditStatus === "gap" || auditStatus === "failed") stats.auditGaps += 1;
    }
    if (section === "requirement") {
      stats.checked += 1;
      if (value === "satisfied") stats.satisfied += 1;
      else if (value === "not_satisfied") stats.notSatisfied += 1;
      else if (value === "cannot_tell") stats.cannotTell += 1;
      else if (value === "owner") stats.owner += 1;
      else if (value === "not_in_scope") stats.notInScope += 1;
    }
  }
  return stats;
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

/** A subagent is actually running: dispatch state, or the journal's running set via reportState. */
export function isSmartTodoRunning(node: SmartTodoNode): boolean {
  return node.dispatchState === "running" || node.reportState === "running";
}

/** Dispatch finished but no report is stored yet. */
export function isSmartTodoAwaitingReport(node: SmartTodoNode): boolean {
  return node.dispatchState === "awaiting_report" && !isSmartTodoRunning(node);
}

/** Claimed/started but no subagent is running and no report is awaited. */
export function isSmartTodoStartedNoSubagent(node: SmartTodoNode): boolean {
  return node.status === "in_progress" && !isSmartTodoClosed(node.status) && !isSmartTodoRunning(node) && !isSmartTodoAwaitingReport(node);
}

/** Human duration for walltimes: 850ms, 38.4s, 1m 5s. */
export function formatSmartTodoDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds === 60 ? `${minutes + 1}m` : `${minutes}m ${seconds}s`;
}

/** Which structured section a finding belongs to. */
export function smartTodoFindingSection(finding: SmartTodoFinding): "requirement" | "audit" | "owner" | "triage" | "other" {
  if (finding.auditId || finding.type === "audit") return "audit";
  if (finding.type === "owner_need" || finding.type === "owner") return "owner";
  if (finding.type === "triage") return "triage";
  const value = (finding.status ?? finding.finding ?? "").toLowerCase();
  if (["satisfied", "not_satisfied", "not-satisfied", "cannot_tell", "not_in_scope", "not-in-scope"].includes(value)) return "requirement";
  if (finding.type === "requirement" || finding.type === "scope" || /^R\d+$/i.test(finding.subject ?? "")) return "requirement";
  if (value === "owner" || finding.who === "owner") return "owner";
  if (["required", "not_required", "not-required", "for_owner", "for-owner"].includes(value)) return "triage";
  return "other";
}

/** Audit verdict: pass / not applicable / gap / owner / pending / failed. */
export function smartTodoAuditStatus(finding: SmartTodoFinding): "pass" | "not_applicable" | "gap" | "owner" | "pending" | "failed" {
  if (finding.applicability === "not_applicable") return "not_applicable";
  const value = (finding.status ?? finding.finding ?? "").toLowerCase().replace(/-/g, "_");
  if (["none", "not_applicable", "n_a", "na", "not_applicable_"].includes(value)) return "not_applicable";
  if (["gap", "not_satisfied", "fail", "failed_gap"].includes(value)) return "gap";
  if (value === "owner" || finding.who === "owner") return "owner";
  if (value === "pending") return "pending";
  if (value === "failed" || value === "timeout" || value === "error") return "failed";
  if (finding.applicability === "applies") return "pass";
  if (["ok", "pass", "passed", "satisfied", "no_gap", "no_gaps", "clean", "none_applies"].includes(value)) return "pass";
  // A finding with a reason but no gap/owner signal reads as checked-and-clean.
  return finding.reasoning ? "pass" : "pending";
}

export interface SmartTodoVerdictGroup {
  /** Subject node id, or a unique key for verdicts without a subject. */
  key: string;
  latest: SmartTodoVerdict;
  earlier: SmartTodoVerdict[];
}

/** Group newest-first verdicts by subject; the latest per subject leads, earlier ones fold under it. */
export function groupSmartTodoVerdicts(verdicts: readonly SmartTodoVerdict[]): SmartTodoVerdictGroup[] {
  const groups: SmartTodoVerdictGroup[] = [];
  const byKey = new Map<string, SmartTodoVerdictGroup>();
  for (const verdict of verdicts) {
    const key = verdict.subject || `__${verdict.id ?? verdict.seq}`;
    const group = byKey.get(key);
    if (group) group.earlier.push(verdict);
    else {
      const created: SmartTodoVerdictGroup = { key, latest: verdict, earlier: [] };
      byKey.set(key, created);
      groups.push(created);
    }
  }
  return groups;
}

/** Triage tallies from structured counts, or counted from findings. */
export function smartTodoTriageCounts(verdict: SmartTodoVerdict): { required: number; notRequired: number; forOwner: number } {
  if (verdict.triageCounts) return verdict.triageCounts;
  const counts = { required: 0, notRequired: 0, forOwner: 0 };
  for (const finding of verdict.findings) {
    if (smartTodoFindingSection(finding) !== "triage") continue;
    const value = (finding.status ?? finding.finding ?? "").toLowerCase().replace(/-/g, "_");
    if (value === "required") counts.required += 1;
    else if (value === "not_required") counts.notRequired += 1;
    else if (value === "for_owner" || value === "owner") counts.forOwner += 1;
  }
  return counts;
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
