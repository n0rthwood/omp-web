"use client";

import { useEffect, useRef, useState } from "react";
import { apiPath } from "@/lib/api-path";
import type { UsageDisplayPrefs } from "@/lib/usage-display";

/** Window event the settings UI dispatches after a successful prefs PUT (#190). */
export const USAGE_DISPLAY_CHANGED_EVENT = "omp-usage-display-changed";

/**
 * Per-provider strip display preferences (issue #190).
 *
 * Fetched once on mount and re-fetched whenever the settings UI announces a
 * change via the `omp-usage-display-changed` window event. Requests go
 * through apiPath(), so a remote machine view shows that machine's prefs via
 * the gateway proxy. Defaults to `{}` (no preferences) until the first fetch
 * lands or if it never succeeds.
 */
export function useUsageDisplay(): UsageDisplayPrefs {
  const [prefs, setPrefs] = useState<UsageDisplayPrefs>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let controller: AbortController | undefined;

    async function load() {
      controller?.abort();
      controller = new AbortController();
      try {
        const response = await fetch(apiPath("/api/usage-display"), { signal: controller.signal });
        if (response.ok && mountedRef.current) {
          setPrefs((await response.json()) as UsageDisplayPrefs);
        }
      } catch {
        // Transient network failure: keep the last prefs.
      }
    }
    void load();

    const onChanged = () => void load();
    window.addEventListener(USAGE_DISPLAY_CHANGED_EVENT, onChanged);

    return () => {
      mountedRef.current = false;
      window.removeEventListener(USAGE_DISPLAY_CHANGED_EVENT, onChanged);
      controller?.abort();
    };
  }, []);

  return prefs;
}
