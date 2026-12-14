"use client";

import { useEffect, useState } from "react";
import { apiPath } from "@/lib/api-path";
import type { SessionLatencyResponse } from "@/lib/session-latency";

/**
 * Journal-derived turn latency for the current session (issue #186).
 *
 * Session-scoped when a persisted session id exists; a brand-new chat falls
 * back to its cwd's project scope. `refreshKey` (the rendered message count
 * in ChatWindow) refetches after each landed message so the strip summary
 * tracks the journal without a poll timer. Failures and unknown sessions
 * (transient ids with no journal yet) simply hide the summary.
 */
export function useSessionLatency(
  sessionId: string | null | undefined,
  cwd: string | null | undefined,
  refreshKey?: number,
): SessionLatencyResponse | null {
  const [latency, setLatency] = useState<SessionLatencyResponse | null>(null);

  useEffect(() => {
    if (!sessionId && !cwd) return;
    let cancelled = false;
    const query = sessionId
      ? `/api/session-latency?sessionId=${encodeURIComponent(sessionId)}`
      : `/api/session-latency?cwd=${encodeURIComponent(cwd ?? "")}`;
    fetch(apiPath(query))
      .then((res) => (res.ok ? res.json() : null))
      .then((data: SessionLatencyResponse | null) => {
        if (!cancelled) setLatency(data);
      })
      .catch(() => {
        if (!cancelled) setLatency(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, cwd, refreshKey]);

  return latency;
}
