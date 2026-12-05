"use client";
import { useEffect, useRef, useState } from "react";

/**
 * #170: start time of the current model wait. A wait keeps its start while it
 * continues (useAgentSession re-sets `{ kind: "waiting_model" }` as a fresh
 * object from several event handlers) and a new wait after leaving starts over.
 */
export function nextWaitStart(previousStart: number | null, waiting: boolean, now: number): number | null {
  if (!waiting) return null;
  return previousStart ?? now;
}

/** Elapsed seconds with one decimal, e.g. 12.3. */
export function formatWaitSeconds(elapsedMs: number): string {
  return (Math.floor(elapsedMs / 100) / 10).toFixed(1);
}

const TICK_MS = 100;

/**
 * Milliseconds spent in the current model wait, or null when not waiting.
 * Keyed on the `waiting` boolean, not the phase object, so repeated
 * waiting_model sets do not restart the clock. The interval only runs while
 * waiting. Client-only: a page reload mid-wait restarts from 0.
 */
export function useWaitElapsed(waiting: boolean): number | null {
  const startRef = useRef<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  useEffect(() => {
    const start = nextWaitStart(startRef.current, waiting, performance.now());
    startRef.current = start;
    if (start === null) {
      setElapsedMs(null);
      return;
    }
    setElapsedMs(performance.now() - start);
    const id = window.setInterval(() => setElapsedMs(performance.now() - start), TICK_MS);
    return () => window.clearInterval(id);
  }, [waiting]);

  return waiting ? (elapsedMs ?? 0) : null;
}
