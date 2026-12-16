import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.OMP_WEB_PROVIDER_POLL_DISABLE = "1";
const { collectProviderStatus, litellmBaseUrlsFromModelsConfig } = await import("./provider-status.ts");

const usage = (source) => ({
  window: "7d", today: { requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3 },
  total: { requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3 },
  models: [], lastAt: null, sampledAt: 1, source,
});
const deps = (readLitellmUsage, readLocalUsage = () => usage("local")) => ({
  fetchReports: async () => [],
  listCredentials: () => [],
  configuredProviders: () => ["custom-proxy", "other"],
  hasUsageProvider: () => false,
  displayName: (id) => id,
  litellmBaseUrls: new Set(["https://proxy.test"]),
  getProviderBaseUrl: (id) => id === "custom-proxy" ? "https://proxy.test" : "https://other.test",
  readLitellmUsage,
  readLocalUsage,
});

test("uses LiteLLM metering for matching base URL and local fallback otherwise", async () => {
  const saved = process.env.LITELLM_ADMIN_KEY;
  process.env.LITELLM_ADMIN_KEY = "admin-secret";
  try {
    let calls = 0;
    const entries = await collectProviderStatus(deps(async () => { calls++; return usage("litellm"); }));
    assert.equal(calls, 1);
    assert.equal(entries.find((entry) => entry.id === "custom-proxy")?.usage?.source, "litellm");
    assert.equal(entries.find((entry) => entry.id === "other")?.usage?.source, "local");

    const fallback = await collectProviderStatus(deps(async () => { throw new Error("proxy down"); }));
    assert.equal(fallback.find((entry) => entry.id === "custom-proxy")?.usage?.source, "local");
  } finally {
    if (saved === undefined) delete process.env.LITELLM_ADMIN_KEY;
    else process.env.LITELLM_ADMIN_KEY = saved;
  }
});

test("detection: only the litellm provider block's baseUrl counts (no hardcoded provider ids)", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp192-models-"));
  const saved = process.env.OMP_WEB_MODELS_FILE;
  try {
    const file = join(dir, "models.yml");
    writeFileSync(file, [
      "providers:",
      "  litellm:",
      "    baseUrl: https://proxy.test/v1/",
      "  joyai:",
      "    baseUrl: https://proxy.test/v1",
      "  other:",
      "    baseUrl: https://other.test/v1",
      "",
    ].join("\n"));
    process.env.OMP_WEB_MODELS_FILE = file;
    assert.deepEqual([...litellmBaseUrlsFromModelsConfig()], ["https://proxy.test/v1"]);

    // No litellm block at all -> empty set -> everything falls back to local.
    writeFileSync(file, "providers:\n  joyai:\n    baseUrl: https://proxy.test/v1\n");
    assert.deepEqual([...litellmBaseUrlsFromModelsConfig()], []);
  } finally {
    if (saved === undefined) delete process.env.OMP_WEB_MODELS_FILE;
    else process.env.OMP_WEB_MODELS_FILE = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
