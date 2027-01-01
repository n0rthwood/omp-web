"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { apiPath } from "@/lib/api-path";
import {
  compactCount,
  detectSmartTodoLanguage,
  groupSmartTodoVerdicts,
  type SmartTodoVerdictGroup,
  isSmartTodoAwaitingReport,
  isSmartTodoRunning,
  parseSmartTodoModel,
  smartTodoAncestors,
  smartTodoDefaultExpanded,
  smartTodoThreadSeq,
  type SmartTodoDecision,
  type SmartTodoExtras,
  type SmartTodoModel,
  type SmartTodoNode,
  type SmartTodoRequirement,
  type SmartTodoVerdict,
} from "@/lib/smart-todo-model";
import { AgentCommandError, newSmartTodoInputEventId, submitSmartTodoAnswer, type SmartTodoAnswerOptions } from "@/lib/agent-client";
import { SmartTodoCaret, SmartTodoStatusIcon, SmartTodoTree, SmartTodoVerdictBody, SmartTodoVerdictMeta } from "./SmartTodoTree";

// #209: the session's persistent Smart TODO panel.
//
// Docked above the composer: it is the one place that is on screen at every
// transcript position and at every width (the right panel collapses to zero
// and is hidden on phones; the sidebar is not session-scoped). It replaces the
// plugin's plain-text widget in the same spot. The newest state comes from
// GET /api/sessions/[id]/smart-todo (the journal's newest state entry), never
// from whichever card happens to be inside the bounded transcript window.

/** Window event that opens the panel, optionally on a node / requirement / tab. */
export const SMART_TODO_OPEN_EVENT = "omp:smart-todo-open";
export interface SmartTodoOpenDetail {
  nodeId?: string;
  requirementId?: string;
  tab?: SmartTodoTab;
}
export type SmartTodoTab = "tasks" | "ledger" | "judge";

export function openSmartTodoPanel(detail: SmartTodoOpenDetail = {}): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<SmartTodoOpenDetail>(SMART_TODO_OPEN_EVENT, { detail }));
}

const OPEN_STORAGE_KEY = "omp-smart-todo-panel-open";
// #228 R3: every signal change (widget/status text, newest card) schedules a
// debounced authoritative refetch, and an active session polls on top. Each
// refetch re-reads the session journal, so a tighter cadence multiplies the
// per-save IO that blocks the web tier. 1s debounce + 30s poll keeps the panel
// current (an answer still flips optimistically the moment its POST lands)
// while roughly halving the burst refetch count; the store replay behind the
// route is separately memoized in lib/smart-todo-journal.ts.
const REFRESH_DEBOUNCE_MS = 1_000;
const ACTIVE_POLL_MS = 30_000;

interface Payload extends SmartTodoExtras {
  state: unknown;
  updatedAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPayload(value: unknown): Payload | null {
  if (!isRecord(value) || !("state" in value)) return null;
  const verdictTimes: Record<string, string> = {};
  if (isRecord(value.verdictTimes)) {
    for (const [id, time] of Object.entries(value.verdictTimes)) if (typeof time === "string") verdictTimes[id] = time;
  }
  const history = isRecord(value.history) ? value.history : undefined;
  const historyVerdicts = history && Array.isArray(history.verdicts) ? history.verdicts : undefined;
  const historyTotal = history && isRecord(history.totals) && typeof history.totals.verdicts === "number" ? history.totals.verdicts : undefined;
  // Draft-only journal: no committed state yet, but the newest onboarding
  // draft renders on its own (parseSmartTodoModel handles nodes-less input).
  // A standalone draft NEWER than the committed state's onboarding wins
  // for the draft section (merged over the committed state, which keeps
  // the tree): an old committed state must not mask a fresh proposal.
  const standaloneOnboarding = isRecord(value.onboarding) ? value.onboarding : undefined;
  const stateOnboarding = isRecord(value.state) && isRecord((value.state as Record<string, unknown>).onboarding)
    ? (value.state as Record<string, unknown>).onboarding as Record<string, unknown>
    : undefined;
  const standaloneNewer = standaloneOnboarding !== undefined
    && (stateOnboarding === undefined
      || typeof standaloneOnboarding.draftVersion === "number" && typeof stateOnboarding.draftVersion === "number" && standaloneOnboarding.draftVersion > stateOnboarding.draftVersion
      || typeof standaloneOnboarding.updatedAt === "string" && typeof stateOnboarding.updatedAt === "string" && standaloneOnboarding.updatedAt > stateOnboarding.updatedAt);
  const state = value.state == null && standaloneOnboarding
    ? { nodes: [], onboarding: standaloneOnboarding }
    : value.state != null && standaloneNewer && standaloneOnboarding
      ? { ...(value.state as Record<string, unknown>), onboarding: standaloneOnboarding }
      : value.state;
  return {
    state,
    running: Array.isArray(value.running) ? value.running.filter((id): id is string => typeof id === "string") : [],
    verdictTimes,
    // The journal's history carries every distinct verdict; the state's own
    // verdicts win on duplicates (parseSmartTodoModel dedupes by id).
    earlierVerdicts: historyVerdicts ?? (Array.isArray(value.earlierVerdicts) ? value.earlierVerdicts : []),
    ...(Array.isArray(value.archivedNodes) && { archivedNodes: value.archivedNodes }),
    ...(Array.isArray(value.awaitingReport) && { awaitingReport: value.awaitingReport.filter((entry): entry is string => typeof entry === "string") }),
    ...(typeof value.totalVerdicts === "number" ? { totalVerdicts: value.totalVerdicts } : historyTotal !== undefined ? { totalVerdicts: historyTotal } : {}),
    ...(typeof value.verdictTotal === "number" && { verdictTotal: value.verdictTotal }),
    ...(typeof value.hasMoreVerdicts === "boolean" && { hasMoreVerdicts: value.hasMoreVerdicts }),
    ...(typeof value.updatedAt === "string" && { updatedAt: value.updatedAt }),
  };
}

/**
 * Submit an owner decision directly via `submitSmartTodoAnswer`: carries a
 * stable `inputEventId` (generated once per submit attempt when the caller
 * does not supply one) and the decision's current `expectedThreadSeq`.
 * Throws AgentCommandError on a non-ok response (409 = stale thread /
 * not waiting on the owner, 400 = validation) and on an empty answer, so
 * the caller can show feedback instead of silently dropping it.
 */
export async function answerSmartTodoDecision(
  sessionId: string,
  decisionId: string,
  answer: string,
  options: SmartTodoAnswerOptions = {},
): Promise<unknown> {
  const trimmed = answer.trim();
  if (!trimmed) throw new Error("empty-answer");
  return submitSmartTodoAnswer(sessionId, decisionId, trimmed, options);
}

/** The last committed thread seq the panel should echo as expectedThreadSeq. */
export function smartTodoExpectedThreadSeq(decision: SmartTodoDecision): number {
  return smartTodoThreadSeq(decision);
}

/**
 * Identity of the authoritative decision state a 409 conflict was judged
 * against. A refetch that returns a different signature means the thread
 * moved on, so the card clears its conflict mark (draft and inputEventId
 * are kept). An unchanged signature keeps the conflict visible.
 */
export function smartTodoDecisionSignature(decision: Pick<SmartTodoDecision, "status" | "seq" | "thread">): string {
  const last = decision.thread[decision.thread.length - 1];
  return `${decision.status}:${decision.seq ?? ""}:${decision.thread.length}:${last?.seq ?? ""}`;
}

/**
 * The `useSmartTodoState` signal. Any part changing — widget/status text,
 * the newest transcript card, the SSE state-changed epoch, or a host
 * conflict bump — re-runs the authoritative fetch.
 */
export function buildSmartTodoStateSignal(parts: {
  widgetText: string;
  statusText: string;
  newestIndex: number;
  epoch: string | number;
}): string {
  return `${parts.widgetText}\u0000${parts.statusText}\u0000${parts.newestIndex}\u0000${parts.epoch}`;
}

/**
 * The session's newest Smart TODO state.
 *
 * `signal` is any string that changes when the state may have changed (the
 * plugin's widget / status text and the newest card revision): each change
 * schedules one debounced refetch. While `active`, a slow poll covers changes
 * that surface nowhere else. `fallback` — the newest projection among the
 * loaded messages — is used only when the route cannot answer (a remote from
 * a release before the route existed).
 */
export function useSmartTodoState({ sessionId, signal, active, fallback }: {
  sessionId: string | null | undefined;
  signal: string;
  active: boolean;
  fallback?: unknown;
}): SmartTodoModel | null {
  const [loaded, setLoaded] = useState<{ sessionId: string; payload: Payload | null; failed: boolean } | null>(null);
  const firstLoadRef = useRef<string | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const load = () => {
      void fetch(apiPath(`/api/sessions/${encodeURIComponent(sessionId)}/smart-todo`), { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          const payload = response.ok ? toPayload(await response.json()) : null;
          if (controller.signal.aborted) return;
          // A failed refresh keeps the last good state of the same session.
          setLoaded((previous) => (payload
            ? { sessionId, payload, failed: false }
            : { sessionId, payload: previous?.sessionId === sessionId ? previous.payload : null, failed: true }));
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setLoaded((previous) => ({ sessionId, payload: previous?.sessionId === sessionId ? previous.payload : null, failed: true }));
        });
    };
    const first = firstLoadRef.current !== sessionId;
    firstLoadRef.current = sessionId;
    const timer = setTimeout(load, first ? 0 : REFRESH_DEBOUNCE_MS);
    const poll = active ? setInterval(load, ACTIVE_POLL_MS) : undefined;
    return () => {
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      controller.abort();
    };
  }, [sessionId, signal, active]);

  return useMemo(() => {
    const current = loaded && loaded.sessionId === sessionId ? loaded : null;
    if (current?.payload) return current.payload.state == null ? null : parseSmartTodoModel(current.payload.state, current.payload);
    if (current?.failed && fallback !== undefined) return parseSmartTodoModel(fallback);
    return null;
  }, [loaded, sessionId, fallback]);
}

/** Owner-thread history for a decision: never rendered as an answer box. */
export function DecisionThread({ decision }: { decision: SmartTodoDecision }) {
  const { t } = useI18n();
  if (decision.thread.length === 0 && !decision.resolution) return null;
  return (
    <div className="stodo-thread" data-smart-todo-thread={decision.id} data-smart-todo-thread-seq={smartTodoThreadSeq(decision)}>
      {decision.thread.map((message) => (
        <div key={message.seq} className="stodo-thread-message" data-smart-todo-thread-message={message.seq} data-smart-todo-thread-role={message.role}>
          <span className="stodo-mono stodo-dim">{t(`smartTodo.thread.role.${message.role}`)} · #{message.seq}</span>
          <span>{message.text}</span>
          {message.evidence && <span className="stodo-mono stodo-dim">{message.evidence}</span>}
        </div>
      ))}
      {decision.resolution && (
        <div className="stodo-thread-resolution" data-smart-todo-resolution={decision.id}>
          <span className="stodo-dim">{t("smartTodo.thread.resolutionBy", { by: t(`smartTodo.thread.role.${decision.resolution.by}`) })}: </span>
          {decision.resolution.text}
          {decision.resolution.reasoning && <div className="stodo-dim">{decision.resolution.reasoning}</div>}
        </div>
      )}
    </div>
  );
}

function DecisionCard({ decision, compact, sessionId, onPrefill, onShowNode, onAnswered, onConflict, scope }: {
  decision: SmartTodoDecision;
  /** Collapsed panel: the question and the answer button only. */
  compact: boolean;
  sessionId?: string | null;
  onPrefill?: (text: string) => void;
  onShowNode: (id: string) => void;
  onAnswered?: (decisionId: string, answer: string) => void;
  /** Fired on a 409 so the caller can refresh authoritative state. */
  onConflict?: (decisionId: string) => void;
  /** Goal/branch the decision belongs to; echoed on every answer. */
  scope?: { branchId?: string; goalId?: string };
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [answered, setAnswered] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  // One stable inputEventId per submit attempt (same draft text); reused on
  // retry so the reducer dedupes, regenerated when the draft changes.
  const attemptRef = useRef<{ draft: string; inputEventId: string } | null>(null);
  // Reset every local answer control whenever the authoritative identity
  // advances (goal/branch scope or the decision's status/seq/thread):
  // a locally "answered" card for the old identity must never linger
  // over a newer decision, and the stale attempt's inputEventId must not
  // be reused against the new thread.
  const identityKey = `${scope?.goalId ?? ""}\0${scope?.branchId ?? ""}\0${smartTodoDecisionSignature(decision)}`;
  const identityRef = useRef(identityKey);
  useEffect(() => {
    if (identityRef.current === identityKey) return;
    identityRef.current = identityKey;
    attemptRef.current = null;
    setAnswered(null);
    setDraft("");
    setPending(false);
    setConflict(false);
    setError(null);
  }, [identityKey]);
  const command = `/smart-todo answer ${decision.id} `;
  const submit = async () => {
    const value = draft.trim();
    if (!value) {
      setError(t("smartTodo.answerErrorEmpty"));
      return;
    }
    if (!sessionId) {
      // Fallback: the /smart-todo answer command in the composer.
      onPrefill?.(`${command}${value}`);
      setAnswered(value);
      onAnswered?.(decision.id, value);
      return;
    }
    if (!attemptRef.current || attemptRef.current.draft !== value) {
      attemptRef.current = { draft: value, inputEventId: newSmartTodoInputEventId() };
    }
    setPending(true);
    setError(null);
    setConflict(false);
    try {
      await answerSmartTodoDecision(sessionId, decision.id, value, {
        inputEventId: attemptRef.current.inputEventId,
        expectedThreadSeq: smartTodoExpectedThreadSeq(decision),
        ...(scope?.branchId ? { branchId: scope.branchId } : {}),
        ...(scope?.goalId ? { goalId: scope.goalId } : {}),
      });
      attemptRef.current = null;
      setAnswered(value);
      onAnswered?.(decision.id, value);
    } catch (caught) {
      if (caught instanceof AgentCommandError && caught.status === 409) {
        // The thread moved on (newer seq / waiting_agent / resolved): keep
        // the draft and the same inputEventId, refresh authoritative state.
        setConflict(true);
        setError(t("smartTodo.answerConflict"));
        onConflict?.(decision.id);
      } else {
        setError(t("smartTodo.answerError", { message: caught instanceof Error ? caught.message : String(caught) }));
      }
    } finally {
      setPending(false);
    }
  };
  // waiting_agent / resolved / answered decisions are read-only thread
  // views: never an answer box, never "needs you".
  if (!decision.awaitingAnswer && !compact) {
    return (
      <div className="stodo-decision" data-smart-todo-decision-id={decision.id} data-smart-todo-decision-state={decision.status} data-smart-todo-decision-status={decision.status}>
        <div className="stodo-decision-q">
          <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
          {decision.question}
          <span className="stodo-badge" data-tone={decision.status === "waiting_agent" ? "warn" : undefined} data-smart-todo-decision-status-badge={decision.status}>{t(`smartTodo.decisionStatus.${decision.status}`)}</span>
          {decision.nodeId && (
            <button type="button" className="stodo-chip-btn" style={{ marginLeft: 6 }} title={t("smartTodo.showNode", { id: decision.nodeId })} onClick={() => onShowNode(decision.nodeId!)}>
              {decision.nodeId}
            </button>
          )}
        </div>
        {decision.why && <div className="stodo-decision-why"><span className="stodo-dim">{t("smartTodo.decisionWhy")}: </span>{decision.why}</div>}
        {(decision.whoMustAct || decision.resolutionType || decision.intentKey) && (
          <div className="stodo-dim" data-smart-todo-decision-authorization={decision.id} style={{ fontSize: 11 }}>
            {decision.whoMustAct && <span>{t("smartTodo.decision.whoMustAct", { who: decision.whoMustAct })} </span>}
            {decision.resolutionType && <span>{t(`smartTodo.decision.resolutionType.${decision.resolutionType}`)} </span>}
            {decision.intentKey && <span className="stodo-mono">{decision.intentKey}</span>}
          </div>
        )}
        <DecisionThread decision={decision} />
        {decision.answer && decision.thread.length === 0 && (
          <div className="stodo-decision-why"><span className="stodo-dim">{t("smartTodo.answerSent")}: </span>{decision.answer}</div>
        )}
      </div>
    );
  }
  if (compact) {
    return (
      <div className="stodo-decision" data-smart-todo-decision-id={decision.id}>
        <div className="stodo-decision-q">
          <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
          {decision.question}
        </div>
        <div className="stodo-actions">
          <button type="button" className="stodo-btn" data-primary="true" data-smart-todo-answer={decision.id} onClick={() => onPrefill?.(command)}>
            {t("smartTodo.answer")}
          </button>
        </div>
      </div>
    );
  }
  if (answered !== null) {
    return (
      <div className="stodo-decision" data-smart-todo-decision-id={decision.id} data-smart-todo-decision-state="answered">
        <div className="stodo-decision-q">
          <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
          {decision.question}
        </div>
        <div className="stodo-decision-why"><span className="stodo-dim">{t("smartTodo.answerSent")}: </span>{answered}</div>
      </div>
    );
  }
  return (
      <div className="stodo-decision" data-smart-todo-decision-id={decision.id} data-smart-todo-decision-state={conflict ? "conflict" : pending ? "pending" : "open"} data-smart-todo-decision-status={decision.status}>
      <div className="stodo-decision-q">
        <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
        {decision.question}
        {decision.nodeId && (
          <button type="button" className="stodo-chip-btn" style={{ marginLeft: 6 }} title={t("smartTodo.showNode", { id: decision.nodeId })} onClick={() => onShowNode(decision.nodeId!)}>
            {decision.nodeId}
          </button>
        )}
      </div>
      {decision.why && <div className="stodo-decision-why"><span className="stodo-dim">{t("smartTodo.decisionWhy")}: </span>{decision.why}</div>}
      {decision.options.length > 0 && (
        <div className="stodo-options" role="group" aria-label={t("smartTodo.decisionOptions")}>
          {decision.options.map((option, index) => (
            <button key={index} type="button" className="stodo-option" data-smart-todo-option={index} data-selected={draft === option ? "true" : undefined} disabled={pending}
              onClick={() => { setDraft(option); setError(null); }}>
              <span className="stodo-option-n">{index + 1}</span>
              <span className="stodo-option-text">{option}</span>
            </button>
          ))}
        </div>
      )}
      {decision.recommendation && (
        <div className="stodo-recommend"><b>{t("smartTodo.decisionRecommendation")}: </b>{decision.recommendation}</div>
      )}
      <DecisionThread decision={decision} />
      <form
        className="stodo-answer-form"
        data-smart-todo-answer-form={decision.id}
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
      >
        <label className="stodo-answer-label" htmlFor={`stodo-answer-${decision.id}`}>{t("smartTodo.answerLabel")}</label>
        <textarea
          id={`stodo-answer-${decision.id}`}
          className="stodo-answer-input"
          data-smart-todo-answer-input={decision.id}
          rows={3}
          placeholder={t("smartTodo.answerPlaceholder")}
          value={draft}
          disabled={pending}
          onChange={(event) => { setDraft(event.target.value); attemptRef.current = null; setError(null); setConflict(false); }}
        />
        <div className="stodo-actions">
          <button type="submit" className="stodo-btn" data-primary="true" data-smart-todo-submit={decision.id} data-smart-todo-answer={decision.id} disabled={pending}>
            {pending ? t("smartTodo.answerSubmitting") : t("smartTodo.answerSubmit")}
          </button>
          {decision.recommendation && (
            <button type="button" className="stodo-btn" disabled={pending} onClick={() => { setDraft(decision.recommendation!); setError(null); }}>{t("smartTodo.answerRecommended")}</button>
          )}
          {!sessionId && <span className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.answerFallback")}</span>}
        </div>
        {error && <div role="alert" className="stodo-answer-error" data-smart-todo-answer-error={decision.id}>{error}</div>}
      </form>
    </div>
  );
}

function RequirementItem({ requirement, flash, onShowNode }: { requirement: SmartTodoRequirement; flash: boolean; onShowNode: (id: string) => void }) {
  const { t } = useI18n();
  const status = requirement.status === "met" ? "completed" : requirement.status === "waived" ? "dropped" : "pending";
  return (
    <div
      id={`stodo-req-${requirement.id}`}
      className={`stodo-req${flash ? " stodo-flash" : ""}`}
      data-smart-todo-requirement-id={requirement.id}
      data-status={requirement.status}
    >
      <div className="stodo-req-main">
        <SmartTodoStatusIcon status={status} label={t(`smartTodo.reqStatus.${requirement.status}`)} />
        <span className="stodo-id">{requirement.id}</span>
        <span className="stodo-req-text">{requirement.text}</span>
        <span className="stodo-meta" style={{ maxWidth: "none" }}>
          {requirement.ownerCheck && <span className="stodo-badge" data-tone="warn" data-smart-todo-owner-check="true">{t("smartTodo.ownerCheck")}</span>}
          <span className="stodo-badge" data-tone={requirement.status === "met" ? "ok" : requirement.status === "open" ? "warn" : undefined}>
            {t(`smartTodo.reqStatus.${requirement.status}`)}
          </span>
        </span>
      </div>
      <div className="stodo-req-body">
        {requirement.quote && (
          <blockquote className="stodo-quote">
            <span className="stodo-quote-label">{t("smartTodo.quote")}</span>
            {requirement.quote}
          </blockquote>
        )}
        {requirement.evidence && (
          <div className="stodo-evidence"><span className="stodo-dim">{t("smartTodo.evidence")}: </span>{requirement.evidence}</div>
        )}
        <div className="stodo-links">
          <span>{requirement.nodes.length > 0 ? t("smartTodo.linkedNodes") : t("smartTodo.noLinkedNodes")}</span>
          {requirement.nodes.map((nodeId) => (
            <button key={nodeId} type="button" className="stodo-chip-btn" title={t("smartTodo.showNode", { id: nodeId })} onClick={() => onShowNode(nodeId)}>{nodeId}</button>
          ))}
        </div>
      </div>
    </div>
  );
}

function VerdictItem({ verdict, initiallyOpen }: { verdict: SmartTodoVerdict; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const expandable = Boolean(verdict.reasoning) || verdict.findings.length > 0 || verdict.quotes.length > 0 || verdict.ownerQuestions.length > 0 || ["requirement", "ledger", "acceptance", "stop"].includes(verdict.kind);
  return (
    <div className="stodo-verdict" data-smart-todo-verdict={verdict.kind} data-smart-todo-verdict-id={verdict.id}>
      <button type="button" className="stodo-verdict-head" aria-expanded={expandable ? open : undefined} onClick={() => setOpen((value) => !value)}>
        <span className="stodo-twisty" data-open={open && expandable ? "true" : undefined} aria-hidden="true" style={{ visibility: expandable ? undefined : "hidden" }}><SmartTodoCaret /></span>
        <span className="stodo-verdict-main">
          <span className="stodo-verdict-line"><SmartTodoVerdictMeta verdict={verdict} /></span>
          {verdict.conclusion && <span className="stodo-verdict-conclusion" style={{ display: "block" }}>{verdict.conclusion}</span>}
        </span>
      </button>
      {open && expandable && <div className="stodo-verdict-body"><SmartTodoVerdictBody verdict={verdict} /></div>}
    </div>
  );
}

function VerdictGroup({ group, initiallyOpen, index }: { group: SmartTodoVerdictGroup; initiallyOpen: boolean; index: number }) {
  const { t } = useI18n();
  const [showEarlier, setShowEarlier] = useState(false);
  return (
    <div data-smart-todo-verdict-group={group.key} data-smart-todo-verdict-group-index={index}>
      <VerdictItem verdict={group.latest} initiallyOpen={initiallyOpen} />
      {group.earlier.length > 0 && (
        <>
          <button type="button" className="stodo-linkbtn" aria-expanded={showEarlier} data-smart-todo-verdict-history={group.key} onClick={() => setShowEarlier((value) => !value)}>
            {showEarlier ? t("smartTodo.verdictHistoryHide") : t("smartTodo.verdictHistoryShow", { count: group.earlier.length })}
          </button>
          {showEarlier && group.earlier.map((verdict) => <VerdictItem key={verdict.id ?? verdict.seq} verdict={verdict} initiallyOpen={false} />)}
        </>
      )}
    </div>
  );
}

function ArchivedHistory({ model }: { model: SmartTodoModel }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  if (model.archivedNodes === 0) return null;
  const visibleArchived = query.trim()
    ? model.archivedNodeList.filter((node) => `${node.id} ${node.title}`.toLowerCase().includes(query.trim().toLowerCase()))
    : model.archivedNodeList;
  const completed = model.archivedNodeList.filter((node) => node.status === "completed").length;
  const dropped = model.archivedNodeList.filter((node) => node.status === "dropped").length;
  return (
    <div className="stodo-archived" data-smart-todo-archived-history="true" data-smart-todo-archived-count={model.archivedNodes}>
      <button type="button" className="stodo-linkbtn" aria-expanded={open} data-smart-todo-archived-toggle="true" onClick={() => setOpen((value) => !value)}>
        {open ? t("smartTodo.archivedHide") : t("smartTodo.archivedShow")} · {t("smartTodo.archivedHistory", { count: model.archivedNodes })}
        {model.archivedNodeList.length > 0 && model.archivedNodeList.length === model.archivedNodes ? ` · ${t("smartTodo.archivedBreakdown", { completed, dropped })}` : ""}
      </button>
      {open && (
        <div data-smart-todo-archived-list="true" aria-label={t("smartTodo.archivedReadOnly")}>
          <input type="search" className="stodo-answer-input" style={{ minHeight: 0, resize: "none" }} data-smart-todo-archived-search="true" aria-label={t("smartTodo.archivedSearch")} placeholder={t("smartTodo.archivedSearch")} value={query} onChange={(event) => setQuery(event.target.value)} />
          {model.archivedNodeList.length === 0 && <div className="stodo-dim">{t("smartTodo.archivedNoNodes")}</div>}
          {model.archivedNodeList.length > 0 && visibleArchived.length === 0 && <div className="stodo-dim">{t("smartTodo.archivedNoMatch")}</div>}
          {visibleArchived.map((node: SmartTodoNode) => (
            <div key={node.id} className="stodo-archived-row" data-smart-todo-archived-node={node.id} data-status={node.status} data-readonly="true">
              <SmartTodoStatusIcon status={node.status} label={t(`smartTodo.status.${node.status}`)} />
              <span className="stodo-id">{node.id}</span>
              <span className="stodo-title">{node.title}</span>
              <span className="stodo-badge">{t(`smartTodo.status.${node.status}`)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Folded BTW side-track: off the task tree, answers and a promote affordance.
 *  Promotion is an explicit owner instruction, so the button only prefills the
 *  `/smart-todo promote` command — the agent never promotes on its own. */
function BtwSection({ model, onPrefill, initialOpen = false }: { model: SmartTodoModel; onPrefill?: (text: string) => void; initialOpen?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(initialOpen);
  if (model.btw.length === 0 && !model.mainline) return null;
  return (
    <div className="stodo-btw" data-smart-todo-btw="true" data-smart-todo-btw-count={model.btw.length}>
      <button type="button" className="stodo-linkbtn" aria-expanded={open} data-smart-todo-btw-toggle="true" onClick={() => setOpen((value) => !value)}>
        {open ? t("smartTodo.btw.hide") : t("smartTodo.btw.show")} · {t("smartTodo.btw.title", { count: model.btw.length })}
      </button>
      {model.mainline && (
        <div className="stodo-btw-mainline" data-smart-todo-mainline="true">
          <span className="stodo-dim">{t("smartTodo.mainline")}: </span>
          {model.mainline.text}
        </div>
      )}
      {open && (
        <div data-smart-todo-btw-list="true">
          {model.btw.length === 0 && <div className="stodo-dim">{t("smartTodo.btw.none")}</div>}
          {model.btw.map((entry) => (
            <div key={entry.id} className="stodo-btw-row" data-smart-todo-btw-entry={entry.id} data-status={entry.status}>
              <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{entry.id}</span>
              {entry.question}
              <span className="stodo-badge">{t(`smartTodo.btw.${entry.status}`)}</span>
              {entry.answer && (
                <div className="stodo-btw-answer" data-smart-todo-btw-answer={entry.id}>
                  <span className="stodo-dim">{t("smartTodo.btw.answer")}: </span>
                  {entry.answer}
                </div>
              )}
              {entry.status === "open" || entry.status === "answered" ? (
                <div className="stodo-actions">
                  <button type="button" className="stodo-btn" data-smart-todo-btw-promote={entry.id} title={t("smartTodo.btw.promoteHint")} onClick={() => onPrefill?.(`/smart-todo promote ${entry.id} `)}>
                    {t("smartTodo.btw.promote")}
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Goal-onboarding draft (design §2A / A.7): phase, vision, questions and
 *  the rephrase proposal. Confirm/modify/cancel are UI affordances that
 *  prefill the slash commands; the ops themselves are wired by t5.3. */
export function OnboardingDraftView({ model, onPrefill }: { model: SmartTodoModel; onPrefill?: (text: string) => void }) {
  const { t } = useI18n();
  const draft = model.onboarding;
  if (!draft || draft.status === "draft_cancelled") return null;
  const delivered = draft.proposal?.deliveryState === "delivered";
  return (
    <section className="stodo-onboarding" data-smart-todo-onboarding="true" data-smart-todo-draft-status={draft.status} data-smart-todo-draft-version={draft.draftVersion}>
      <div className="stodo-subhead" style={{ marginTop: 0 }}>
        {t("smartTodo.onboarding.title", { version: draft.draftVersion })}
        <span className="stodo-badge" data-tone={draft.status === "draft_proposed" ? "accent" : undefined} data-smart-todo-draft-phase={draft.status}>{t(`smartTodo.onboarding.phase.${draft.status}`)}</span>
        <span className="stodo-mono stodo-dim">{draft.draftId}</span>
      </div>
      <div data-smart-todo-draft-goal="true">{draft.goalText}</div>
      {draft.vision && (
        <div data-smart-todo-draft-vision="true">
          <div>{draft.vision.original}</div>
          {draft.vision.successCriteria.length > 0 && <div>{t("smartTodo.onboarding.successCriteria")}: {draft.vision.successCriteria.join(" · ")}</div>}
          {draft.vision.constraints.length > 0 && <div>{t("smartTodo.onboarding.constraints")}: {draft.vision.constraints.join(" · ")}</div>}
          {draft.vision.nonGoals.length > 0 && <div>{t("smartTodo.onboarding.nonGoals")}: {draft.vision.nonGoals.join(" · ")}</div>}
        </div>
      )}
      {draft.grounding && (draft.grounding.assumptions.length > 0 || draft.grounding.unresolved.length > 0) && (
        <div data-smart-todo-draft-grounding="true">
          {draft.grounding.assumptions.length > 0 && <div>{t("smartTodo.onboarding.assumptions")}: {draft.grounding.assumptions.join(" · ")}</div>}
          {draft.grounding.unresolved.length > 0 && <div>{t("smartTodo.onboarding.unresolved")}: {draft.grounding.unresolved.join(" · ")}</div>}
        </div>
      )}
      {draft.plan && draft.plan.phases.length > 0 && (
        <ol data-smart-todo-draft-plan="true">
          {draft.plan.phases.map((phase, index) => (
            <li key={index}>
              <b>{phase.title}</b>
              {phase.purpose ? `: ${phase.purpose}` : ""}
              {phase.acceptance ? <span className="stodo-dim"> — {t("smartTodo.acceptance")}: {phase.acceptance}</span> : null}
            </li>
          ))}
        </ol>
      )}
      {draft.ownerQuestions.length > 0 && (
        <div data-smart-todo-draft-questions="true">
          {draft.ownerQuestions.map((question) => (
            <div key={question.id} data-smart-todo-draft-question={question.id}>
              <div>{question.question}</div>
              {question.why && <div className="stodo-dim">{question.why}</div>}
              {question.answer && <div data-smart-todo-draft-answer={question.id}>{question.answer}</div>}
            </div>
          ))}
        </div>
      )}
      {draft.proposal && (
        <div data-smart-todo-draft-proposal={draft.proposal.proposalId} data-smart-todo-proposal-delivery={draft.proposal.deliveryState}>
          {draft.proposal.text && <div>{draft.proposal.text}</div>}
          <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.onboarding.proposalDelivery", { state: draft.proposal.deliveryState })}</div>
        </div>
      )}
      <div className="stodo-actions">
        <button type="button" className="stodo-btn" data-primary="true" data-smart-todo-draft-confirm="true" disabled={!delivered} title={delivered ? undefined : t("smartTodo.onboarding.confirmNeedsDelivery")} onClick={() => onPrefill?.(`/smart-todo confirm ${draft.proposal?.proposalId ?? draft.draftId} v${draft.draftVersion} `)}>
          {t("smartTodo.onboarding.confirm")}
        </button>
        <button type="button" className="stodo-btn" data-smart-todo-draft-revise="true" onClick={() => onPrefill?.(`/smart-todo revise ${draft.draftId} v${draft.draftVersion} `)}>{t("smartTodo.onboarding.modify")}</button>
        <button type="button" className="stodo-btn" data-smart-todo-draft-cancel="true" onClick={() => onPrefill?.(`/smart-todo cancel ${draft.draftId} v${draft.draftVersion} `)}>{t("smartTodo.onboarding.cancel")}</button>
      </div>
      {!delivered && draft.proposal && <div className="stodo-dim" style={{ fontSize: 11 }}>{t("smartTodo.onboarding.waitingDelivery")}</div>}
    </section>
  );
}

/** The stored choice; without one the panel starts open where there is room for it beside the transcript. */
function readOpenPreference(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const stored = window.localStorage.getItem(OPEN_STORAGE_KEY);
    if (stored === "0" || stored === "1") return stored === "1";
  } catch {
    // fall through to the width default
  }
  return window.innerWidth >= 900 && window.innerHeight >= 720;
}

export function SmartTodoPanel({ model, sessionId, onPrefill, onConflict, initialTab = "tasks", initialOpen, popover = false, onClose, btwInitialOpen = false }: {
  model: SmartTodoModel;
  /** Session the answer route belongs to; without it answers fall back to the /smart-todo command. */
  sessionId?: string | null;
  /** Put a command into the composer (the answer fallback). */
  onPrefill?: (text: string) => void;
  /** Fired on a 409 so the host can refetch authoritative state. */
  onConflict?: (decisionId: string) => void;
  initialTab?: SmartTodoTab;
  initialOpen?: boolean;
  /** Test seam: render the folded BTW area open. */
  btwInitialOpen?: boolean;
  /** Rendered as a popover anchored to the status bar. */
  popover?: boolean;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(() => initialOpen ?? readOpenPreference());
  const [tab, setTab] = useState<SmartTodoTab>(initialTab);
  const ownerLanguage = detectSmartTodoLanguage(model.onboarding?.goalText ?? model.vision?.original ?? model.goalText);
  const [runningOnly, setRunningOnly] = useState(false);
  const [verdictVisible, setVerdictVisible] = useState(12);
  // User choices on top of the state-derived default; they survive a refresh.
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [detailed, setDetailed] = useState<ReadonlySet<string>>(() => new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ kind: "node" | "requirement"; id: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const defaults = useMemo(() => smartTodoDefaultExpanded(model), [model]);
  const expanded = useMemo(() => {
    const set = new Set(defaults);
    for (const [id, value] of overrides) {
      if (value) set.add(id);
      else set.delete(id);
    }
    return set;
  }, [defaults, overrides]);

  const setPanelOpen = useCallback((next: boolean) => {
    if (popover && !next) {
      setOpen(false);
      onClose?.();
      return;
    }
    setOpen(next);
    try {
      window.localStorage.setItem(OPEN_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // Storage is a convenience, never a requirement.
    }
  }, [popover, onClose]);

  const toggleExpand = useCallback((id: string) => {
    setOverrides((previous) => {
      const next = new Map(previous);
      next.set(id, !(previous.has(id) ? previous.get(id) : defaults.has(id)));
      return next;
    });
  }, [defaults]);
  const toggleDetail = useCallback((id: string) => {
    setDetailed((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const reveal = useCallback((kind: "node" | "requirement", id: string) => {
    setOpen(true);
    setTab(kind === "node" ? "tasks" : "ledger");
    if (kind === "node") {
      const ancestors = smartTodoAncestors(model, id);
      setOverrides((previous) => {
        const next = new Map(previous);
        for (const ancestor of ancestors) next.set(ancestor, true);
        return next;
      });
      setActiveId(id);
    }
    setFlash({ kind, id });
  }, [model]);
  const showNode = useCallback((id: string) => reveal("node", id), [reveal]);
  const showRequirement = useCallback((id: string) => reveal("requirement", id), [reveal]);

  // Scroll the revealed row into view once it is rendered, then let the flash fade.
  useEffect(() => {
    if (!flash) return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(flash.kind === "node" ? `stodo-node-${flash.id}` : `stodo-req-${flash.id}`);
      if (element && scrollRef.current?.contains(element)) element.scrollIntoView({ block: "nearest" });
    });
    const timer = setTimeout(() => setFlash(null), 1900);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [flash]);

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<SmartTodoOpenDetail>).detail ?? {};
      if (detail.nodeId && model.nodes.has(detail.nodeId)) reveal("node", detail.nodeId);
      else if (detail.requirementId) reveal("requirement", detail.requirementId);
      else {
        setOpen(true);
        if (detail.tab) setTab(detail.tab);
      }
    };
    window.addEventListener(SMART_TODO_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(SMART_TODO_OPEN_EVENT, onOpen);
  }, [model, reveal]);

  const openDecisions = model.decisions.filter((decision) => decision.open);
  // Resolved (legacy: answered) only. `waiting_agent` is pending-agent work,
  // not an answer: it renders in its own section below, never as history.
  const answered = model.decisions.filter((decision) => decision.status === "resolved" || decision.status === "answered");
  const waitingAgentDecisions = model.decisions.filter((decision) => decision.status === "waiting_agent");
  const answerScope = { ...(model.branchId ? { branchId: model.branchId } : {}), ...(model.goalId ? { goalId: model.goalId } : {}) };
  const focusNode = model.focus ? model.nodes.get(model.focus) : undefined;
  const runningView = useMemo(() => {
    // Only a real subagent dispatch counts: in_progress alone is not running.
    const ids = [...model.nodes.values()].filter((node) => node.parentId !== null && isSmartTodoRunning(node)).map((node) => node.id);
    const visible = new Set<string>();
    for (const nodeId of ids) {
      visible.add(nodeId);
      for (const ancestor of smartTodoAncestors(model, nodeId)) visible.add(ancestor);
    }
    return { visible, ids, count: ids.length };
  }, [model]);
  const awaitingIds = useMemo(
    () => [...model.nodes.values()].filter((node) => node.parentId !== null && isSmartTodoAwaitingReport(node)).map((node) => node.id),
    [model],
  );
  const verdictGroups = useMemo(() => groupSmartTodoVerdicts(model.verdicts), [model]);
  const treeExpanded = useMemo(() => {
    if (!runningOnly) return expanded;
    const set = new Set(expanded);
    for (const id of runningView.visible) {
      const node = model.nodes.get(id);
      if (node && node.children.length > 0) set.add(id);
    }
    return set;
  }, [runningOnly, expanded, runningView, model]);
  const percent = model.totalNodes > 0 ? Math.round((model.closedNodes / model.totalNodes) * 100) : 0;
  const tabs: { id: SmartTodoTab; label: string; count: string }[] = [
    { id: "tasks", label: t("smartTodo.panel.tasks"), count: `${model.closedNodes}/${model.totalNodes}` },
    { id: "ledger", label: t("smartTodo.panel.ledger"), count: `${model.metRequirements}/${model.requirements.length}` },
    { id: "judge", label: t("smartTodo.panel.judge"), count: String(model.totalVerdicts) },
  ];

  const needsYou = openDecisions.length > 0 && (

        <div className="stodo-needs" role="group" aria-label={t("smartTodo.decisions", { count: openDecisions.length })} data-smart-todo-decisions={openDecisions.length} data-compact={open ? undefined : "true"}>
          <div className="stodo-needs-title">
            <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 1.5l6 10.5H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /><path d="M7 5.5v3M7 10.2v.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
            {t("smartTodo.decisions", { count: openDecisions.length })}
          </div>
          {openDecisions.map((decision) => <DecisionCard key={decision.id} decision={decision} compact={!open} sessionId={sessionId} onPrefill={onPrefill} onShowNode={showNode} onConflict={onConflict} scope={answerScope} />)}
        </div>
      );

  return (
    <section className={`stodo stodo-dock${popover ? " stodo-popover-panel" : ""}`} aria-label={t("smartTodo.panel.label")} lang={ownerLanguage} data-smart-todo-panel={open ? "open" : "collapsed"} data-smart-todo-revision={model.revision} data-smart-todo-owner-language={ownerLanguage}>
      <button
        type="button"
        className="stodo-bar"
        aria-expanded={open}
        title={open ? t("smartTodo.panel.collapse") : t("smartTodo.panel.expand")}
        onClick={() => setPanelOpen(!open)}
      >
        <SmartTodoCaret className="stodo-caret" open={open} />
        <span className="stodo-bar-title">{t("smartTodo.title")}</span>
        <span className="stodo-meter" aria-hidden="true"><span style={{ width: `${percent}%` }} /></span>
        <span className="stodo-mono" title={model.archivedNodes > 0 ? t("smartTodo.panel.progressWithArchived", { done: model.closedNodes, total: model.totalNodes, archived: model.archivedNodes }) : t("smartTodo.panel.progress", { done: model.closedNodes, total: model.totalNodes })}>{model.closedNodes}/{model.totalNodes}</span>
        {model.archivedNodes > 0 && <span className="stodo-pill" data-smart-todo-archived-total={model.archivedNodes}>{t("smartTodo.archived", { count: model.archivedNodes })}</span>}
        {runningView.count > 0 && <span className="stodo-pill" data-tone="accent" data-smart-todo-running={runningView.count} title={t("smartTodo.panel.runningIds", { ids: runningView.ids.join(", ") })}>{t("smartTodo.panel.running", { count: runningView.count })}</span>}
        {awaitingIds.length > 0 && <span className="stodo-pill" data-tone="warn" data-smart-todo-awaiting={awaitingIds.length} title={t("smartTodo.panel.awaitingIds", { ids: awaitingIds.join(", ") })}>{t("smartTodo.panel.awaiting", { count: awaitingIds.length })}</span>}
        {model.requirements.length > 0 && (
          <span className="stodo-pill" data-tone={model.metRequirements === model.requirements.length ? "ok" : undefined} title={t("smartTodo.requirements", { met: model.metRequirements, total: model.requirements.length })}>
            R {model.metRequirements}/{model.requirements.length}
          </span>
        )}
        {openDecisions.length > 0 && <span className="stodo-pill" data-tone="warn" data-smart-todo-needs-you={openDecisions.length}>{t("smartTodo.panel.needsYou", { count: openDecisions.length })}</span>}
        {model.undecidedNodes > 0 && <span className="stodo-pill stodo-hide-narrow" data-tone="accent">{t("smartTodo.panel.undecided", { count: model.undecidedNodes })}</span>}
        {model.blockedNodes > 0 && <span className="stodo-pill" data-tone="danger">{t("smartTodo.panel.blocked", { count: model.blockedNodes })}</span>}
        {model.disabled && <span className="stodo-pill">{t("smartTodo.disabled")}</span>}
        {model.btw.length > 0 && <span className="stodo-pill" data-smart-todo-btw-count={model.btw.length}>{t("smartTodo.btw.title", { count: model.btw.length })}</span>}
        <span className="stodo-bar-focus">
          {focusNode ? `${t("smartTodo.focusLabel")}: ${focusNode.id} ${focusNode.title}` : !open ? model.goalText : ""}
        </span>
        {model.revision !== undefined && <span className="stodo-mono stodo-dim stodo-hide-narrow" style={{ flex: "none" }}>{t("smartTodo.revision", { revision: model.revision })}</span>}
      </button>

      {!open && needsYou}

      {open && (
        <div className="stodo-body">
          {model.control && model.control.mode !== "active" && (
            <div role="note" className="stodo-control-banner" data-smart-todo-control={model.control.mode} data-tone={model.control.mode === "completed" ? "ok" : "warn"}>
              <span className="stodo-badge" data-tone={model.control.mode === "completed" ? "ok" : "warn"}>{t(`smartTodo.control.${model.control.mode}`)}</span>
              {model.control.reason && <span>{model.control.reason}</span>}
            </div>
          )}
          <OnboardingDraftView model={model} onPrefill={onPrefill} />
          {model.flag && <div role="note" className="stodo-goal" style={{ color: "var(--warning)" }}>{t(`smartTodo.flag.${model.flag.kind}`)}: {model.flag.note}</div>}
          <div className="stodo-tabs" role="tablist" aria-label={t("smartTodo.panel.label")}>
            {tabs.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                id={`stodo-tab-${entry.id}`}
                aria-selected={tab === entry.id}
                aria-controls="stodo-tabpanel"
                className="stodo-tab"
                onClick={() => { setTab(entry.id); scrollRef.current?.scrollTo({ top: 0 }); }}
              >
                {entry.label}
                <span className="stodo-tab-count">{entry.count}</span>
              </button>
            ))}
          </div>
          <div ref={scrollRef} id="stodo-tabpanel" role="tabpanel" aria-labelledby={`stodo-tab-${tab}`} className="stodo-scroll" data-smart-todo-tab={tab}>
            {needsYou}
            {open && model.decisions.some((decision) => !decision.awaitingAnswer) && (
              <div data-smart-todo-decision-threads="true">
                {model.decisions.filter((decision) => !decision.awaitingAnswer).map((decision) => (
                  <DecisionCard key={decision.id} decision={decision} compact={false} sessionId={sessionId} onPrefill={onPrefill} onShowNode={showNode} onConflict={onConflict} scope={answerScope} />
                ))}
              </div>
            )}
            {tab === "tasks" && (
              <>
                <div className="stodo-toolbar">
                  <button
                    type="button"
                    className="stodo-linkbtn"
                    aria-pressed={runningOnly}
                    data-smart-todo-running-filter={runningOnly ? "on" : "off"}
                    onClick={() => setRunningOnly((value) => !value)}
                  >
                    {runningOnly ? t("smartTodo.tree.showAll") : t("smartTodo.tree.runningOnly")}
                    {runningView.count > 0 ? ` (${runningView.count})` : ""}
                  </button>
                  <button type="button" className="stodo-linkbtn" onClick={() => setOverrides(new Map([...model.nodes.values()].flatMap((node) => (node.children.length > 0 ? [[node.id, true], [`${node.id}#closed`, true]] : [])) as [string, boolean][]))}>
                    {t("smartTodo.tree.expandAll")}
                  </button>
                  <button type="button" className="stodo-linkbtn" onClick={() => { setOverrides(new Map()); setDetailed(new Set()); }}>{t("smartTodo.tree.reset")}</button>
                  {runningView.count > 0 && <span data-smart-todo-running-ids="true">{t("smartTodo.panel.runningIds", { ids: runningView.ids.join(", ") })}</span>}
                  {awaitingIds.length > 0 && <span data-smart-todo-awaiting-ids="true">{t("smartTodo.panel.awaitingIds", { ids: awaitingIds.join(", ") })}</span>}
                  {model.archivedNodes > 0 && <span style={{ marginLeft: "auto" }}>{t("smartTodo.archivedTotal", { count: model.archivedNodes })}</span>}
                </div>
                {runningOnly && runningView.count === 0 ? (
                  <div className="stodo-empty">{t("smartTodo.tree.noRunning")}</div>
                ) : (
                  <SmartTodoTree
                    model={model}
                    expanded={treeExpanded}
                    detailed={detailed}
                    activeId={activeId}
                    flashId={flash?.kind === "node" ? flash.id : null}
                    visibleIds={runningOnly ? runningView.visible : null}
                    onToggleExpand={toggleExpand}
                    onToggleDetail={toggleDetail}
                    onActivate={setActiveId}
                    onShowRequirement={showRequirement}
                  />
                )}
                <ArchivedHistory model={model} />
                {model.authorizations.length > 0 && (
                  <div data-smart-todo-authorizations="true">
                    <div className="stodo-subhead">{t("smartTodo.authorizations")}</div>
                    {model.authorizations.map((authorization) => (
                      <div key={authorization.id} data-smart-todo-authorization={authorization.id} data-smart-todo-authorization-status={authorization.status}>
                        <span className="stodo-mono">{authorization.id}</span> {authorization.action}
                        <span className="stodo-dim"> · {authorization.target} · {t(`smartTodo.authorization.${authorization.status}`)}</span>
                        {authorization.scope.length > 0 && <span className="stodo-dim"> · {authorization.scope.join(", ")}</span>}
                      </div>
                    ))}
                  </div>
                )}
                <BtwSection model={model} onPrefill={onPrefill} initialOpen={btwInitialOpen} />
              </>
            )}
            {tab === "ledger" && (
              <div data-smart-todo-requirements={model.requirements.length}>
                {model.requirements.length === 0 && <div className="stodo-empty">{t("smartTodo.noRequirements")}</div>}
                {model.requirements.map((requirement) => (
                  <RequirementItem key={requirement.id} requirement={requirement} flash={flash?.kind === "requirement" && flash.id === requirement.id} onShowNode={showNode} />
                ))}
                {waitingAgentDecisions.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div className="stodo-subhead" style={{ marginTop: 0 }}>{t("smartTodo.decisionStatus.waiting_agent")}</div>
                    {waitingAgentDecisions.map((decision) => (
                      <div key={decision.id} style={{ padding: "3px 4px", fontSize: 12, overflowWrap: "anywhere" }} data-smart-todo-waiting-agent={decision.id}>
                        <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
                        {decision.question}
                        <DecisionThread decision={decision} />
                      </div>
                    ))}
                  </div>
                )}
                {answered.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div className="stodo-subhead" style={{ marginTop: 0 }}>{t("smartTodo.answeredDecisions")}</div>
                    {answered.map((decision) => (
                      <div key={decision.id} style={{ padding: "3px 4px", fontSize: 12, overflowWrap: "anywhere" }} data-smart-todo-answered={decision.id}>
                        <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
                        {decision.question}
                        <DecisionThread decision={decision} />
                        {decision.answer && decision.thread.length === 0 && <div style={{ color: "var(--text)", paddingLeft: 22 }}>→ {decision.answer}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {tab === "judge" && (
              <div>
                {model.verdicts.length === 0 && <div className="stodo-empty">{t("smartTodo.noVerdicts")}</div>}
                {model.verdicts.length > 0 && (
                  <div className="stodo-dim" data-smart-todo-verdicts-total={model.totalVerdicts}>
                    {t("smartTodo.verdictsTotal", { total: model.totalVerdicts })}
                    {model.totalVerdicts !== model.verdicts.length && ` · ${t("smartTodo.verdictsShowing", { shown: verdictGroups.slice(0, verdictVisible).reduce((sum, group) => sum + 1 + group.earlier.length, 0), total: model.totalVerdicts })}`}
                  </div>
                )}
                {verdictGroups.slice(0, verdictVisible).map((group, index) => (
                  <VerdictGroup key={group.key} group={group} index={index} initiallyOpen={index === 0} />
                ))}
                {(verdictVisible < verdictGroups.length || (model.hasMoreVerdicts && verdictVisible >= verdictGroups.length)) && (
                  <button type="button" className="stodo-linkbtn" data-smart-todo-verdicts-load-more="true" disabled={verdictVisible >= verdictGroups.length}
                    onClick={() => setVerdictVisible((value) => value + 12)}>
                    {t("smartTodo.verdictsLoadMore")}
                  </button>
                )}
                {model.spend && (
                  <div className="stodo-spend" data-smart-todo-spend="true">
                    {t("smartTodo.spend", { calls: model.spend.calls, input: compactCount(model.spend.inputTokens), output: compactCount(model.spend.outputTokens) })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * The compact status-bar entry. It replaces the plugin's plain-text status and
 * widget: the bar stays a single line, and the full tree opens as a popover
 * above it only when clicked.
 */
export function SmartTodoStatus({ model, sessionId, onPrefill, onConflict }: { model: SmartTodoModel; sessionId?: string | null; onPrefill?: (text: string) => void; onConflict?: (decisionId: string) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const runningCount = useMemo(
    () => [...model.nodes.values()].filter((node) => node.parentId !== null && isSmartTodoRunning(node)).length,
    [model],
  );
  const awaitingCount = useMemo(
    () => [...model.nodes.values()].filter((node) => node.parentId !== null && isSmartTodoAwaitingReport(node)).length,
    [model],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <div className="stodo-status-wrap">
      <button
        type="button"
        className="stodo-status-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={open ? t("smartTodo.panel.collapse") : t("smartTodo.panel.expand")}
        data-smart-todo-status-trigger="true"
        onClick={() => setOpen((value) => !value)}
      >
        <SmartTodoCaret className="stodo-caret" open={open} />
        <span className="stodo-status-title">{t("smartTodo.title")}</span>
        <span className="stodo-mono">{model.closedNodes}/{model.totalNodes}</span>
        {runningCount > 0 && (
          <span className="stodo-pill" data-tone="accent" data-smart-todo-running={runningCount}>
            {t("smartTodo.panel.running", { count: runningCount })}
          </span>
        )}
        {awaitingCount > 0 && (
          <span className="stodo-pill" data-tone="warn" data-smart-todo-awaiting={awaitingCount}>
            {t("smartTodo.panel.awaiting", { count: awaitingCount })}
          </span>
        )}
        {model.archivedNodes > 0 && <span className="stodo-pill stodo-hide-narrow" data-smart-todo-archived-total={model.archivedNodes}>{t("smartTodo.archived", { count: model.archivedNodes })}</span>}
        {model.openDecisions > 0 && <span className="stodo-pill" data-tone="warn" data-smart-todo-needs-you={model.openDecisions}>{t("smartTodo.panel.needsYou", { count: model.openDecisions })}</span>}
        {model.undecidedNodes > 0 && <span className="stodo-pill stodo-hide-narrow" data-tone="accent">{t("smartTodo.panel.undecided", { count: model.undecidedNodes })}</span>}
        {model.blockedNodes > 0 && <span className="stodo-pill" data-tone="danger">{t("smartTodo.panel.blocked", { count: model.blockedNodes })}</span>}
      </button>
      {open && (
        <div className="stodo-popover" role="dialog" aria-label={t("smartTodo.panel.label")}>
          <SmartTodoPanel model={model} sessionId={sessionId} onPrefill={onPrefill} onConflict={onConflict} initialOpen popover onClose={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
