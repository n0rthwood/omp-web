/**
 * node:fs prefs store for the provider status strip (issue #190), server-only.
 *
 * Stored next to the other omp-web state files
 * (~/.omp/agent/omp-web-usage-display.json, 0600, same pattern as
 * omp-web-machines.json). The SDK snapshot stays the full truth; this file
 * only decides what the strip renders and how it is labelled. Client-safe
 * types and visibility rules live in lib/usage-display.ts.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UsageDisplayPreference, UsageDisplayPrefs } from "./usage-display";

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