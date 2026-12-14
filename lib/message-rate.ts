// Per-message token rate for COMPLETED assistant messages, derived only
// from the timing/usage stamps the SDK already writes on journal records:
// `usage.output` (total output tokens incl. thinking, per the SDK Usage
// type) divided by generation time. Generation time is `duration - ttft`
// when both exist and the span exceeds 500ms (a shorter span is noise and
// would inflate the rate); otherwise it falls back to `duration`, which
// includes time-to-first-token. When output tokens or any usable duration
// are absent the result is null — the caller shows nothing rather than a
// fabricated rate.

export interface MessageRateSource {
  usage?: { output?: unknown } | null;
  duration?: unknown;
  ttft?: unknown;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * True generation rate in tokens/second for one completed assistant
 * message, or null when the journal record lacks usable usage/duration.
 * `duration`/`ttft` are milliseconds (floats on real records).
 */
export function computeMessageRate(message: MessageRateSource | null | undefined): number | null {
  if (!message) return null;
  const output = finitePositive(message.usage?.output);
  if (output === undefined) return null;
  const duration = finitePositive(message.duration);
  if (duration === undefined) return null;
  const ttft = typeof message.ttft === "number" && Number.isFinite(message.ttft) && message.ttft >= 0
    ? message.ttft
    : undefined;
  const generationMs = ttft !== undefined && duration - ttft > 500 ? duration - ttft : duration;
  if (generationMs <= 0) return null;
  return output / (generationMs / 1000);
}
