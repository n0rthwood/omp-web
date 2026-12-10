// Guards the configured-provider candidate list (issue #178):
//   T1 a custom `models.yml` provider block (joyai → LiteLLM) that is not a
//      catalog descriptor and has no stored credential row still becomes a
//      strip entry, because the configured model list names it.
// Individually runnable: bun test lib/provider-status-providers.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// Hermetic agent dir BEFORE any SDK import: the poller module pulls in
// lib/omp-runtime → pi-coding-agent, whose stores default to ~/.omp/agent.
const { setAgentDir } = await import("@oh-my-pi/pi-utils/dirs");
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
const base = mkdtempSync(join(tmpdir(), "omp178-provider-candidates-"));
const agentDir = join(base, "agent");
mkdirSync(agentDir, { recursive: true });
setAgentDir(agentDir);
// Never auto-start the process-wide poller from a test import.
const savedDisable = process.env.OMP_WEB_PROVIDER_POLL_DISABLE;
process.env.OMP_WEB_PROVIDER_POLL_DISABLE = "1";
const savedPollMs = process.env.OMP_WEB_PROVIDER_POLL_MS;
delete process.env.OMP_WEB_PROVIDER_POLL_MS;
// A custom block with a literal key needs no env var, so this test does not
// depend on the fleet's .env.
process.env.LITELLM_API_KEY = "test-litellm-key";
writeFileSync(
  join(agentDir, "models.yml"),
  [
    "providers:",
    "  joyai:",
    "    baseUrl: http://127.0.0.1:9/v1",
    "    api: openai-completions",
    "    apiKey: LITELLM_API_KEY",
    "    models:",
    "      - id: deepseek-reasoner",
    "        name: local reasoner",
    "",
  ].join("\n"),
);

const { collectProviderStatus, runtimeDepsForTests } = await import("./provider-status.ts");
const { getOmpRuntime } = await import("./omp-runtime.ts");

after(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedDisable === undefined) delete process.env.OMP_WEB_PROVIDER_POLL_DISABLE;
  else process.env.OMP_WEB_PROVIDER_POLL_DISABLE = savedDisable;
  if (savedPollMs === undefined) delete process.env.OMP_WEB_PROVIDER_POLL_MS;
  else process.env.OMP_WEB_PROVIDER_POLL_MS = savedPollMs;
  delete process.env.LITELLM_API_KEY;
  rmSync(base, { recursive: true, force: true });
});

test("a custom models.yml provider becomes a strip row without a stored credential", async () => {
  const runtime = await getOmpRuntime();
  assert.equal(runtime.modelRegistry.getAvailable().some((model) => model.provider === "joyai"), true,
    "precondition: the custom block is a configured provider");
  const deps = await runtimeDepsForTests();
  assert.ok(deps.configuredProviders().includes("joyai"),
    "the configured model list must contribute providers, not only catalog descriptors");

  const entries = await collectProviderStatus({
    fetchReports: async () => [],
    listCredentials: () => [],
    configuredProviders: () => ["joyai"],
    hasUsageProvider: () => false,
    displayName: (provider) => provider,
    readLocalUsage: () => null,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, "joyai");
  assert.equal(entries[0].kind, "presence");
  assert.deepEqual(entries[0].windows, []);
});