/** LiteLLM-admin metered usage reader (issue #192). */
import type { LocalUsageModelRow, LocalUsageSummary, LocalUsageWindow } from "./local-usage";

const DAY_MS = 86_400_000;

function dateAt(now: number, offsetDays = 0): string {
  return new Date(now + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseRows(value: unknown): Array<{ model: string; requests: number; totalTokens: number }> | null {
  if (!Array.isArray(value)) return null;
  const rows: Array<{ model: string; requests: number; totalTokens: number }> = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.model !== "string") return null;
    const requests = numberValue(row.sum_api_requests);
    const totalTokens = numberValue(row.sum_total_tokens);
    if (requests === null || totalTokens === null) return null;
    rows.push({ model: row.model, requests, totalTokens });
  }
  return rows;
}

function totals(rows: Array<{ requests: number; totalTokens: number }>): LocalUsageWindow {
  return {
    requests: rows.reduce((sum, row) => sum + row.requests, 0),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
  };
}

/** Read LiteLLM's own metering; any upstream/schema failure returns null. */
export async function readLitellmModelUsage(opts: {
  baseUrl: string;
  adminKey?: string;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<LocalUsageSummary | null> {
  if (!opts.adminKey) return null;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now();
  const today = dateAt(now);
  const start = dateAt(now, -6);
  const url = (from: string) => {
    // Admin routes live at the proxy root, not under the OpenAI-compatible /v1 prefix.
    const base = opts.baseUrl.replace(/\/$/, "").replace(/\/v1$/, "");
    return `${base}/global/activity/model?start_date=${encodeURIComponent(from)}&end_date=${encodeURIComponent(today)}`;
  };
  try {
    const responses = await Promise.all([
      fetchImpl(url(today), { headers: { Authorization: `Bearer ${opts.adminKey}` } }),
      fetchImpl(url(start), { headers: { Authorization: `Bearer ${opts.adminKey}` } }),
    ]);
    if (responses.some((response) => !response.ok)) return null;
    const parsed = await Promise.all(responses.map((response) => response.json()));
    const todayRows = parseRows(parsed[0]);
    const totalRows = parseRows(parsed[1]);
    if (!todayRows || !totalRows) return null;
    const total = totals(totalRows);
    if (total.requests <= 0) return null;
    const todayWindow = totals(todayRows);
    const models: LocalUsageModelRow[] = totalRows
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
      .slice(0, 5)
      .map((row) => ({
        provider: "litellm",
        model: row.model,
        requests: row.requests,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: row.totalTokens,
        lastAt: now,
      }));
    return { window: "7d", today: todayWindow, total, models, lastAt: now, sampledAt: now, source: "litellm" };
  } catch {
    return null;
  }
}
