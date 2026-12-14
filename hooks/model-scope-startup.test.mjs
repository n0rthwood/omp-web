import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");

test("new-session startup sends only explicit browser overrides", () => {
  const ensureSource = source.slice(
    source.indexOf("const ensureNewSession"),
    source.indexOf("const loadSlashCommands"),
  );

  assert.match(ensureSource, /const selectedModel = newSessionModelOverrideRef\.current;/);
  assert.doesNotMatch(ensureSource, /newSessionModel \?\? newSessionDefaultModel/);
  assert.match(ensureSource, /const selectedThinkingLevel = thinkingLevelOverrideRef\.current;/);
  assert.doesNotMatch(ensureSource, /thinkingLevel !== "auto"/);
});

test("new-session startup adopts server state only while explicit overrides are unchanged", () => {
  const ensureSource = source.slice(
    source.indexOf("const ensureNewSession"),
    source.indexOf("const loadSlashCommands"),
  );

  assert.match(
    ensureSource,
    /result\.model && newSessionModelOverrideRef\.current === selectedModel/,
  );
  assert.match(ensureSource, /setPendingModel\(result\.model\)/);
  assert.match(ensureSource, /setNewSessionDefaultModel\(result\.model\)/);
  assert.match(
    ensureSource,
    /thinkingLevelOverrideRef\.current === selectedThinkingLevel/,
  );
  assert.match(ensureSource, /setThinkingLevel\(result\.thinkingLevel\)/);
});

test("model-list refresh never seeds thinking; the conversation snapshot owns it (#186)", () => {
  const loadModelsSource = source.slice(
    source.indexOf("const loadModels = useCallback"),
    source.indexOf("const handleBuiltinSlashCommand"),
  );

  assert.match(loadModelsSource, /if \(isNew && !sessionIdRef\.current\)/);
  assert.doesNotMatch(loadModelsSource, /setThinkingLevel\(/);
});

test("new-chat snapshot seeding defers to explicit overrides and live picks", () => {
  const start = source.indexOf("/api/conversation-config?cwd=");
  const snapshotSource = source.slice(
    start,
    source.indexOf("onSystemPromptChange?.(systemPrompt)", start),
  );

  assert.match(snapshotSource, /planModeStartupInfo\(snap\.effective\.planDefaultOnStartup, snap\.effective\.planEnabled\)/);
  assert.match(snapshotSource, /thinkingLevelOverrideRef\.current === null/);
  assert.match(snapshotSource, /toolPresetTouchedRef\.current/);
  assert.match(snapshotSource, /setPlanMode\(\(prev\) => prev \?\? startsInPlan\)/);
});

test("journal metadata installs the off thinking level instead of skipping it (#186)", () => {
  assert.match(source, /if \(d\.context\.thinkingLevel\) \{\s*setThinkingLevel\(d\.context\.thinkingLevel as ThinkingLevelOption\);/);
  assert.doesNotMatch(source, /thinkingLevel !== "off"/);
});
