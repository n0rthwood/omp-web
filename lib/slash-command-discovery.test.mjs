import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, Settings, createAgentSession } from "@oh-my-pi/pi-coding-agent";

// Issue #94: slash-command discovery moved with the session into the host
// business layer (ops/session-host/web-compat.ts).
async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("../ops/session-host/web-compat.ts");
  } catch {
    return import("../ops/session-host/web-compat.ts");
  }
}

const { getAvailableSlashCommands } = await loadSubject();

function makeSession(promptTemplates = []) {
  return {
    extensionRunner: undefined,
    customCommands: [],
    mcpPromptCommands: [],
    skills: [],
    skillsSettings: { enableSkillCommands: false },
    setSlashCommands() {},
    sessionManager: { getCwd: () => process.cwd() },
    promptTemplates,
  };
}

test("exposes all omp built-in slash commands, including plan and handoff", async () => {
  const commands = await getAvailableSlashCommands(makeSession());
  const byName = new Map(commands.map((command) => [command.name, command]));

  assert.equal(byName.get("plan")?.source, "builtin");
  assert.equal(byName.get("handoff")?.source, "builtin");
  assert.equal(byName.get("plan")?.description, "Toggle plan mode (agent plans before executing)");
  assert.equal(new Set(byName.keys()).size, commands.length);
});

// #205 Phase 0: the plain-object doubles above cannot catch the real-session
// failure — SDK getters (skills/customCommands/setSlashCommands) read
// private fields, so `Object.create(session)` threw
// "Cannot access invalid private field". This test runs against a real
// AgentSession in a throwaway cwd/agentDir with an in-memory session manager
// and settings; nothing touches production state.
test("get_commands returns extension commands on a real AgentSession", async () => {
  const root = mkdtempSync(join(tmpdir(), "omp205-slash-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  const extensionPath = join(cwd, "hermetic-probe.ts");
  writeFileSync(extensionPath, `
export default function (pi) {
  pi.registerCommand("hermetic-probe-205", {
    description: "Hermetic extension command for #205",
    handler: () => {},
  });
}
`);
  let session;
  try {
    const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
    const created = await createAgentSession({
      cwd,
      agentDir,
      settings,
      sessionManager: SessionManager.inMemory(cwd),
      toolNames: [],
      enableMCP: false,
      enableLsp: false,
      disableExtensionDiscovery: true,
      preloadedExtensionPaths: [extensionPath],
    });
    session = created.session;
    assert.ok(session.extensionRunner, "real session must carry an extension runner");

    const commands = await getAvailableSlashCommands(session);
    const byName = new Map(commands.map((command) => [command.name, command]));
    assert.deepEqual(byName.get("hermetic-probe-205"), {
      name: "hermetic-probe-205",
      description: "Hermetic extension command for #205",
      input: { hint: "arguments" },
      source: "extension",
    });
    assert.equal(byName.get("plan")?.source, "builtin");
    assert.equal(new Set(byName.keys()).size, commands.length);
  } finally {
    if (session) await session.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("retains prompt templates alongside the SDK command registry", async () => {
  const commands = await getAvailableSlashCommands(makeSession([
    { name: "review", description: "Review the current change", source: "/tmp/review.md" },
  ]));

  assert.deepEqual(
    commands.find((command) => command.name === "review"),
    {
      name: "review",
      description: "Review the current change",
      source: "prompt",
      path: "/tmp/review.md",
    },
  );
});