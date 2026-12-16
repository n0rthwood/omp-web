/**
 * Per-provider display preferences for the provider status strip (issue #190).
 *
 * omp-web-side preference, stored next to the other omp-web state files
 * (~/.omp/agent/omp-web-usage-display.json, 0600, same pattern as
 * omp-web-machines.json). The SDK snapshot stays the full truth; this file
 * only decides what the strip renders and how it is labelled.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProviderStatusEntry } from "./provider-status";

/** One provider's strip-display preference. */
export interface UsageDisplayPreference {
  /**
   * Whether the row appears in the strip. When absent, the default is derived
   * from whether the provider carries quota/usage data
   * (`defaultUsageVisible`).
   */
  show?: boolean;
  /**
   * Custom label text. An empty string renders no label (icon/dot only);
   * absent falls back to the provider's display name.
   */
  label?: string;
}

export type UsageDisplayPrefs = Record<string, UsageDisplayPreference>;

/** Prefs file path; overridable so tests never touch the real store. */
export function usageDisplayFilePath(): string {
  return (
    process.env.OMP_WEB_USAGE_DISPLAY_FILE ??
    join(process.env.HOME ?? "", ".omp/agent/omp-web-usage-display.json")
  );
}

/** Read the prefs file leniently: missing/corrupt file = no preferences. */
export function readUsageDisplayPrefs(): UsageDisplayPrefs {
  try {
    const raw: unknown = JSON.parse(readFileSync(usageDisplayFilePath(), "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const prefs: UsageDisplayPrefs = {};
    for (const [id, value] of Object.entries(raw)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const pref = value as Partial<UsageDisplayPreference>;
      prefs[id] = {
        ...(typeof pref.show === "boolean" ? { show: pref.show } : {}),
        ...(typeof pref.label === "string" ? { label: pref.label } : {}),
      };
    }
    return prefs;
  } catch {
    return {};
  }
}

/** Atomically write the prefs file at 0600. */
export function writeUsageDisplayPrefs(prefs: UsageDisplayPrefs): void {
  const path = usageDisplayFilePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(prefs, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/**
 * Merge a patch into the stored preferences. A `null` entry deletes that
 * provider's preferences; fields are validated (only boolean `show`, string
 * `label`), junk is ignored. Returns the new full prefs.
 */
export function mergeUsageDisplayPrefs(
  patch: Record<string, UsageDisplayPreference | null>,
): UsageDisplayPrefs {
  const next = readUsageDisplayPrefs();
  for (const [id, value] of Object.entries(patch)) {
    if (!id) continue;
    if (value === null) {
      delete next[id];
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const pref: UsageDisplayPreference = { ...next[id] };
    if (typeof value.show === "boolean") pref.show = value.show;
    if (typeof value.label === "string") pref.label = value.label;
    next[id] = pref;
  }
  writeUsageDisplayPrefs(next);
  return next;
}

/**
 * Whether the row is worth showing: it carries a real quota number or
 * measured local usage. A presence-only row (credential dot, no probe
 * answer) or a window without used/limit (e.g. litellm's `Key budget` with
 * a null limit) is not data.
 */
export function hasQuotaData(entry: ProviderStatusEntry): boolean {
  for (const window of entry.windows) {
    if (window.usedPercent !== undefined) return true;
    if (window.used !== undefined && window.limit !== undefined) return true;
  }
  return (entry.usage?.total.totalTokens ?? 0) > 0;
}

/** Default visibility when the owner expressed no preference. */
export function defaultUsageVisible(entry: ProviderStatusEntry): boolean {
  return hasQuotaData(entry);
}

/** Effective visibility: explicit preference wins, else the default. */
export function usageVisible(entry: ProviderStatusEntry, prefs: UsageDisplayPrefs): boolean {
  const pref = prefs[entry.id];
  return pref?.show ?? defaultUsageVisible(entry);
}