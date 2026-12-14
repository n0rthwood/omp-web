"use client";

/**
 * Compact turn-latency summary beside the provider status strip (#186),
 * with a hover/focus detail popover: session totals, per-model aggregates,
 * per-session slices (project scope) and the most recent per-turn rows.
 *
 * Presentational only — ChatWindow owns the fetch (hooks/useSessionLatency)
 * and passes the response down through ProviderStatusStrip. Renders nothing
 * when there are no turns to summarize. Popover mechanics (hover intent,
 * viewport placement) mirror HiddenModelsNotice on the same strip.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SessionLatencyResponse } from "@/lib/session-latency";
import { placePopover } from "./HiddenModelsNotice";

/** How long the pointer may take to travel from the chip into the popover. */
const CLOSE_DELAY_MS = 180;

/** Compact duration: `850ms`, `4.2s`, `1m 05s`; missing values render `—`. */
export function formatLatencyDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
}

/** Compact tok/s: one decimal (`40.0`); missing values render `—`. */
export function formatTokensPerSecond(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps) || !(tps >= 0)) return "—";
  return tps.toFixed(1);
}

function turnTime(completedAt: string | null): string {
  if (!completedAt) return "—";
  const time = new Date(completedAt);
  return Number.isNaN(time.getTime())
    ? "—"
    : time.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * Popover body, kept free of positioning/hover state so the detail content
 * (totals, by-model rows, per-turn rows) is renderable on its own.
 */
export function TurnLatencyPopover({ latency }: { latency: SessionLatencyResponse }) {
  const { t } = useI18n();
  const summary = latency.summary;
  const titleKey = latency.scope === "session"
    ? "providerStatus.latencySessionTitle"
    : latency.scope === "project"
      ? "providerStatus.latencyProjectTitle"
      : "providerStatus.latencyGlobalTitle";
  // Most recent turns last in the journal; show the tail, oldest of the
  // shown window first so the list reads chronologically.
  const shownTurns = latency.turns ? latency.turns.slice(-20) : [];
  return (
    <>
      <div style={{ fontWeight: 600, color: "var(--text)" }}>{t(titleKey)}</div>
      <div style={{ color: "var(--text-muted)", marginTop: 4 }}>
        {t("providerStatus.latencyTurns", { count: summary.turnCount })}
        {" · "}
        {t("providerStatus.latencyAvgDuration", { value: formatLatencyDuration(summary.avgDurationMs) })}
        {" · "}
        {t("providerStatus.latencyMaxDuration", { value: formatLatencyDuration(summary.maxDurationMs) })}
      </div>
      <div style={{ color: "var(--text-muted)" }}>
        {t("providerStatus.latencyAvgTtft", { value: formatLatencyDuration(summary.avgTtftMs) })}
        {" · "}
        {t("providerStatus.latencyMaxTtft", { value: formatLatencyDuration(summary.maxTtftMs) })}
        {summary.tpsAvg !== null ? <>{" · "}{t("providerStatus.latencyAvgTps", { value: formatTokensPerSecond(summary.tpsAvg) })}{" · "}{t("providerStatus.latencyMaxTps", { value: formatTokensPerSecond(summary.tpsMax) })}</> : ""}
      </div>
      {summary.totalRetries > 0 && (
        <div style={{ color: "var(--text-muted)" }}>
          {t("providerStatus.latencyRetries", { count: summary.totalRetries })}
        </div>
      )}
      {(summary.abortedCount > 0 || summary.errorCount > 0) && (
        <div style={{ color: "var(--text-muted)" }}>
          {t("providerStatus.latencyAbortedErrors", { aborted: summary.abortedCount, errors: summary.errorCount })}
        </div>
      )}
      {(summary.missingDurationCount > 0 || summary.missingTtftCount > 0) && (
        <div style={{ color: "var(--text-dim)" }}>
          {t("providerStatus.latencyMissing", {
            duration: summary.missingDurationCount,
            ttft: summary.missingTtftCount,
          })}
        </div>
      )}
      {latency.byModel.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontWeight: 600 }}>{t("providerStatus.latencyByModel")}</div>
          {latency.byModel.map((entry) => (
            <div
              key={entry.key}
              data-testid="turn-latency-model-row"
              style={{ color: "var(--text-muted)", overflowWrap: "anywhere" }}
            >
              {t("providerStatus.latencyModelLine", {
                model: entry.key,
                turns: entry.turnCount,
                avg: formatLatencyDuration(entry.avgDurationMs),
                ttft: formatLatencyDuration(entry.avgTtftMs),
                tps: formatTokensPerSecond(entry.tpsAvg),
              })}
              {entry.totalRetries > 0 ? ` · ↻ ${entry.totalRetries}` : ""}
            </div>
          ))}
        </div>
      )}
      {latency.scope !== "session" && latency.sessions.length > 1 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontWeight: 600 }}>{t("providerStatus.latencySessions")}</div>
          {latency.sessions.map((session) => (
            <div
              key={session.sessionId}
              data-testid="turn-latency-session-row"
              style={{ color: "var(--text-muted)", overflowWrap: "anywhere" }}
            >
              {t("providerStatus.latencySessionLine", {
                session: session.sessionId.slice(0, 8),
                turns: session.summary.turnCount,
                avg: formatLatencyDuration(session.summary.avgDurationMs),
                tps: formatTokensPerSecond(session.summary.tpsAvg),
              })}
            </div>
          ))}
        </div>
      )}
      {shownTurns.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontWeight: 600 }}>{t("providerStatus.latencyPerTurn")}</div>
          {shownTurns.map((turn) => (
            <div
              key={turn.entryId ?? turn.index}
              data-testid="turn-latency-row"
              style={{
                color: turn.stopReason === "error" || turn.aborted ? "var(--danger)" : "var(--text-muted)",
                overflowWrap: "anywhere",
              }}
            >
              {t("providerStatus.latencyTurnLine", {
                index: turn.index + 1,
                time: turnTime(turn.completedAt),
                duration: formatLatencyDuration(turn.durationMs),
                ttft: formatLatencyDuration(turn.ttftMs),
                tps: formatTokensPerSecond(turn.tokensPerSecond),
                model: turn.model ?? "unknown",
                stopReason: turn.stopReason ?? "—",
              })}
              {turn.retries > 0 ? ` · ↻ ${turn.retries}` : ""}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function TurnLatencySummary({ latency }: { latency: SessionLatencyResponse | null | undefined }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const cancelClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  };

  useEffect(() => cancelClose, []);

  // Anchor to the chip, clamped to the viewport, flipped above when needed.
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const update = () => {
      const anchor = anchorRef.current?.getBoundingClientRect();
      const popover = popoverRef.current?.getBoundingClientRect();
      if (!anchor || !popover) return;
      const next = placePopover(anchor, { width: popover.width, height: popover.height }, { width: window.innerWidth, height: window.innerHeight });
      setPosition((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : next));
    };
    update();
    const observer = new ResizeObserver(update);
    if (popoverRef.current) observer.observe(popoverRef.current);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [open, latency]);

  if (!latency || latency.summary.turnCount === 0) return null;
  const summaryLine = `${t("providerStatus.latencySummary", {
    turns: latency.summary.turnCount,
    avg: formatLatencyDuration(latency.summary.avgDurationMs),
  })}${latency.summary.avgTtftMs !== null
    ? t("providerStatus.latencyTtftSuffix", { value: formatLatencyDuration(latency.summary.avgTtftMs) })
    : ""}${latency.summary.tpsAvg !== null
    ? t("providerStatus.latencyTpsSuffix", { value: formatTokensPerSecond(latency.summary.tpsAvg) })
    : ""}`;

  return (
    <span
      style={{ position: "relative", flexShrink: 0, display: "inline-flex", alignItems: "center" }}
      onPointerEnter={() => {
        cancelClose();
        setOpen(true);
      }}
      onPointerLeave={scheduleClose}
    >
      <button
        ref={anchorRef}
        type="button"
        data-testid="turn-latency-summary"
        aria-label={t("providerStatus.latencyTitle")}
        aria-expanded={open}
        title={t("providerStatus.latencyTitle")}
        onFocus={() => {
          cancelClose();
          setOpen(true);
        }}
        onBlur={(event) => {
          if (popoverRef.current?.contains(event.relatedTarget as Node | null)) return;
          scheduleClose();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            setOpen(false);
          }
        }}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
        style={{
          display: "inline-flex",
          alignItems: "center",
          padding: 0,
          border: "none",
          background: "transparent",
          color: "var(--text-muted)",
          fontFamily: "inherit",
          fontSize: "inherit",
          whiteSpace: "nowrap",
          cursor: "pointer",
          flexShrink: 0,
        }}
      >
        {summaryLine}
      </button>
      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          data-testid="turn-latency-popover"
          aria-label={t("providerStatus.latencyTitle")}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setOpen(false);
            }
          }}
          style={{
            position: "fixed",
            top: position?.top ?? 0,
            left: position?.left ?? 0,
            visibility: position === null ? "hidden" : "visible",
            zIndex: 400,
            minWidth: 300,
            maxWidth: "min(560px, calc(100vw - 16px))",
            maxHeight: "calc(100vh - 16px)",
            overflowY: "auto",
            scrollbarWidth: "thin",
            scrollbarColor: "var(--text-dim) transparent",
            padding: "8px 10px",
            border: "1px solid color-mix(in srgb, var(--text-dim) 45%, transparent)",
            borderRadius: 6,
            background: "var(--bg-panel)",
            color: "var(--text)",
            boxShadow: "0 6px 20px rgba(0,0,0,0.25)",
            fontFamily: "var(--font-mono)",
            fontSize: 11,
            lineHeight: 1.5,
            whiteSpace: "normal",
          }}
        >
          <TurnLatencyPopover latency={latency} />
        </div>
      )}
    </span>
  );
}
