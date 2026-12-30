"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { apiPath } from "@/lib/api-path";
import {
  compactCount,
  parseSmartTodoModel,
  smartTodoAncestors,
  smartTodoDefaultExpanded,
  type SmartTodoDecision,
  type SmartTodoExtras,
  type SmartTodoModel,
  type SmartTodoRequirement,
  type SmartTodoVerdict,
} from "@/lib/smart-todo-model";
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
const REFRESH_DEBOUNCE_MS = 600;
const ACTIVE_POLL_MS = 15_000;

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
  return {
    state: value.state,
    running: Array.isArray(value.running) ? value.running.filter((id): id is string => typeof id === "string") : [],
    verdictTimes,
    earlierVerdicts: Array.isArray(value.earlierVerdicts) ? value.earlierVerdicts : [],
    ...(typeof value.updatedAt === "string" && { updatedAt: value.updatedAt }),
  };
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

function DecisionCard({ decision, compact, initiallyExpanded, onPrefill, onShowNode }: {
  decision: SmartTodoDecision;
  /** Collapsed panel: the question and the answer button only. */
  compact: boolean;
  initiallyExpanded: boolean;
  onPrefill?: (text: string) => void;
  onShowNode: (id: string) => void;
}) {
  const { t } = useI18n();
  // The question, the recommendation and the answer buttons always show; the
  // reason and the options open on demand so the task tree stays in view.
  const [more, setMore] = useState(initiallyExpanded);
  const command = `/smart-todo answer ${decision.id} `;
  const hasMore = Boolean(decision.why) || decision.options.length > 0;
  return (
    <div className="stodo-decision" data-smart-todo-decision-id={decision.id}>
      <div className="stodo-decision-q">
        <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
        {decision.question}
        {decision.nodeId && (
          <button type="button" className="stodo-chip-btn" style={{ marginLeft: 6 }} title={t("smartTodo.showNode", { id: decision.nodeId })} onClick={() => onShowNode(decision.nodeId!)}>
            {decision.nodeId}
          </button>
        )}
      </div>
      {!compact && more && decision.why && <div className="stodo-decision-why"><span className="stodo-dim">{t("smartTodo.decisionWhy")}: </span>{decision.why}</div>}
      {!compact && more && decision.options.length > 0 && (
        <ol className="stodo-options" aria-label={t("smartTodo.decisionOptions")}>
          {decision.options.map((option, index) => (
            <li key={index} className="stodo-option">
              <span className="stodo-option-n">{index + 1}</span>
              <span className="stodo-option-text">{option}</span>
              {onPrefill && (
                <button type="button" className="stodo-btn" data-small="true" title={t("smartTodo.answerWith")} onClick={() => onPrefill(`${command}${option}`)}>
                  {t("smartTodo.choose")}
                </button>
              )}
            </li>
          ))}
        </ol>
      )}
      {!compact && decision.recommendation && (
        <div className="stodo-recommend"><div data-clamped={more ? undefined : "true"}><b>{t("smartTodo.decisionRecommendation")}: </b>{decision.recommendation}</div></div>
      )}
      {(onPrefill || (!compact && hasMore)) && (
        <div className="stodo-actions">
          {onPrefill && (
            <button type="button" className="stodo-btn" data-primary="true" data-smart-todo-answer={decision.id} onClick={() => onPrefill(command)}>
              {t("smartTodo.answer")}
            </button>
          )}
          {onPrefill && !compact && decision.recommendation && (
            <button type="button" className="stodo-btn" onClick={() => onPrefill(`${command}${decision.recommendation}`)}>{t("smartTodo.answerRecommended")}</button>
          )}
          {!compact && hasMore && (
            <button type="button" className="stodo-linkbtn" aria-expanded={more} data-smart-todo-decision-more={decision.id} onClick={() => setMore((value) => !value)}>
              {more ? t("smartTodo.decisionLess") : t("smartTodo.decisionMore", { count: decision.options.length })}
            </button>
          )}
        </div>
      )}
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
  const expandable = Boolean(verdict.reasoning) || verdict.findings.length > 0 || verdict.quotes.length > 0;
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

export function SmartTodoPanel({ model, onPrefill, initialTab = "tasks", initialOpen, decisionsExpanded = false, popover = false, onClose }: {
  model: SmartTodoModel;
  /** Put a command into the composer (the answer affordance). */
  onPrefill?: (text: string) => void;
  initialTab?: SmartTodoTab;
  initialOpen?: boolean;
  /** Open decisions start with their reason and options shown. */
  decisionsExpanded?: boolean;
  /** Rendered as a popover anchored to the status bar. */
  popover?: boolean;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(() => initialOpen ?? readOpenPreference());
  const [tab, setTab] = useState<SmartTodoTab>(initialTab);
  const [runningOnly, setRunningOnly] = useState(false);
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
  const answered = model.decisions.filter((decision) => !decision.open);
  const focusNode = model.focus ? model.nodes.get(model.focus) : undefined;
  const runningView = useMemo(() => {
    const visible = new Set<string>();
    let count = 0;
    for (const node of model.nodes.values()) {
      if (node.parentId === null) continue;
      if (node.status !== "in_progress" && node.reportState !== "running") continue;
      count += 1;
      visible.add(node.id);
      for (const ancestor of smartTodoAncestors(model, node.id)) visible.add(ancestor);
    }
    return { visible, count };
  }, [model]);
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
    { id: "judge", label: t("smartTodo.panel.judge"), count: String(model.verdicts.length) },
  ];

  const needsYou = openDecisions.length > 0 && (

        <div className="stodo-needs" role="group" aria-label={t("smartTodo.decisions", { count: openDecisions.length })} data-smart-todo-decisions={openDecisions.length} data-compact={open ? undefined : "true"}>
          <div className="stodo-needs-title">
            <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 1.5l6 10.5H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /><path d="M7 5.5v3M7 10.2v.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
            {t("smartTodo.decisions", { count: openDecisions.length })}
          </div>
          {openDecisions.map((decision) => <DecisionCard key={decision.id} decision={decision} compact={!open} initiallyExpanded={decisionsExpanded} onPrefill={onPrefill} onShowNode={showNode} />)}
        </div>
      );

  return (
    <section className={`stodo stodo-dock${popover ? " stodo-popover-panel" : ""}`} aria-label={t("smartTodo.panel.label")} data-smart-todo-panel={open ? "open" : "collapsed"} data-smart-todo-revision={model.revision}>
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
        <span className="stodo-mono" title={t("smartTodo.panel.progress", { done: model.closedNodes, total: model.totalNodes })}>{model.closedNodes}/{model.totalNodes}</span>
        {model.requirements.length > 0 && (
          <span className="stodo-pill" data-tone={model.metRequirements === model.requirements.length ? "ok" : undefined} title={t("smartTodo.requirements", { met: model.metRequirements, total: model.requirements.length })}>
            R {model.metRequirements}/{model.requirements.length}
          </span>
        )}
        {openDecisions.length > 0 && <span className="stodo-pill" data-tone="warn" data-smart-todo-needs-you={openDecisions.length}>{t("smartTodo.panel.needsYou", { count: openDecisions.length })}</span>}
        {model.undecidedNodes > 0 && <span className="stodo-pill stodo-hide-narrow" data-tone="accent">{t("smartTodo.panel.undecided", { count: model.undecidedNodes })}</span>}
        {model.blockedNodes > 0 && <span className="stodo-pill" data-tone="danger">{t("smartTodo.panel.blocked", { count: model.blockedNodes })}</span>}
        {model.disabled && <span className="stodo-pill">{t("smartTodo.disabled")}</span>}
        <span className="stodo-bar-focus">
          {focusNode ? `${t("smartTodo.focusLabel")}: ${focusNode.id} ${focusNode.title}` : !open ? model.goalText : ""}
        </span>
        {model.revision !== undefined && <span className="stodo-mono stodo-dim stodo-hide-narrow" style={{ flex: "none" }}>{t("smartTodo.revision", { revision: model.revision })}</span>}
      </button>

      {!open && needsYou}

      {open && (
        <div className="stodo-body">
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
              </>
            )}
            {tab === "ledger" && (
              <div data-smart-todo-requirements={model.requirements.length}>
                {model.requirements.length === 0 && <div className="stodo-empty">{t("smartTodo.noRequirements")}</div>}
                {model.requirements.map((requirement) => (
                  <RequirementItem key={requirement.id} requirement={requirement} flash={flash?.kind === "requirement" && flash.id === requirement.id} onShowNode={showNode} />
                ))}
                {answered.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div className="stodo-subhead" style={{ marginTop: 0 }}>{t("smartTodo.answeredDecisions")}</div>
                    {answered.map((decision) => (
                      <div key={decision.id} style={{ padding: "3px 4px", fontSize: 12, overflowWrap: "anywhere" }} data-smart-todo-answered={decision.id}>
                        <span className="stodo-mono stodo-dim" style={{ marginRight: 6 }}>{decision.id}</span>
                        {decision.question}
                        {decision.answer && <div style={{ color: "var(--text)", paddingLeft: 22 }}>→ {decision.answer}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {tab === "judge" && (
              <div>
                {model.verdicts.length === 0 && <div className="stodo-empty">{t("smartTodo.noVerdicts")}</div>}
                {model.verdicts.map((verdict, index) => <VerdictItem key={verdict.id ?? index} verdict={verdict} initiallyOpen={index === 0} />)}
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
export function SmartTodoStatus({ model, onPrefill }: { model: SmartTodoModel; onPrefill?: (text: string) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const runningCount = useMemo(() => {
    let count = 0;
    for (const node of model.nodes.values()) {
      if (node.parentId === null) continue;
      if (node.status === "in_progress" || node.reportState === "running") count += 1;
    }
    return count;
  }, [model]);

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
        {model.openDecisions > 0 && <span className="stodo-pill" data-tone="warn" data-smart-todo-needs-you={model.openDecisions}>{t("smartTodo.panel.needsYou", { count: model.openDecisions })}</span>}
        {model.undecidedNodes > 0 && <span className="stodo-pill stodo-hide-narrow" data-tone="accent">{t("smartTodo.panel.undecided", { count: model.undecidedNodes })}</span>}
        {model.blockedNodes > 0 && <span className="stodo-pill" data-tone="danger">{t("smartTodo.panel.blocked", { count: model.blockedNodes })}</span>}
      </button>
      {open && (
        <div className="stodo-popover" role="dialog" aria-label={t("smartTodo.panel.label")}>
          <SmartTodoPanel model={model} onPrefill={onPrefill} initialOpen popover onClose={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
