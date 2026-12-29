import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildIsolatedHome, runHarness } from "../../lib/live-verification/harness-support.mjs";

// #209 acceptance: Smart TODO ships as a built-in that is OFF by default. A
// session that carries the disabled built-in must be indistinguishable from
// one without it: same active tools, same tools offered to the provider, same
// event sequence, same journal entries, nothing smart-todo anywhere. Real
// AgentSessions in a child process under a throwaway HOME — the real
// ~/.omp/agent is never read or written.
test("the disabled Smart TODO built-in leaves a fresh session unchanged (review#5: also across a tool-preset change)", { timeout: 60000 }, async () => {
  const home = buildIsolatedHome("builtin209") // label lands in the cwd path, so it must not contain "smart-todo";
  try {
    const { exitCode, stderr, result } = await runHarness(join(import.meta.dir, "builtin-disabled-harness.mjs"), {
      ...home, resultFile: join(home.home, "result.json"), timeoutMs: 50_000,
    });
    assert.equal(exitCode, 0, stderr);
    const { baseline, withBuiltin, restricted } = result;

    // The harness really passed the factory (and nothing else) for an unrestricted session.
    assert.deepEqual(result.builtinOptionKeys, ["extensions"]);
    assert.deepEqual(result.restrictedOptionKeys, []);

    // Sanity: the baseline is a working session, so equality below is not vacuous.
    assert.ok(baseline.activeBefore.length > 0);
    assert.equal(baseline.providerCalls.length, 1);
    assert.ok(baseline.eventTypes.includes("agent_end"));

    // The built-in really loaded: its tool is registered (inactive) and the
    // `/smart-todo` switch exists, while the baseline has neither.
    assert.equal(withBuiltin.allTools.includes("smart_todo"), true);
    assert.equal(withBuiltin.hasCommand, true);
    assert.equal(baseline.allTools.includes("smart_todo"), false);
    assert.equal(baseline.hasCommand, false);

    // Active / enabled tools are unchanged, before and after a turn.
    assert.deepEqual(withBuiltin.activeBefore, baseline.activeBefore);
    assert.deepEqual(withBuiltin.enabledBefore, baseline.enabledBefore);
    assert.deepEqual(withBuiltin.activeAfter, baseline.activeAfter);
    assert.deepEqual(withBuiltin.mounted, baseline.mounted);
    assert.equal(withBuiltin.activeAfter.includes("smart_todo"), false);
    assert.equal(withBuiltin.mounted.includes("smart_todo"), false);

    // review#5: a tool-preset change (the host's `withExtensionTools`) must not
    // activate the default-inactive tool of a disabled built-in …
    assert.deepEqual(withBuiltin.activeAfterPreset, baseline.activeAfterPreset);
    assert.equal(withBuiltin.activeAfterPreset.includes("smart_todo"), false);
    // … keeps it once the owner switched Smart TODO on, and does not bring it
    // back after it was switched off again.
    assert.deepEqual(result.switched, { presetHasTool: false, on: true, onAfterPreset: true, off: false, offAfterPreset: false });

    // The model is offered the same tools and sees no smart-todo text.
    assert.deepEqual(withBuiltin.providerCalls, baseline.providerCalls);
    assert.equal(withBuiltin.providerCalls.some((call) => call.tools.includes("smart_todo") || call.smartText), false);

    // Same frames, same journal; nothing smart-todo emitted or persisted.
    assert.deepEqual(withBuiltin.eventTypes, baseline.eventTypes);
    assert.deepEqual(withBuiltin.entries, baseline.entries);
    assert.deepEqual(withBuiltin.smartEvents, []);
    assert.deepEqual(withBuiltin.smartEntries, []);
    assert.equal(withBuiltin.extensionSends, 0);

    // `none` preset: no tool, no command, no frames.
    assert.equal(restricted.allTools.includes("smart_todo"), false);
    assert.equal(restricted.activeAfter.includes("smart_todo"), false);
    assert.equal(restricted.hasCommand, false);
    assert.deepEqual(restricted.smartEvents, []);
    assert.deepEqual(restricted.smartEntries, []);
  } finally {
    rmSync(home.home, { recursive: true, force: true });
    rmSync(home.cwd, { recursive: true, force: true });
  }
});
