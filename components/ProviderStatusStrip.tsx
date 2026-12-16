"use client";

/**
 * Provider status strip (issue #134; moved above the composer by #145): one
 * compact line with each configured provider's brand icon, quota status dot
 * and headline numbers, ending in the time those numbers were measured. Hover
 * a provider for every window, reset time, data time and error; click opens
 * the Models settings modal. Per-provider display prefs (#190) decide which
 * rows appear and how they are labelled.
 *
 * Presentational only: the shell owns the poll (hooks/useProviderStatus)
 * because ChatWindow is re-keyed per session, which would restart an in-strip
 * poll on every session switch. The line never wraps — headline text shrinks
 * with an ellipsis, and the mobile breakpoint drops it (app/globals.css) so
 * every provider keeps its icon + dot.
 */

import { createElement, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type {
  ProviderStatusEntry,
  ProviderStatusSnapshot,
  ProviderStatusWindow,
} from "@/lib/provider-status";
import AnthropicIcon from "@lobehub/icons/es/Anthropic/components/Mono";
import OpenAIIcon from "@lobehub/icons/es/OpenAI/components/Mono";
import OpenRouterIcon from "@lobehub/icons/es/OpenRouter/components/Mono";
import ZhipuColorIcon from "@lobehub/icons/es/Zhipu/components/Color";
import QwenColorIcon from "@lobehub/icons/es/Qwen/components/Color";
import ZAIIcon from "@lobehub/icons/es/ZAI/components/Mono";
import { TurnLatencySummary } from "./TurnLatencySummary";
import type { SessionLatencyResponse } from "@/lib/session-latency";
import { usageVisible, type UsageDisplayPrefs } from "@/lib/usage-display";

type IconComponent = React.ComponentType<{ size?: number | string; style?: React.CSSProperties }>;

// Same brand-icon precedent as ModelsConfig.tsx; Mono icons inherit text color.
const BRAND_ICONS: Record<string, { Icon: IconComponent; hasColor: boolean }> = {
  "anthropic": { Icon: AnthropicIcon, hasColor: false },
  "openai-codex": { Icon: OpenAIIcon, hasColor: false },
  "openrouter": { Icon: OpenRouterIcon, hasColor: false },
  "zhipu-coding-plan": { Icon: ZhipuColorIcon, hasColor: true },
  "alibaba-coding-plan": { Icon: QwenColorIcon, hasColor: true },
  "alibaba-token-plan": { Icon: QwenColorIcon, hasColor: true },
  "zai": { Icon: ZAIIcon, hasColor: false },
};

const CODEX_WINDOW_PREFIX = "openai-codex:";

function statusColor(status: ProviderStatusEntry["status"]): string {
  if (status === "exhausted" || status === "error") return "var(--danger)";
  if (status === "warning") return "var(--warning)";
  if (status === "absent") return "var(--text-dim)";
  return "var(--success)";
}

function windowAmount(window: ProviderStatusWindow): string | null {
  if (window.usedPercent !== undefined) return `${window.usedPercent}%`;
  if (window.used !== undefined && window.limit !== undefined) return `${window.used}/${window.limit}`;
  if (window.used !== undefined) return String(window.used);
  return null;
}

/** Compact token count: B/M/K units, one decimal under 100 (`286M`, `1.2B`). */
function compactTokens(tokens: number): string {
  const units = [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const;
  for (const [size, suffix] of units) {
    if (tokens >= size) {
      const value = tokens / size;
      const text = value < 100 ? value.toFixed(1) : value.toFixed(0);
      return `${text.replace(/\.0$/, "")}${suffix}`;
    }
  }
  return String(tokens);
}

/** Headline numbers per provider kind; full detail lives in the tooltip. */
function headline(entry: ProviderStatusEntry, t: (key: string, params?: Record<string, string | number>) => string): string | null {
  if (entry.kind === "openrouter") {
    const window = entry.windows[0];
    if (!window || window.used === undefined || window.limit === undefined) return null;
    return t("providerStatus.openrouterHeadline", { keys: entry.keyCount ?? 0, used: window.used, limit: window.limit });
  }
  if (entry.id === "anthropic") {
    const overall = entry.windows.find((w) => w.id === "anthropic:7d");
    const parts: string[] = [];
    if (overall?.usedPercent !== undefined) parts.push(`${overall.usedPercent}%`);
    for (const window of entry.windows) {
      if (!window.id.startsWith("anthropic:7d:") || window.usedPercent === undefined) continue;
      parts.push(t("providerStatus.modelWindow", { model: window.id.slice("anthropic:7d:".length), percent: window.usedPercent }));
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  }
  if (entry.id === "openai-codex") {
    // Every metered window, not only `primary`: the weekly window and extra
    // meters (e.g. Spark) each gate requests on their own.
    const parts: string[] = [];
    for (const window of entry.windows) {
      const amount = windowAmount(window);
      if (amount === null) continue;
      // Compact window name: the SDK's window id ("5h", "7d"), else the last id segment.
      const tag = window.windowId ?? window.id.split(":").pop() ?? window.id;
      const meter = window.id.startsWith(CODEX_WINDOW_PREFIX) ? window.id.slice(CODEX_WINDOW_PREFIX.length) : "";
      // An extra meter (`openai-codex:<slug>:<key>`, e.g. Spark) is named by its slug.
      parts.push(`${meter.includes(":") ? `${meter.split(":")[0]} ` : ""}${tag} ${amount}`);
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  }
  // Window-less rows can carry measured local usage (issue #178): the compact
  // 7d token total. Measured usage has no limit, so it never turns the dot
  // red — the colour stays driven by `status` alone.
  if (entry.usage && entry.windows.length === 0 && entry.usage.total.totalTokens > 0) {
    return compactTokens(entry.usage.total.totalTokens);
  }
  // Other usage-capable providers (zai, alibaba-token-plan, …): worst window %.
  const percents = entry.windows.map((w) => w.usedPercent).filter((p): p is number => p !== undefined);
  return percents.length > 0 ? `${Math.max(...percents)}%` : null;
}

function formatResetTime(resetsAt: number): string {
  return new Date(resetsAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatAge(time: number, now: number, t: (key: string, params?: Record<string, string | number>) => string): string {
  const minutes = Math.max(0, Math.round((now - time) / 60_000));
  return minutes < 60
    ? t("providerStatus.ageMinutes", { minutes })
    : t("providerStatus.ageHours", { hours: Math.round(minutes / 60) });
}

function windowLine(window: ProviderStatusWindow, t: (key: string, params?: Record<string, string | number>) => string): string {
  const reset = window.resetsAt !== undefined
    ? ` · ${t("providerStatus.resetsAt", { time: formatResetTime(window.resetsAt) })}`
    : "";
  return `${window.label}: ${windowAmount(window) ?? "—"}${reset}`;
}

function tooltipText(
  entry: ProviderStatusEntry,
  dataTime: number | null,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const lines = [entry.displayName];
  for (const window of entry.windows) lines.push(windowLine(window, t));
  if (entry.kind === "openrouter" && entry.keys && entry.keys.length > 0) {
    lines.push(t("providerStatus.accounts", { count: entry.accountCount ?? 0 }));
    for (const key of entry.keys) {
      const label = key.label ?? t("providerStatus.unnamedKey");
      const quota = key.used !== undefined && key.limit !== undefined ? ` ${key.used}/${key.limit}` : "";
      const error = key.error ? ` (${key.error})` : "";
      lines.push(`· ${label}${quota}${error}`);
    }
  }
  // Measured local usage (issue #178): window-less rows append today/7d,
  // one line per model, and the measurement time — nothing is replaced.
  if (entry.usage && entry.windows.length === 0 && entry.usage.total.totalTokens > 0) {
    const usage = entry.usage;
    lines.push(t("providerStatus.localUsage", {
      today: compactTokens(usage.today.totalTokens),
      total: compactTokens(usage.total.totalTokens),
    }));
    for (const model of usage.models) {
      lines.push(t("providerStatus.localUsageModel", {
        model: model.model,
        amount: compactTokens(model.totalTokens),
        requests: model.requests,
      }));
    }
    if (usage.sampledAt) {
      lines.push(t(usage.source === "litellm" ? "providerStatus.litellmUsageMeasured" : "providerStatus.localUsageMeasured", { time: formatResetTime(usage.sampledAt) }));
    }
  }
  if (entry.error) lines.push(t("providerStatus.errorLine", { error: entry.error }));
  if (entry.status === "absent") lines.push(t("providerStatus.absent"));
  lines.push(
    dataTime !== null
      ? t("providerStatus.dataAt", { time: formatResetTime(dataTime) })
      : t("providerStatus.pending"),
  );
  return lines.join("\n");
}

export function ProviderStatusStrip({ snapshot, onOpenModels, onRefreshProviderStatus, providerStatusRefreshing, latency, display }: {
  /** Latest poll snapshot; `null` or an empty provider list renders nothing. */
  snapshot: ProviderStatusSnapshot | null;
  onOpenModels: () => void;
  /** Manual force-refresh (#191); absent = no refresh button. */
  onRefreshProviderStatus?: () => void;
  /** True while a manual refresh is in flight; disables the button. */
  providerStatusRefreshing?: boolean;
  /** Journal-derived turn latency for the current session (#186); the summary chip renders beside the providers. */
  latency?: SessionLatencyResponse | null;
  /** Per-provider show/label preferences (#190); absent = defaults. */
  display?: UsageDisplayPrefs;
}) {
  const { t } = useI18n();
  const prefs = display ?? {};
  const providers = (snapshot?.providers ?? []).filter((entry) => usageVisible(entry, prefs));
  // "Now" lives in state: reading the clock during render is impure, and the
  // 30s tick keeps the tooltip's relative age honest between two polls.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  // Turn latency outlives an empty provider list.
  if (providers.length === 0 && !(latency && latency.summary.turnCount > 0)) return null;

  const fetchedAt = snapshot?.fetchedAt ?? null;
  // A report-backed entry carries its own measurement time; everything else
  // was computed in the cycle. The label shows the oldest of them so it never
  // claims fresher numbers than the stalest one on the line.
  const measured = providers
    .map((entry) => entry.recordedAt ?? fetchedAt)
    .filter((time): time is number => time !== null);
  if (fetchedAt !== null) measured.push(fetchedAt);
  const dataTime = measured.length > 0 ? Math.min(...measured) : null;
  // Clock label: "HH:mm" while the data is from today, "MMM d HH:mm" once older.
  let dataTimeLabel: string | null = null;
  if (dataTime !== null) {
    const measuredOn = new Date(dataTime);
    const today = new Date(now);
    const sameDay = measuredOn.getFullYear() === today.getFullYear()
      && measuredOn.getMonth() === today.getMonth()
      && measuredOn.getDate() === today.getDate();
    dataTimeLabel = sameDay
      ? measuredOn.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
      : formatResetTime(dataTime);
  }

  const dataTimeTitle = dataTime === null ? undefined : [
    t("providerStatus.dataAt", { time: formatResetTime(dataTime) }),
    formatAge(dataTime, now, t),
    ...(snapshot?.nextPollAt ? [t("providerStatus.nextPoll", { time: formatResetTime(snapshot.nextPollAt) })] : []),
  ].join(" · ");

  return (
    <div
      data-testid="provider-status-strip"
      style={{
        display: "flex",
        flexWrap: "nowrap",
        alignItems: "center",
        gap: 12,
        height: 26,
        flexShrink: 0,
        minWidth: 0,
        overflow: "hidden",
        whiteSpace: "nowrap",
        fontFamily: "var(--font-mono)",
        fontSize: 10.5,
        color: "var(--text-muted)",
        userSelect: "none",
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={t("providerStatus.title")}
        onClick={onOpenModels}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpenModels();
          }
        }}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          flex: "1 1 auto",
          minWidth: 0,
          overflow: "hidden",
          whiteSpace: "nowrap",
          cursor: "pointer",
        }}
      >
        {providers.map((entry) => {
          const brand = BRAND_ICONS[entry.id];
          const text = headline(entry, t);
          const color = statusColor(entry.status);
          const prefLabel = prefs[entry.id]?.label;
          // Brand icons carry the identity by default: extra label text only
          // when explicitly set non-empty (#190). Without a brand icon the
          // label is the pref, else the display name; "" renders no text.
          const label = brand
            ? (prefLabel ? prefLabel : null)
            : (prefLabel ?? entry.displayName);
          return (
            <span
              key={entry.id}
              title={tooltipText(entry, entry.recordedAt ?? fetchedAt, t)}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "0 1 auto", minWidth: 0 }}
            >
              {brand ? (
                <brand.Icon size={12} style={brand.hasColor ? undefined : { color: "var(--text-muted)", flexShrink: 0 }} />
              ) : null}
              {label !== null && label !== "" && (
                <span style={{ flexShrink: 0, maxWidth: 72, overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>
              )}
              <span
                aria-hidden="true"
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  background: color,
                  flexShrink: 0,
                  boxShadow: `0 0 0 2px color-mix(in srgb, ${color} 15%, transparent)`,
                }}
              />
              {text !== null && (
                <span className="provider-status-headline" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                  {text}
                </span>
              )}
            </span>
          );
        })}
        {dataTimeLabel !== null && (
          <span
            data-testid="provider-status-data-time"
            title={dataTimeTitle}
            style={{ flexShrink: 0, marginLeft: "auto", color: "var(--text-dim)" }}
          >
            {t("providerStatus.dataTime", { time: dataTimeLabel })}
          </span>
        )}
          {onRefreshProviderStatus ? (
            <button
              type="button"
              data-testid="provider-status-refresh"
              aria-label={t("providerStatus.refresh")}
              title={t("providerStatus.refresh")}
              disabled={providerStatusRefreshing}
              onClick={(e) => {
                e.stopPropagation();
                onRefreshProviderStatus();
              }}
              onKeyDown={(e) => e.stopPropagation()}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                marginLeft: dataTimeLabel === null ? "auto" : undefined,
                padding: 2,
                color: "var(--text-muted)",
                background: "none",
                border: "none",
                cursor: providerStatusRefreshing ? "default" : "pointer",
                opacity: providerStatusRefreshing ? 0.5 : 1,
              }}
            >
              <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
          ) : null}
      </div>
      {/* Turn latency (#186): compact summary beside the providers; its popover carries the detail. */}
      {createElement(TurnLatencySummary, { latency })}
    </div>
  );
}
