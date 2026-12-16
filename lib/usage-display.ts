/**
 * Per-provider display preferences for the provider status strip (issue #190).
 *
 * Client-safe by design: types and the pure visibility rules only, no node
 * imports, so the strip component and the settings modal can import this at
 * runtime. The node:fs prefs store (~/.omp/agent/omp-web-usage-display.json,
 * 0600, same pattern as omp-web-machines.json) lives server-only in
 * lib/usage-display-store.ts.
 */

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