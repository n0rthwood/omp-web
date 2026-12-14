// Journal-derived turn latency statistics (issue #186).
//
// The durable journal already stamps every assistant message with the timing
// the SDK measured for that model call: `duration` (ms, performance-clock),
// `ttft` (ms to first token), `timestamp` (wall-clock start) and, on newer
// records, `completedAt` (wall-clock finish) — plus `provider`, `model`,
// `stopReason`, the provider-internal `providerRetries[]`, and an optional
// `retryRecovery` marker on a failed attempt that an auto-retry superseded.
// This module derives per-turn latency from those existing fields only: it
// never writes the journal, never touches stats.db (which is stale for
// journal-only sessions), and needs no SDK patch.
//
// A "turn" here is one assistant model call (one `message.role ===
// "assistant"` record on the active branch). Tool-loop iterations are
// separate turns, exactly as the SDK stamps them. Older records may lack
// `duration`/`ttft`; duration then falls back to wall-clock spans present in
// the journal (completedAt − message timestamp, else the gap from the
// previous entry) and is labelled `derived`, while TTFT has no wall-clock
// source and stays missing (`null`) rather than being fabricated.

/** Minimal journal-entry shape the derivation reads. Bodies are never kept. */
export interface LatencySourceMessage {
  role?: unknown;
  provider?: unknown;
  model?: unknown;
  stopReason?: unknown;
  /** Assistant wall-clock start (epoch ms) when the record carries it. */
  timestamp?: unknown;
  duration?: unknown;
  ttft?: unknown;
  completedAt?: unknown;
  providerRetries?: unknown;
  retryRecovery?: unknown;
}

export interface LatencySourceEntry {
  id?: unknown;
  type?: unknown;
  /** Journal entry timestamp (ISO string on disk). */
  timestamp?: unknown;
  message?: LatencySourceMessage;
  /** model_change entries: selector string, or provider + modelId parts. */
  model?: unknown;
  provider?: unknown;
  modelId?: unknown;
}

export type DurationSource = "reported" | "derived" | "missing";

export interface TurnLatency {
  /** Journal entry id of the assistant message. */
  entryId: string | null;
  /** 0-based position among this session's assistant turns, oldest first. */
  index: number;
  startedAtMs: number | null;
  completedAtMs: number | null;
  /** ISO completion time, or null when the journal carries none. */
  completedAt: string | null;
  durationMs: number | null;
  ttftMs: number | null;
  durationSource: DurationSource;
  provider: string | null;
  model: string | null;
  stopReason: string | null;
  /**
   * Retries attached to this turn: provider-internal retries recorded on the
   * message itself, plus 1 when this (failed) attempt was superseded by an
   * auto-retry (`retryRecovery`), so a recovered failure counts once here
   * and its successful replacement keeps its own (usually zero) count.
   */
  retries: number;
  providerRetries: number;
  retryRecovery: boolean;
  aborted: boolean;
}

export interface LatencySummary {
  turnCount: number;
  /** Turns with a known duration / TTFT (averages and maxima use only these). */
  durationCount: number;
  ttftCount: number;
  durationSumMs: number;
  ttftSumMs: number;
  avgDurationMs: number | null;
  maxDurationMs: number | null;
  avgTtftMs: number | null;
  maxTtftMs: number | null;
  totalRetries: number;
  providerRetryCount: number;
  retryRecoveryCount: number;
  abortedCount: number;
  errorCount: number;
  missingDurationCount: number;
  missingTtftCount: number;
}

export interface ModelLatencySummary extends LatencySummary {
  provider: string | null;
  model: string | null;
  /** `provider/model` (either side may be "unknown"). */
  key: string;
}

/** One session's slice of a latency response (project/global scopes). */
export interface SessionLatencySlice {
  sessionId: string;
  cwd: string;
  projectRoot: string | null;
  summary: LatencySummary;
  byModel: ModelLatencySummary[];
}

/** GET /api/session-latency payload. */
export interface SessionLatencyResponse {
  scope: "session" | "project" | "global";
  sessionId: string | null;
  cwd: string | null;
  projectRoot: string | null;
  /** Combined summary over every session in scope. */
  summary: LatencySummary;
  /** Combined per-model summary over every session in scope. */
  byModel: ModelLatencySummary[];
  /** Per-turn detail; only present for the single-session scope. */
  turns: TurnLatency[] | null;
  /** Per-session slices; only the target session for the session scope. */
  sessions: SessionLatencySlice[];
  generatedAt: number;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** `provider/model` aggregation key; unknown sides stay explicit. */
export function latencyModelKey(provider: string | null, model: string | null): string {
  return `${provider ?? "unknown"}/${model ?? "unknown"}`;
}

/** Split a `provider/model` selector at the FIRST slash (models contain slashes). */
export function parseModelSelector(selector: string): { provider: string; model: string } | undefined {
  const slash = selector.indexOf("/");
  if (slash <= 0 || slash === selector.length - 1) return undefined;
  return { provider: selector.slice(0, slash), model: selector.slice(slash + 1) };
}

function modelChangeSelector(entry: LatencySourceEntry): { provider: string; model: string } | undefined {
  const model = nonEmptyString(entry.model);
  if (model) return parseModelSelector(model);
  const provider = nonEmptyString(entry.provider);
  const modelId = nonEmptyString(entry.modelId);
  return provider && modelId ? { provider, model: modelId } : undefined;
}

/**
 * Derive one TurnLatency per assistant message, in journal (branch-path)
 * order. `previousEntryMs` is the preceding entry's journal timestamp —
 * only used as the last-resort wall-clock start for a derived duration.
 */
export function deriveTurnLatencies(entries: readonly LatencySourceEntry[]): TurnLatency[] {
  const turns: TurnLatency[] = [];
  let previousEntryMs: number | null = null;
  let activeModel: { provider: string; model: string } | undefined;

  for (const entry of entries) {
    const entryMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    const entryTimeMs = Number.isFinite(entryMs) ? entryMs : null;

    if (entry.type === "model_change") {
      const selector = modelChangeSelector(entry);
      if (selector) activeModel = selector;
    }

    const message = entry.message;
    if (entry.type === "message" && message && message.role === "assistant") {
      const reportedDuration = finiteNonNegative(message.duration);
      const reportedTtft = finiteNonNegative(message.ttft);
      const messageStartedAtMs = finiteNumber(message.timestamp) ?? null;
      const completedAtMs = finiteNumber(message.completedAt) ?? entryTimeMs;

      let durationMs: number | null = null;
      let durationSource: DurationSource = "missing";
      let startedAtMs: number | null = messageStartedAtMs;
      if (reportedDuration !== undefined) {
        durationMs = Math.round(reportedDuration);
        durationSource = "reported";
        if (startedAtMs === null && completedAtMs !== null) {
          startedAtMs = completedAtMs - durationMs;
        }
      } else if (
        completedAtMs !== null
        && messageStartedAtMs !== null
        && completedAtMs >= messageStartedAtMs
      ) {
        durationMs = Math.round(completedAtMs - messageStartedAtMs);
        durationSource = "derived";
      } else if (
        completedAtMs !== null
        && previousEntryMs !== null
        && completedAtMs > previousEntryMs
      ) {
        durationMs = Math.round(completedAtMs - previousEntryMs);
        durationSource = "derived";
        startedAtMs = previousEntryMs;
      }
      if (startedAtMs === null && completedAtMs !== null && durationMs !== null) {
        startedAtMs = completedAtMs - durationMs;
      }

      // The message's own provider/model always win (a mid-session model
      // change attributes each turn to the model that actually ran it); the
      // tracked model_change selector only fills records that lack them.
      const provider = nonEmptyString(message.provider) ?? activeModel?.provider ?? null;
      const model = nonEmptyString(message.model) ?? activeModel?.model ?? null;
      const stopReason = nonEmptyString(message.stopReason) ?? null;

      const providerRetries = Array.isArray(message.providerRetries) ? message.providerRetries.length : 0;
      const retryRecovery = message.retryRecovery !== undefined && message.retryRecovery !== null;

      turns.push({
        entryId: nonEmptyString(entry.id) ?? null,
        index: turns.length,
        startedAtMs,
        completedAtMs,
        completedAt: completedAtMs !== null ? new Date(completedAtMs).toISOString() : null,
        durationMs,
        ttftMs: reportedTtft !== undefined ? Math.round(reportedTtft) : null,
        durationSource,
        provider,
        model,
        stopReason,
        retries: providerRetries + (retryRecovery ? 1 : 0),
        providerRetries,
        retryRecovery,
        aborted: stopReason === "aborted",
      });
    }

    if (entryTimeMs !== null) previousEntryMs = entryTimeMs;
  }
  return turns;
}

type SummaryAccumulator = LatencySummary;

function emptySummary(): SummaryAccumulator {
  return {
    turnCount: 0,
    durationCount: 0,
    ttftCount: 0,
    durationSumMs: 0,
    ttftSumMs: 0,
    avgDurationMs: null,
    maxDurationMs: null,
    avgTtftMs: null,
    maxTtftMs: null,
    totalRetries: 0,
    providerRetryCount: 0,
    retryRecoveryCount: 0,
    abortedCount: 0,
    errorCount: 0,
    missingDurationCount: 0,
    missingTtftCount: 0,
  };
}

function addTurn(acc: SummaryAccumulator, turn: TurnLatency): void {
  acc.turnCount += 1;
  if (turn.durationMs !== null) {
    acc.durationCount += 1;
    acc.durationSumMs += turn.durationMs;
    acc.maxDurationMs = acc.maxDurationMs === null ? turn.durationMs : Math.max(acc.maxDurationMs, turn.durationMs);
  } else {
    acc.missingDurationCount += 1;
  }
  if (turn.ttftMs !== null) {
    acc.ttftCount += 1;
    acc.ttftSumMs += turn.ttftMs;
    acc.maxTtftMs = acc.maxTtftMs === null ? turn.ttftMs : Math.max(acc.maxTtftMs, turn.ttftMs);
  } else {
    acc.missingTtftCount += 1;
  }
  acc.totalRetries += turn.retries;
  acc.providerRetryCount += turn.providerRetries;
  if (turn.retryRecovery) acc.retryRecoveryCount += 1;
  if (turn.aborted) acc.abortedCount += 1;
  if (turn.stopReason === "error") acc.errorCount += 1;
}


function finalize(acc: SummaryAccumulator): LatencySummary {
  acc.avgDurationMs = acc.durationCount > 0 ? Math.round(acc.durationSumMs / acc.durationCount) : null;
  acc.avgTtftMs = acc.ttftCount > 0 ? Math.round(acc.ttftSumMs / acc.ttftCount) : null;
  return acc;
}

/** Session/project/model aggregate over one set of turns (avg/max skip missing). */
export function summarizeTurns(turns: readonly TurnLatency[]): LatencySummary {
  const acc = emptySummary();
  for (const turn of turns) addTurn(acc, turn);
  return finalize(acc);
}

/**
 * Combine already-finalized summaries (e.g. per-session slices into a project
 * total). Averages are recomputed from the summed counts/sums, never by
 * averaging averages.
 */
export function combineLatencySummaries(summaries: readonly LatencySummary[]): LatencySummary {
  const acc = emptySummary();
  for (const summary of summaries) {
    acc.turnCount += summary.turnCount;
    acc.durationCount += summary.durationCount;
    acc.ttftCount += summary.ttftCount;
    acc.durationSumMs += summary.durationSumMs;
    acc.ttftSumMs += summary.ttftSumMs;
    if (summary.maxDurationMs !== null) {
      acc.maxDurationMs = acc.maxDurationMs === null ? summary.maxDurationMs : Math.max(acc.maxDurationMs, summary.maxDurationMs);
    }
    if (summary.maxTtftMs !== null) {
      acc.maxTtftMs = acc.maxTtftMs === null ? summary.maxTtftMs : Math.max(acc.maxTtftMs, summary.maxTtftMs);
    }
    acc.totalRetries += summary.totalRetries;
    acc.providerRetryCount += summary.providerRetryCount;
    acc.retryRecoveryCount += summary.retryRecoveryCount;
    acc.abortedCount += summary.abortedCount;
    acc.errorCount += summary.errorCount;
    acc.missingDurationCount += summary.missingDurationCount;
    acc.missingTtftCount += summary.missingTtftCount;
  }
  return finalize(acc);
}

/** Per-model aggregates, most turns first (ties by key for stable output). */
export function summarizeTurnsByModel(turns: readonly TurnLatency[]): ModelLatencySummary[] {
  const byKey = new Map<string, { provider: string | null; model: string | null; acc: SummaryAccumulator }>();
  for (const turn of turns) {
    const key = latencyModelKey(turn.provider, turn.model);
    let group = byKey.get(key);
    if (!group) {
      group = { provider: turn.provider, model: turn.model, acc: emptySummary() };
      byKey.set(key, group);
    }
    addTurn(group.acc, turn);
  }
  return [...byKey.entries()]
    .map(([key, group]) => ({ ...finalize({ ...group.acc }), provider: group.provider, model: group.model, key }))
    .sort((a, b) => b.turnCount - a.turnCount || a.key.localeCompare(b.key));
}

/** Combine per-model summaries across sessions (same key merges, re-sorted). */
export function combineModelSummaries(groups: Iterable<readonly ModelLatencySummary[]>): ModelLatencySummary[] {
  const byKey = new Map<string, ModelLatencySummary[]>();
  for (const list of groups) {
    for (const entry of list) {
      const existing = byKey.get(entry.key);
      if (existing) existing.push(entry);
      else byKey.set(entry.key, [entry]);
    }
  }
  return [...byKey.entries()]
    .map(([key, entries]) => ({
      ...combineLatencySummaries(entries),
      provider: entries[0].provider,
      model: entries[0].model,
      key,
    }))
    .sort((a, b) => b.turnCount - a.turnCount || a.key.localeCompare(b.key));
}
