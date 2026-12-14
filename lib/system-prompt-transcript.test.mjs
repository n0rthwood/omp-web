import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  SYSTEM_PROMPT_MESSAGE_TYPE,
  SYSTEM_PROMPT_ENTRY_ID,
  buildSystemPromptMessage,
  parseSystemPromptDetails,
  systemPromptPreviewText,
} = await jiti.import("./system-prompt-transcript.ts");
const { resolveTranscriptSystemPrompt, writePromptBlocksSidecar } = await jiti.import("./prompt-blocks.ts");
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("sidecar present -> synthetic message carries ALL blocks in order", () => {
  const prompt = {
    blocks: ["BASE TEMPLATE\n14KB of base prompt", "append block", "plan block"],
    source: "persisted",
    capturedAt: "2026-12-14T00:00:00.000Z",
  };
  const message = buildSystemPromptMessage(prompt);
  assert.equal(message.role, "custom");
  assert.equal(message.customType, SYSTEM_PROMPT_MESSAGE_TYPE);
  assert.equal(message.display, true);
  assert.deepEqual(parseSystemPromptDetails(message.details), prompt);
  assert.equal(systemPromptPreviewText(prompt), "BASE TEMPLATE");
  assert.equal(SYSTEM_PROMPT_ENTRY_ID, "__omp_system_prompt__");
});

test("sidecar absent (journal fallback) -> hint variant with empty blocks", () => {
  const message = buildSystemPromptMessage({ blocks: [], source: "journal" });
  assert.deepEqual(parseSystemPromptDetails(message.details), { blocks: [], source: "journal" });
  assert.equal(systemPromptPreviewText({ blocks: [], source: "journal" }), "");
});

test("parseSystemPromptDetails rejects malformed details", () => {
  for (const bad of [null, undefined, "x", {}, { blocks: "no" }, { blocks: [1] }]) {
    assert.equal(parseSystemPromptDetails(bad), null);
  }
  assert.deepEqual(parseSystemPromptDetails({ blocks: ["a"], source: "bogus" }), { blocks: ["a"], source: "journal" });
});

test("resolveTranscriptSystemPrompt: live wins, sidecar next, journal last", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-sp-"));
  try {
    const file = join(dir, "session.jsonl");
    // Journal fallback: nothing captured, live fetch fails.
    assert.deepEqual(
      await resolveTranscriptSystemPrompt(file, async () => { throw new Error("host down"); }),
      { blocks: [], source: "journal" },
    );
    // Sidecar capture serves when live is unavailable.
    writePromptBlocksSidecar(file, ["sidecarone", "sidecartwo"], { sdkVersion: "19.4.11", capturedAt: "2026-12-14T01:02:03.000Z" });
    const fromSidecar = await resolveTranscriptSystemPrompt(file, async () => { throw new Error("host down"); });
    assert.equal(fromSidecar.source, "persisted");
    assert.deepEqual(fromSidecar.blocks, ["sidecarone", "sidecartwo"]);
    assert.equal(fromSidecar.capturedAt, "2026-12-14T01:02:03.000Z");
    // Live blocks beat the sidecar.
    const fromLive = await resolveTranscriptSystemPrompt(file, async () => ["liveblock"]);
    assert.equal(fromLive.source, "live");
    assert.deepEqual(fromLive.blocks, ["liveblock"]);
    // Empty live arrays count as absent (forced-empty prompt falls through).
    const emptyLive = await resolveTranscriptSystemPrompt(file, async () => []);
    assert.equal(emptyLive.source, "persisted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
