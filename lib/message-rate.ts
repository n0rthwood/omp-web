// Per-message token rate for COMPLETED assistant messages, derived only
// from the timing/usage stamps the SDK already writes on journal records:
// `usage.output` (total output tokens incl. thinking, per the SDK Usage
// type) divided by the full `duration`. This is the end-to-end effective
// rate — it includes time-to-first-token, so it matches the speed the
// user actually perceived. Subtracting `ttft` must NOT be done: on
// buffered providers all tokens burst-deliver after a long buffered TTFT,
// and output / (duration - ttft) then reports absurd rates (600+ tok/s).
// A duration of 500ms or less is too short to rate honestly. When output
// tokens or a usable duration are absent the result is null — the caller
// shows nothing rather than a fabricated rate.

export interface MessageRateSource {
  usage?: { output?: unknown } | null;
  duration?: unknown;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * End-to-end effective rate in tokens/second for one completed assistant
 * message (`usage.output / (duration / 1000)`, TTFT included), or null
 * when the journal record lacks usable usage or a duration over 500ms.
 * `duration` is milliseconds (a float on real records).
 */
export function computeMessageRate(message: MessageRateSource | null | undefined): number | null {
  if (!message) return null;
  const output = finitePositive(message.usage?.output);
  if (output === undefined) return null;
  const duration = finitePositive(message.duration);
  if (duration === undefined || 500 >= duration) return null;
  return output / (duration / 1000);
}
