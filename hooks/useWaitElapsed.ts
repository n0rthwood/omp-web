"use client";
import { useEffect, useRef, useState } from "react";

/**
 * #170: start time of the current model wait (client fallback). A wait keeps
 * its start while it continues (useAgentSession re-sets
 * `{ kind: "waiting_model" }` as a fresh object from several event handlers)
 * and a new wait after leaving starts over.
 */
export function nextWaitStart(previousStart: number | null, waiting: boolean, now: number): number | null {
  if (!waiting) return null;
  return previousStart ?? now;
}

/** Elapsed seconds with one decimal, e.g. 12.3. */
export function formatWaitSeconds(elapsedMs: number): string {
  return (Math.floor(elapsedMs / 100) / 10).toFixed(1);
}

/**
 * #186 feature B: elapsed wait from a SERVER-stamped segment start (Unix ms).
 * Every tab computes `Date.now() - waitStartedAt`, so a reload or a new tab
 * mid-wait shows the same elapsed instead of restarting from zero. A future
 * stamp (clock skew) clamps to zero.
 */
export function elapsedSinceWaitStart(waitStartedAt: number, nowMs: number): number {
  return Math.max(0, nowMs - waitStartedAt);
}

const TICK_MS = 100;

/**
 * Milliseconds spent in the current model wait, or null when not waiting.
 *
 * With a server `waitStartedAt` the clock is purely derived from it (a new
 * segment's stamp resets the display; repeated phase sets with the same
 * stamp do not). Without one — the optimistic window between send and host
 * admission, or an older host — it falls back to a local monotonic start
 * (#170 behavior). The interval only runs while waiting.
 */
export function useWaitElapsed(waiting: boolean, waitStartedAt?: number | null): number | null {
  const startRef = useRef<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const serverStart = waiting && typeof waitStartedAt === "number" ? waitStartedAt : null;

  useEffect(() => {
    if (serverStart !== null) {
      startRef.current = null;
      setElapsedMs(elapsedSinceWaitStart(serverStart, Date.now()));
      const id = window.setInterval(() => setElapsedMs(elapsedSinceWaitStart(serverStart, Date.now())), TICK_MS);
      return () => window.clearInterval(id);
    }
    const start = nextWaitStart(startRef.current, waiting, performance.now());
    startRef.current = start;
    if (start === null) {
      setElapsedMs(null);
      return;
    }
    setElapsedMs(performance.now() - start);
    const id = window.setInterval(() => setElapsedMs(performance.now() - start), TICK_MS);
    return () => window.clearInterval(id);
  }, [waiting, serverStart]);

  return waiting ? (elapsedMs ?? 0) : null;
}
