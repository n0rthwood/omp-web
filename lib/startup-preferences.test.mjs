import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import "@oh-my-pi/pi-coding-agent/config/all-settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { createJiti } from "jiti";

const { persistExplicitStartupPreferences } = await createJiti(import.meta.url)
  .import("./startup-preferences.ts");

async function withSettings(run) {
  const root = await mkdtemp(join(tmpdir(), "omp-web-startup-preferences-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  await mkdir(cwd);
  await mkdir(agentDir);

  try {
    await run({ settings: await Settings.loadIsolated({ cwd, agentDir, inMemory: true }) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("never rewrites the default model role from a browser pick", async () => {
  await withSettings(async ({ settings }) => {
    const result = await persistExplicitStartupPreferences(
      settings,
      {
        model: { provider: "deepseek", modelId: "deepseek-chat" },
        thinkingLevel: "high",
      },
      {
        model: { provider: "deepseek", modelId: "deepseek-chat" },
        thinkingLevel: "high",
        supportsThinking: true,
      },
    );

    // A browser model pick is per-session: the `default` model role stays
    // untouched, while the thinking level IS persisted.
    assert.equal(result.modelDefaultChanged, false);
    assert.equal(settings.getModelRole("default"), undefined);
    assert.equal(lookup("defaultThinkingLevel").get(settings), "high");
  });
});

test("does not persist a model the session could not honor", async () => {
  await withSettings(async ({ settings }) => {
    const result = await persistExplicitStartupPreferences(
      settings,
      { model: { provider: "deepseek", modelId: "deepseek-chat" } },
      {
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "off",
        supportsThinking: false,
      },
    );

    assert.equal(result.modelDefaultChanged, false);
    assert.equal(settings.getModelRole("default"), undefined);
  });
});

test("persists nothing when the browser made no explicit choice", async () => {
  await withSettings(async ({ settings }) => {
    const result = await persistExplicitStartupPreferences(
      settings,
      {},
      {
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "high",
        supportsThinking: true,
      },
    );

    assert.equal(result.modelDefaultChanged, false);
    assert.equal(settings.getModelRole("default"), undefined);
  });
});
