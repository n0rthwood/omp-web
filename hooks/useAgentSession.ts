"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer } from "react";
import type {
  AgentMessage,
  BlockingExtensionUiRequest,
  CustomMessage,
  ExtensionStatusItem,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionInfo,
  SessionTreeNode,
  SubagentSnapshot,
} from "@/lib/types";
import { fallbackApplied, fallbackSucceeded, type FallbackBanner } from "@/lib/fallback-events";
import { isBlockingExtensionUiRequest } from "@/lib/browser-notifications";
import { normalizeToolCalls } from "@/lib/normalize";
import { stripAnsi } from "@/lib/ansi";
import { apiPath } from "@/lib/api-path";
import { apiErrorMessage, isPromptRejectedError, requestRecapRedelivery, sendAgentCommand } from "@/lib/agent-client";
import { confirmDraft, createSubmissionTracker, rekeyDraft } from "@/lib/draft-store";
import { getToolNamesForPreset, type ToolEntry } from "@/lib/tool-presets";
import type { ContextUsage, SessionStatsInfo, SlashCommandInfo } from "@/lib/omp-types";
import type { ModelRoleAssignment } from "@/lib/api-types";
import { planModeStartupInfo, planModeTransitionErrorMessage, planSlashCommandIntent, planSlashCommandOutcome, type WebPlanModeInfo } from "@/lib/plan-mode-web";
import { goalCommandForAction, goalStateFromGoalResult, goalStateFromGoalUpdated, normalizeGoalState, type GoalAction, type GoalModeState } from "@/lib/goal";
import type { ConversationConfigSnapshot } from "@/lib/conversation-config-types";
import { useWebUser } from "@/hooks/useWebUser";
import { readUiLocale } from "@/hooks/useI18n";
import type { HistoryBoundary, HistoryPage, JournalAnchor } from "@/lib/session-history";
import { useStickToBottom } from "use-stick-to-bottom";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { applyLiveOutlineJobStatus, type SessionOutline, type SessionOutlineEntry } from "@/lib/session-outline";
import {
  EARLIER_PAGE_SIZE,
  INITIAL_HISTORY_WINDOW,
  agentEndAwaitsAsyncWork,
  agentEndContinues,
  applyRefreshedWindow,
  clearHistoryCache,
  createRefreshCoalescer,
  decideWindowRefresh,
  deltaContinuesWindow,
  mergeDurableWindow,
  readHistoryCache,
  refreshMayInstall,
  sameAnchor,
  upsertCompletedMessage,
  writeHistoryCache,
  type HistoryWindowSnapshot,
  type RefreshCoalescer,
} from "@/lib/history-window";
import { SYSTEM_PROMPT_ENTRY_ID, type TranscriptSystemPrompt } from "@/lib/system-prompt-transcript";
import type { HostRecapReport } from "@/lib/session-host-protocol";

export interface SessionData {
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  contextUsage?: ContextUsage;
  planMode?: WebPlanModeInfo;
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
    systemPrompt?: TranscriptSystemPrompt;
  };
  /** Present on the bounded tail path (#99): position of the loaded window. */
  historyPage?: HistoryPage;
  /** Fresh atomic splice point when the tail route captured one for us. */
  historyBoundary?: HistoryBoundary;
}

/** Finite historic around-window shown above the live canonical state (#104). */
interface HistoryOverlaySnapshot {
  messages: AgentMessage[];
  entryIds: string[];
  targetEntryId: string;
  hasEarlier: boolean;
  headEntryId: string | null;
  anchor: JournalAnchor;
  leafId: string | null;
}

interface StreamingState {
  isStreaming: boolean;
  streamingMessage: Partial<AgentMessage> | null;
}

type StreamAction =
  | { type: "start" }
  | { type: "update"; message: Partial<AgentMessage> }
  | { type: "end" }
  | { type: "reset" };

function streamReducer(state: StreamingState, action: StreamAction): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "update":
      return { isStreaming: true, streamingMessage: action.message };
    case "end":
    case "reset":
      // #229 review round 2 (finding 2): the hold reconciliation dispatches
      // reset on every 15s poll while a hold is held; an already-quiet
      // stream must keep its identity or every tick re-renders the tree.
      return state.isStreaming || state.streamingMessage
        ? { isStreaming: false, streamingMessage: null }
        : state;
    default:
      return state;
  }
}

interface AgentEvent {
  type: string;
  goal?: unknown;
  state?: unknown;
  /** SDK flags mid-prompt agent_end continuations (#124). */
  willContinue?: boolean;
  /** SDK 19.8.6 wire flag: false while the run goes on (loop-end-wire.ts). */
  isTerminal?: boolean;
  /** SDK 19.8.6 wire flag: a non-terminal end only outside work can resume. */
  awaitingAsyncWork?: boolean;
  [key: string]: unknown;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

type AgentStateResponse = {
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  /** Live generation throughput from the session host; absent on older hosts. */
  tokensPerSecond?: number | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  queuedMessages?: { steering?: string[]; followUp?: string[] } | null;
  subagents?: SubagentSnapshot[];
  planMode?: WebPlanModeInfo | null;
  /** Host-published native goal mode; absent on older hosts. */
  goal?: GoalModeState | null;
  /** Mid-turn accumulated snapshot of the in-flight assistant message (#99). */
  activePartial?: { message: Partial<AgentMessage>; messageId?: string; hostSeq: number; truncated?: boolean } | null;
  /** Server-owned wait stamps (#186 feature B, Unix ms); absent on older hosts. */
  admittedAt?: number | null;
  waitStartedAt?: number | null;
  /** Active long `wait` tool calls (§10); absent on older hosts. An
   *  explicit empty array is authoritative (no waits in flight). */
  activeWaits?: ActiveWaitSnapshot[] | null;
  /** The run is held by background jobs / child agents / queued peer
   *  messages (#229 E3); absent on older hosts. */
  hasPendingAsyncWork?: boolean;
  /** Same predicate as the `session_settled` frame: idle with nothing queued
   *  or pending (#229 E3); absent on older hosts. */
  isSettled?: boolean;
};

// #229 E3 (finding 4): a host snapshot proves the background hold when the
// session loop itself is quiet, outside work can still wake it, and the
// settle predicate says the session is not done. Without the quiet-loop
// gate a running subagent while the main agent still streams or runs tools
// would also report a hold — the exact false positive the finding names.
// Older hosts omit both fields (isSettled undefined) and never report one.
export function snapshotReportsAsyncHold(state?: AgentStateResponse | null): boolean {
  return Boolean(
    state?.hasPendingAsyncWork
    && state?.isSettled === false
    && !state.isStreaming && !state.isPromptRunning && !state.isCompacting,
  );
}

// #229 review round 2 (findings 2, 3): the authoritative snapshot reconciles
// the background-hold flag in BOTH directions. "hold" — the loop is quiet
// with waking outside work outstanding; "clear" — the host proves resumed
// activity (a reconnect that missed the resuming agent_start would otherwise
// keep the stale label through tool execution, finding 3) or termination.
export type BackgroundHoldSignal = "hold" | "clear";

export function backgroundHoldSignal(data: { running?: boolean }, state?: AgentStateResponse | null): BackgroundHoldSignal {
  return data.running && snapshotReportsAsyncHold(state) ? "hold" : "clear";
}

// #229 review round 3 (finding 1): a get_state snapshot is STALE when the
// client has already applied hold-relevant activity whose ring seq is past
// the snapshot's own hostSeq — the snapshot was taken before that activity
// and cannot reflect it. Resumption does not change the prompt run id, so
// the run-boundary guards miss it: applying a stale hold snapshot would
// discard the fresh streaming partial (its reset) and reinstate the
// background label over a resumed run, and a stale busy snapshot would clear
// a hold a newer pause raised. Polling paths drop stale snapshots entirely
// and re-check on the next poll. hostSeq absent (older wrapper) → unknown →
// not stale, matching pre-fix behavior.
export function snapshotIsStale(data: { hostSeq?: unknown }, appliedActivitySeq: number): boolean {
  return typeof data.hostSeq === "number"
    && Number.isFinite(data.hostSeq)
    && appliedActivitySeq > data.hostSeq;
}

// #229 review round 4 (P2): the activity watermark alone leaves
// snapshot-vs-snapshot ordering unchecked — with SSE interrupted, two
// overlapping reconciliation requests can resolve out of order (a newer
// snapshot at seq 120 establishes a hold, then a delayed busy snapshot at
// seq 100 passes the unchanged activity watermark and clears it). Each
// polling path tracks the newest hold-relevant snapshot seq it has APPLIED
// (appliedSnapshotSeqRef) and applies the same staleness rule to it before
// mutating hold/transcript state; an accepted snapshot advances the
// watermark (last applied, not running max — same respawn rationale as
// markAppliedActivitySeq). hostSeq absent → unknown → applied, watermark
// untouched.
export function acceptHoldSnapshot(
  data: { hostSeq?: unknown },
  appliedActivitySeq: number,
  appliedSnapshotSeq: number,
): { stale: boolean; seq: number } {
  if (snapshotIsStale(data, appliedActivitySeq)) return { stale: true, seq: appliedSnapshotSeq };
  const hostSeq = typeof data.hostSeq === "number" && Number.isFinite(data.hostSeq)
    ? data.hostSeq
    : null;
  if (hostSeq === null) return { stale: false, seq: appliedSnapshotSeq };
  if (hostSeq < appliedSnapshotSeq) return { stale: true, seq: appliedSnapshotSeq };
  return { stale: false, seq: hostSeq };
}

// Event types whose applied copies advance the staleness watermark: exactly
// the frames that flip the background-hold flag (agent_start, message_*,
// and the pause/terminal agent_end). Same mirror style as the events route's
// OMITTED_EVENT_TYPES.
const ACTIVITY_SEQ_EVENT_TYPES: Record<string, true> = {
  agent_start: true,
  agent_end: true,
  message_start: true,
  message_update: true,
  message_end: true,
};

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

function normalizeQueuedMessages(q?: { steering?: string[]; followUp?: string[] } | null): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [] };
}

// #212: optimistic steer / follow-up lifecycle. A queued message is visible
// in the chat from the send tap (sending), flips to queued on the host's
// admission receipt, to delivered when its user message_end lands, and to
// failed when the queue call rejects (the composer text is restored then).
// The web wrapper rebuilds steer frames field by field, so no client id
// round-trips; receipts and queue state are reconciled by text + kind, and
// prompt-path queued prompts by promptId.
export type QueuedDeliveryKind = "steer" | "followUp";
export type PendingQueuedStatus = "sending" | "queued" | "delivered" | "failed";

export interface PendingQueuedMessage {
  clientId: string;
  promptId?: string;
  kind: QueuedDeliveryKind;
  text: string;
  status: PendingQueuedStatus;
  createdAt: number;
  error?: string;
}

export function createPendingQueuedMessage(
  kind: QueuedDeliveryKind,
  text: string,
  clientId: string,
  promptId?: string,
): PendingQueuedMessage {
  return { clientId, ...(promptId ? { promptId } : {}), kind, text, status: "sending", createdAt: Date.now() };
}

export function transitionPendingQueued(
  list: PendingQueuedMessage[],
  clientId: string,
  status: PendingQueuedStatus,
  error?: string,
  from?: readonly PendingQueuedStatus[],
): PendingQueuedMessage[] {
  // #227: `from` restricts the transition to entries whose CURRENT status is
  // in the allow-list. The admission receipt (HTTP response / host frame) can
  // arrive after message_end already settled the row `delivered`; an
  // unconditional write would resurrect it as `queued`. The predicate applies
  // to BOTH the eligibility check and each mapped entry, so an entry sharing
  // a clientId with an eligible one is never modified by it.
  const eligible = (entry: PendingQueuedMessage) => entry.clientId === clientId
    && (from === undefined || from.includes(entry.status));
  if (!list.some(eligible)) return list;
  return list.map((entry) => eligible(entry)
    ? { ...entry, status, ...(error ? { error } : {}) }
    : entry);
}

export function removePendingQueued(list: PendingQueuedMessage[], clientId: string): PendingQueuedMessage[] {
  return list.some((entry) => entry.clientId === clientId)
    ? list.filter((entry) => entry.clientId !== clientId)
    : list;
}

/** Earliest still-undelivered entry matching text (+ kind when given). */
function firstOpenPending(
  list: PendingQueuedMessage[],
  text: string,
  kind?: QueuedDeliveryKind,
): PendingQueuedMessage | undefined {
  return list.find((entry) => entry.text === text
    && (entry.status === "sending" || entry.status === "queued")
    && (kind === undefined || entry.kind === kind));
}

/** Reconcile optimistic entries against server queue state (queue_update /
 *  get_state / SSE reconnect): entries the server still holds are queued,
 *  entries it no longer holds but that have not been delivered yet stay
 *  visible as sending until their message_end (or a state refresh) settles
 *  them. Server texts with no local entry — of ANY status — are seeded as
 *  recovered queued messages so a page refresh does not lose the queue view.
 *  #227: counting terminal (delivered/failed) rows here too prevents the
 *  seeder from re-creating a `recovered:<kind>:<i>:<text>` clientId that a
 *  settled row already holds, which used to resurrect the settled row (the
 *  by-id transition then matched both entries). */
export function reconcilePendingQueuedWithQueue(
  list: PendingQueuedMessage[],
  queue: QueuedMessages,
): PendingQueuedMessage[] {
  const held: Array<{ kind: QueuedDeliveryKind; text: string }> = [
    ...queue.steering.map((text) => ({ kind: "steer" as const, text })),
    ...queue.followUp.map((text) => ({ kind: "followUp" as const, text })),
  ];
  let next = list;
  for (const entry of list) {
    if ((entry.status === "sending" || entry.status === "queued")
      && held.some((h) => h.kind === entry.kind && h.text === entry.text)) {
      next = transitionPendingQueued(next, entry.clientId, "queued");
    }
  }
  for (let i = 0; i < held.length; i++) {
    const h = held[i];
    // #227: any local row for this kind+text (open OR terminal) counts as
    // "already represented" — seeding a second one would collide the
    // deterministic recovered clientId and resurrect a settled row.
    const already = next.filter((entry) => entry.kind === h.kind && entry.text === h.text).length;
    const want = held.slice(0, i + 1).filter((x) => x.kind === h.kind && x.text === h.text).length;
    if (already < want) {
      const clientId = `recovered:${h.kind}:${i}:${h.text}`;
      next = [...next, createPendingQueuedMessage(h.kind, h.text, clientId)];
      next = transitionPendingQueued(next, clientId, "queued");
    }
  }
  return next;
}

/** Mark the earliest open entry for a delivered user message as delivered. */
export function markPendingQueuedDelivered(
  list: PendingQueuedMessage[],
  text: string,
  promptId?: string,
): PendingQueuedMessage[] {
  const byId = promptId ? list.find((entry) => entry.promptId === promptId
    && (entry.status === "sending" || entry.status === "queued")) : undefined;
  const target = byId ?? firstOpenPending(list, text);
  return target ? transitionPendingQueued(list, target.clientId, "delivered") : list;
}

/** Apply a host `queued_message_status` receipt (by id, else text + kind). */
export function applyQueuedMessageStatus(
  list: PendingQueuedMessage[],
  status: { clientId?: string; promptId?: string; kind: QueuedDeliveryKind; text: string; state: "queued" | "failed"; error?: string },
): PendingQueuedMessage[] {
  const byId = (status.clientId && list.find((e) => e.clientId === status.clientId))
    ?? (status.promptId && list.find((e) => e.promptId === status.promptId))
    ?? firstOpenPending(list, status.text, status.kind);
  if (!byId) return list;
  // #227: a stale frame (clientId/promptId matched a settled row) must be a
  // no-op, not a resurrection; the lookup precedence stays as-is on purpose —
  // falling through to the text match would apply this frame to a different
  // open submission with identical text+kind.
  return transitionPendingQueued(list, byId.clientId, status.state, status.error, ["sending", "queued"]);
}

// §10 wait timers: long `wait` tool calls as an activity SET, not a single
// slot. Host frames (host_wait_tool) carry the owning run's generation
// (`runId`, host-assigned per agent_start) alongside the toolCallId; the
// set is keyed by toolCallId and a wait leaves only on its own `ended`
// frame (matching runId when both sides carry one) or on confirmed
// termination of its run (agent_settled / a poll that proves the host
// idle). agent_end — including willContinue:false — and every prompt_done
// (queued steer/follow-up/slash or the main prompt) are intermediate
// events for a wait: they never clear it, so the rendered elapsed timer,
// derived from the preserved startedAt, never resets mid-run.
export interface ActiveWait {
  toolCallId: string;
  /** Host-stamped start (Unix ms); preserved across duplicate frames. */
  startedAt: number;
  /** Host run generation that owns the wait; absent on legacy hosts. */
  runId?: number;
}

/** Raw get_state entry (host-shaped); validated by sanitizeActiveWaits. */
export type ActiveWaitSnapshot = {
  toolCallId?: unknown;
  startedAt?: unknown;
  runId?: unknown;
};

/** Add a wait. A duplicate frame for the same call keeps the original
 *  startedAt (timer never restarts); a reused toolCallId from a NEW run
 *  supersedes the stale entry for that id. */
export function addActiveWait(
  list: ActiveWait[],
  wait: { toolCallId: string; startedAt: number; runId?: number },
): ActiveWait[] {
  if (!wait.toolCallId || !Number.isFinite(wait.startedAt) || wait.startedAt < 0) return list;
  const existing = list.findIndex((entry) => entry.toolCallId === wait.toolCallId);
  if (existing === -1) return [...list, { ...wait }];
  const current = list[existing];
  if (wait.runId === undefined || current.runId === undefined || current.runId === wait.runId) {
    return list;
  }
  const next = [...list];
  next[existing] = { ...wait };
  return next;
}

/** Remove one wait by its own end. A late end from an old run (runId
 *  differs from the entry's) must not clear a new run's wait; ends from
 *  legacy hosts without a runId fall back to the unique toolCallId. */
export function removeActiveWait(
  list: ActiveWait[],
  end: { toolCallId: string; runId?: number },
): ActiveWait[] {
  if (!list.some((entry) => entry.toolCallId === end.toolCallId
    && (end.runId === undefined || entry.runId === undefined || entry.runId === end.runId))) {
    return list;
  }
  return list.filter((entry) => !(entry.toolCallId === end.toolCallId
    && (end.runId === undefined || entry.runId === undefined || entry.runId === end.runId)));
}

/** Validate a host get_state activeWaits snapshot; malformed entries drop. */
export function sanitizeActiveWaits(snapshot: unknown): ActiveWait[] {
  if (!Array.isArray(snapshot)) return [];
  const waits: ActiveWait[] = [];
  for (const entry of snapshot) {
    if (!entry || typeof entry !== "object") continue;
    const { toolCallId, startedAt, runId } = entry as ActiveWaitSnapshot;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) continue;
    if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt < 0) continue;
    // Dedupe by (toolCallId, runId): the same toolCallId in a new run
    // generation is a distinct wait, not a duplicate (SHOULD-FIX 25).
    // A runId-less entry is a legacy wildcard: it dedupes against any
    // same-id entry, and any entry dedupes against a runId-less one.
    const entryRunId = typeof runId === "number" && Number.isFinite(runId) ? runId : undefined;
    if (waits.some((wait) => wait.toolCallId === toolCallId && (wait.runId === undefined || entryRunId === undefined || wait.runId === entryRunId))) continue;
    waits.push({
      toolCallId,
      startedAt,
      ...(typeof runId === "number" && Number.isFinite(runId) ? { runId } : {}),
    });
  }
  return waits;
}

/** Reconnect recovery: adopt the host's active-wait set (authoritative),
 *  keeping the local startedAt for waits already on screen so a re-attach
 *  never resets an elapsed timer. A non-array snapshot (older host) keeps
 *  the current set untouched. */
export function restoreActiveWaits(current: ActiveWait[], snapshot: unknown): ActiveWait[] {
  if (!Array.isArray(snapshot)) return current;
  const restored = sanitizeActiveWaits(snapshot);
  return restored.map((wait) => {
    const existing = current.find((entry) => entry.toolCallId === wait.toolCallId
      && (wait.runId === undefined || entry.runId === undefined || entry.runId === wait.runId));
    return existing ? { ...wait, startedAt: existing.startedAt } : wait;
  });
}

/** Clear every wait: only for confirmed run termination (agent_settled /
 *  session_settled, or a state poll proving the host idle). */
export function clearActiveWaits(list: ActiveWait[]): ActiveWait[] {
  return list.length === 0 ? list : [];
}

/** agent_settled / session_settled are the lifecycle events that prove the
 *  run ended (#229 E1: the SDK's wire name is session_settled). */
export function applyAgentSettledToWaits(list: ActiveWait[]): ActiveWait[] {
  return clearActiveWaits(list);
}

/** agent_end never clears a wait: willContinue ends continue the run and a
 *  final end still leaves the run until agent_settled / session_settled
 *  confirms it. */
export function applyAgentEndToWaits(
  list: ActiveWait[],
  _event: { willContinue?: unknown },
): ActiveWait[] {
  void _event;
  return list;
}

/** prompt_done never clears a wait: queued steer/follow-up/slash dones
 *  concern only their own prompt, and a main prompt_done can precede a
 *  queued continuation that still holds waits. */
export function applyPromptDoneToWaits(
  list: ActiveWait[],
  _event: Record<string, unknown>,
): ActiveWait[] {
  void _event;
  return list;
}
// State refreshes contain only live SDK entries; merge terminal frames into a bounded history.
const MAX_SUBAGENT_HISTORY = 128;

function mergeSubagentSnapshots(current: SubagentSnapshot[], incoming: SubagentSnapshot[]): SubagentSnapshot[] {
  const byId = new Map(current.map((subagent) => [subagent.id, subagent]));
  for (const subagent of incoming) byId.set(subagent.id, subagent);
  const snapshots = [...byId.values()];
  const active = snapshots
    .filter((subagent) => subagent.status === "pending" || subagent.status === "running")
    .sort((left, right) => left.index - right.index || left.id.localeCompare(right.id));
  const finished = snapshots
    .filter((subagent) => subagent.status !== "pending" && subagent.status !== "running")
    .sort((left, right) => right.lastUpdate - left.lastUpdate || left.id.localeCompare(right.id));
  return [...active, ...finished].slice(0, MAX_SUBAGENT_HISTORY);
}

type ExtensionUiDialogRequest = Extract<
  ExtensionUiRequest,
  { method: "select" | "confirm" | "input" | "editor" | "form" | "ask" | "plan_review" }
>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
};

type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  | { type: "remove"; id: string };

/**
 * Ephemeral idle-recap notice (#175): the session host ran a recap while this
 * session sat idle and pushed the side-turn reply as a "recap" frame
 * (HostRecapFrame). Rendered at the transcript tail only — never journaled
 * client-side, never carried across a session switch.
 */
export interface RecapNotice {
  id: string;
  text: string;
  /** Static-content reports published in this session (#189), oldest first.
   *  Absent when the delivering host carried none (older host or no reports). */
  reports?: HostRecapReport[];
  /** 1-based ordinal of the user turn the recap summarizes (#203).
   *  Absent from older hosts / when the host could not determine it. */
  turn?: number;
}

/**
 * Defensive cleanup of a recap frame's `turn` payload (#203). Only a finite
 * positive safe integer is a usable ordinal; anything else (0, negatives,
 * fractions, NaN/Infinity, strings, missing) degrades to `undefined` so the
 * notice renders with the plain recap label.
 */
export function sanitizeRecapTurn(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Defensive cleanup of a recap frame's `reports` payload (#189). The wire is
 * host-produced but the browser must never throw on a malformed entry: only
 * entries whose `id`, `label` and `publicPath` are all non-empty strings
 * survive (a whitespace-only `label` survives so the renderer can fall back
 * to the id); `createdAt` degrades to "" when it is not a string. Returns
 * `undefined` for a non-array payload or when nothing survives, so a notice
 * without reports stays byte-identical to the pre-#189 shape.
 */
export function sanitizeRecapReports(value: unknown): HostRecapReport[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const reports: HostRecapReport[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { id, label, publicPath, createdAt } = entry as Record<string, unknown>;
    if (typeof id !== "string" || id.length === 0) continue;
    if (typeof label !== "string" || label.length === 0) continue;
    if (typeof publicPath !== "string" || publicPath.length === 0) continue;
    reports.push({ id, label, publicPath, createdAt: typeof createdAt === "string" ? createdAt : "" });
  }
  return reports.length > 0 ? reports : undefined;
}

/**
 * Split a report `publicPath` (`/static/<machineId>/<mappingId>/<entryFile>`)
 * into the mapping id and entry file, percent-decoded for re-encoding by the
 * static-content href helper. Returns `null` for anything not of that shape
 * (the caller then links the publicPath verbatim).
 */
export function recapReportMappingPath(publicPath: string): { mappingId: string; entryFile: string } | null {
  const segments = publicPath.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 4 || segments[0] !== "static") return null;
  try {
    const decoded = segments.map((segment) => decodeURIComponent(segment));
    return { mappingId: decoded[2], entryFile: decoded.slice(3).join("/") };
  } catch {
    return null;
  }
}

/**
 * Append an idle-recap notice (#175), skipping text already on screen. A
 * `recap_redeliver` handshake from ANOTHER tab makes the host re-emit its
 * buffered recap to every subscribed stream, so a tab that already rendered
 * it live must not stack a duplicate (each tab shows a recap exactly once).
 */
export function appendRecapNotice(notices: RecapNotice[], text: string, id: string, reports?: HostRecapReport[], turn?: number): RecapNotice[] {
  if (notices.some((notice) => notice.text === text)) return notices;
  const sanitizedTurn = sanitizeRecapTurn(turn);
  return [
    ...notices,
    {
      id,
      text,
      ...(reports && reports.length > 0 ? { reports } : {}),
      ...(sanitizedTurn !== undefined ? { turn: sanitizedTurn } : {}),
    },
  ];
}

/**
 * Split recap notices into the visible window and the hidden overflow (#203).
 * Collapsed, only the newest `limit` notices show — older recaps are the
 * collapsed portion. Expanded (or at/below the limit) shows every notice in
 * arrival order. Never mutates the input array.
 */
export function partitionRecapNotices(
  notices: RecapNotice[],
  expanded: boolean,
  limit = 3,
): { visible: RecapNotice[]; overflowCount: number } {
  const overflowCount = Math.max(0, notices.length - limit);
  if (expanded || overflowCount === 0) return { visible: notices, overflowCount };
  return { visible: notices.slice(notices.length - limit), overflowCount };
}

export type AgentPhase =
  | { kind: "waiting_model"; admittedAt?: number | null; waitStartedAt?: number | null }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string }[] }
  /** #229 E4: the model stopped but the run is still held (stop-hook judge,
   *  background jobs, settle hops) until session_settled lands. */
  | { kind: "finishing" }
  | null;

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}


export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; prompt?: string; action?: "openSessionStats" };

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  onAgentEnd?: () => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  /** Relayed from the server's "session_renamed" event (issue #20 auto-title) — the sidebar row and any locally-cached name must refresh without a manual reload. */
  onSessionRenamed?: (title: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsPanelOpen?: () => void;
  setToolPreset?: (preset: "none" | "default" | "full") => void;
}

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
// #228 R5: how long the event stream stays open after a run settles before an
// idle check closes it. While the stream is still healthy the next send skips
// the durable resync entirely (ensureEventsConnected's fast path); once this
// grace expires and the stream closes, the next send must first reconnect and
// re-load the anchored journal window before its prompt is admitted — seconds
// of pre-send latency on long sessions. 30 s was shorter than a normal
// read/think pause, so nearly every follow-up paid that resync. 5 min keeps
// the stream live through typical pauses while staying inside the host's idle
// reaper window (default 10 min, activity-based), so the host is still warm.
// A send after a genuinely long idle still resyncs — correct, the transcript
// must catch up — but that is now the rare case, and the resync's own delta
// walk keeps the reload incremental. Operators who shorten the reaper window
// below this grace (OMP_WEB_HOST_IDLE_MS) are covered by the spawn-free
// reap gate in failAndResync (#228 review P2): a host confirmed reaped while
// the page is settled is NOT respawned until the next explicit send.
const EVENT_STREAM_IDLE_GRACE_MS = 300_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
const CONTEXT_USAGE_REFRESH_MS = 1000;
const BASH_STATE_RECONCILE_MS = 1_000;
// Must exceed the server-side host cold-start budget (connectToHostWithRetry,
// lib/session-host-transport.ts:437, 30 s) plus margin for SSE route overhead.
// A 5 s timeout fired before an idle-reaped host could respawn, causing the
// first message after idle to fail with EventStreamConnectionError (#122);
// #204 raised both budgets after a 15 s cold start raced the old 15 s/20 s pair.
const EVENT_STREAM_CONNECT_TIMEOUT_MS = 40_000;
// Pre-boundary SSE frames buffer until the journal window installs. The
// buffer is bounded; on overflow the connection is torn down and re-spliced
// (the journal holds every durable entry — nothing is silently dropped).
const MAX_LIVE_EVENT_BUFFER = 2000;
// Delay before a failed stream hands over to the resync coordinator (#176):
// gives an idle-reaped host a moment to respawn before the retry connect.
const EVENT_STREAM_RESYNC_DELAY_MS = 1_000;
const MAX_NOTICES = 5;
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_EXIT_ANIMATION_MS = 180;
// Upward scroll keys: an upward press is immediate human intent that cancels
// auto-follow even during the library's transient resize-guard window (when a
// keyboard-induced scroll event could otherwise be ignored). Downward/space keys
// are left to the library's own scroll handling.
const UPWARD_SCROLL_KEYS: Record<string, true> = { ArrowUp: true, PageUp: true, Home: true };

type EventStreamConnectionStatus = "connected" | "closed";

type EventStreamConnectionResult = {
  status: EventStreamConnectionStatus;
  source: EventSource;
  /** Atomic journal/live splice point carried by the connected frame (#99). */
  historyBoundary: HistoryBoundary | null;
};

type EventStreamConnectionAttempt = {
  source: EventSource;
  promise: Promise<EventStreamConnectionResult>;
  pending: boolean;
  /** Connect generation this attempt belongs to; stale callbacks are ignored. */
  generation: number;
  /** Attempt-local splice point from the connected frame. Commits to the
   *  global boundary only after the anchored journal load installs (#176). */
  boundary: HistoryBoundary | null;
  /** Latch: this attempt's buffer was released (or discarded) exactly once. */
  released: boolean;
};

// Frontend mirror of isHostHistoryBoundary (#176): lib/session-host-protocol.ts
// stays server-side (wire module), so the client carries its own shape check.
// A connected frame only provides a usable splice point when it has the FULL
// boundary shape; anything else fails the attempt closed.
function isEventStreamHistoryBoundary(value: unknown): value is HistoryBoundary {
  if (typeof value !== "object" || value === null) return false;
  const boundary = value as Record<string, unknown>;
  if (typeof boundary.seq !== "number" || !Number.isFinite(boundary.seq)) return false;
  const journal = boundary.journal;
  if (typeof journal !== "object" || journal === null) return false;
  const anchor = journal as Record<string, unknown>;
  return (anchor.lastEntryId === null || typeof anchor.lastEntryId === "string")
    && (anchor.leafId === null || typeof anchor.leafId === "string")
    && typeof anchor.entryCount === "number" && Number.isFinite(anchor.entryCount)
    && typeof anchor.sizeBytes === "number" && Number.isFinite(anchor.sizeBytes)
    && typeof anchor.mtimeMs === "number" && Number.isFinite(anchor.mtimeMs);
}

class EventStreamConnectionError extends Error {
  constructor(public readonly status: Exclude<EventStreamConnectionStatus, "connected">) {
    super("Failed to connect to the agent event stream. Please try again.");
    this.name = "EventStreamConnectionError";
  }
}

/**
 * #228 review P2: should a lost event stream reconnect right now?
 * The extended idle grace (EVENT_STREAM_IDLE_GRACE_MS) can outlive a
 * shortened host idle window (`OMP_WEB_HOST_IDLE_MS`): the reaped wrapper's
 * death frame closes the stream, and blindly resyncing would let the events
 * route spawn a fresh host on every idle cycle until the grace expires —
 * defeating the configured idle policy. When the page is settled, confirm
 * the host state with a spawn-free probe first (GET /api/agent/[id] only
 * re-attaches a live host, never spawns): a confirmed "no host running"
 * leaves the stream closed, and the next send re-attaches or respawns
 * explicitly through the pre-send path. Anything else — an active local
 * view, a live host, a failed/ambiguous probe — keeps the immediate
 * handover, so recovery during runs and from unexpected disconnects is
 * unchanged.
 *
 * `established` (#228 review round 2) narrows the gate to streams whose
 * durable window is on screen — ones whose death frame can only be an idle
 * reap. A loss before any durable window exists is still the initial attach
 * (bootstrap saw a live host that died before `connected`): suppressing there
 * strands the conversation with neither journal history nor a scheduled
 * retry, because the bootstrap `running` branch only clears the loading latch
 * when the coordinator installs nothing. Initial-attach losses always hand
 * over, without even paying for a probe.
 *
 * Round-3: "window on screen" is a PAGE-life fact, not an attempt-life one.
 * `attempt.released` alone starts false on every reattach, so a reconnect
 * onto an already-installed window whose events route keeps failing (e.g.
 * HTTP 500 while a foreign CLI holds the session lease) would take the
 * unconditional hand-over every second indefinitely; the caller therefore
 * feeds the established flag from the committed durable window as well, so
 * reattachments keep the probe gate that ends a persistent-lease retry loop.
 */
export async function streamLossNeedsImmediateResync(
  locallyRunning: boolean,
  probe: () => Promise<{ ok: boolean; json: () => Promise<{ running?: boolean }> }>,
  established = true,
): Promise<boolean> {
  if (!established) return true;
  if (locallyRunning) return true;
  try {
    const res = await probe();
    if (!res.ok) return true;
    const data = await res.json();
    return data.running !== false;
  } catch {
    return true;
  }
}

// Unique across tabs and page lives. crypto.randomUUID needs a secure context
// and omp-web is also served over plain HTTP on the LAN, hence the fallback.
function createClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * A queued steer / follow-up is acknowledged by its HTTP response alone: the
 * server awaits the queue call and no prompt_done / prompt_error follows, so
 * waiting for a turn event would leave its draft pending for good (#88). The
 * first send of a new conversation may have rekeyed the composer to the session
 * id meanwhile, so the submission is looked up under both keys.
 */
function confirmQueuedDraft(sessionId: string, draftKey: string | undefined, message: string): void {
  if (!draftKey || !message.trim()) return;
  confirmDraft(draftKey, message);
  if (sessionId !== draftKey) confirmDraft(sessionId, message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      if (state.visible.some((notice) => notice.exiting) || state.visible.length >= MAX_NOTICES) {
        return {
          visible: state.visible.some((notice) => notice.exiting)
            ? state.visible
            : markOldestNoticeExiting(state.visible),
          pending: [...state.pending, action.notice],
        };
      }
      return { ...state, visible: [...state.visible, action.notice] };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

export type RefreshErrorState = { count: number; message: string };

function extractMessageText(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object"
        && (block as { type?: string }).type === "text"
        && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "")
    .filter(Boolean)
    .join("\n");
}

function imageSignature(block: unknown): string {
  if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image") return "";
  const source = (block as { source?: unknown }).source;
  if (source && typeof source === "object") {
    const src = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
    return [
      src.type === "url" ? "url" : "base64",
      typeof src.media_type === "string" ? src.media_type : "",
      typeof src.data === "string" ? src.data : "",
      typeof src.url === "string" ? src.url : "",
    ].join(":");
  }
  const flat = block as { data?: unknown; mimeType?: unknown };
  return [
    "base64",
    typeof flat.mimeType === "string" ? flat.mimeType : "",
    typeof flat.data === "string" ? flat.data : "",
    "",
  ].join(":");
}

function userMessageKey(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return JSON.stringify({ text: content, images: [] });
  if (!Array.isArray(content)) return JSON.stringify({ text: "", images: [] });
  return JSON.stringify({
    text: extractMessageText(message),
    images: content.map(imageSignature).filter(Boolean),
  });
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  restoreSubmission: (text: string, images?: Array<{ data: string; mimeType: string }>, targetDraftKey?: string) => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

export interface SessionUploadResult {
  files: Array<{ name: string; path: string; size: number }>;
  errors?: Array<{ name: string; error: string }>;
}

type SelectedModel = { provider: string; modelId: string };
type ModelEntry = { id: string; name: string; provider: string };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  roles?: ModelRoleAssignment[];
  hiddenModelCount?: number;
  /** Per-provider split of the models the `enabledModels` allow-list hides (#147). */
  hiddenByProvider?: { provider: string; hidden: number; visible: number }[];
  modelError?: string;
  modelScopeWarnings?: string[];
};

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

/**
 * The POST /api/agent/new body for a deferred new session (issue #172).
 * Only explicit user overrides ride along: with a composer pick, provider +
 * modelId travel together so the host starts on that model via --model; with
 * no pick neither is sent and the server resolves the configured
 * modelRoles.default. The route rejects a half-sent pick (provider XOR
 * modelId), so the pair is never split.
 */
export function buildNewSessionRequestBody(
  cwd: string,
  overrides: {
    toolNames: string[];
    selectedModel: SelectedModel | null;
    selectedThinkingLevel?: Exclude<ThinkingLevelOption, "auto"> | null;
  },
): {
  cwd: string;
  type: "ensure_session";
  toolNames: string[];
  provider?: string;
  modelId?: string;
  thinkingLevel?: Exclude<ThinkingLevelOption, "auto">;
} {
  const { toolNames, selectedModel, selectedThinkingLevel } = overrides;
  return {
    cwd,
    type: "ensure_session",
    toolNames,
    ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
    ...(selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
  };
}

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked, onSessionRenamed,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
  } = opts;

  const isNew = session === null && newSessionCwd !== null;
  const { user: webUser } = useWebUser();

  const initialHistoryRef = useRef<{ sessionId: string | null; user: string | null; snapshot: HistoryWindowSnapshot | null }>({ sessionId: null, user: null, snapshot: null });
  // #99: a cached journal window renders synchronously on a warm refresh —
  // the initial view is always the most recent INITIAL_HISTORY_WINDOW durable
  // messages even when older pages are cached (those serve later clicks).
  // Scope is machine/user/session; the anchor inside versions it. The lookup
  // re-runs when the web user resolves (anonymous → named) so a named user's
  // cache is never missed and another user's window never leaks across.
  const webUsername = webUser?.username ?? null;
  if (initialHistoryRef.current.sessionId !== (session?.id ?? null) || initialHistoryRef.current.user !== webUsername) {
    initialHistoryRef.current = {
      sessionId: session?.id ?? null,
      user: webUsername,
      snapshot: session
        ? readHistoryCache(typeof localStorage === "undefined" ? null : localStorage, webUsername, session.id)
        : null,
    };
  }
  const cachedWindow = initialHistoryRef.current.snapshot;
  const cachedTail = cachedWindow
    ? {
        messages: cachedWindow.messages.slice(-INITIAL_HISTORY_WINDOW),
        entryIds: cachedWindow.entryIds.slice(-INITIAL_HISTORY_WINDOW),
      }
    : null;
  // The button must appear whenever durable entries precede the shown tail —
  // including a warm mount whose cache holds only the tail itself.
  const cachedHasEarlier = cachedWindow
    ? cachedWindow.hasEarlier || cachedWindow.anchor.entryCount > (cachedTail?.entryIds.length ?? 0)
    : false;

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew && !cachedTail);
  const [error, setError] = useState<string | null>(null);
  // Non-blocking background-refresh failure indicator (#100).
  const [refreshError, setRefreshError] = useState<RefreshErrorState | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  // Transcript state (#124): ONE state object — messages = durable journal
  // window followed by the live not-yet-durable tail; entryIds is PARALLEL TO
  // THE DURABLE PREFIX ONLY, so state alone distinguishes durable from live.
  const [transcript, setTranscript] = useState<{ messages: AgentMessage[]; entryIds: string[] }>({
    messages: cachedTail?.messages ?? [],
    entryIds: cachedTail?.entryIds ?? [],
  });
  const { messages, entryIds } = transcript;
  const [streamState, dispatch] = useReducer(streamReducer, { isStreaming: false, streamingMessage: null });
  const [agentRunning, setAgentRunning] = useState(false);
  // #229 E3 / review round 2: the run is held in the BACKGROUND — a genuine
  // hold the SDK signals live (agent_end awaitingAsyncWork) or a snapshot
  // proves (hasPendingAsyncWork && !isSettled). Not "subagents happen to be
  // running", which also holds while the main agent executes tools.
  const [backgroundHold, setBackgroundHold] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  const [hiddenModelCount, setHiddenModelCount] = useState<number | undefined>(undefined);
  const [hiddenByProvider, setHiddenByProvider] = useState<{ provider: string; hidden: number; visible: number }[] | undefined>(undefined);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [modelRoles, setModelRoles] = useState<ModelRoleAssignment[]>([]);
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  // #186: null = "server state not loaded yet". The composer renders a
  // neutral placeholder for null instead of a browser-guessed default
  // ("auto"/"default") that could contradict the eventual session config.
  // Existing sessions fill these from the journal/live state; new chats
  // from the conversation-config snapshot (see the startup effect below).
  const [thinkingLevel, setThinkingLevel] = useState(null as ThinkingLevelOption | null);
  const [toolPreset, setToolPreset] = useState(null as "none" | "default" | "full" | null);
  const [retryInfo, setRetryInfo] = useState(null as { attempt: number; maxAttempts: number; errorMessage?: string } | null);
  // #138: cross-model retry fallback (retry.fallbackChains) is user-visible —
  // the turn silently continued on another model before this banner existed.
  const [fallbackInfo, setFallbackInfo] = useState<FallbackBanner | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  // TUI parity: the host's meter keeps its last reading between turns, so this
  // is only cleared by a session switch (this hook's lifetime), never on idle.
  const [tokensPerSecond, setTokensPerSecond] = useState<number | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  // #186 feature B: latest server-owned wait stamps (host stamps in
  // host_wait_timing frames / get_state). The host frame for a transition
  // lands BEFORE the SDK frame that caused it, so phase setters below stamp
  // the new segment immediately; state snapshots resync on (re)attach.
  const waitTimingRef = useRef({ admittedAt: null as number | null, waitStartedAt: null as number | null });
  const syncWaitTiming = (admittedAt: number | null, waitStartedAt: number | null) => {
    waitTimingRef.current = { admittedAt, waitStartedAt };
  };
  const waitingModelPhase = (): AgentPhase => ({
    kind: "waiting_model",
    admittedAt: waitTimingRef.current.admittedAt,
    waitStartedAt: waitTimingRef.current.waitStartedAt,
  });
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  // #175 idle recaps: ephemeral transcript-tail notices. ChatWindow is keyed
  // per session (AppShell sessionKey), so every session switch remounts this
  // hook and starts empty; the session-load effect clears defensively.
  const [recapNotices, setRecapNotices] = useState<RecapNotice[]>([]);
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialog, setExtensionDialog] = useState<ExtensionUiDialogRequest | null>(null);
  const [extensionCustomUi, setExtensionCustomUi] = useState<ExtensionUiCustomRequest | null>(null);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });
  // #212 optimistic steer / follow-up entries (chat-visible, not journaled
  // until delivered). Also seeded from server queue state on refresh.
  const [pendingQueuedMessages, setPendingQueuedMessages] = useState<PendingQueuedMessage[]>([]);
  // §10 long `wait` tools in flight, keyed by toolCallId + owning run.
  // The set is cleared only by a wait's own ended frame or confirmed run
  // termination; agent_end / prompt_done never clear it.
  const [activeWaits, setActiveWaits] = useState<ActiveWait[]>([]);
  // Earliest active wait, for consumers that only need the single-slot view.
  const longWait = activeWaits[0] ?? null;
  // #212 Smart TODO state-changed epoch; ChatWindow folds it into the
  // panel refetch signal so an answer refreshes panels immediately.
  const [smartTodoSignal, setSmartTodoSignal] = useState(0);
  const pendingQueuedRef = useRef<PendingQueuedMessage[]>([]);
  pendingQueuedRef.current = pendingQueuedMessages;
  // #212: delivered / failed optimistic rows are transient — the journal
  // copy now renders in the transcript, and failures also restore the text
  // to the composer plus a notice — so drop the optimistic row shortly after.
  useEffect(() => {
    const timers: number[] = [];
    for (const [status, delayMs] of [["delivered", 1500], ["failed", 4000]] as const) {
      const ids = new Set(pendingQueuedMessages.filter((entry) => entry.status === status).map((entry) => entry.clientId));
      if (ids.size === 0) continue;
      timers.push(window.setTimeout(() => {
        setPendingQueuedMessages((current) => current.filter((entry) => !ids.has(entry.clientId)));
      }, delayMs));
    }
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, [pendingQueuedMessages]);
  const [subagents, setSubagents] = useState<SubagentSnapshot[]>([]);
  const [planMode, setPlanMode] = useState<WebPlanModeInfo | null>(null);
  const [goal, setGoal] = useState<GoalModeState | null>(null);
  // Brand-new chats have no host state to wait for (create works at once);
  // existing sessions load until the first get_state / goal_updated lands.
  const [goalLoading, setGoalLoading] = useState(!isNew);
  // Mirror host-published goal state (get_state / goal_updated). A malformed
  // payload normalizes to undefined and keeps the previous value; a valid
  // null clears it. This is the only path that changes `goal` besides a
  // successful `goal` command, so agent-side goal changes (the `goal`
  // tool) and reloads land here too.
  const applyGoalFromState = (state?: AgentStateResponse | null) => {
    setGoalLoading(false);
    const next = normalizeGoalState(state?.goal);
    if (next !== undefined) setGoal(next);
  };
  const [historyHasEarlier, setHistoryHasEarlier] = useState(cachedHasEarlier);
  const [historyLoading, setHistoryLoading] = useState(false);
  // --- #104 outline + historic around-view state ---
  const [outline, setOutline] = useState<SessionOutlineEntry[]>([]);
  const [outlineUserMessages, setOutlineUserMessages] = useState(0);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  // A finite historic around-window rendered ABOVE the live canonical state.
  // While it is present the live messages/SSE/drafts keep advancing underneath
  // untouched; the shown transcript is the overlay, never a live/historic splice.
  const [historyOverlay, setHistoryOverlay] = useState<HistoryOverlaySnapshot | null>(null);
  const [historyTargetEntryId, setHistoryTargetEntryId] = useState<string | null>(null);
  const [historyNavigationLoading, setHistoryNavigationLoading] = useState(false);
  const [historyNavigationError, setHistoryNavigationError] = useState<string | null>(null);
  const historyBrowsing = historyOverlay !== null;
  // Synchronous mirrors for the latest-click-wins / scope race guards (#104).
  const entryIdsRef = useRef<string[]>(entryIds);
  entryIdsRef.current = entryIds;
  const historyOverlayRef = useRef<HistoryOverlaySnapshot | null>(null);
  historyOverlayRef.current = historyOverlay;
  const historyBrowsingRef = useRef(false);
  historyBrowsingRef.current = historyBrowsing;
  const historyNavGenRef = useRef(0);
  const outlineGenRef = useRef(0);
  const outlineInFlightRef = useRef(false);
  const outlineAnchorRef = useRef<JournalAnchor | null>(null);
  const outlineLeafRef = useRef<string | null>(null);
  const historyNavAbortRef = useRef<AbortController | null>(null);
  const outlineDirtyRef = useRef(false);
  // Set by a loader immediately before it installs a fetched earlier page; the
  // prepend layout effect consumes it on THAT commit (not on unrelated live
  // growth during the fetch await). Stable visible-entry anchor + distance fallback.
  const prependAnchorRef = useRef<{ entryId: string | null; offset: number; distance: number } | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const eventSourceSessionIdRef = useRef<string | null>(null);
  const eventConnectionAttemptRef = useRef<EventStreamConnectionAttempt | null>(null);
  // #176 per-tab reconnect coordinator state: every connect bumps the
  // generation so stale source callbacks become no-ops; the resync
  // single-flight/trailing refs dedupe concurrent triggers.
  const eventAttemptGenerationRef = useRef(0);
  const eventResyncInFlightRef = useRef<Promise<boolean> | null>(null);
  const eventResyncTrailingRef = useRef(false);
  const scheduleEventResyncRef = useRef<(sid: string) => void>(() => {});
  const eventStreamGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventStreamGraceGenerationRef = useRef(0);
  const eventStreamGraceActiveRef = useRef(false);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  // Journal window bookkeeping (#99). windowRef is the durable slice on
  // screen (cached pages included); everything past it is the live tail.
  const windowRef = useRef<HistoryWindowSnapshot | null>(cachedTail && cachedWindow
    ? {
        ...cachedWindow,
        messages: cachedTail.messages,
        entryIds: cachedTail.entryIds,
        hasEarlier: cachedHasEarlier,
        // The shown tail's head, not the full cache's — "Load earlier" pages
        // from exactly what is on screen.
        headEntryId: cachedTail.entryIds[0] ?? cachedWindow.headEntryId,
      }
    : null);
  // Tracks under which user the on-screen window was cache-adopted vs a
  // network install (null = network) — lets a late-resolving web user
  // swap an anonymous cache hit for their own, never over server content.
  const cacheBootedUserRef = useRef<string | null>(cachedTail ? webUsername : null);
  // Cache provenance of the on-screen window, INDEPENDENT of the nullable
  // username (#228 review round 5): webUsername is null while
  // /api/auth/web-me is pending or failed, and readHistoryCache explicitly
  // supports that anonymous scope, so cacheBootedUserRef===null means both
  // "network window" and "anonymous cache window". This flag carries the
  // provenance alone: true while the window came only from the localStorage
  // cache (any scope), cleared by every network install.
  const cacheOnlyWindowRef = useRef<boolean>(cachedTail !== null);
  const historyBoundaryRef = useRef<HistoryBoundary | null>(null);
  const liveEventBufferRef = useRef<AgentEvent[] | null>(null);
  const historyLoadGenRef = useRef(0);
  const webUsernameRef = useRef<string | null>(null);
  webUsernameRef.current = webUsername;
  const agentRunningRef = useRef(false);
  const sdkAgentActiveRef = useRef(false);
  // #229 review round 3 (finding 1): ring seq of the newest hold-relevant
  // activity ACTUALLY APPLIED by handleAgentEvent (see snapshotIsStale).
  // Guards the polling paths against a slow get_state response whose
  // snapshot predates activity the client already rendered.
  const appliedActivitySeqRef = useRef(0);
  // #229 review round 4 (P2): ring seq of the newest hold-relevant SNAPSHOT
  // actually applied by a polling path (see acceptHoldSnapshot). Ordered
  // against SSE activity by appliedActivitySeqRef; ordered snapshot-vs-
  // snapshot by this one, so a delayed response from an overlapping poll
  // round can never undo a hold a newer applied snapshot established.
  const appliedSnapshotSeqRef = useRef(0);
  // #229 review round 5 (P2): bumped whenever a resync (or a session mount)
  // re-anchors the two watermarks to a host's seq domain. Each polling
  // request captures this BEFORE issuing the fetch; if the value changed by
  // the time the response lands, the snapshot came from a REPLACED host —
  // the host ring restarts at zero, so its (possibly larger, definitely
  // unrelated) hostSeq would sail past the freshly re-anchored watermark
  // and poison it, rejecting every genuine snapshot until it caught up or
  // another resync occurred. A response crossing a committed generation
  // change is dropped regardless of hostSeq.
  const resyncGenerationRef = useRef(0);
  const rpcPromptPendingRef = useRef(false);
  const notifiedPromptRunIdRef = useRef(-1);
  // #229 review round 2 (finding 5): whether the CURRENT stage already ran its
  // completion notification. prompt_done notifies first on an ordinary prompt
  // and its settle frames follow; without this marker session_settled would
  // notify a second time. Reset on every genuinely new stage (agent_start,
  // local send) so extension-injected runs notify independently.
  const stageNotifiedRef = useRef(false);
  const bashRunningRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const newSessionPromotedRef = useRef(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(null);
  const thinkingLevelOverrideRef = useRef<Exclude<ThinkingLevelOption, "auto"> | null>(null);
  // #186: set once a real tool list has been loaded or the user picked a
  // preset, so the new-chat snapshot seeding never overwrites either.
  const toolPresetTouchedRef = useRef(false);
  const promptRunIdRef = useRef(0);
  const contextUsageRequestIdRef = useRef(0);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  // Composer submissions the server has not confirmed yet (#88). ChatInput keeps
  // each one as a pending draft. Every prompt carries a client-generated
  // promptId that the server echoes in its prompt_done / prompt_error, so only
  // the event with a submission's own id confirms or restores it: another tab's
  // prompt, a queued slash command, a stale event or an event without an id (an
  // older remote) never touches a draft that is not theirs. inFlightPromptRef
  // is this hook's main prompt, with the images the tracker does not keep, for
  // its own prompt_error to give back to the composer.
  const [submissions] = useState(createSubmissionTracker);
  const inFlightPromptRef = useRef<{ promptId: string; message: string; images?: AttachedImage[] } | null>(null);
  const modelSwitchPendingRef = useRef(false);
  // Synchronous mirrors for loadSession's failure routing (#100): a
  // turn-completion refresh can reject before React commits the rendered
  // messages/streaming state, and a stale "nothing rendered" read would wipe
  // the view. Updated during render and on every failure/success below.
  const hasRenderedContentRef = useRef(false);
  const refreshErrorRef = useRef<RefreshErrorState | null>(null);
  hasRenderedContentRef.current = data !== null || messages.length > 0 || streamState.isStreaming || agentRunning || bashRunning;
  // Latest-wins history refresh bookkeeping (#124): historyRefreshSeq counts
  // requests; historyInstalledSeq tracks the newest response already
  // installed, so an older late response can never overwrite a newer window.
  // Single-flight coalescing lives in the per-session coalescer below.
  const historyRefreshSeqRef = useRef(0);
  const historyInstalledSeqRef = useRef(0);

  // --- #104 follow controller: use-stick-to-bottom is the sole follow engine ---
  // ResizeObserver tracks ALL transcript growth (stream/media/tools); the
  // library cancels its own animation on any upward human scroll (wheel,
  // touch, scrollbar, and the scroll events they emit). Upward keyboard intent
  // is supplemented below for immediacy.
  // No custom acceleration/two-screen gestures; reduced motion goes instant.
  const reducedMotion = useReducedMotion();
  const followMotion = reducedMotion ? "instant" as const : "smooth" as const;
  const stick = useStickToBottom({ initial: "instant", resize: followMotion });
  // Destructure the library's stable members so callback deps stay stable (the
  // whole `stick` object is recreated each render; its members are memoized).
  const { scrollRef: scrollContainerRef, contentRef: scrollContentRef, state: stickState, stopScroll, scrollToBottom } = stick;
  // Follow mode is the library's lock state (escape-aware), not a raw geometry
  // measurement: an upward human scroll escapes the lock, returning to the
  // bottom re-locks. Explicit pause/resume drive the same lock.
  // Use the INTERNAL lock, not the returned isAtBottom (which ORs in
  // isNearBottom): otherwise pausing while parked near the bottom would read
  // as still-following and the toggle could never resume. Every lock mutation
  // also updates React state, so this re-renders reactively.
  // A detached historic overlay never claims follow, even if the library's
  // shrink-relock fires while browsing (guarded below).
  const autoFollow = !historyBrowsing && stickState.isAtBottom;
  const autoFollowRef = useRef(autoFollow);
  autoFollowRef.current = autoFollow;
  const pauseAutoFollow = useCallback(() => {
    stopScroll();
  }, [stopScroll]);
  const resumeAutoFollow = useCallback(() => {
    void scrollToBottom(followMotion);
  }, [scrollToBottom, followMotion]);
  // Toggling follow ON while browsing history returns to the live tail first.
  const handleReturnToLatestRef = useRef<(() => Promise<void>) | null>(null);
  const toggleAutoFollow = useCallback(() => {
    if (autoFollowRef.current) {
      pauseAutoFollow();
      return;
    }
    if (historyBrowsingRef.current) {
      void handleReturnToLatestRef.current?.();
      return;
    }
    resumeAutoFollow();
  }, [pauseAutoFollow, resumeAutoFollow]);
  // The transcript actually on screen: the historic overlay while browsing,
  // otherwise the live canonical window. Live state keeps advancing underneath.
  const shownMessages = historyOverlay ? historyOverlay.messages : messages;
  const shownEntryIds = historyOverlay ? historyOverlay.entryIds : entryIds;

  // The library re-locks on content/viewport shrink near the bottom. While a
  // historic overlay is shown that lock must not survive: drop it through the
  // library's own stopScroll (no second scroll writer). Lock mutations update
  // React state, so this re-runs on every relock attempt during browsing.
  useLayoutEffect(() => {
    if (historyBrowsing && stickState.isAtBottom) stopScroll();
  }, [historyBrowsing, stickState.isAtBottom, stopScroll]);

  // #201: app-side scroll-to-bottom resume. The library's own re-lock
  // (<=70 px) runs behind a resizeDifference guard that streaming growth
  // keeps tripping, so scrolling back to the bottom while tokens stream
  // looks broken. This listener bypasses that guard: a downward scroll
  // that enters the bottom zone resumes follow through resumeAutoFollow
  // (the library stays the only scroll animator). The direction gate
  // (scrollTop must increase) prevents false triggers from pausing while
  // parked at the bottom or from streaming growth moving the bottom away
  // under a stationary viewport; upward wheel escape is the hysteresis.
  // Historic browsing never resumes live follow.
  const lastFollowScrollTopRef = useRef<number | null>(null);
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      // The container mounts only after the initial load (ChatWindow returns
      // early while loading), so the first effect pass may see no node.
      // The effect re-runs when `loading` clears (dep below); if it still
      // somehow has no node, a later render will re-run it again.
      return;
    }
    return attach(container);
    function attach(el: HTMLElement) {
      let raf = 0;
      const onScroll = () => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          const cur = scrollContainerRef.current;
          if (!cur) return;
          const top = cur.scrollTop;
          const prev = lastFollowScrollTopRef.current;
          lastFollowScrollTopRef.current = top;
          if (prev === null || top <= prev) return;
          if (autoFollowRef.current || historyBrowsingRef.current) return;
          if (cur.scrollHeight - top - cur.clientHeight <= 80) {
            resumeAutoFollow();
          }
        });
      };
      el.addEventListener("scroll", onScroll, { passive: true });
      return () => {
        cancelAnimationFrame(raf);
        el.removeEventListener("scroll", onScroll);
      };
    }
  }, [scrollContainerRef, resumeAutoFollow, loading]);

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;

  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew ? (newSessionModel ?? newSessionDefaultModel) : currentModel;

  const sessionStats = useMemo(() => {
    if (sessionStatsOverride) {
      return { ...sessionStatsOverride, totalActiveMs: data?.totalActiveMs };
    }
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResults = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      const u = (msg as import("@/lib/types").AssistantMessage).usage;
      toolCalls += (msg as import("@/lib/types").AssistantMessage).content.filter((c) => c.type === "toolCall").length;
      if (!u) continue;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    if (tokens.total === 0 && messages.length === 0 && outlineUserMessages === 0) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      userMessages: Math.max(userMessages, outlineUserMessages),
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: messages.length,
      tokens,
      cost,
      totalActiveMs: data?.totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, outlineUserMessages, contextUsage, data?.filePath, data?.totalActiveMs, session?.id, session?.name]);

  const persistWindowCache = useCallback((sid: string) => {
    const windowState = windowRef.current;
    if (!windowState) return;
    writeHistoryCache(
      typeof localStorage === "undefined" ? null : localStorage,
      webUsernameRef.current,
      sid,
      windowState,
    );
  }, []);

  // Explicit installs (bootstrap, branch navigation, compaction): the fresh
  // durable window REPLACES the transcript — the old branch's live tail must
  // never leak across a scope change. Background refreshes use
  // applyRefreshedWindow instead (live tail reconciled by content key).
  const installDurableWindow = useCallback((sid: string, snapshot: HistoryWindowSnapshot) => {
    windowRef.current = snapshot;
    cacheBootedUserRef.current = null;
    cacheOnlyWindowRef.current = false;
    setTranscript({ messages: snapshot.messages, entryIds: snapshot.entryIds });
    setHistoryHasEarlier(snapshot.hasEarlier);
    persistWindowCache(sid);
  }, [persistWindowCache]);

  // Background refresh install (#124): the durable part is exactly the
  // snapshot, so windowRef/cache update synchronously; the functional
  // setTranscript updater stays PURE (StrictMode-safe) and reconciles the
  // live tail against the current state via applyRefreshedWindow.
  const applyWindowRefresh = useCallback((sid: string, snapshot: HistoryWindowSnapshot) => {
    windowRef.current = snapshot;
    cacheBootedUserRef.current = null;
    cacheOnlyWindowRef.current = false;
    setTranscript((prev) => applyRefreshedWindow(prev.messages, prev.entryIds, snapshot.messages, snapshot.entryIds));
    setHistoryHasEarlier(snapshot.hasEarlier);
    persistWindowCache(sid);
  }, [persistWindowCache]);

  // The web user may resolve AFTER mount (anonymous first render). When the
  // scope changes, adopt that user's cached window if nothing has loaded yet
  // — never over server-fetched content, never across users mid-view.
  const hydratedUserRef = useRef<string | null>(webUsername);
  useEffect(() => {
    if (hydratedUserRef.current === webUsername) return;
    hydratedUserRef.current = webUsername;
    const sid = sessionIdRef.current;
    if (!sid || data !== null) return;
    // A network window already landed, or the cache belongs to this same user:
    // nothing to swap. Only a cache-derived window from a DIFFERENT (anonymous)
    // scope may be replaced when the real user resolves.
    if (windowRef.current !== null && cacheBootedUserRef.current === webUsername) return;
    const snapshot = readHistoryCache(typeof localStorage === "undefined" ? null : localStorage, webUsername, sid);
    if (!snapshot) return;
    const tailMessages = snapshot.messages.slice(-INITIAL_HISTORY_WINDOW);
    const tailIds = snapshot.entryIds.slice(-INITIAL_HISTORY_WINDOW);
    const hasEarlier = snapshot.hasEarlier || snapshot.anchor.entryCount > tailIds.length;
    windowRef.current = { ...snapshot, messages: tailMessages, entryIds: tailIds, hasEarlier, headEntryId: tailIds[0] ?? snapshot.headEntryId };
    cacheBootedUserRef.current = webUsername;
    cacheOnlyWindowRef.current = true;
    setTranscript({ messages: tailMessages, entryIds: tailIds });
    setHistoryHasEarlier(hasEarlier);
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webUsername]);

  // --- #104 historic view invalidation + outline loads ---
  // Scope invalidation (session/leaf/compaction): drop the overlay AND make
  // every in-flight navigation response stale. Never touches live state.
  const clearHistoricView = useCallback(() => {
    historyNavGenRef.current += 1;
    historyNavAbortRef.current?.abort();
    historyNavAbortRef.current = null;
    setHistoryOverlay(null);
    setHistoryTargetEntryId(null);
    setHistoryNavigationLoading(false);
    setHistoryNavigationError(null);
    // Scope invalidation also frees the page-loading latch: a superseded loader's
    // gen-guarded finally would otherwise never clear it, disabling LoadEarlier.
    setHistoryLoading(false);
  }, []);

  // Human intent during a pending around-fetch: invalidate the request and
  // clear loading WITHOUT mutating the shown view, resolved target or error.
  // Late success/rejection/finalizers of the aborted request are ignored.
  const cancelHistoryNavigation = useCallback(() => {
    historyNavGenRef.current += 1;
    historyNavAbortRef.current?.abort();
    historyNavAbortRef.current = null;
    setHistoryNavigationLoading(false);
    setHistoryLoading(false);
  }, []);

  // #212: every server queue observation goes through here: the queue panel
  // gets the authoritative text lists and the optimistic chat entries are
  // reconciled (sending -> queued, recovery seeding after a refresh).
  const applyQueuedMessages = useCallback((queue: QueuedMessages) => {
    setQueuedMessages(queue);
    setPendingQueuedMessages((current) => reconcilePendingQueuedWithQueue(current, queue));
  }, []);

  // Metadata-only outline (#104): one bounded request per durable change, never
  // per streamed token. In-flight calls coalesce into a single trailing reload.
  const loadOutline = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (outlineInFlightRef.current) {
      outlineDirtyRef.current = true;
      return;
    }
    outlineInFlightRef.current = true;
    const generation = outlineGenRef.current;
    setOutlineLoading(true);
    setOutlineError(null);
    try {
      // No anchor or leaf pin: the server derives a fresh durable position and
      // replays the CURRENT leaf (same default as the live tail). Pinning to
      // windowRef.anchor would lag mid-turn; pinning leafId to a branch-selection
      // entry would replay only to that stale leaf once the conversation continues.
      // The RESPONSE anchor/leaf are stored for around navigation.
      const params = new URLSearchParams({ outline: "1" });
      const res = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { outline?: SessionOutline };
      if (sessionIdRef.current !== sid || outlineGenRef.current !== generation) return;
      if (!d.outline) throw new Error("Malformed outline response");
      outlineAnchorRef.current = d.outline.anchor;
      outlineLeafRef.current = d.outline.leafId;
      setOutline(d.outline.entries);
      setOutlineUserMessages(d.outline.entries.filter((e) => e.role === "user" || e.role === "summary").length);
    } catch (e) {
      // Non-destructive: keep the last good outline, expose a retryable error.
      if (sessionIdRef.current === sid && outlineGenRef.current === generation) {
        setOutlineError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      outlineInFlightRef.current = false;
      if (sessionIdRef.current === sid && outlineGenRef.current === generation) {
        setOutlineLoading(false);
        if (outlineDirtyRef.current) {
          outlineDirtyRef.current = false;
          void loadOutline();
        }
      } else {
        outlineDirtyRef.current = false;
      }
    }
  }, []);

  // #135: merge live subagent snapshots into outline async rows so lifecycle
  // badges flip without a reload (live snapshot > async-result > spawn receipt).
  // parentToolCallId lets receipt-less spawn rows synthesize jobs from the
  // same snapshots that feed SubagentPanel; identity is preserved when nothing
  // changed so the outline rail does not re-render per progress frame.
  const outlineEntries = useMemo(() => {
    if (subagents.length === 0) return outline;
    const live = subagents.map((subagent) => ({
      id: subagent.id,
      status: subagent.status,
      // #142: the row must name the agent INSTANCE (ScoutModelListTiming),
      // not the agent TYPE (scout/task) — id is the instance name.
      name: subagent.id,
      parentToolCallId: subagent.parentToolCallId,
    }));
    return applyLiveOutlineJobStatus(outline, live);
  }, [outline, subagents]);

  // Bounded journal refresh (#99/#124): always `tail=5`, never a full-history
  // GET. `boundaryAnchor` is the FRESH atomic splice anchor from the connected
  // SSE frame — passed to bound the initial read. Background refreshes pass
  // none: the server captures a fresh boundary (live) or derives the file
  // anchor (dead); reuse/delta/replace is decided against the window on screen
  // and the merge is idempotent and order-independent (entry-id keyed).
  // Returns the agent state when includeState, else true on install/reuse and
  // false on failure/stale discard (callers gate settlement on truthiness).
  const loadSession = useCallback(async (
    sid: string,
    showLoading = false,
    includeState = false,
    boundaryAnchor: JournalAnchor | null = null,
    allowRetry = true,
  ): Promise<{ running: boolean; state?: AgentStateResponse } | boolean | null> => {
    const generation = historyLoadGenRef.current;
    const requestSeq = ++historyRefreshSeqRef.current;
    let messagesLoaded = false;
    try {
      if (showLoading) setLoading(true);
      const params = new URLSearchParams({ deferThinking: "1", tail: String(INITIAL_HISTORY_WINDOW) });
      if (boundaryAnchor) params.set("anchor", JSON.stringify(boundaryAnchor));
      const res = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}?${params}`));
      if (res.status === 404) {
        if (showLoading) {
          setData(null);
          setActiveLeafId(null);
          setTranscript({ messages: [], entryIds: [] });
          setHistoryHasEarlier(false);
          windowRef.current = null;
          clearHistoryCache(typeof localStorage === "undefined" ? null : localStorage, webUsernameRef.current, sid);
          setError(null);
          refreshErrorRef.current = null;
          setRefreshError(null);
          clearHistoricView();
          setOutline([]);
          outlineAnchorRef.current = null;
          return false;
        }
        // A background refresh hitting a vanished session is still a failed
        // load (#100): route it through the same non-blocking indicator.
        throw new Error("HTTP 404");
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as SessionData;
      if (sessionIdRef.current !== sid || historyLoadGenRef.current !== generation) return false;
      // Latest-wins (#124/#176): discard a response superseded by a newer
      // install (request-sequence guard below), or one for a session scope /
      // load generation this request did not own. Staleness is decided ONLY by
      // the request sequence — never by journal size: a legitimate
      // compaction/discard/rewrite shrinks the journal while still answering
      // the newest request, and decideWindowRefresh routes such shrink/rewrite
      // responses to "replace". No state is touched — a failed/stale refresh
      // keeps the rendered chat intact (#100).
      const page = d.historyPage;
      if (page && !refreshMayInstall(windowRef.current?.anchor ?? null, page.anchor, requestSeq, historyInstalledSeqRef.current)) {
        return false;
      }
      // Metadata install gate (#176): session data, plan mode, leaf, error and
      // thinking state are applied ONLY by the response that survives the
      // final install gate — or, on "reuse", by a response whose anchor is
      // confirmed identical to the installed window. Applying them here would
      // let a superseded delta walk overwrite the metadata of the window the
      // newer request already installed. The setters live in applyLoadedMeta
      // below and run strictly after the delta-walk/replace final gates.
      const applyLoadedMeta = () => {
        setData(d);
        setContextUsage(d.contextUsage ?? null);
        setPlanMode(d.planMode ?? null);
        setActiveLeafId(d.leafId ?? null);
        setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
        setError(null);
        refreshErrorRef.current = null;
        setRefreshError(null);
        // Install every server-reported level including "off" (#186): the
        // old guard skipped "off", leaving the browser seed in place, so a
        // session running with reasoning off displayed as auto/default.
        if (d.context.thinkingLevel) {
          setThinkingLevel(d.context.thinkingLevel as ThinkingLevelOption);
        }
      };

      // (page was read above, before the first staleness guard. A long delta
      // walk re-checks BOTH guards again before every final install below.)
      const base = windowRef.current;
      const decision = decideWindowRefresh(base?.anchor ?? null, base?.entryIds.length ?? 0, page);
      if (decision === "reuse" && base) {
        // No window install, but the response anchor is confirmed identical to
        // the installed window (#176): metadata may be applied.
        setHistoryHasEarlier(base.hasEarlier);
        applyLoadedMeta();
      } else if (decision === "delta" && base && page) {
        // Warm refresh: fetch EVERY entry appended past the cached window in
        // bounded pages (limit 100). The cursor is the last RENDERED entry id
        // (anchor.lastEntryId may be a non-rendering record the after-cursor
        // cannot match); start one entry of overlap before the window tail so
        // deltaContinuesWindow can detect the server's silent tail fallback.
        const deltaMessages: AgentMessage[] = [];
        const deltaEntryIds: string[] = [];
        const previousTailEntryId = base.entryIds[base.entryIds.length - 1] ?? null;
        let afterCursor = base.entryIds.length >= 2 ? base.entryIds[base.entryIds.length - 2] : null;
        const deltaAnchor = page.anchor;
        let firstPage = true;
        for (;;) {
          const deltaParams = new URLSearchParams({ deferThinking: "1", limit: "100" });
          if (afterCursor) deltaParams.set("after", afterCursor);
          deltaParams.set("anchor", JSON.stringify(deltaAnchor));
          const deltaRes = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}/context?${deltaParams}`));
          if (!deltaRes.ok) throw new Error(`HTTP ${deltaRes.status}`);
          const delta = await deltaRes.json() as {
            context: { messages: AgentMessage[]; entryIds: string[] };
            historyPage: HistoryPage;
          };
          if (
            sessionIdRef.current !== sid
            || historyLoadGenRef.current !== generation
            || !refreshMayInstall(windowRef.current?.anchor ?? null, deltaAnchor, requestSeq, historyInstalledSeqRef.current)
          ) {
            // Superseded mid-walk (newer request installed, scope change, or
            // rewrite invalidation): drop this walk; the newer owner installs.
            return false;
          }
          if (!delta.historyPage || !sameAnchor(delta.historyPage.anchor, deltaAnchor)) {
            // The journal moved under the walk (rewrite/branch): start over
            // with a fresh bounded tail — at most once, so a persistently
            // rewriting journal cannot livelock into unbounded re-entry.
            if (!allowRetry) throw new Error("Session journal changed during history refresh");
            windowRef.current = null;
            return loadSession(sid, showLoading, includeState, null, false);
          }
          // Continuity (#124): an `after` cursor no longer on the fresh active
          // branch (navigate_tree / rewrite / compaction) makes the server
          // answer with the TAIL window — require the one-entry overlap on the
          // FIRST page only; later pages continue from our own batch cursor.
          if (firstPage && !deltaContinuesWindow(
            delta.context.messages,
            delta.context.entryIds ?? [],
            previousTailEntryId,
          )) {
            if (!allowRetry) throw new Error("Session branch changed during history refresh");
            windowRef.current = null;
            return loadSession(sid, showLoading, includeState, null, false);
          }
          const batchMessages = delta.context.messages;
          const batchIds = delta.context.entryIds ?? [];
          if (batchMessages.length !== batchIds.length) {
            // Malformed delta (ids not parallel): replace rather than advance
            // the anchor past unfetched/misaligned messages.
            if (!allowRetry) throw new Error("Malformed history delta during refresh");
            windowRef.current = null;
            return loadSession(sid, showLoading, includeState, null, false);
          }
          deltaMessages.push(...delta.context.messages);
          deltaEntryIds.push(...(delta.context.entryIds ?? []));
          if (delta.context.messages.length < 100 || (delta.context.entryIds ?? []).length === 0) break;
          firstPage = false;
          afterCursor = deltaEntryIds[deltaEntryIds.length - 1];
        }
        const merged = mergeDurableWindow(base.messages, base.entryIds, deltaMessages, deltaEntryIds);
        if (!merged) {
          if (!allowRetry) throw new Error("Malformed history delta during refresh");
          windowRef.current = null;
          return loadSession(sid, showLoading, includeState, null, false);
        }
        // Entry-id keyed merge: durable window = base + unseen delta entries;
        // the live tail is reconciled by content key inside the functional
        // update — never a length slice of a render-synced ref.
        // Final install gate (#176): the walk can take arbitrarily long —
        // re-verify session scope, load generation and latest-wins against
        // the CURRENT window before committing. A reject leaves windowRef,
        // transcript, cache and historyInstalledSeq untouched.
        if (
          sessionIdRef.current !== sid
          || historyLoadGenRef.current !== generation
          || !refreshMayInstall(windowRef.current?.anchor ?? null, deltaAnchor, requestSeq, historyInstalledSeqRef.current)
        ) {
          return false;
        }
        historyInstalledSeqRef.current = requestSeq;
        applyWindowRefresh(sid, {
          messages: merged.messages,
          entryIds: merged.entryIds,
          anchor: deltaAnchor,
          hasEarlier: base.hasEarlier,
          headEntryId: base.headEntryId,
          leafId: deltaAnchor.leafId,
        });
        // Final gate passed — this response owns the metadata now.
        applyLoadedMeta();
      } else if (page) {
        // Replace (cold/rewrite/branch): install the fresh tail; the pure
        // merge keeps streamed-but-not-yet-durable live messages whose key is
        // not now durable anywhere in the window.
        // Final install gate (#176): same re-check as the delta branch.
        if (
          sessionIdRef.current !== sid
          || historyLoadGenRef.current !== generation
          || !refreshMayInstall(windowRef.current?.anchor ?? null, page.anchor, requestSeq, historyInstalledSeqRef.current)
        ) {
          return false;
        }
        historyInstalledSeqRef.current = requestSeq;
        applyWindowRefresh(sid, {
          messages: d.context.messages,
          entryIds: d.context.entryIds ?? [],
          anchor: page.anchor,
          hasEarlier: page.hasEarlier,
          headEntryId: page.headEntryId,
          leafId: page.anchor.leafId,
        });
        // Final gate passed — this response owns the metadata now.
        applyLoadedMeta();
      } else {
        // No historyPage: the remote predates journal pagination. Rendering
        // its full context would violate the bounded window — keep the
        // current view and surface an explicit error instead.
        throw new Error("Session history pagination is not supported by this machine's omp-web version");
      }

      messagesLoaded = true;
      // Durable window changed: refresh the outline (deduped, never per token).
      void loadOutline();
      if (showLoading) setLoading(false);
      if (!includeState) return true;

      try {
        const stateRes = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}/state`));
        if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
        const agentState = await stateRes.json() as { running: boolean; state?: AgentStateResponse };
        if (sessionIdRef.current !== sid) return true;

        const liveState = agentState.state;
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.tokensPerSecond !== undefined) setTokensPerSecond(liveState.tokensPerSecond ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
          if (liveState.thinkingLevel !== undefined) setThinkingLevel((liveState.thinkingLevel as ThinkingLevelOption) ?? "auto");
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.planMode !== undefined) setPlanMode(liveState.planMode ?? null);
          applyGoalFromState(liveState);
          if (liveState.queuedMessages !== undefined) applyQueuedMessages(normalizeQueuedMessages(liveState.queuedMessages));
          if (liveState.subagents !== undefined) setSubagents((current) => mergeSubagentSnapshots(current, liveState.subagents ?? []));
        } else if (!agentState.running) {
          // Journal-only session: no host state will ever arrive, so stop
          // waiting — browsing must not leave the control disabled forever.
          // The value stays as-is; a Refresh (`goal get`) brings the host
          // up and restores the authoritative state.
          setGoalLoading(false);
          applyQueuedMessages({ steering: [], followUp: [] });
        }
        return agentState;
      } catch (e) {
        console.error("Failed to load agent state:", e);
        return true;
      }
    } catch (e) {
      // A late rejection for a session we already navigated away from must
      // not touch the new view (same guard as the success path).
      if (sessionIdRef.current !== sid) return false;
      setGoalLoading(false);
      const message = String(e);
      // #100: a failed refresh is fatal only while nothing is rendered. Once
      // messages/streaming are on screen it becomes a non-blocking count that
      // the next successful fetch/reconcile clears; the rendered view,
      // composer draft and scroll position are never touched by the failure.
      if (!hasRenderedContentRef.current) {
        setError(message);
      } else {
        const next = { count: (refreshErrorRef.current?.count ?? 0) + 1, message };
        refreshErrorRef.current = next;
        setRefreshError(next);
      }
      return false;
    } finally {
      if (showLoading && !messagesLoaded) setLoading(false);
    }
  }, [applyQueuedMessages, applyWindowRefresh, loadOutline, clearHistoricView]);

  // Single-flight background refresh (#124): completion triggers (agent_end
  // final / agent_settled / prompt_done / poll fallback) collapse into one
  // refresh per session; triggers arriving while one is in flight coalesce
  // into exactly one trailing refresh. Sessions are independent. Explicit
  // loads (bootstrap, branch navigation, Load earlier, compaction) keep
  // calling loadSession directly and invalidate through historyLoadGenRef.
  const refreshCoalescerRef = useRef<RefreshCoalescer | null>(null);
  if (!refreshCoalescerRef.current) {
    refreshCoalescerRef.current = createRefreshCoalescer(async (sid) => {
      if (sessionIdRef.current === sid) await loadSession(sid);
    });
  }
  const requestHistoryRefresh = useCallback((sid: string) => refreshCoalescerRef.current!.request(sid), []);

  // Branch navigation: bounded tail of the selected leaf (never full history).
  // Joins the SAME latest-wins seam as loadSession (#176): one request
  // sequence per call, re-checked after the fetch against session scope, load
  // generation and installed-sequence, so a background refresh or a
  // superseded request can never install the OLD branch's window over the
  // just-completed transition. The requested leaf rides on the request URL
  // (leafId param) so the server's readSessionHistory selects the branch;
  // stale anchors and missing targets arrive as HTTP 409/404 and are never
  // installed. NOTE: historyPage.anchor.leafId is the durable journal
  // anchor's default active/replayed leaf, NOT an echo of the requested
  // leaf — a legal non-current-branch read may legitimately return a
  // different anchor.leafId, so it must not be compared against the
  // request. Returns true only when the window was installed.
  const loadContext = useCallback(async (sid: string, leafId: string | null): Promise<boolean> => {
    const generation = historyLoadGenRef.current;
    const requestSeq = ++historyRefreshSeqRef.current;
    try {
      const params = new URLSearchParams({ deferThinking: "1", tail: String(INITIAL_HISTORY_WINDOW) });
      if (leafId) params.set("leafId", leafId);
      const url = apiPath(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as {
        context: { messages: AgentMessage[]; entryIds: string[] };
        contextUsage?: ContextUsage;
        historyPage?: HistoryPage;
      };
      if (sessionIdRef.current !== sid || historyLoadGenRef.current !== generation) return false;
      if (
        d.historyPage
        && !refreshMayInstall(windowRef.current?.anchor ?? null, d.historyPage.anchor, requestSeq, historyInstalledSeqRef.current)
      ) {
        // Superseded by a newer install: the newer owner already wrote the
        // window; this response installs nothing.
        return false;
      }
      if (!d.historyPage) {
        // Fail closed (#176): without a durable anchor there is no splice
        // point — installing would desync the committed history boundary.
        // Keep the current view.
        throw new Error("Branch context response is missing historyPage");
      }
      // Fail closed on a malformed context payload: messages and entry ids
      // are parallel arrays; a length mismatch means the response is broken.
      const entryIds = d.context.entryIds ?? [];
      if (d.context.messages.length !== entryIds.length) {
        throw new Error(
          `Branch context payload mismatch: ${d.context.messages.length} messages vs ${entryIds.length} entry ids`,
        );
      }
      refreshErrorRef.current = null;
      setRefreshError(null);
      setContextUsage(d.contextUsage ?? null);
      historyInstalledSeqRef.current = requestSeq;
      installDurableWindow(sid, {
        messages: d.context.messages,
        entryIds,
        anchor: d.historyPage.anchor,
        hasEarlier: d.historyPage.hasEarlier,
        headEntryId: d.historyPage.headEntryId,
        leafId: leafId ?? d.historyPage.anchor.leafId,
      });
      return true;
    } catch (e) {
      console.error("Failed to load context:", e);
      return false;
    }
  }, [installDurableWindow]);

  // Capture the visible position just before a fetched earlier page is installed.
  // Prefers a stable visible data-entry-id + offset (immune to below-viewport live
  // growth during the fetch await); falls back to distance-from-bottom.
  const capturePrependAnchor = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      prependAnchorRef.current = null;
      return;
    }
    const containerTop = container.getBoundingClientRect().top;
    let entryId: string | null = null;
    let offset = 0;
    for (const el of container.querySelectorAll<HTMLElement>("[data-entry-id]")) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > containerTop && rect.top < containerTop + container.clientHeight) {
        entryId = el.getAttribute("data-entry-id");
        offset = rect.top - containerTop;
        break;
      }
    }
    prependAnchorRef.current = {
      entryId,
      offset,
      distance: container.scrollHeight - container.scrollTop,
    };
  }, [scrollContainerRef]);

  // Explicit "Load earlier" click: one page of EARLIER_PAGE_SIZE messages
  // prepended before the window head. No scroll-triggered loading (#99).
  const loadEarlierHistory = useCallback(async () => {
    const sid = sessionIdRef.current;
    const base = windowRef.current;
    if (!sid || !base || !base.hasEarlier || !base.headEntryId || historyLoading) return;
    const generation = historyLoadGenRef.current;
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams({
        deferThinking: "1",
        before: base.headEntryId,
        limit: String(EARLIER_PAGE_SIZE),
        anchor: JSON.stringify(base.anchor),
      });
      const res = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as {
        context: { messages: AgentMessage[]; entryIds: string[] };
        historyPage: HistoryPage;
      };
      if (sessionIdRef.current !== sid || historyLoadGenRef.current !== generation) return;
      const current = windowRef.current;
      if (!current) return;
      // The journal may have been rewritten/branched since the click: the
      // page anchor no longer matches the window — drop it and reload the tail.
      if (!sameAnchor(d.historyPage.anchor, current.anchor)) {
        void loadSession(sid);
        return;
      }
      const pageMessages = d.context.messages;
      const pageEntryIds = d.context.entryIds ?? [];
      if (pageMessages.length === 0) {
        windowRef.current = { ...current, hasEarlier: false };
        setHistoryHasEarlier(false);
        return;
      }
      capturePrependAnchor();
      // Prepend the earlier page INSIDE the durable prefix of the current
      // state; the live tail keeps its position after all durable entries.
      // windowRef/cache are derived from the pre-fetch window (the prepend
      // only adds entries BEFORE its head), assigned outside the updater so
      // the functional update stays pure.
      const prepended: HistoryWindowSnapshot = {
        messages: [...pageMessages, ...current.messages],
        entryIds: [...pageEntryIds, ...current.entryIds],
        anchor: current.anchor,
        hasEarlier: d.historyPage.hasEarlier,
        headEntryId: d.historyPage.headEntryId ?? pageEntryIds[0] ?? current.headEntryId,
        leafId: current.leafId,
      };
      windowRef.current = prepended;
      setTranscript((prev) => ({
        messages: [...pageMessages, ...prev.messages],
        entryIds: [...pageEntryIds, ...prev.entryIds],
      }));
      setHistoryHasEarlier(d.historyPage.hasEarlier);
      persistWindowCache(sid);
      refreshErrorRef.current = null;
      setRefreshError(null);
    } catch (e) {
      console.error("Failed to load earlier history:", e);
      if (sessionIdRef.current === sid) {
        const next = { count: (refreshErrorRef.current?.count ?? 0) + 1, message: String(e) };
        refreshErrorRef.current = next;
        setRefreshError(next);
      }
    } finally {
      if (sessionIdRef.current === sid && historyLoadGenRef.current === generation) {
        setHistoryLoading(false);
      }
    }
  }, [historyLoading, loadSession, persistWindowCache, capturePrependAnchor]);

  // --- #104 outline jump: latest-click-wins bounded around-window ---
  // Clicking any outline target pauses follow. A target already in the shown
  // window only sets the highlight; an unloaded target fetches ONE around page
  // using the outline's anchor/leaf. The overlay is a finite historic view over
  // the ongoing live state — never a live/historic concatenation, never a write
  // to the live window/cache. Generation guards cover success, rejection and
  // finalizers; session/leaf/cancel invalidate stale responses.
  const handleJumpToEntry = useCallback(async (entryId: string): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    pauseAutoFollow();
    // #185 follow-up: the synthetic system-prompt row is not a journal entry —
    // leave any historic overlay, show the live transcript top, and seek there
    // (ChatWindow queries the sentinel anchor; never an around fetch).
    if (entryId === SYSTEM_PROMPT_ENTRY_ID) {
      historyNavGenRef.current += 1;
      historyNavAbortRef.current?.abort();
      historyNavAbortRef.current = null;
      historyOverlayRef.current = null;
      setHistoryOverlay(null);
      setHistoryNavigationLoading(false);
      setHistoryNavigationError(null);
      setHistoryTargetEntryId(entryId);
      return true;
    }
    const shownIds = historyBrowsingRef.current
      ? (historyOverlayRef.current?.entryIds ?? [])
      : entryIdsRef.current;
    if (shownIds.includes(entryId)) {
      // Latest click wins: a loaded target supersedes any pending around-fetch.
      historyNavGenRef.current += 1;
      historyNavAbortRef.current?.abort();
      historyNavAbortRef.current = null;
      setHistoryNavigationLoading(false);
      setHistoryTargetEntryId(entryId);
      setHistoryNavigationError(null);
      return true;
    }
    const anchor = outlineAnchorRef.current ?? windowRef.current?.anchor ?? null;
    const leafId = outlineLeafRef.current;
    const generation = ++historyNavGenRef.current;
    historyNavAbortRef.current?.abort();
    const controller = new AbortController();
    historyNavAbortRef.current = controller;
    setHistoryNavigationLoading(true);
    setHistoryNavigationError(null);
    try {
      const params = new URLSearchParams({
        around: entryId,
        limit: String(EARLIER_PAGE_SIZE),
        deferThinking: "1",
      });
      if (anchor) params.set("anchor", JSON.stringify(anchor));
      if (leafId !== null) params.set("leafId", leafId);
      const res = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`), { signal: controller.signal });
      if (res.status === 404 || res.status === 409) {
        // Structured target-unavailable: keep the current view, retryable error.
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as {
        context: { messages: AgentMessage[]; entryIds: string[] };
        historyPage: HistoryPage;
      };
      if (sessionIdRef.current !== sid || historyNavGenRef.current !== generation) return false;
      const pageIds = d.context.entryIds ?? [];
      if (!d.historyPage || pageIds.length !== d.context.messages.length || !pageIds.includes(entryId)) {
        throw new Error("History target unavailable");
      }
      const overlay: HistoryOverlaySnapshot = {
        messages: d.context.messages,
        entryIds: pageIds,
        targetEntryId: entryId,
        hasEarlier: d.historyPage.hasEarlier,
        headEntryId: d.historyPage.headEntryId ?? pageIds[0] ?? null,
        anchor: d.historyPage.anchor,
        leafId: d.historyPage.anchor.leafId,
      };
      historyOverlayRef.current = overlay;
      setHistoryOverlay(overlay);
      setHistoryTargetEntryId(entryId);
      setHistoryNavigationError(null);
      return true;
    } catch (e) {
      if (sessionIdRef.current !== sid || historyNavGenRef.current !== generation) return false;
      if (e instanceof DOMException && e.name === "AbortError") return false;
      setHistoryNavigationError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (sessionIdRef.current === sid && historyNavGenRef.current === generation) {
        setHistoryNavigationLoading(false);
        historyNavAbortRef.current = null;
      }
    }
  }, [pauseAutoFollow]);

  // Return to the live tail: drop the overlay (live canonical messages kept
  // advancing underneath), refresh the bounded tail only if it is missing,
  // and resume follow.
  const handleReturnToLatest = useCallback(async () => {
    const sid = sessionIdRef.current;
    historyNavGenRef.current += 1;
    historyNavAbortRef.current?.abort();
    historyNavAbortRef.current = null;
    historyOverlayRef.current = null;
    setHistoryOverlay(null);
    setHistoryTargetEntryId(null);
    setHistoryNavigationLoading(false);
    setHistoryNavigationError(null);
    if (sid && windowRef.current === null) {
      await loadSession(sid);
    }
    resumeAutoFollow();
  }, [loadSession, resumeAutoFollow]);
  handleReturnToLatestRef.current = handleReturnToLatest;

  // "Load earlier" inside the historic overlay: prepend one page using the
  // overlay's OWN anchor/head. Never touches the live window or its cache, and
  // never concatenates a disjoint window (anchor must still match).
  const loadEarlierOverlay = useCallback(async () => {
    const sid = sessionIdRef.current;
    const base = historyOverlayRef.current;
    if (!sid || !base || !base.hasEarlier || !base.headEntryId || historyLoading) return;
    const generation = historyLoadGenRef.current;
    const navGeneration = historyNavGenRef.current;
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams({
        deferThinking: "1",
        before: base.headEntryId,
        limit: String(EARLIER_PAGE_SIZE),
        anchor: JSON.stringify(base.anchor),
      });
      // Mirror the around path: an explicit branch must page ITS OWN leaf, never
      // the server-replayed default (which could prepend a different branch).
      if (base.leafId !== null) params.set("leafId", base.leafId);
      const res = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as {
        context: { messages: AgentMessage[]; entryIds: string[] };
        historyPage: HistoryPage;
      };
      if (sessionIdRef.current !== sid || historyLoadGenRef.current !== generation || historyNavGenRef.current !== navGeneration) return;
      const current = historyOverlayRef.current;
      if (!current) return;
      if (!sameAnchor(d.historyPage.anchor, current.anchor)) {
        // Journal rewritten under the overlay: keep the view, retryable error.
        setHistoryNavigationError("Session journal changed; return to latest and retry");
        return;
      }
      const pageMessages = d.context.messages;
      const pageIds = d.context.entryIds ?? [];
      if (pageMessages.length === 0) {
        const next = { ...current, hasEarlier: false };
        historyOverlayRef.current = next;
        setHistoryOverlay(next);
        return;
      }
      const next: HistoryOverlaySnapshot = {
        ...current,
        messages: [...pageMessages, ...current.messages],
        entryIds: [...pageIds, ...current.entryIds],
        hasEarlier: d.historyPage.hasEarlier,
        headEntryId: d.historyPage.headEntryId ?? pageIds[0] ?? current.headEntryId,
      };
      capturePrependAnchor();
      historyOverlayRef.current = next;
      setHistoryOverlay(next);
    } catch (e) {
      if (sessionIdRef.current === sid && historyLoadGenRef.current === generation && historyNavGenRef.current === navGeneration) {
        setHistoryNavigationError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (sessionIdRef.current === sid && historyLoadGenRef.current === generation && historyNavGenRef.current === navGeneration) {
        setHistoryLoading(false);
      }
    }
  }, [historyLoading, capturePrependAnchor]);

  const loadTools = useCallback(async (sid: string) => {
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (tools) {
        const { getPresetFromTools } = await import("@/lib/tool-presets");
        toolPresetTouchedRef.current = true;
        setToolPresetState(getPresetFromTools(tools));
      }
    } catch (e) {
      console.error("Failed to load tools:", e);
    }
  }, [setToolPresetState]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    // The composer is keyed by the session id from here on. Move its draft in the
    // store first: ChatWindow can replace the composer instead of re-keying it
    // (the first optimistic message and the settle's reload flip the layout), and
    // a replacement mounts straight under the session id, so nothing else would
    // carry a prompt restored under `new:<cwd>` by a prompt_error that beat the
    // prompt POST. A composer that survives rekeys again from its own effect; the
    // store makes that second move a no-op.
    rekeyDraft(`new:${newSessionCwd}`, sid);
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      userMessages: 0,
      assistantMessages: 0,
      toolResultMessages: 0,
      firstMessage,
      transient: true,
    });
  }, [isNew, newSessionCwd, onSessionCreated]);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew || !newSessionCwd) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      // Only send explicit user overrides. The server resolves the current
      // enabledModels scope atomically with AgentSession construction.
      const selectedModel = newSessionModelOverrideRef.current;
      const selectedThinkingLevel = thinkingLevelOverrideRef.current;
      if (selectedModel) setPendingModel(selectedModel);
      // Null preset = snapshot not landed yet; creation must still send an
      // explicit list, so fall back to the default preset for this send.
      // (The snapshot effect runs on mount, before any realistic send.)
      const toolNames = getToolNamesForPreset(toolPreset ?? "default");
      const res = await fetch(apiPath("/api/agent/new"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildNewSessionRequestBody(newSessionCwd, { toolNames, selectedModel, selectedThinkingLevel })),
      });
      const result = await res.json().catch(() => null) as {
        sessionId?: string;
        model?: SelectedModel | null;
        thinkingLevel?: ThinkingLevelOption;
        planMode?: WebPlanModeInfo | null;
        error?: string;
      } | null;
      // Read the body even on failure: the server's own `error` reason (e.g.
      // "database disk image is malformed") is what must reach the notice —
      // a bare "HTTP 500" hid the actual cause (#83). A success payload
      // without sessionId is equally unusable, so it funnels here too.
      if (!res.ok || !result?.sessionId) {
        throw new Error(apiErrorMessage(res.status, result));
      }
      const realId = result.sessionId;
      sessionIdRef.current = realId;
      // The host may enter plan mode while creating the session, so the
      // composer must show that mode before the first prompt. A functional
      // update keeps a user toggle made while this request was in flight.
      setPlanMode((prev) => prev ?? result.planMode ?? null);
      if (result.model && newSessionModelOverrideRef.current === selectedModel) {
        setPendingModel(result.model);
        if (!selectedModel) setNewSessionDefaultModel(result.model);
      }
      if (
        result.thinkingLevel
        && thinkingLevelOverrideRef.current === selectedThinkingLevel
      ) {
        setThinkingLevel(result.thinkingLevel);
      }
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [isNew, newSessionCwd, toolPreset]);

  const uploadSessionFiles = useCallback(async (files: File[]): Promise<SessionUploadResult> => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) throw new Error("Unable to create a session for file upload");
    const formData = new FormData();
    for (const file of files) formData.append("files", file);
    const res = await fetch(apiPath(`/api/agent/${encodeURIComponent(sid)}/uploads`), {
      method: "POST",
      body: formData,
    });
    const data = await res.json().catch(() => null) as (SessionUploadResult & { error?: string }) | null;
    if (res.status >= 400) throw new Error(data?.error ?? `HTTP ${res.status}`);
    if (!data) throw new Error(`HTTP ${res.status}`);
    return data;
  }, [ensureNewSession]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      const commands = data?.commands ?? [];
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureNewSession]);

  const cancelEventStreamGrace = useCallback(() => {
    eventStreamGraceGenerationRef.current += 1;
    eventStreamGraceActiveRef.current = false;
    if (eventStreamGraceTimerRef.current) {
      clearTimeout(eventStreamGraceTimerRef.current);
      eventStreamGraceTimerRef.current = null;
    }
  }, []);

  const closeEvents = useCallback(() => {
    // Bump the generation FIRST: every in-flight callback of the closing
    // source checks it and becomes a no-op (#176 stale-callback guard).
    eventAttemptGenerationRef.current += 1;
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    eventSourceSessionIdRef.current = null;
    eventConnectionAttemptRef.current = null;
    liveEventBufferRef.current = null;
  }, []);

  // Tear one attempt's source down. Refs are cleared only while they still
  // point at this attempt, so a stale teardown never clobbers a newer
  // connection. The discarded attempt's buffer is dropped, never released
  // as live content (#176).
  const discardEventSource = useCallback((es: EventSource) => {
    es.close();
    if (eventSourceRef.current === es) {
      eventSourceRef.current = null;
      eventSourceSessionIdRef.current = null;
    }
    if (eventConnectionAttemptRef.current?.source === es) {
      eventConnectionAttemptRef.current = null;
      liveEventBufferRef.current = null;
    }
  }, []);

  // Subscribe BEFORE the anchored history load (#99/#176): the connected
  // frame carries the atomic journal/live boundary; frames buffer until the
  // durable window is installed, then only post-boundary frames apply.
  // connectEvents ONLY establishes one source and buffers — every failure
  // path (connect timeout, transport error, server error frame, buffer
  // overflow) closes this source and hands over to the resync coordinator;
  // native EventSource auto-reconnect is NEVER relied on (#176).
  const connectEvents = useCallback((sid: string): Promise<EventStreamConnectionResult> => {
    closeEvents();
    const generation = eventAttemptGenerationRef.current;
    const es = new EventSource(apiPath(`/api/agent/${encodeURIComponent(sid)}/events`));
    eventSourceRef.current = es;
    eventSourceSessionIdRef.current = sid;
    liveEventBufferRef.current = [];

    const { promise, resolve } = Promise.withResolvers<EventStreamConnectionResult>();
    let settled = false;
    const attempt: EventStreamConnectionAttempt = {
      source: es,
      promise,
      pending: true,
      generation,
      boundary: null,
      released: false,
    };
    const isCurrent = () => eventAttemptGenerationRef.current === generation;
    const settle = (status: EventStreamConnectionStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      attempt.pending = false;
      resolve({ status, source: es, historyBoundary: attempt.boundary });
    };
    // Every failure path — connect timeout, transport error, server error
    // frame, buffer overflow — runs through THIS handoff (#176): resolve
    // closed, discard the attempt buffer, schedule exactly ONE guarded
    // coordinator retry. A timeout that merely resolved the promise used to
    // strand the session with no future resync; the handoff latch keeps a
    // queued onerror after the teardown idempotent (no duplicate schedule).
    let handedOff = false;
    const failAndResync = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        attempt.pending = false;
        resolve({ status: "closed", source: es, historyBoundary: attempt.boundary });
      }
      discardEventSource(es);
      if (handedOff) return;
      handedOff = true;
      if (!isCurrent() || sessionIdRef.current !== sid) return;
      // #228 review P2: the 5-min grace can outlive a shortened host idle
      // window (OMP_WEB_HOST_IDLE_MS); a reaped wrapper's death frame would
      // otherwise resync → re-spawn on every idle cycle until the grace
      // expires, defeating the configured idle policy. Gate the handoff on
      // the spawn-free state probe (see streamLossNeedsImmediateResync): a
      // confirmed idle reap while the page is settled stays closed, and the
      // next send re-attaches/respawns explicitly via the pre-send path.
      // Round-2: only for ESTABLISHED views — an attempt that died before any
      // durable window existed is an initial-attach failure, not a reap, and
      // must hand over (the coordinator's anchored journal load is this
      // conversation's history fallback).
      // Round-3: "ever installed a window" spans attempts, not just this one.
      // A foreground reattach starts a fresh attempt (released === false) on
      // a page whose durable window a PREVIOUS attempt already committed; if
      // the events route keeps failing before `connected` — e.g. HTTP 500
      // while a foreign CLI holds the session lease — an unconditional
      // hand-over re-schedules a new attempt every second forever, where the
      // probe used to confirm the dead host and stop the retries. Only a page
      // that never had a durable window (initial history recovery) keeps the
      // unconditional hand-over.
      const established = attempt.released || windowRef.current !== null;
      void streamLossNeedsImmediateResync(
        agentRunningRef.current,
        () => fetch(apiPath(`/api/agent/${encodeURIComponent(sid)}`)),
        established,
      ).then((immediate) => {
        if (!immediate) return;
        if (isCurrent() && sessionIdRef.current === sid) scheduleEventResyncRef.current(sid);
      });
    };
    const timeout = setTimeout(failAndResync, EVENT_STREAM_CONNECT_TIMEOUT_MS);

    es.onmessage = (e) => {
      // A superseded source's callbacks must never touch current state.
      if (!isCurrent()) return;
      let event: AgentEvent;
      try {
        event = JSON.parse(e.data) as AgentEvent;
      } catch {
        return;
      }
      if (event.type === "connected") {
        // Attempt-local ONLY (#176): the global boundary commits after the
        // anchored load installs, so a duplicate connected frame can never
        // advance it or trigger a second release. Only a FULLY VALID
        // boundary becomes the attempt's splice point; a missing or
        // malformed one stays null and the coordinator fails the attempt
        // closed (#176).
        const candidate = event.historyBoundary;
        const boundary = isEventStreamHistoryBoundary(candidate) ? candidate : null;
        if (boundary) attempt.boundary = boundary;
        settle("connected");
        return;
      }
      if (event.type === "error") {
        // Server-reported stream failure: the route ends this stream right
        // after the frame (frozen #176 contract). Manual teardown +
        // coordinator, never native auto-reconnect.
        failAndResync();
        return;
      }
      if (liveEventBufferRef.current) {
        if (liveEventBufferRef.current.length >= MAX_LIVE_EVENT_BUFFER) {
          // Overflow: never drop must-deliver frames silently. Tear down
          // and let the coordinator re-anchor from the journal.
          failAndResync();
          return;
        }
        liveEventBufferRef.current.push(event);
        return;
      }
      // Journal-mode stream: drop anything at/below the COMMITTED splice
      // point (idempotent — the durable window already holds those
      // entries). The committed boundary only ever advances with a
      // successful install (#176).
      const hostSeq = typeof event.hostSeq === "number" ? event.hostSeq : null;
      if (hostSeq !== null && historyBoundaryRef.current && hostSeq <= historyBoundaryRef.current.seq) return;
      handleAgentEventRef.current?.(event);
    };

    es.onerror = () => {
      if (!isCurrent()) return;
      // Transport failure of ANY kind (recoverable CONNECTING or fatal
      // CLOSED): close manually — no native auto-reconnect — and let the
      // coordinator resync with a fresh boundary (#176).
      failAndResync();
    };

    eventConnectionAttemptRef.current = attempt;
    return promise;
  }, [closeEvents, discardEventSource]);

  // Apply the frames buffered between subscribe and window install (#99),
  // then let the stream flow directly. Pre-boundary frames are dropped —
  // their entries are already inside the journal window.
  const releaseLiveBuffer = useCallback(() => {
    const buffered = liveEventBufferRef.current;
    if (!buffered) return;
    liveEventBufferRef.current = null;
    const boundarySeq = historyBoundaryRef.current?.seq ?? null;
    for (const event of buffered) {
      const hostSeq = typeof event.hostSeq === "number" ? event.hostSeq : null;
      if (hostSeq !== null && boundarySeq !== null && hostSeq <= boundarySeq) continue;
      handleAgentEventRef.current?.(event);
    }
  }, []);

  // ONE durable resync run (#176): fresh connect → connected boundary →
  // anchored journal load → commit boundary + release the attempt buffer
  // exactly once. On ANY failure the previous durable window, transcript,
  // draft, scroll and overlay stay untouched and this attempt's source and
  // buffer are discarded.
  const runEventResync = useCallback(async (sid: string): Promise<boolean> => {
    const connection = await connectEvents(sid);
    if (sessionIdRef.current !== sid) {
      discardEventSource(connection.source);
      return false;
    }
    const attempt = eventConnectionAttemptRef.current;
    if (connection.status !== "connected" || !attempt || attempt.source !== connection.source) {
      // Capture failure (timeout/closed): failAndResync already tore this
      // attempt down and scheduled the guarded retry — just drop it.
      discardEventSource(connection.source);
      return false;
    }
    // Fail closed (#176): connected WITHOUT a valid boundary has no atomic
    // splice point. Never loadSession, never release the buffer with a null
    // boundary, never advance the global one. Discard this attempt and let
    // the coordinator retry from a fresh boundary.
    if (!isEventStreamHistoryBoundary(connection.historyBoundary)) {
      discardEventSource(connection.source);
      if (sessionIdRef.current === sid) scheduleEventResyncRef.current(sid);
      return false;
    }
    const sameCommittedWindow = Boolean(
      windowRef.current
      && sameAnchor(connection.historyBoundary.journal, windowRef.current.anchor),
    );
    if (!sameCommittedWindow) {
      const loaded = await loadSession(sid, false, false, connection.historyBoundary.journal);
      if (loaded === false) {
        // Anchored load failed: keep the old durable window, discard this
        // attempt (its buffer must not ship as live content).
        discardEventSource(connection.source);
        return false;
      }
    }
    // A same-anchor reconnect needs no journal fetch: the committed durable
    // window already covers this boundary, so pre-send/foreground recovery can
    // release the attempt without making an unrelated refresh failure fatal.
    // Superseded mid-load (newer attempt or session change): the newer
    // attempt owns the buffer and the release; this run must not commit.
    if (
      sessionIdRef.current !== sid
      || eventSourceRef.current !== connection.source
      || eventConnectionAttemptRef.current?.source !== connection.source
    ) {
      return false;
    }
    // Commit + release exactly once per attempt (released latch), against
    // THIS attempt's fresh (validated) boundary.
    historyBoundaryRef.current = connection.historyBoundary;
    // #229 review round 3 (finding 1): re-anchor the staleness watermark to
    // the fresh boundary. Everything ≤ boundary is durable journal content
    // this resync just installed, and the live stream only delivers
    // hostSeq > boundary from here — so the watermark can never exceed a
    // subsequent snapshot's hostSeq from the same host (monotonic ring),
    // and after a host respawn (seq domain restarts low) this replaces the
    // dead host's watermark instead of stranding it and flagging every
    // fresh snapshot stale.
    appliedActivitySeqRef.current = connection.historyBoundary.seq;
    // #229 review round 4 (P2): the snapshot watermark re-anchors to the
    // same fresh boundary — everything ≤ boundary is durable content this
    // resync installed, and a host respawn (seq domain restarts low) must
    // not strand the dead host's snapshot watermark.
    appliedSnapshotSeqRef.current = connection.historyBoundary.seq;
    // #229 review round 5 (P2): the generation advances at the EXACT commit
    // point of this re-anchor, so any poll still in flight against the old
    // host is recognized as crossing a domain change when it lands.
    resyncGenerationRef.current += 1;
    if (!attempt.released) {
      attempt.released = true;
      releaseLiveBuffer();
    }
    // The page-loading latch belongs to the MOUNT, not to whichever load
    // installed the window. The bootstrap `running` branch hands the whole
    // attach to this coordinator (and a mount that probed a stale "running"
    // state keeps the same latch), but every loadSession() call here runs
    // with showLoading=false — so without this clear the initial `loading`
    // state never resets and the opaque "Loading session..." screen covers a
    // transcript that is already installed (#176 regression, 0.5.71).
    setLoading(false);
    // Session metadata (data/contextUsage/planMode/leaf) and the outline are
    // only written by a loadSession() that installs a window. A same-anchor
    // reconnect installs nothing, and on the bootstrap `running` branch that
    // skipped loadSession entirely, so the mount would keep data === null:
    // the outline, context meter and session info all stay empty next to a
    // fully rendered transcript (#177). One bounded detail read restores them;
    // it reuses loadSession's own gates and never blocks the resync result.
    if (sameCommittedWindow) void loadSession(sid, false, false, connection.historyBoundary.journal);
    return true;
  }, [connectEvents, loadSession, releaseLiveBuffer, discardEventSource]);

  // Single-flight + trailing coalescing for resync triggers (#176):
  // concurrent foreground/online/error/overflow triggers produce at most
  // one active run; triggers arriving mid-flight coalesce into exactly one
  // trailing run (the trigger may reflect what the active run missed).
  const resyncOnce = useCallback((sid: string): Promise<boolean> => {
    const inFlight = eventResyncInFlightRef.current;
    if (inFlight) {
      eventResyncTrailingRef.current = true;
      return inFlight;
    }
    const run = (async () => {
      let result = false;
      do {
        eventResyncTrailingRef.current = false;
        try {
          result = await runEventResync(sid);
        } catch {
          result = false;
        }
      } while (eventResyncTrailingRef.current);
      return result;
    })();
    eventResyncInFlightRef.current = run;
    void run.finally(() => { eventResyncInFlightRef.current = null; });
    return run;
  }, [runEventResync]);

  // connectEvents (defined above) schedules resyncs through this ref to
  // avoid a declaration cycle; assigned every render with the current
  // resyncOnce.
  scheduleEventResyncRef.current = (sid: string) => {
    window.setTimeout(() => {
      if (sessionIdRef.current !== sid) return;
      void resyncOnce(sid);
    }, EVENT_STREAM_RESYNC_DELAY_MS);
  };

  const ensureEventsConnected = useCallback(async (sid: string) => {
    // Healthy = THIS session's current attempt has FULLY settled (#176):
    // matching sid/source, pending === false, a valid boundary captured by
    // connected, and released === true (durable window committed, buffer
    // drained). Socket state alone is NEVER sufficient — an OPEN stream
    // or mid-load must not admit a prompt send.
    const healthy = () => {
      const attempt = eventConnectionAttemptRef.current;
      return Boolean(
        attempt
        && attempt.source === eventSourceRef.current
        && eventSourceSessionIdRef.current === sid
        && attempt.pending === false
        && attempt.boundary !== null
        && attempt.released === true,
      );
    };
    // A fully settled, released stream needs no reload on the pre-send path.
    if (healthy()) return;
    // An attempt already in flight (bootstrap/coordinator): await its
    // outcome, then re-check — that attempt's owner handles the release.
    const attempt = eventConnectionAttemptRef.current;
    if (attempt?.source === eventSourceRef.current && attempt.pending) {
      await attempt.promise;
      if (healthy()) return;
    }
    // Settled-but-unreleased (connected without release), missing source, or
    // a failed attempt: durable resync via the single coordinator — fresh
    // boundary, anchored load, release.
    await resyncOnce(sid);
    if (healthy()) return;
    throw new EventStreamConnectionError("closed");
  }, [resyncOnce]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { data: Record<string, string | number | boolean | string[]>; timedOut?: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    setExtensionDialog((current) => current?.id === request.id ? null : current);
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
    }
  }, []);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createClientId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, []);
  const appendCommandOutput = useCallback((text: string) => {
    const content = stripAnsi(text).trim();
    const message: CustomMessage = {
      role: "custom",
      customType: "command",
      content,
      display: true,
      timestamp: Date.now(),
    };
    setTranscript((prev) => ({ messages: [...prev.messages, message], entryIds: prev.entryIds }));
  }, []);

  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    if (isBlockingExtensionUiRequest(request)) onAttentionNeeded?.(request);

    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
      case "form":
      case "ask":
      case "plan_review":
        setExtensionDialog(request);
        break;
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText !== undefined
            ? [...rest, { key: request.statusKey, text: request.statusText }]
            : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== request.widgetKey);
          return request.widgetLines
            ? [...rest, {
                key: request.widgetKey,
                lines: request.widgetLines,
                placement: request.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(request.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (request.closed) return current?.id === request.id ? null : current;
          return request;
        });
        break;
    }
  }, [addNotice, onAttentionNeeded, opts.chatInputRef]);

  const settleUiStage = useCallback(() => {
    const wasRunning = agentRunningRef.current;
    agentRunningRef.current = false;
    setAgentRunning(false);
    setAgentPhase(null);
    // Settlement ends any background hold with the run.
    setBackgroundHold(false);
    syncWaitTiming(null, null);
    setRetryInfo(null);
    // The banner is turn-scoped: a settled run's fallback is history (the
    // journal model_change row), not a live notice (#138).
    setFallbackInfo(null);
    dispatch({ type: "end" });
    return wasRunning;
  }, []);

  const notifyPromptStage = useCallback((runId: number) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    stageNotifiedRef.current = true;
    onAgentEnd?.();
    return true;
  }, [onAgentEnd]);

  // Completion seam for settlement paths: notify once per stage. The stage
  // marker resets on agent_start / local send, so a run that began after a
  // command's prompt_done already notified still gets its own completion.
  const notifyStageSettled = useCallback(() => {
    if (stageNotifiedRef.current) return false;
    stageNotifiedRef.current = true;
    onAgentEnd?.();
    return true;
  }, [onAgentEnd]);

  // prompt_done: the turn of the event's `promptId` completed, so exactly that
  // submission is confirmed, under whichever draft key it lives under by now. A
  // prompt_error or an abort took the submission out of the tracker beforehand,
  // so the prompt_done that follows a failed turn confirms nothing, and neither
  // does an event for another id, a stale one, or one without an id (an older
  // remote).
  const confirmPrompt = useCallback((event: AgentEvent) => {
    const promptId = typeof event.promptId === "string" ? event.promptId : undefined;
    if (promptId && inFlightPromptRef.current?.promptId === promptId) inFlightPromptRef.current = null;
    submissions.confirm(sessionIdRef.current, promptId);
  }, [submissions]);

  // prompt_error: the server accepted the request but rejected the prompt of the
  // event's `promptId`, so it never reached the agent. Only that prompt goes back
  // to the composer: this hook's main prompt (text and images) or a queued one
  // (`streamingBehavior` set; its tracked text). An id that is not ours (another
  // tab, an extension) or none at all (an older remote) restores nothing and
  // leaves every draft alone. The target is the draft the user sees, not the key
  // the text was taken from: a first send is typed under `new:<cwd>`, and the
  // composer is keyed by the session id once that conversation is promoted. From
  // the promotion on the draft and its carried submission live under the session
  // id (promoteNewSession moved them) even while the composer's own re-key is
  // still pending, so that key is named then; before it, the composer's own key
  // (`new:<cwd>`) is the right one and none is passed.
  const restoreRejectedPrompt = useCallback((event: AgentEvent) => {
    const promptId = typeof event.promptId === "string" ? event.promptId : undefined;
    let prompt: { message: string; images?: AttachedImage[] } | null = null;
    if (typeof event.streamingBehavior === "string") {
      const submission = submissions.takeById(promptId);
      if (submission) prompt = { message: submission.text };
    } else if (promptId && inFlightPromptRef.current?.promptId === promptId) {
      prompt = inFlightPromptRef.current;
      inFlightPromptRef.current = null;
      submissions.takeById(promptId);
    }
    if (!prompt) return;
    opts.chatInputRef?.current?.restoreSubmission?.(
      prompt.message,
      prompt.images?.map(({ data, mimeType }) => ({ data, mimeType })),
      newSessionPromotedRef.current ? (sessionIdRef.current ?? undefined) : undefined,
    );
  }, [opts.chatInputRef, submissions]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    cancelEventStreamGrace();
    eventStreamGraceActiveRef.current = true;
    const generation = eventStreamGraceGenerationRef.current;

    const checkServerIdle = async () => {
      if (
        generation !== eventStreamGraceGenerationRef.current
        || sessionIdRef.current !== sid
        || !eventStreamGraceActiveRef.current
      ) return;

      // #229 review round 5 (P2): capture the re-anchor generation BEFORE the
      // request; a host replacement committing while this get_state is in
      // flight means the response belongs to the old host's seq domain.
      const anchorGeneration = resyncGenerationRef.current;
      try {
        const res = await fetch(apiPath(`/api/agent/${encodeURIComponent(sid)}`));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { running?: boolean; state?: AgentStateResponse; hostSeq?: number };
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        if (anchorGeneration !== resyncGenerationRef.current) {
          // The watermarks were re-anchored while this request was in flight:
          // the snapshot comes from a replaced host. Drop it regardless of
          // hostSeq and re-check on the next grace tick.
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }
        refreshErrorRef.current = null;
        setRefreshError(null);

        // #229 review round 3 (finding 1): same stale-snapshot guard as the
        // 15s reconciliation — the stream is still open here, so applied
        // activity (resumed agent_start, streaming updates) can outpace this
        // in-flight get_state. Retry on the next grace tick instead of
        // overwriting what the live stream just produced.
        // #229 review round 4 (P2): also ordered against snapshots this
        // grace loop already applied (out-of-order overlapping rounds).
        const snap = acceptHoldSnapshot(data, appliedActivitySeqRef.current, appliedSnapshotSeqRef.current);
        if (snap.stale) {
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }
        appliedSnapshotSeqRef.current = snap.seq;

        const state = data.state;
        setSubagents((current) => mergeSubagentSnapshots(current, state?.subagents ?? []));
        applyGoalFromState(state);
        // §10: re-attach recovery — adopt the host's active waits when it
        // reports them (explicit [] clears; absent keeps the local set).
        if (state?.activeWaits !== undefined) {
          setActiveWaits((current) => restoreActiveWaits(current, state.activeWaits));
        }
        const promptActive = Boolean(data.running && state && (state.isStreaming || state.isPromptRunning));
        if (promptActive) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          sdkAgentActiveRef.current = Boolean(state?.isStreaming);
          rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
          setBackgroundHold(snapshotReportsAsyncHold(state));
          if (state?.admittedAt !== undefined || state?.waitStartedAt !== undefined) {
            syncWaitTiming(state.admittedAt ?? null, state.waitStartedAt ?? null);
          }
          setAgentPhase(state?.isStreaming ? waitingModelPhase() : { kind: "running_command" });
          return;
        }

        if (data.running && state?.isCompacting) {
          setIsCompacting(true);
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }
        if (data.running && (state?.subagents?.length ?? 0) > 0) {
          eventStreamGraceTimerRef.current = setTimeout(
            () => void checkServerIdle(),
            CONTEXT_USAGE_REFRESH_MS,
          );
          return;
        }
        // #229 E3 (finding 4): a background hold keeps the stream open — the
        // session_settled that ends the row can still arrive; closing here
        // would strand the row with no settle path.
        if (data.running && snapshotReportsAsyncHold(state)) {
          setBackgroundHold(true);
          eventStreamGraceTimerRef.current = setTimeout(
            () => void checkServerIdle(),
            CONTEXT_USAGE_REFRESH_MS,
          );
          return;
        }
        // The host proved the session idle: any hold flag is stale.
        setBackgroundHold(false);

        eventStreamGraceActiveRef.current = false;
        eventStreamGraceTimerRef.current = null;
        closeEvents();
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
      }
    };

    eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
  }, [cancelEventStreamGrace, closeEvents]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (promptRunIdRef.current !== runId) return;
    try {
      if (sid) await loadSession(sid);
    } finally {
      if (promptRunIdRef.current !== runId) return;
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageKeyRef.current = null;
      // This path IS the network-partition fallback: settle the stage even
      // when the refresh failed (no SSE may remain to settle later). A late
      // final message_end is still accepted after settlement and merged by
      // the idempotent durable upsert, so the answer is never lost (#124).
      const wasRunning = settleUiStage();
      // §10: this path only runs once a poll proves the host idle, so the
      // run (and every wait it owned) is confirmed terminated here.
      setActiveWaits((current) => clearActiveWaits(current));
      if (promptWasPending) {
        notifyPromptStage(runId);
      } else if (agentWasActive && wasRunning) {
        // #229 review round 2 (finding 5): once per stage — a prompt_done /
        // settle frame that landed before this fallback already notified.
        notifyStageSettled();
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyPromptStage, notifyStageSettled, scheduleEventStreamClose, settleUiStage]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

      while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
        if (runId !== undefined && promptRunIdRef.current !== runId) return;
        // #229 review round 5 (P2): see reconcileAgentState — a resync that
        // re-anchors the watermarks mid-request makes this snapshot's hostSeq
        // belong to the dead host's domain; drop it rather than re-poisoning
        // the fresh anchor.
        const anchorGeneration = resyncGenerationRef.current;
        try {
          const res = await fetch(apiPath(`/api/agent/${encodeURIComponent(sid)}`));
          if (res.ok) {
            const data = await res.json() as { running?: boolean; state?: AgentStateResponse; hostSeq?: number };
            if (anchorGeneration !== resyncGenerationRef.current) {
              await delay(PROMPT_SETTLE_POLL_MS);
              continue;
            }
            // #229 review round 3 (finding 1): snapshot predates activity
            // already applied (e.g. the resuming agent_start / message
            // updates after a pause) — skip this round; the next poll
            // re-reads fresh. Applying it would reset the transcript and
            // reinstate the stale background label over the resumed run.
            // #229 review round 4 (P2): also older than a snapshot already
            // applied by an overlapping poll round.
            const snap = acceptHoldSnapshot(data, appliedActivitySeqRef.current, appliedSnapshotSeqRef.current);
            if (snap.stale) {
              await delay(PROMPT_SETTLE_POLL_MS);
              continue;
            }
            appliedSnapshotSeqRef.current = snap.seq;
            const state = data.state;
            if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
              // #229 E3 (finding 4): a background hold keeps the row visible
              // instead of the settlement clearing the run (same rule as the
              // 15s reconciliation).
              if (data.running && snapshotReportsAsyncHold(state)) {
                setBackgroundHold(true);
                // #229 review round 2 (finding 2): same rule as the 15s
                // reconciliation — a quiet-loop snapshot proves any local
                // streaming partial is stale, and the row needs none.
                dispatch({ type: "reset" });
              } else {
                await finishPromptWithoutStream(sid, runId);
                return;
              }
            }
          }
        } catch {
          // SSE remains the primary completion path.
        }
        await delay(PROMPT_SETTLE_POLL_MS);
      }
    }, [finishPromptWithoutStream]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(apiPath(`/api/agent/${encodeURIComponent(sid)}`));
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        const refreshed = await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid || !refreshed) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current) return;
    const runId = promptRunIdRef.current;
    // #229 review round 5 (P2): capture the re-anchor generation before
    // issuing the request so a host replacement (resync history-boundary
    // commit / session mount) that lands while this get_state is in flight
    // invalidates it — the host ring restarts at zero, so the old host's
    // hostSeq must never be stored against the newly re-anchored watermarks.
    const anchorGeneration = resyncGenerationRef.current;
    try {
      const res = await fetch(apiPath(`/api/agent/${encodeURIComponent(sid)}`));
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse; hostSeq?: number };
      // The response crossed a committed generation change: it came from the
      // previous host. Drop it regardless of hostSeq; the next 15s tick
      // re-reads from the current host.
      if (anchorGeneration !== resyncGenerationRef.current) return;
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (promptRunIdRef.current !== runId) return;
      // #229 review round 3 (finding 1): a response can ALSO straddle a
      // pause/resume boundary INSIDE the run (resumption keeps the run id) —
      // if hold-relevant activity with a higher ring seq was already applied
      // (resuming agent_start / streaming updates), this snapshot predates
      // it: applying it would reset the transcript, reinstate the background
      // label over a resumed run, or clear a hold a newer pause raised.
      // The next 15s tick re-reads fresh; live events keep flowing meanwhile.
      // #229 review round 4 (P2): also ordered against snapshots the 15s
      // loop already applied — a delayed overlapping response must not
      // clear a hold a newer applied snapshot established.
      const snap = acceptHoldSnapshot(data, appliedActivitySeqRef.current, appliedSnapshotSeqRef.current);
      if (snap.stale) return;
      appliedSnapshotSeqRef.current = snap.seq;
      refreshErrorRef.current = null;
      setRefreshError(null);
      const state = data.state;
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      applyQueuedMessages(normalizeQueuedMessages(state?.queuedMessages));
      if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
      if (state?.tokensPerSecond !== undefined) setTokensPerSecond(state.tokensPerSecond ?? null);
      setSubagents((current) => mergeSubagentSnapshots(current, state?.subagents ?? []));
      if (state?.planMode !== undefined) setPlanMode(state.planMode ?? null);
      applyGoalFromState(state);
      // §10: re-attach / foreground recovery of the active-wait set.
      if (state?.activeWaits !== undefined) {
        setActiveWaits((current) => restoreActiveWaits(current, state.activeWaits));
      }
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      // #229 E3 (finding 4): while the SDK reports a background hold the run
      // is legitimately neither streaming nor prompt-running — the 15s
      // reconciliation must not clear agentRunning out from under the row;
      // the hold ends on resumed activity or with the settle frames. The
      // snapshot also establishes the row when the live awaitingAsyncWork
      // frame was missed.
      // #229 review round 2 (findings 2, 3): the flag is reconciled in BOTH
      // directions here. Resumed activity (a reconnect that missed the
      // resuming agent_start reports busy while the stale hold still shows)
      // and termination clear it; establishing it from an authoritative
      // quiet-loop snapshot also drops any stale streaming partial — the
      // background row requires none, so a `message_update` seen before the
      // SSE drop would otherwise hide the recovered row indefinitely.
      const holdSignal = backgroundHoldSignal(data, state);
      if (holdSignal === "hold") {
        setBackgroundHold(true);
        dispatch({ type: "reset" });
      } else if (holdSignal === "clear") {
        setBackgroundHold(false);
      }
      if (busy || holdSignal === "hold" || !agentRunningRef.current) return;
      if (state) {
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [applyQueuedMessages, finishPromptWithoutStream]);
  const refreshContextUsage = useCallback(async (sid: string, runId = promptRunIdRef.current) => {
    const requestId = contextUsageRequestIdRef.current + 1;
    contextUsageRequestIdRef.current = requestId;
    try {
      const res = await fetch(apiPath(`/api/agent/${encodeURIComponent(sid)}`));
      if (!res.ok) return;
      const data = await res.json() as { state?: AgentStateResponse };
      if (
        requestId !== contextUsageRequestIdRef.current
        || sessionIdRef.current !== sid
        || promptRunIdRef.current !== runId
      ) return;
      refreshErrorRef.current = null;
      setRefreshError(null);
      if (data.state?.contextUsage !== undefined) setContextUsage(data.state.contextUsage ?? null);
      if (data.state?.tokensPerSecond !== undefined) setTokensPerSecond(data.state.tokensPerSecond ?? null);
      applyGoalFromState(data.state);
    } catch {
      // The next refresh retries; state reconciliation owns error recovery.
    }
  }, []);

  // Context usage and generation throughput both change after each model/tool
  // turn, not only when the prompt settles. Poll the lightweight state endpoint
  // while the session is active so the context meter and the tok/s readout
  // follow those changes even if an SSE event is missed.
  useEffect(() => {
    if (!agentRunning && !isCompacting) return;
    const refresh = () => {
      const sid = sessionIdRef.current;
      if (sid) void refreshContextUsage(sid);
    };
    refresh();
    const interval = setInterval(refresh, CONTEXT_USAGE_REFRESH_MS);
    return () => clearInterval(interval);
  }, [agentRunning, isCompacting, refreshContextUsage]);


  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back.
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, reconcileAgentState]);


  // Durable catch-up on return-to-foreground / network recovery (#175/#176).
  // An OPEN EventSource is NOT proof the journal is synced: events missed
  // while the tab was backgrounded, or a stream the idle grace closed, are
  // replayed by ONE coordinator resync — fresh connected boundary, anchored
  // journal load, buffer release exactly once. Recap redelivery fires only
  // after a successful install+release, so a recap can never render ahead
  // of an unreleased buffer.
  useEffect(() => {
    let cancelled = false;
    const resyncOnReturn = () => {
      if (cancelled || document.visibilityState !== "visible") return;
      const sid = sessionIdRef.current;
      if (!sid) return;
      void (async () => {
        const installed = await resyncOnce(sid);
        if (cancelled || !installed || sessionIdRef.current !== sid) return;
        await requestRecapRedelivery(sid).catch(() => {});
      })();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") resyncOnReturn();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", resyncOnReturn);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", resyncOnReturn);
    };
  }, [resyncOnce]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  // Mirror of the events route's toClientEvent: it strips the agent_end
  // `messages` payload but keeps the splice seq (#176), so every live frame
  // carries hostSeq. A missing/unparsable seq stays unknown — never treated
  // as stale — instead of poisoning the watermark with a bogus zero.
  const markAppliedActivitySeq = useCallback((event: AgentEvent) => {
    if (!ACTIVITY_SEQ_EVENT_TYPES[event.type]) return;
    const hostSeq = typeof event.hostSeq === "number" && Number.isFinite(event.hostSeq)
      ? event.hostSeq
      : null;
    if (hostSeq === null) return;
    // LAST applied, not running max: within a host the stream is seq-ordered
    // (reconnect buffers gate direct application until the boundary commits),
    // and a host respawn restarts the seq domain from ~0 — max would strand
    // the dead host's watermark and flag every fresh snapshot stale forever,
    // while tracking the last applied frame self-heals on its arrival.
    appliedActivitySeqRef.current = hostSeq;
  }, []);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    // #229 review round 3 (finding 1): record the watermark BEFORE the
    // switch so it advances even when a guard below drops the frame — the
    // host ring did emit that activity, and a later snapshot must never
    // overwrite the state this one produced.
    markAppliedActivitySeq(event);
    switch (event.type) {
      case "agent_start":
        cancelEventStreamGrace();
        sdkAgentActiveRef.current = true;
        agentRunningRef.current = true;
        setAgentRunning(true);
        // Resumed activity ends a background hold (#229 E3) and starts a
        // fresh completion stage (#229 review round 2, notification dedupe).
        setBackgroundHold(false);
        stageNotifiedRef.current = false;
        setAgentPhase(waitingModelPhase());
        dispatch({ type: "start" });
        break;
      case "agent_end":
        // Mid-prompt agent_end (retry/recovery/compaction continuation carries
        // willContinue:true, #124): neither settle the streaming stage nor
        // refresh — the final settlement performs the single coalesced
        // completion refresh. The stream stays open until prompt_done /
        // agent_settled / session_settled and the idle grace. §10: an
        // agent_end never clears a wait; only agent_settled / session_settled
        // (or a wait's own ended frame) does.
        setActiveWaits((current) => applyAgentEndToWaits(current, event));
        if (!agentRunningRef.current) break;
        if (agentEndContinues(event)) {
          // #229 E3: a pause only outside work can resume is the real
          // background hold — show it; a retry/continuation pause needs
          // nothing beyond the existing phase.
          if (agentEndAwaitsAsyncWork(event)) setBackgroundHold(true);
          break;
        }
        // #229 E4: a TERMINAL agent_end (isTerminal !== false and not
        // flagged willContinue) leaves the run held until the settle frames
        // land — keep a visible "finishing" phase for that window instead of
        // an empty transcript. settleUiStage() clears it on agent_settled /
        // session_settled / the poll fallback. Pauses (#229 review round 2)
        // never enter finishing: the run goes on, they are not the end.
        setBackgroundHold(false);
        setAgentPhase({ kind: "finishing" });
        setRetryInfo(null);
        setFallbackInfo(null);
        dispatch({ type: "end" });
        if (sessionIdRef.current) {
          void requestHistoryRefresh(sessionIdRef.current);
          fetch(apiPath(`/api/agent/${encodeURIComponent(sessionIdRef.current)}`))
            .then((r) => r.json())
            .then((d: { state?: AgentStateResponse }) => {
              if (d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage ?? null);
              if (d.state?.tokensPerSecond !== undefined) setTokensPerSecond(d.state.tokensPerSecond ?? null);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              if (d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
              if (d.state?.extensionWidgets !== undefined) setExtensionWidgets(d.state.extensionWidgets ?? []);
              if (d.state?.subagents !== undefined) setSubagents((current) => mergeSubagentSnapshots(current, d.state?.subagents ?? []));
              if (d.state?.planMode !== undefined) setPlanMode(d.state.planMode ?? null);
              applyGoalFromState(d.state);
              if (d.state?.admittedAt !== undefined || d.state?.waitStartedAt !== undefined) {
                syncWaitTiming(d.state.admittedAt ?? null, d.state.waitStartedAt ?? null);
              }
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              applyQueuedMessages(normalizeQueuedMessages(d.state?.queuedMessages));
            })
            .catch(() => {});
        }
        break;
      // #229 E1: the SDK's wire settle frame is `session_settled`
      // (RpcSessionSettleWatcher emits it after the run's agent_end and its
      // prompt_result frames); `agent_settled` is the legacy alias older
      // hosts used. Both prove true run termination and settle identically.
      case "agent_settled":
      case "session_settled": {
        const agentWasActive = sdkAgentActiveRef.current;
        sdkAgentActiveRef.current = false;
        if (!agentWasActive || rpcPromptPendingRef.current) break;

        // §10: true termination — every active wait belonged to this run
        // (an abort confirms here, not on the abort tap).
        setActiveWaits((current) => applyAgentSettledToWaits(current));
        const sid = sessionIdRef.current;
        const wasRunning = settleUiStage();
        setIsCompacting(false);
        if (sid) {
          void requestHistoryRefresh(sid);
          scheduleEventStreamClose(sid);
        }
        // #229 review round 2 (finding 5): on an ordinary prompt prompt_done
        // already notified for this stage; session_settled following it must
        // not ring twice.
        if (wasRunning) notifyStageSettled();
        break;
      }
      case "prompt_done":
        {
          // A prompt queued into a running turn (slash command, steer / follow-up
          // behavior) finishing says nothing about the main turn: only its own
          // submission is settled and the UI stage is left to the main prompt.
          // §10: no prompt_done clears a wait — queued dones concern only
          // their own prompt, and a main done can precede a continuation.
          setActiveWaits((current) => applyPromptDoneToWaits(current, event));
          if (typeof event.streamingBehavior === "string") {
            confirmPrompt(event);
            // #212: a queued prompt-path message delivered -> its optimistic
            // chat row settles to delivered and drops once journaled.
            if (typeof event.promptId === "string") {
              const promptId = event.promptId;
              setPendingQueuedMessages((current) => markPendingQueuedDelivered(current, "", promptId));
            }
            break;
          }
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          optimisticUserMessageKeyRef.current = null;
          // Confirms the submission of this prompt only, even when the poll
          // fallback already settled the UI (a late event must not leave the
          // draft pending) and never one dispatched under another id.
          confirmPrompt(event);
          const firstNotification = notifyPromptStage(runId);
          if (!promptWasPending && !firstNotification) break;

          const sid = sessionIdRef.current;
          if (sid) void requestHistoryRefresh(sid);
          // An extension-injected agent may already have started before the
          // command's prompt_done. Keep that active stage visible and let its
          // agent_settled event perform the next completion transition.
          if (!sdkAgentActiveRef.current) {
            settleUiStage();
            if (sid) scheduleEventStreamClose(sid);
          }
        }
        break;
      case "prompt_error":
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        if (typeof event.streamingBehavior === "string" && typeof event.promptId === "string") {
          const promptId = event.promptId;
          const errorMessage = typeof event.errorMessage === "string" ? event.errorMessage : undefined;
          // #227: a late prompt_error must not flip an already-delivered row.
          setPendingQueuedMessages((current) => transitionPendingQueued(current, promptId, "failed", errorMessage, ["sending", "queued"]));
          if (sessionIdRef.current) void loadOutline();
        }
        restoreRejectedPrompt(event);
        break;
      case "host_wait_timing": {
        // #186 feature B: server-owned admission/segment stamps. Landed via
        // the ref so the SDK frame that caused the change (agent_start,
        // message_end, ...) stamps the phase from it; refresh a phase already
        // showing a wait (optimistic send, retry/compaction continuations).
        syncWaitTiming(
          typeof event.admittedAt === "number" ? event.admittedAt : null,
          typeof event.waitStartedAt === "number" ? event.waitStartedAt : null,
        );
        setAgentPhase((prev) => (prev?.kind === "waiting_model" ? waitingModelPhase() : prev));
        break;
      }
      case "goal_updated": {
        // Native goal lifecycle (goal tool, host commands, budget limits)
        // pushes the new state so every open tab follows without a poll.
        const next = goalStateFromGoalUpdated(event);
        if (next !== undefined) {
          setGoal(next);
          setGoalLoading(false);
        }
        break;
      }
      case "mode_change": {
        // Server-side transitions (toggle, /plan, plan approval) push the new
        // mode so every open browser tab follows without waiting for a poll.
        const enabled = event.mode === "plan";
        const planFilePath = typeof event.planFilePath === "string" ? event.planFilePath : undefined;
        setPlanMode((prev) => ({
          enabled,
          ...(planFilePath ? { planFilePath } : {}),
          available: prev?.available ?? true,
        }));
        break;
      }
      case "session_renamed": {
        const title = event.title as string | undefined;
        const eventSessionId = event.sessionId as string | undefined;
        if (title && (!eventSessionId || eventSessionId === sessionIdRef.current)) onSessionRenamed?.(title);
        break;
      }
      case "recap": {
        // Idle recap from the session host (#175): an ephemeral side-turn
        // reply pushed as a "recap" frame. Strict session-id guard (the frame
        // contract always carries sessionId): a stale or foreign frame must
        // never surface in this transcript.
        const text = event.text as string | undefined;
        const eventSessionId = event.sessionId as string | undefined;
        if (!text || eventSessionId !== sessionIdRef.current) break;
        const reports = sanitizeRecapReports(event.reports);
        const turn = sanitizeRecapTurn(event.turn);
        setRecapNotices((prev) => appendRecapNotice(prev, text, createClientId(), reports, turn));
        break;
      }
      case "extension_ui_cancelled":
        if (typeof event.requestId === "string") {
          setExtensionDialog((cur) => cur?.id === event.requestId ? null : cur);
        }
        break;
      case "extension_error":
        addNotice({
          type: "error",
          message: (event.error as string | undefined) ?? "Extension command failed",
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        const msg = event.message as Partial<AgentMessage> | undefined;
        // Custom messages (e.g. the hidden eager-task-prelude injected at turn
        // start) are not model output: message_end upserts them, and clearing
        // the phase here would end and restart the model wait (#170).
        if (msg?.role === "user" || msg?.role === "custom") {
          break;
        }
        // Resumed model output ends a background hold (#229 E3).
        setBackgroundHold(false);
        if (msg) {
          dispatch({ type: "update", message: normalizeToolCalls(msg as AgentMessage) });
        }
        setAgentPhase(null);
        break;
      }
      case "message_end": {
        // Late-event handling (#124): message_end is accepted even after the
        // run settled (frames can arrive after settlement) — the durable
        // in-place upsert makes a journaled copy idempotent instead of a
        // duplicate. Streaming start/update stay guarded below so buffered
        // frames never resurrect a ghost streaming bubble.
        const completed = event.message as AgentMessage | undefined;
        if (completed && completed.role === "user") {
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. The optimistic bubble may sit
          // anywhere in the LIVE TAIL — assistant/toolResult message_end
          // events routinely land after it during a tool-heavy turn — so
          // search the whole tail and replace it IN PLACE (never move it to
          // the end). Only the optimistic bubble may be consumed this way and
          // only once: later same-text queue deliveries must still append.
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          setTranscript((prev) => {
            const prevMessages = prev.messages;
            const durableCount = Math.min(prev.entryIds.length, prevMessages.length);
            const commit = (messages: AgentMessage[]) => ({ messages, entryIds: prev.entryIds });
            if (optimisticKey) {
              for (let index = prevMessages.length - 1; index >= durableCount; index -= 1) {
                const candidate = prevMessages[index];
                if (candidate.role !== "user" || userMessageKey(candidate) !== optimisticKey) continue;
                if (optimisticKey === deliveredKey) return prev;
                const next = [...prevMessages];
                next[index] = delivered;
                return commit(next);
              }
            }
            // Splice race (#99): the entry may already sit in the DURABLE
            // journal window — replace that copy in place, never append.
            // The journal stores the same SDK object the wire event emits,
            // so the raced copy carries an IDENTICAL timestamp; a later
            // same-text queued delivery (steer/follow-up set no optimistic
            // key) has a fresh timestamp and must still append. Legacy
            // deliveries without a timestamp fall back to the bounded
            // last-5 search. Identity is the normalized user key (string vs
            // array content forms match); only durable entries are searched.
            const deliveredTs = delivered.timestamp;
            const durableSearchFrom = deliveredTs != null ? 0 : Math.max(0, durableCount - 5);
            for (let index = durableCount - 1; index >= durableSearchFrom; index -= 1) {
              const candidate = prevMessages[index];
              if (candidate.role !== "user" || userMessageKey(candidate) !== deliveredKey) continue;
              if (deliveredTs != null && candidate.timestamp !== deliveredTs) continue;
              const next = [...prevMessages];
              next[index] = delivered;
              return commit(next);
            }
            return commit([...prevMessages, delivered]);
          });
        } else if (completed) {
          const normalized = normalizeToolCalls(completed);
          setTranscript((prev) => {
            const nextMessages = upsertCompletedMessage(prev.messages, prev.entryIds.length, normalized);
            return nextMessages === prev.messages ? prev : { messages: nextMessages, entryIds: prev.entryIds };
          });
        }
        if (completed && completed.role === "user") {
          // #212: a delivered steer / follow-up settles its optimistic row.
          const deliveredText = extractMessageText(completed);
          if (deliveredText) {
            setPendingQueuedMessages((current) => markPendingQueuedDelivered(current, deliveredText));
          }
        }
        const sid = sessionIdRef.current;
        if (sid) void refreshContextUsage(sid);
        // Durable completion: refresh the outline so mid-turn entries are
        // reachable before turn end (coalesced, never per streamed token).
        if (sid) void loadOutline();
        dispatch({ type: "reset" });
        setAgentPhase(waitingModelPhase());
        break;
      }
      case "tool_execution_start": {
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return waitingModelPhase();
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "subagent_lifecycle": {
        const payload = event.payload as {
          id?: string;
          index?: number;
          agent?: string;
          agentSource?: SubagentSnapshot["agentSource"];
          description?: string;
          status?: "started" | "completed" | "failed" | "aborted";
          sessionFile?: string;
          parentToolCallId?: string;
        } | undefined;
        if (!payload?.id) break;
        if (payload.status !== "started") {
          const terminalStatus: SubagentSnapshot["status"] = payload.status === "failed"
            ? "failed"
            : payload.status === "aborted"
              ? "aborted"
              : "completed";
          setSubagents((current) => {
            const previous = current.find((subagent) => subagent.id === payload.id);
            const finished: SubagentSnapshot = {
              id: payload.id!,
              index: payload.index ?? previous?.index ?? 0,
              agent: payload.agent ?? previous?.agent ?? payload.id!,
              agentSource: payload.agentSource ?? previous?.agentSource ?? "bundled",
              description: payload.description ?? previous?.description,
              status: terminalStatus,
              task: previous?.task,
              assignment: previous?.assignment,
              sessionFile: payload.sessionFile ?? previous?.sessionFile,
              parentToolCallId: payload.parentToolCallId ?? previous?.parentToolCallId,
              lastUpdate: Date.now(),
              progress: previous?.progress ? { ...previous.progress, status: terminalStatus } : undefined,
            };
            return mergeSubagentSnapshots(current, [finished]);
          });
          // #135: terminal subagent event — the live badge flips via the
          // snapshot merge above; refresh the outline so durable delivery
          // rows appear once journaled (coalesced, never per progress frame).
          if (sessionIdRef.current) void loadOutline();
          break;
        }
        const started: SubagentSnapshot = {
          id: payload.id,
          index: payload.index ?? 0,
          agent: payload.agent ?? payload.id,
          agentSource: payload.agentSource ?? "bundled",
          description: payload.description,
          status: "running",
          sessionFile: payload.sessionFile,
          parentToolCallId: payload.parentToolCallId,
          lastUpdate: Date.now(),
        };
        setSubagents((previous) => mergeSubagentSnapshots(previous, [started]));
        break;
      }
      case "subagent_progress": {
        const payload = event.payload as {
          index?: number;
          agent?: string;
          agentSource?: SubagentSnapshot["agentSource"];
          task?: string;
          assignment?: string;
          sessionFile?: string;
          parentToolCallId?: string;
          progress?: SubagentSnapshot["progress"];
        } | undefined;
        if (!payload?.progress) break;
        const progress = payload.progress;
        const snapshot: SubagentSnapshot = {
          id: progress.id,
          index: payload.index ?? progress.index,
          agent: payload.agent ?? progress.agent,
          agentSource: payload.agentSource ?? "bundled",
          description: progress.description,
          status: progress.status,
          task: payload.task ?? progress.task,
          assignment: payload.assignment ?? progress.assignment,
          sessionFile: payload.sessionFile,
          parentToolCallId: payload.parentToolCallId,
          lastUpdate: Date.now(),
          progress,
        };
        setSubagents((previous) => mergeSubagentSnapshots(previous, [snapshot]));
        break;
      }
      case "queue_update":
        applyQueuedMessages({
          steering: [...((event.steering as string[] | undefined) ?? [])],
          followUp: [...((event.followUp as string[] | undefined) ?? [])],
        });
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        // #186: a retry opens a new model-wait segment (the host frame has
        // already restamped waitTimingRef).
        setAgentPhase((prev) => (prev?.kind === "waiting_model" ? waitingModelPhase() : prev));
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "retry_fallback_applied":
      case "retry_fallback_succeeded": {
        // A late frame from a settled run must not resurrect the banner: the
        // stream replays after a frozen tab or a reconnect (#138).
        if (!agentRunningRef.current) break;
        const runId = promptRunIdRef.current;
        if (event.type === "retry_fallback_applied") {
          setFallbackInfo(fallbackApplied(event, runId));
        } else {
          setFallbackInfo((current) => fallbackSucceeded(event, current, runId));
        }
        break;
      }
      case "model_changed": {
        // set_model / a role switch / the host's default-model change all land
        // here. Re-read the canonical session so the composer's model chip
        // follows, unless a user switch is still in flight (loadSession would
        // otherwise clear that pending override).
        if (modelSwitchPendingRef.current) break;
        const sid = sessionIdRef.current;
        if (sid) void loadSession(sid);
        break;
      }
      case "notice": {
        const level = event.level === "warning" ? "warning" : event.level === "error" ? "error" : "info";
        addNotice({ type: level, message: (event.message as string | undefined) ?? "" });
        break;
      }
      case "auto_compaction_start":
      case "compaction_start":
        // The journal rewrite begins now: invalidate every in-flight load so
        // a pre-rewrite response can never install over the compacted window
        // (#176).
        historyLoadGenRef.current += 1;
        setIsCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "auto_compaction_end":
      case "compaction_end":
        setIsCompacting(false);
        // #186: the post-compaction continuation is a fresh wait segment.
        setAgentPhase((prev) => (prev?.kind === "waiting_model" ? waitingModelPhase() : prev));
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
          const sid = sessionIdRef.current;
          if (sid) {
            // Compaction rewrote the transcript: the old window's pages are
            // stale (#99) and the historic overlay's target may be compacted
            // away — drop the overlay and reload the post-compaction tail.
            // Bump the load generation FIRST (#176): loads started before or
            // during the rewrite are invalidated; only the refresh requested
            // here (which captures the new generation) may install.
            historyLoadGenRef.current += 1;
            windowRef.current = null;
            clearHistoricView();
            void requestHistoryRefresh(sid);
            void refreshContextUsage(sid);
          }
        }
        break;
      case "queued_message_status": {
        // #212: host admission receipt for steer / follow_up.
        const kind = event.kind === "follow_up" ? "followUp" : event.kind === "steer" ? "steer" : undefined;
        if (kind && typeof event.message === "string") {
          const clientId = typeof event.clientId === "string" ? event.clientId : undefined;
          const promptId = typeof event.promptId === "string" ? event.promptId : undefined;
          const message = event.message;
          const state = event.status === "failed" ? "failed" : "queued";
          const error = typeof event.error === "string" ? event.error : undefined;
          setPendingQueuedMessages((current) => applyQueuedMessageStatus(current, {
            ...(clientId ? { clientId } : {}),
            ...(promptId ? { promptId } : {}),
            kind,
            text: message,
            state,
            ...(error ? { error } : {}),
          }));
          if (event.status === "failed") {
            const sid = sessionIdRef.current;
            if (sid) void loadOutline();
          }
        }
        break;
      }
      case "host_wait_tool": {
        // §10: a long `wait` tool started/ended. Steer interrupts it in
        // the SDK; the ended frame is the interrupt confirmation. Keyed by
        // toolCallId + owning run: a late end from an old run never clears
        // a new run's wait, and a second concurrent wait no longer
        // overwrites the first.
        if (typeof event.toolCallId === "string") {
          const toolCallId = event.toolCallId;
          const runId = typeof event.runId === "number" && Number.isFinite(event.runId) ? event.runId : undefined;
          if (event.status === "waiting" && typeof event.startedAt === "number") {
            const startedAt = event.startedAt;
            setActiveWaits((current) => addActiveWait(current, {
              toolCallId,
              startedAt,
              ...(runId !== undefined ? { runId } : {}),
            }));
          } else if (event.status === "ended") {
            setActiveWaits((current) => removeActiveWait(current, {
              toolCallId,
              ...(runId !== undefined ? { runId } : {}),
            }));
          }
        }
        break;
      }
      case "smart-todo:state-changed": {
        // #212: an owner answer (or start) landed host-side. Refresh the
        // outline and bump the panel signal immediately.
        setSmartTodoSignal((n) => n + 1);
        if (sessionIdRef.current) void loadOutline();
        break;
      }
      case "extension_ui_request":
        handleExtensionUiRequest(event as ExtensionUiRequest);
        break;
    }
  }, [addNotice, applyQueuedMessages, cancelEventStreamGrace, clearHistoricView, confirmPrompt, handleExtensionUiRequest, loadOutline, loadSession, markAppliedActivitySeq, notifyPromptStage, notifyStageSettled, onSessionRenamed, refreshContextUsage, requestHistoryRefresh, restoreRejectedPrompt, scheduleEventStreamClose, settleUiStage]);
  handleAgentEventRef.current = handleAgentEvent;

  // A send path that failed before the server accepted the submission must
  // put the user's text (and attached images) back into the composer instead
  // of losing it (#83). restoreSubmission re-persists the draft synchronously
  // and merges with anything typed since — the failed text is prepended
  // above newer input, never a clobber.
  const restoreFailedSubmission = useCallback((
    label: string,
    e: unknown,
    message: string,
    images: AttachedImage[] | undefined,
    targetDraftKey?: string,
  ) => {
    console.error(label, e);
    addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
    opts.chatInputRef?.current?.restoreSubmission?.(
      message,
      images?.map(({ data, mimeType }) => ({ data, mimeType })),
      targetDraftKey,
    );
  }, [addNotice, opts.chatInputRef]);

  // `draftKey` is the composer draft the text was taken from (ChatInput passes
  // it): it stays a pending draft until the turn is confirmed, and a rejected
  // send is restored into exactly that draft.
  const handleSend = useCallback(async (message: string, images?: AttachedImage[], draftKey?: string) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return;
    if (agentRunningRef.current || bashRunningRef.current) {
      // ChatInput already took the text out of the composer (it stays a pending
      // draft). This send cannot start, so hand the text back rather than drop it.
      restoreFailedSubmission(
        "Failed to send message:",
        new Error(bashRunningRef.current ? "Cannot send while a shell command is running" : "Cannot send while the agent is running"),
        message,
        images,
        draftKey,
      );
      return;
    }
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    const isBashCommand = !images?.length && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) return;
      await executeBashRef.current?.(bashCmd, isExcluded);
      return;
    }

    const promptRunId = promptRunIdRef.current + 1;
    // The server echoes this id in the prompt's prompt_done / prompt_error: it
    // is what attributes those events to this submission and to no other (#88).
    const promptId = createClientId();
    cancelEventStreamGrace();
    rpcPromptPendingRef.current = true;
    // From here the text is an unconfirmed submission (#88): it stays a pending
    // draft until this prompt's own prompt_done confirms the turn.
    const submission = submissions.track(draftKey, message, promptId);
    inFlightPromptRef.current = { promptId, message, images };

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    setTranscript((prev) => ({ messages: [...prev.messages, userMsg], entryIds: prev.entryIds }));
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    setAgentRunning(true);
    // A new local send is a new completion stage (#229 review round 2) and
    // ends any background hold the previous run left visible.
    stageNotifiedRef.current = false;
    setBackgroundHold(false);
    syncWaitTiming(null, null);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : waitingModelPhase());
    dispatch({ type: "start" });
    // Sending leaves any historic browsing view and resumes follow (#201):
    // the user is engaging the live tail again, so new output should stay
    // in view even if they had scrolled up to read.
    clearHistoricView();
    resumeAutoFollow();

    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    const titleLocale = readUiLocale();
    let sentSessionId: string | null = null;
    let promptRequestStarted = false;

    try {
      if (isNew && newSessionCwd) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();

        if (sid) {
          sentSessionId = sid;
          if (selectedModel) {
            setPendingModel(selectedModel);
            if (existingSid) {
              await sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
            }
          }
          await ensureEventsConnected(sid);
          promptRequestStarted = true;
          await sendAgentCommand(sid, {
            type: "prompt",
            promptId,
            message,
            ...(titleLocale ? { locale: titleLocale } : {}),
            ...(piImages?.length ? { images: piImages } : {}),
          });
          promoteNewSession(1, message);
        }
      } else if (session) {
        sentSessionId = session.id;
        await ensureEventsConnected(session.id);
        promptRequestStarted = true;
        await sendAgentCommand(session.id, {
          type: "prompt",
          promptId,
          message,
          ...(titleLocale ? { locale: titleLocale } : {}),
          ...(piImages?.length ? { images: piImages } : {}),
        });
      }
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
    } catch (e) {
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e);
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // until server state confirms the run is idle.
      if (!definitivelyRejected && sentSessionId) {
        // Delivery is unknown: the draft stays on record, and no event (not even
        // one naming this promptId) may confirm it.
        submissions.untrack(submission);
        void waitForPromptSettlement(sentSessionId, promptRunId);
        return;
      }
      rpcPromptPendingRef.current = false;
      agentRunningRef.current = false;
      closeEvents();
      const optimisticKey = optimisticUserMessageKeyRef.current;
      if (optimisticKey) {
        setTranscript((prev) => {
          const last = prev.messages[prev.messages.length - 1];
          return last?.role === "user" && userMessageKey(last) === optimisticKey
            ? { messages: prev.messages.slice(0, -1), entryIds: prev.entryIds }
            : prev;
        });
      }
      // The prompt never reached the agent: restore the user's text (and any
      // attached images) into the composer. Mirrors the shell-command
      // recovery in executeBash; restoreFailedSubmission also keeps the
      // error notice.
      restoreFailedSubmission(
        "Failed to send message:",
        e,
        message,
        images,
        // The draft the text came from. For a first send that is still the
        // provisional `new:<cwd>` key: the session id only becomes the
        // composer's key once promoteNewSession ran, so it is never the target.
        draftKey,
      );
      // The text is back in the composer: nothing is left unconfirmed.
      submissions.untrack(submission);
      inFlightPromptRef.current = null;
      optimisticUserMessageKeyRef.current = null;
      setAgentRunning(false);
      setAgentPhase(null);
      syncWaitTiming(null, null);
      dispatch({ type: "end" });
    }
  }, [isNew, newSessionCwd, newSessionModel, session, ensureNewSession, ensureEventsConnected, promoteNewSession, waitForPromptSettlement, restoreFailedSubmission, cancelEventStreamGrace, closeEvents, submissions, clearHistoricView, resumeAutoFollow]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    clearHistoricView();
    setPendingBash({ command, excludeFromContext });
    setBashRunning(true);
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      await sendAgentCommand(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      await loadSession(sid);
      promoteNewSession(1, inputText);
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      opts.chatInputRef?.current?.insertIfEmpty(inputText);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, ensureNewSession, loadSession, opts.chatInputRef, promoteNewSession, session, clearHistoricView]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (bashRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    try {
      // An aborted turn may never have recorded the prompt: its submission
      // leaves the tracker, so no event can confirm it, and its draft stays on record.
      const inFlight = agentRunningRef.current ? inFlightPromptRef.current : null;
      if (inFlight) {
        submissions.takeById(inFlight.promptId);
        inFlightPromptRef.current = null;
      }
      // §10: do not clear active waits here — the abort is only confirmed
      // when the run terminates (agent_settled / idle poll), which clears
      // the waits it owned.
      await sendAgentCommand(sid, { type: "abort" });
    } catch (e) {
      console.error("Failed to abort:", e);
    }
  }, [submissions]);

  const handleFork = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork",
        entryId,
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
    } finally {
      setForkingEntryId(null);
    }
  }, [onSessionForked]);

  const handleNavigate = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    // Invalidate in-flight loads FIRST (#176): a background refresh that
    // completes after navigate_tree must never install the pre-branch window
    // over the new branch.
    historyLoadGenRef.current += 1;
    try {
      // Await the server transition BEFORE touching any view state: only a
      // committed navigate_tree may clear the durable window. A failed
      // command keeps the old branch fully intact.
      await sendAgentCommand(sid, { type: "navigate_tree", targetId: entryId });
    } catch (e) {
      console.error("Failed to navigate branch:", e);
      addNotice({
        type: "error",
        message: `Failed to switch branch: ${e instanceof Error ? e.message : String(e)}`,
      });
      return;
    }
    // Explicit branch selection invalidates the historic view + outline scope.
    clearHistoricView();
    outlineGenRef.current += 1;
    // Drop the old branch's outline so the rail never shows stale entries while
    // the new branch loads; refetch once the new window is installed.
    setOutline([]);
    outlineAnchorRef.current = null;
    // Branch switch invalidates the windowed pages: the bounded tail of the
    // target leaf replaces them (cache key carries the leaf, #99).
    windowRef.current = null;
    // Bounded context read pinned to the target leaf (the server selects the
    // branch; stale/missing targets arrive as 409/404); only a successful
    // install advances the leaf and outline.
    const installed = await loadContext(sid, entryId);
    if (!installed || sessionIdRef.current !== sid) return;
    setActiveLeafId(entryId);
    void loadOutline();
  }, [addNotice, loadContext, clearHistoricView, loadOutline]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    // Same transition order as handleNavigate (#176): invalidate old loads,
    // await the server transition, then read/install — never load first.
    historyLoadGenRef.current += 1;
    if (leafId) {
      try {
        await sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId });
      } catch (e) {
        console.error("Failed to navigate branch:", e);
        addNotice({
          type: "error",
          message: `Failed to switch branch: ${e instanceof Error ? e.message : String(e)}`,
        });
        return;
      }
    }
    clearHistoricView();
    outlineGenRef.current += 1;
    setOutline([]);
    outlineAnchorRef.current = null;
    windowRef.current = null;
    const installed = await loadContext(sid, leafId);
    if (!installed || sessionIdRef.current !== sid) return;
    setActiveLeafId(leafId);
    void loadOutline();
  }, [addNotice, loadContext, clearHistoricView, loadOutline]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      try {
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      } catch (e) {
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    try {
      await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      // Pi persists model_change synchronously. Reload the canonical session so
      // the model, thinking level, and active leaf all advance together.
      modelSwitchPendingRef.current = false;
      await loadSession(sid);
    } catch (e) {
      console.error("Failed to set model:", e);
      modelSwitchPendingRef.current = false;
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
      });
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the session file settle the displayed model.
      await loadSession(sid);
    } finally {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
    }
  }, [addNotice, currentModelOverride, isNew, loadSession, setNewSessionModel]);

  /**
   * Switch the session onto the model configured for one of omp's roles.
   *
   * The role is sent along, not just the model, so the transcript records which
   * role drove the change — the same thing `/model` does in the TUI, and what
   * lets omp resolve retry fallbacks for that role later.
   */
  const handleRoleModelChange = useCallback(async (role: string) => {
    const assignment = modelRoles.find((candidate) => candidate.role === role);
    const resolved = assignment?.resolved;
    if (!resolved) return;

    if (isNew) {
      const selectedModel = { provider: resolved.provider, modelId: resolved.modelId };
      const selectedThinkingLevel = resolved.thinkingLevel === "auto"
        ? null
        : resolved.thinkingLevel as Exclude<ThinkingLevelOption, "auto"> | undefined;
      // A role selector can pin a level (`provider/model:high`). Preserve that
      // pin for deferred creation so the initial AgentSession receives it.
      thinkingLevelOverrideRef.current = selectedThinkingLevel ?? null;
      setThinkingLevel(selectedThinkingLevel ?? "auto");
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
    }
    const sid = sessionIdRef.current ?? (isNew ? await ensuringNewSessionRef.current : null);
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_role_model", role });
      if (!isNew) setCurrentModelOverride({ provider: resolved.provider, modelId: resolved.modelId });
    } catch (e) {
      console.error("Failed to set role model:", e);
    }
  }, [isNew, modelRoles, setNewSessionModel]);

  const handleCompact = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompacting) return;
    setIsCompacting(true);
    setCompactError(null);
    setCompactResult(null);
    try {
      const result = await sendAgentCommand<CompactCommandResult>(sid, { type: "compact" });
      setCompactResult(readCompactResult(result, "manual"));
      // Invalidate pre-rewrite in-flight loads before dropping the window
      // (#176): the reload below captures the new generation; compaction_end
      // SSE frames bump it again, so neither can install a stale window.
      historyLoadGenRef.current += 1;
      windowRef.current = null;
      clearHistoricView();
      await loadSession(sid, true);
    } catch (e) {
      setCompactError(e instanceof Error ? e.message : String(e));
      setCompactResult(null);
    } finally {
      setIsCompacting(false);
    }
  }, [isCompacting, loadSession, clearHistoricView]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const modelsUrl = apiPath(modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models");
    const res = await fetch(modelsUrl, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json() as ModelsResponse;
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setHiddenModelCount(d.hiddenModelCount);
    setHiddenByProvider(d.hiddenByProvider);
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    setModelRoles(d.roles ?? []);
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    if (isNew && !sessionIdRef.current) {
      const match = d.defaultModel
        ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
        : undefined;
      const displayModel = match ?? nextModelList[0];
      setNewSessionDefaultModel(displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null);
      // Thinking level is seeded only by the conversation-config snapshot
      // (#186), which resolves pin-vs-defaultThinkingLevel server-side
      // exactly like host startup; seeding "auto" here contradicted it.
    }
  }, [isNew, newSessionCwd, session?.cwd]);

  // Enter/exit plan mode through the server's ACP-semantics transition. Both
  // the composer toggle and `/plan` call this — the same path, never a prompt.
  // Returns null on success, or the (already noticed) error message: callers
  // must treat a failed transition as an error so the composer keeps the
  // unsent text (issue #68 follow-up: remote 0.5.6 lacks set_plan_mode and
  // answers HTTP 500; a "handled" success would silently clear the draft).
  const handleSetPlanMode = useCallback(async (enabled: boolean): Promise<string | null> => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      const message = "No active session";
      addNotice({ type: "error", message });
      return message;
    }
    try {
      const result = await sendAgentCommand<{ planMode?: WebPlanModeInfo }>(sid, {
        type: "set_plan_mode",
        enabled,
      });
      if (result?.planMode) setPlanMode(result.planMode);
      return null;
    } catch (e) {
      const message = planModeTransitionErrorMessage(e instanceof Error ? e.message : String(e));
      addNotice({ type: "error", message });
      return message;
    }
  }, [addNotice, ensureNewSession]);

  // Native goal control (#205 Phase 0): create / pause / resume / drop /
  // get through the existing `goal` wire command. Returns the raw server
  // error message (the UI maps known ones to localized copy) or null.
  // No auto-continuation setting is touched here.
  const handleGoalAction = useCallback(async (action: GoalAction): Promise<string | null> => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return "No active session";
    try {
      const result = await sendAgentCommand<unknown>(sid, goalCommandForAction(action));
      // A late result for a session we have since left must not overwrite
      // the new session's mirrored state.
      if (sessionIdRef.current !== sid) return null;
      const next = goalStateFromGoalResult(result);
      if (next !== undefined) {
        setGoal(next);
        setGoalLoading(false);
        // A goal is durable user intent even before the first chat message.
        // Give it a reloadable URL and move any unsent draft with the session.
        if (action.op === "create" && next) promoteNewSession();
        // Explicit refresh can be the command that revives an idle host.
        // A journal-only tab had no SSE to receive its restored decorations.
        if (action.op === "get" && !isNew) await loadSession(sid, false, true);
      }
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }, [ensureNewSession, isNew, loadSession, promoteNewSession]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats") {
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          setIsCompacting(true);
          setCompactError(null);
          setCompactResult(null);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          // Invalidate pre-rewrite in-flight loads before dropping the window
          // (#176); the reload below captures the new generation.
          historyLoadGenRef.current += 1;
          windowRef.current = null;
          clearHistoricView();
          if (await loadSession(sid, true)) promoteNewSession();
          return complete({ handled: true, message: "Compacted context" });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: "No assistant message to copy" });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        case "plan": {
          // Web-native /plan: route through the same set_plan_mode transition
          // as the composer toggle instead of falling back to a model prompt.
          const intent = planSlashCommandIntent(text, planMode?.enabled ?? false);
          if (!intent) return { handled: false };
          // A failed transition must surface as an error so ChatInput keeps
          // the composer text and dispatches nothing — only a successful
          // transition clears the input (issue #68 follow-up).
          const transitionError = await handleSetPlanMode(intent.enabled);
          return planSlashCommandOutcome(intent, transitionError);
        }

        default: {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const result = await sendAgentCommand<{
            handled: boolean;
            output?: string[];
            prompt?: string;
          }>(sid, {
            type: "execute_slash_command",
            message: text,
          });
          if (!result?.handled) return { handled: false };
          const output = result.output?.filter((line) => line.trim()).join("\n\n") ?? "";
          if (output) appendCommandOutput(output);
          if (result.prompt) return { handled: true, prompt: result.prompt };
          if (output) return { handled: true };
          return complete({ handled: true, message: "Command completed" });
        }
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (commandName === "compact") setIsCompacting(false);
    }
  }, [addNotice, appendCommandOutput, ensureNewSession, handleSetPlanMode, isCompacting, loadModels, loadSession, loadSlashCommands, loadTools, planMode, promoteNewSession, onSessionStatsPanelOpen, clearHistoricView]);

  // #212: steer / follow-up insert an optimistic chat row on the send tap
  // (sending -> queued on the host receipt -> delivered on message_end).
  // Steer interrupts the current turn (including a long `wait`); follow-up
  // is explicit: it is delivered only after the current turn ends. On
  // failure the row flips to failed and the text returns to the composer.
  const sendQueuedMessage = useCallback(async (
    kind: QueuedDeliveryKind,
    wireType: "steer" | "follow_up",
    message: string,
    images: AttachedImage[] | undefined,
    draftKey: string | undefined,
    label: string,
  ) => {
    const sid = sessionIdRef.current;
    if (!sid) {
      restoreFailedSubmission(label, new Error("No active session"), message, images, draftKey);
      return;
    }
    const clientId = createClientId();
    setPendingQueuedMessages((current) => [...current, createPendingQueuedMessage(kind, message, clientId)]);
    void loadOutline();
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: wireType,
        message,
        clientId,
        promptId: clientId,
        ...(piImages?.length ? { images: piImages } : {}),
      });
    } catch (e) {
      setPendingQueuedMessages((current) => {
        // #227: a late failure must not flip an already-delivered row.
        const next = transitionPendingQueued(current, clientId, "failed", e instanceof Error ? e.message : String(e), ["sending", "queued"]);
        return next;
      });
      void loadOutline();
      restoreFailedSubmission(label, e, message, images, draftKey);
      return;
    }
    // The HTTP response awaits the host's queue admission: this is the
    // receipt. The host's queued_message_status frame (when it arrives)
    // re-confirms the same transition by id/text. #227: the receipt can
    // land AFTER message_end settled the row delivered (the steer was
    // injected before the HTTP response resolved) — apply only while the
    // row is still sending so a late receipt never resurrects it.
    setPendingQueuedMessages((current) => transitionPendingQueued(current, clientId, "queued", undefined, ["sending"]));
    confirmQueuedDraft(sid, draftKey, message);
    resumeAutoFollow();
  }, [loadOutline, restoreFailedSubmission, resumeAutoFollow]);

  const handleSteer = useCallback(async (message: string, images?: AttachedImage[], draftKey?: string) => {
    await sendQueuedMessage("steer", "steer", message, images, draftKey, "Failed to steer:");
  }, [sendQueuedMessage]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
    draftKey?: string,
  ) => {
    const sid = sessionIdRef.current;
    if (!sid) {
      restoreFailedSubmission("Failed to queue prompt:", new Error("No active session"), message, images, draftKey);
      return;
    }
    // Unlike a plain steer / follow-up this goes through the prompt path: its
    // outcome is its own prompt_done (confirms the draft) or prompt_error (puts
    // the text back), flagged with this id and `streamingBehavior`. Neither
    // touches the main turn that is running.
    const promptId = createClientId();
    const submission = submissions.track(draftKey, message, promptId);
    setPendingQueuedMessages((current) => [...current, createPendingQueuedMessage(behavior, message, promptId, promptId)]);
    void loadOutline();
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    const titleLocale = readUiLocale();
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        promptId,
        message,
        ...(titleLocale ? { locale: titleLocale } : {}),
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      // #227: same late-receipt guard as sendQueuedMessage — only while
      // the row is still sending.
      setPendingQueuedMessages((current) => transitionPendingQueued(current, promptId, "queued", undefined, ["sending"]));
      resumeAutoFollow();
    } catch (e) {
      // #227: a late failure must not flip an already-delivered row.
      setPendingQueuedMessages((current) => transitionPendingQueued(current, promptId, "failed", e instanceof Error ? e.message : String(e), ["sending", "queued"]));
      void loadOutline();
      submissions.untrack(submission);
      restoreFailedSubmission("Failed to queue prompt:", e, message, images, draftKey);
    }
  }, [loadOutline, restoreFailedSubmission, submissions, resumeAutoFollow]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[], draftKey?: string) => {
    // Follow-up only: delivered after the current turn ends (never
    // interrupts a wait). The optimistic row says so until delivery.
    await sendQueuedMessage("followUp", "follow_up", message, images, draftKey, "Failed to follow up:");
  }, [sendQueuedMessage]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, []);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ steering?: string[]; followUp?: string[] }>(sid, { type: "clear_queue" });
      // clearQueue also emits an empty queue_update, but that only reaches us
      // while SSE is connected — clear locally so idle recalls update the UI.
      applyQueuedMessages({ steering: [], followUp: [] });
      setPendingQueuedMessages([]);
      const texts = [...(result?.steering ?? []), ...(result?.followUp ?? [])];
      if (texts.length > 0) {
        opts.chatInputRef?.current?.prependText(texts.join("\n\n"));
      }
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [applyQueuedMessages, opts.chatInputRef, addNotice]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    setThinkingLevel(level);
    if (isNew && !sessionIdRef.current) {
      thinkingLevelOverrideRef.current = level === "auto" ? null : level;
    }
    if (level === "auto") return; // "auto" leaves pi's current setting untouched
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
    } catch (e) {
      console.error("Failed to set thinking level:", e);
    }
  }, [isNew]);

  const handleToolPresetChange = useCallback(async (preset: "none" | "default" | "full") => {
    const toolNames = getToolNamesForPreset(preset);
    toolPresetTouchedRef.current = true;
    setToolPresetState(preset);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_tools", toolNames });
    } catch (e) {
      console.error("Failed to set tools:", e);
    }
  }, [setToolPresetState]);


  // Load session on mount (#99): cached window already rendered synchronously;
  // a lightweight state probe decides live vs offline. Live → subscribe SSE
  // FIRST, await the connected boundary, load the journal tail anchored to it,
  // then apply buffered post-boundary frames. Offline → bounded detail only,
  // never spawning a host just to browse history.
  useEffect(() => {
    if (!session) {
      return () => {
        bashRecoveryIdRef.current += 1;
        cancelEventStreamGrace();
        closeEvents();
      };
    }
    const sid = session.id;
    sessionIdRef.current = sid;
    historyLoadGenRef.current += 1;
    // #229 review round 3 (finding 1): the ring-seq watermark is per-host;
    // a session switch starts a new seq domain, so restart it (this mount's
    // probe snapshot can never then be flagged stale by the PREVIOUS
    // session's activity).
    appliedActivitySeqRef.current = 0;
    // #229 review round 4 (P2): snapshot watermark is per-host too — restart
    // it with the new session's seq domain (the mount probe below is its
    // first snapshot, never flagged by the PREVIOUS session's state).
    appliedSnapshotSeqRef.current = 0;
    // #229 review round 5 (P2): the mount resets both watermarks to the new
    // session's seq domain too — advance the generation so a get_state still
    // in flight from the PREVIOUS host is dropped when it lands, instead of
    // its hostSeq re-poisoning the just-reset watermarks.
    resyncGenerationRef.current += 1;
    // Session scope change: invalidate outline + any historic navigation.
    outlineGenRef.current += 1;
    clearHistoricView();
    setOutline([]);
    setOutlineUserMessages(0);
    // #175: recap notices are ephemeral — this effect runs on every mount,
    // which IS the session switch (ChatWindow remounts per session).
    setRecapNotices([]);
    setPendingQueuedMessages([]);
    setActiveWaits([]);
    outlineAnchorRef.current = null;
    const generation = historyLoadGenRef.current;
    const current = () => sessionIdRef.current === sid && historyLoadGenRef.current === generation;

    const applyAgentState = (agentState: { running: boolean; state?: AgentStateResponse } | null) => {
      if (!agentState?.running || !current()) return;
      loadTools(sid);
      const state = agentState.state;
      // Mid-turn attach onto a run the host reports held by outside work
      // restores the background row (#229 E3, finding 4): the run is live
      // even though no loop is streaming.
      if (snapshotReportsAsyncHold(state)) {
        agentRunningRef.current = true;
        setAgentRunning(true);
        // #229 review round 2 (finding 1): the adopted run is SDK-active even
        // though no agent_start was seen. If the outside work finishes
        // without a new turn (or the job is cancelled), session_settled is
        // the ONLY settlement frame — the settle handler drops it unless the
        // run is marked active, stranding the row until the 15s
        // reconciliation and skipping the completion callback.
        sdkAgentActiveRef.current = true;
        setBackgroundHold(true);
        setAgentPhase({ kind: "finishing" });
      }
      if (state?.isStreaming || state?.isPromptRunning) {
        sdkAgentActiveRef.current = Boolean(state.isStreaming);
        rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
        agentRunningRef.current = true;
        setAgentRunning(true);
        if (state.admittedAt !== undefined || state.waitStartedAt !== undefined) {
          syncWaitTiming(state.admittedAt ?? null, state.waitStartedAt ?? null);
        }
        setAgentPhase(state.isStreaming ? waitingModelPhase() : { kind: "running_command" });
        dispatch({ type: "start" });
        // Mid-turn attach: show the accumulated partial immediately (#99).
        if (state.activePartial?.message) {
          dispatch({ type: "update", message: normalizeToolCalls(state.activePartial.message as AgentMessage) });
        }
        if (!state.isStreaming && state.isPromptRunning) {
          void waitForPromptSettlement(sid);
        }
      }
      if (state?.isBashRunning) {
        bashRunningRef.current = true;
        setBashRunning(true);
        void waitForBashSettlement(sid);
      }
      if (state) {
        if (state.isCompacting !== undefined) setIsCompacting(state.isCompacting);
        if (state.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
        if (state.tokensPerSecond !== undefined) setTokensPerSecond(state.tokensPerSecond ?? null);
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.thinkingLevel !== undefined) setThinkingLevel((state.thinkingLevel as ThinkingLevelOption) ?? "auto");
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
        if (state.queuedMessages !== undefined) applyQueuedMessages(normalizeQueuedMessages(state.queuedMessages));
        if (state.subagents !== undefined) setSubagents((currentSnapshots) => mergeSubagentSnapshots(currentSnapshots, state.subagents ?? []));
        if (state.planMode !== undefined) setPlanMode(state.planMode ?? null);
        applyGoalFromState(state);
        // §10: reload / mid-wait attach restores the timer from the host
        // instead of restarting it from zero.
        if (state.activeWaits !== undefined) {
          setActiveWaits((current) => restoreActiveWaits(current, state.activeWaits));
        }
      }
    };

    const bootstrap = async () => {
      let agentState: { running: boolean; state?: AgentStateResponse } | null = null;
      try {
        const stateRes = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sid)}/state`));
        if (stateRes.ok) agentState = await stateRes.json() as { running: boolean; state?: AgentStateResponse };
      } catch {
        // State probe failed: fall through to the bounded detail load.
      }
      if (!current()) return;

      if (agentState?.running) {
        // Show the accumulated partial immediately (#99), then hand the whole
        // attach to the ONE resync coordinator (#176): fresh connect →
        // connected boundary → anchored journal load → commit boundary +
        // release the buffer exactly once. No bare connect+commit+release:
        // a failed resync keeps the durable view and the coordinator retries.
        applyAgentState(agentState);
        const installed = await resyncOnce(sid);
        if (!current()) return;
        // A resync that never installs must not leave the opaque page-loading
        // screen up: the bounded detail load still works when only the live
        // stream is broken (#100 fail-open on the mount path). A successful
        // resync already cleared the latch.
        if (!installed) {
          setLoading(false);
          // #228 review round 4: the round-3 established gate counts the
          // committed durable window, so on a mount whose window came ONLY
          // from the localStorage cache (cacheOnlyWindowRef still set — no
          // network install yet) an initial attach whose host dies before
          // `connected` is probe-suppressed as a legitimate idle reap. That
          // is the right call for the retry loop (no respawn storm), but the
          // cache slice alone must never be the final view: it can be stale
          // and carries no session metadata or outline. Recover it with one
          // bounded detail read — deliberately NOT another coordinator
          // (re)connect, so the stopped SSE retry loop stays stopped. A network window
          // already on screen (cacheOnlyWindowRef cleared by the install) has
          // server-backed content; nothing to recover there.
          // #228 review round 5: provenance comes from cacheOnlyWindowRef,
          // NOT cacheBootedUserRef — an anonymous-scope cache hit (username
          // unresolved or /api/auth/web-me failed) stores the window under a null
          // username, and the fallback must fire for it exactly like for a
          // named-user cache boot.
          if (windowRef.current !== null && cacheOnlyWindowRef.current) {
            void loadSession(sid, false, false);
          }
        }
        // #175: the stream is live, so a recap the host buffered while this
        // page was closed can reach it. Once per mount, existing sessions
        // only — and only after a successful install+release, so a recap can
        // never render ahead of an unreleased buffer.
        if (installed) void requestRecapRedelivery(sid).catch(() => {});
        return;
      }

      const loaded = await loadSession(sid, windowRef.current === null, true);
      if (!current()) return;
      const loadedState = loaded && typeof loaded === "object" ? loaded : null;
      applyAgentState(loadedState);
      if (loadedState?.running) {
        // The host turned out to be running after all: route through the
        // same resync coordinator for THIS connection's fresh boundary —
        // anchored load first, then commit boundary + release (#176).
        const installed = await resyncOnce(sid);
        if (!current()) return;
        if (installed) void requestRecapRedelivery(sid).catch(() => {});
      }
    };
    void bootstrap();
    return () => {
      bashRecoveryIdRef.current += 1;
      historyLoadGenRef.current += 1;
      outlineGenRef.current += 1;
      clearHistoricView();
      cancelEventStreamGrace();
      closeEvents();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A brand-new chat has no session yet, so the composer seeds plan mode,
  // thinking level and tool preset from the authoritative conversation-
  // config snapshot (#186) — the same values host startup will apply —
  // instead of browser defaults. Until it lands they stay null and the
  // composer shows neutral placeholders. Guards defer to anything the user
  // (or SSE) set while the fetch was in flight. Failures retry a bounded
  // number of times; once a session exists the snapshot is irrelevant
  // because ensure_session's reply and live state carry the real values.
  useEffect(() => {
    if (!isNew || !newSessionCwd) return;
    let cancelled = false;
    let retry: number | undefined;
    let attempts = 0;
    const load = async () => {
      try {
        const res = await fetch(apiPath(`/api/conversation-config?cwd=${encodeURIComponent(newSessionCwd)}`), {
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const snap = await res.json() as ConversationConfigSnapshot;
        if (cancelled || sessionIdRef.current) return;
        const startsInPlan = planModeStartupInfo(snap.effective.planDefaultOnStartup, snap.effective.planEnabled);
        setPlanMode((prev) => prev ?? startsInPlan);
        if (thinkingLevelOverrideRef.current === null) {
          setThinkingLevel(snap.effective.thinkingLevel as ThinkingLevelOption);
        }
        if (!toolPresetTouchedRef.current) {
          setToolPresetState(snap.effective.toolPreset);
        }
      } catch {
        attempts += 1;
        if (!cancelled && !sessionIdRef.current && attempts !== 15) {
          retry = window.setTimeout(load, 2000);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (retry !== undefined) window.clearTimeout(retry);
    };
  }, [isNew, newSessionCwd, setToolPresetState]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);

  // Immediate upward keyboard intent cancels follow even before the browser
  // emits the resulting scroll event (the library handles wheel/touch/scrollbar
  // and the scroll event itself). Editable targets are excluded so typing in the
  // composer never pauses the transcript.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!UPWARD_SCROLL_KEYS[event.key]) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
      pauseAutoFollow();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pauseAutoFollow]);

  // Prepending an earlier page must not move the viewport (#99/#104): the library
  // does not compensate scroll anchoring while follow is escaped. Restore on the
  // actual prepend commit (the loader sets prependAnchorRef right before install),
  // never on unrelated live growth during the await. Follow stays paused.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    if (anchor === null) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    prependAnchorRef.current = null;
    let top: number | null = null;
    if (anchor.entryId) {
      const el = container.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(anchor.entryId)}"]`);
      if (el) {
        top = container.scrollTop + (el.getBoundingClientRect().top - container.getBoundingClientRect().top) - anchor.offset;
      }
    }
    if (top === null) top = container.scrollHeight - anchor.distance;
    // Write through the library's scrollTop setter so the resulting scroll event is
    // ignored (ignoreScrollToTop) — a direct write could re-lock follow when paused
    // near the bottom, yanking the viewport on LoadEarlier.
    stickState.scrollTop = Math.max(0, top);
  }, [shownMessages.length, scrollContainerRef, stickState]);

  // Explicit "Load earlier": one bounded page prepended before the shown head.
  // While browsing history it pages the OVERLAY (own anchor/head/leaf, never the
  // live window/cache); otherwise it pages the live journal window. No scroll autoload.
  const handleLoadEarlier = useCallback(async () => {
    pauseAutoFollow();
    if (historyBrowsingRef.current) {
      await loadEarlierOverlay();
    } else {
      await loadEarlierHistory();
    }
  }, [loadEarlierHistory, loadEarlierOverlay, pauseAutoFollow]);

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  useEffect(() => {
    if (noticeState.visible.length === 0) return;
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, NOTICE_VISIBLE_MS);
    return () => clearTimeout(t);
  }, [noticeState.visible]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  return {
    // State
    data, loading, error, refreshError, activeLeafId, messages: shownMessages, entryIds: shownEntryIds, streamState,
    agentRunning, modelNames, modelList, modelError, modelScopeWarnings, hiddenModelCount, hiddenByProvider, modelThinkingLevels, modelThinkingLevelMaps, modelRoles, newSessionModel, toolPreset, thinkingLevel,
    retryInfo, fallbackInfo, contextUsage, tokensPerSecond, systemPrompt, forkingEntryId,
    isCompacting, compactError, compactResult, currentModel, displayModel, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages, pendingQueuedMessages, longWait, activeWaits, smartTodoSignal, subagents, planMode, goal, goalLoading,
    notices: noticeState.visible, recapNotices, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection: isNew && newSessionModel === null,
    agentPhase, backgroundHold,
    isNew,
    historyHasEarlier: historyBrowsing ? (historyOverlay?.hasEarlier ?? false) : historyHasEarlier,
    historyLoading, handleLoadEarlier,
    // #104 follow controller + outline + historic navigation
    autoFollow, pauseAutoFollow, resumeAutoFollow, toggleAutoFollow,
    outline: outlineEntries, outlineLoading, outlineError, loadOutline,
    historyBrowsing, historyTargetEntryId, historyNavigationLoading, historyNavigationError,
    handleJumpToEntry, handleReturnToLatest, cancelHistoryNavigation,
    // Refs
    sessionIdRef, eventSourceRef, scrollContainerRef, scrollContentRef,
    // Actions
    handleSend, handleAbort, handleFork, handleNavigate, handleModelChange, handleRoleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleRecallQueue,
    handleBuiltinSlashCommand, handleSetPlanMode, handleGoalAction,
    handleToolPresetChange, handleThinkingLevelChange, loadTools, loadSlashCommands, setActiveLeafId, setData,
    uploadSessionFiles,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
