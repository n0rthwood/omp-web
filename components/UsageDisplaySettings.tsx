"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { apiPath } from "@/lib/api-path";
import type { ProviderStatusEntry, ProviderStatusSnapshot } from "@/lib/provider-status";
import type { UsageDisplayPreference, UsageDisplayPrefs } from "@/lib/usage-display";

/** Window event the strip listens for to refetch preferences (issue #190). */
export const USAGE_DISPLAY_CHANGED_EVENT = "omp-usage-display-changed";

const LABEL_DEBOUNCE_MS = 400;

export interface UsageDisplayRow {
  id: string;
  displayName: string;
  show: boolean;
  label: string;
}

/**
 * Mirror of `hasQuotaData` in lib/usage-display. That module also carries the
 * node:fs prefs store, so a client component cannot import it at runtime —
 * only its types. Keep this in step with the server-side rule.
 */
export function entryHasQuotaData(entry: ProviderStatusEntry): boolean {
  for (const window of entry.windows) {
    if (window.usedPercent !== undefined) return true;
    if (window.used !== undefined && window.limit !== undefined) return true;
  }
  return (entry.usage?.total.totalTokens ?? 0) > 0;
}

/**
 * One row per snapshot provider, unioned with ids that only exist in prefs
 * (a provider may vanish from the snapshot before its preference does).
 * Checkbox default: explicit `show` wins, else quota-data presence; a
 * prefs-only id with no snapshot entry defaults to unchecked.
 */
export function buildUsageDisplayRows(
  entries: readonly ProviderStatusEntry[],
  prefs: UsageDisplayPrefs,
): UsageDisplayRow[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const ids = [...entries.map((entry) => entry.id), ...Object.keys(prefs).filter((id) => !byId.has(id))];
  return ids.map((id) => {
    const entry = byId.get(id);
    const pref = prefs[id];
    return {
      id,
      displayName: entry?.displayName ?? id,
      show: pref?.show ?? (entry ? entryHasQuotaData(entry) : false),
      label: pref?.label ?? "",
    };
  });
}

/** Local merge of one validated patch field-set into prefs (server mirror). */
export function applyUsageDisplayPatch(
  prefs: UsageDisplayPrefs,
  id: string,
  patch: UsageDisplayPreference,
): UsageDisplayPrefs {
  const pref: UsageDisplayPreference = { ...prefs[id] };
  if (typeof patch.show === "boolean") pref.show = patch.show;
  if (typeof patch.label === "string") pref.label = patch.label;
  return { ...prefs, [id]: pref };
}

/**
 * Lenient prefs parse for GET/PUT bodies: accepts a bare prefs record or a
 * `{ prefs }` / `{ preferences }` wrapper; junk entries are dropped. Returns
 * null when the body carries no recognizable prefs record at all.
 */
export function parseUsageDisplayPrefs(data: unknown): UsageDisplayPrefs | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const hasWrapper = "prefs" in data || "preferences" in data;
  const wrapper = "prefs" in data ? data.prefs : "preferences" in data ? data.preferences : data;
  if (!wrapper || typeof wrapper !== "object" || Array.isArray(wrapper)) return null;
  // A bare empty object carries no prefs record (e.g. a `{}` PUT ack): let
  // the caller fall back to its local merge instead of wiping everything.
  if (!hasWrapper && Object.keys(wrapper).length === 0) return null;
  const prefs: UsageDisplayPrefs = {};
  for (const [id, value] of Object.entries(wrapper)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    prefs[id] = {
      ...("show" in value && typeof value.show === "boolean" ? { show: value.show } : {}),
      ...("label" in value && typeof value.label === "string" ? { label: value.label } : {}),
    };
  }
  return prefs;
}


/**
 * PUT one provider's patch. On success the returned prefs are the server's
 * full record when it sent one, else the locally merged record — and the
 * strip is told to refetch. Throws (leaving caller state untouched) on a
 * network failure, a non-2xx status, or an `error` field in the body.
 */
export async function saveUsageDisplayPatch(
  id: string,
  patch: UsageDisplayPreference,
  currentPrefs: UsageDisplayPrefs,
  fetchImpl: typeof fetch = fetch,
  dispatchImpl?: (event: Event) => boolean,
): Promise<UsageDisplayPrefs> {
  const response = await fetchImpl(apiPath("/api/usage-display"), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ [id]: patch }),
  });
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    // A non-JSON success body is fine; the local merge below stands in.
  }
  const errorText =
    data && typeof data === "object" && "error" in data && typeof data.error === "string" && data.error
      ? data.error
      : null;
  if (!response.ok) throw new Error(errorText ?? `HTTP ${response.status}`);
  if (errorText) throw new Error(errorText);
  const next = parseUsageDisplayPrefs(data) ?? applyUsageDisplayPatch(currentPrefs, id, patch);
  const dispatch = dispatchImpl ?? ((event: Event) => globalThis.dispatchEvent?.(event) ?? false);
  if (typeof CustomEvent !== "undefined") {
    dispatch(new CustomEvent(USAGE_DISPLAY_CHANGED_EVENT, { detail: { id, patch } }));
  }
  return next;
}

/** Presentational rows: one checkbox + label input per provider. */
export function UsageDisplayRows({
  rows,
  drafts,
  savingId,
  onToggle,
  onLabelChange,
  onLabelCommit,
}: {
  rows: UsageDisplayRow[];
  drafts: Record<string, string>;
  savingId: string | null;
  onToggle: (id: string, show: boolean) => void;
  onLabelChange: (id: string, text: string) => void;
  onLabelCommit: (id: string, text: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {rows.map((row) => (
        <div
          key={row.id}
          data-testid="usage-display-row"
          data-provider-id={row.id}
          style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}
        >
          <label style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, cursor: "pointer", fontSize: 12, color: "var(--text)" }}>
            <input
              type="checkbox"
              data-testid="usage-display-show"
              checked={row.show}
              disabled={savingId === row.id}
              aria-label={`${t("usageDisplay.showInStrip")} — ${row.displayName}`}
              onChange={(event) => onToggle(row.id, event.target.checked)}
            />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.displayName}</span>
          </label>
          <input
            type="text"
            data-testid="usage-display-label"
            value={drafts[row.id] ?? row.label}
            disabled={savingId === row.id}
            placeholder={row.displayName}
            aria-label={`${t("usageDisplay.labelPlaceholder")} — ${row.displayName}`}
            onChange={(event) => onLabelChange(row.id, event.target.value)}
            onBlur={(event) => onLabelCommit(row.id, event.target.value)}
            style={{
              flex: "1 1 160px",
              maxWidth: 280,
              height: 28,
              padding: "0 8px",
              border: "1px solid var(--border)",
              borderRadius: 5,
              background: "var(--bg-panel)",
              color: "var(--text)",
              fontSize: 12,
              minWidth: 0,
            }}
          />
        </div>
      ))}
    </div>
  );
}

/**
 * Per-provider status-strip display settings (issue #190): which providers
 * show in the composer's provider status strip, and under what label. Each
 * change saves immediately via PUT /api/usage-display and notifies the strip.
 */
export function UsageDisplaySettings() {
  const { t } = useI18n();
  const [entries, setEntries] = useState<ProviderStatusEntry[]>([]);
  const [prefs, setPrefs] = useState<UsageDisplayPrefs>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const [snapshotResult, prefsResult] = await Promise.allSettled([
        fetch(apiPath("/api/provider-status"), { signal: controller.signal }).then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return (await res.json()) as ProviderStatusSnapshot;
        }),
        fetch(apiPath("/api/usage-display"), { signal: controller.signal }).then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json() as Promise<unknown>;
        }),
      ]);
      if (controller.signal.aborted) return;
      const nextEntries =
        snapshotResult.status === "fulfilled" && Array.isArray(snapshotResult.value?.providers)
          ? snapshotResult.value.providers.filter(
              (entry): entry is ProviderStatusEntry =>
                Boolean(entry) && typeof entry === "object" && typeof entry.id === "string" && Array.isArray(entry.windows),
            )
          : [];
      const nextPrefs = prefsResult.status === "fulfilled" ? (parseUsageDisplayPrefs(prefsResult.value) ?? {}) : {};
      setEntries(nextEntries);
      setPrefs(nextPrefs);
      setDrafts(Object.fromEntries(Object.entries(nextPrefs).map(([id, pref]) => [id, pref.label ?? ""])));
      if (snapshotResult.status === "rejected" && prefsResult.status === "rejected") {
        setError(t("usageDisplay.loadError"));
      }
      setLoaded(true);
    };
    void load();
    return () => {
      controller.abort();
      for (const timer of Object.values(timersRef.current)) clearTimeout(timer);
      timersRef.current = {};
    };
    // Mount-only: t is stable enough for a one-shot load error string.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const commit = useCallback(
    async (id: string, patch: UsageDisplayPreference) => {
      setSavingId(id);
      try {
        const next = await saveUsageDisplayPatch(id, patch, prefs);
        setPrefs(next);
        setError(null);
      } catch {
        // Controlled inputs render from prefs/drafts, so reverting the draft
        // restores the pre-change display; prefs were never touched.
        setError(t("usageDisplay.saveError"));
        if (typeof patch.label === "string") {
          setDrafts((current) => ({ ...current, [id]: prefs[id]?.label ?? "" }));
        }
      } finally {
        setSavingId((current) => (current === id ? null : current));
      }
    },
    [prefs, t],
  );

  const handleLabelChange = useCallback(
    (id: string, text: string) => {
      setDrafts((current) => ({ ...current, [id]: text }));
      clearTimeout(timersRef.current[id]);
      timersRef.current[id] = setTimeout(() => void commit(id, { label: text }), LABEL_DEBOUNCE_MS);
    },
    [commit],
  );

  const handleLabelCommit = useCallback(
    (id: string, text: string) => {
      clearTimeout(timersRef.current[id]);
      delete timersRef.current[id];
      if (text !== (prefs[id]?.label ?? "")) void commit(id, { label: text });
    },
    [commit, prefs],
  );

  const rows = buildUsageDisplayRows(entries, prefs);

  return (
    <section data-testid="usage-display-settings" style={{ borderTop: "1px solid var(--border)", paddingTop: 14 }}>
      <h3 style={{ margin: "0 0 3px", fontSize: 13, color: "var(--text)", fontWeight: 600 }}>
        {t("usageDisplay.heading")}
      </h3>
      <p style={{ margin: "0 0 10px", color: "var(--text-dim)", fontSize: 11, lineHeight: 1.4 }}>
        {t("usageDisplay.hint")}
      </p>
      {loaded ? (
        <UsageDisplayRows
          rows={rows}
          drafts={drafts}
          savingId={savingId}
          onToggle={(id, show) => void commit(id, { show })}
          onLabelChange={handleLabelChange}
          onLabelCommit={handleLabelCommit}
        />
      ) : (
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("i18n.loading")}</div>
      )}
      {error && (
        <div role="alert" style={{ marginTop: 8, fontSize: 12, color: "var(--danger, #f87171)" }}>
          {error}
        </div>
      )}
    </section>
  );
}
