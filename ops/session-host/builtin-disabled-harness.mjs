// #209 child harness for builtin-disabled.test.mjs. Runs under an isolated
// HOME (runHarness) so the SDK never sees the real ~/.omp/agent. Builds the
// same session three ways — without the built-in, with the disabled built-in,
// and restricted — drives one stubbed turn through each and writes what the
// session exposed and emitted.
import assert from "node:assert/strict";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { SessionManager, Settings, createAgentSession } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { assertIsolatedAgentDir } from "../../lib/live-verification/harness-support.mjs";
import { createSmartTodo } from "../../plugins/smart-todo/src/index.ts";
import { resolveBuiltinExtensionOptions } from "./builtin-extensions.ts";
import { withExtensionTools } from "./web-compat.ts";

const agentDir = getAgentDir();
assertIsolatedAgentDir(agentDir);
const cwd = process.cwd();
const SMART = /smart[-_ ]?todo/i;

async function observe(label, options) {
  const errors = [], sends = [], events = [], providerCalls = [];
  const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
  const { session } = await createAgentSession({
    cwd, agentDir, settings, sessionManager: SessionManager.inMemory(cwd),
    enableMCP: false, enableLsp: false, ...options,
  });
  await initializeExtensions(session, {
    mode: "rpc", trackExtensionSend: (send) => sends.push(send),
    reportRuntimeError: (error) => errors.push(error), reportSendError: (_, error) => errors.push(String(error)),
  });
  session.subscribe((event) => events.push(event));
  const before = { active: session.getActiveToolNames(), enabled: session.getEnabledToolNames() };

  session.modelRegistry.registerProvider("offline209", {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-only-key",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
  await session.setModelTemporary(session.modelRegistry.find("offline209", "fixture"));
  session.agent.streamFn = (model, context) => {
    providerCalls.push({
      tools: (context.tools ?? []).map((tool) => tool.name),
      smartText: SMART.test(JSON.stringify([context.systemPrompt, context.messages])),
    });
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant", content: [{ type: "text", text: "Noted." }], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 8, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop", timestamp: Date.now(),
    };
    queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
    return stream;
  };
  await session.prompt("Say hello.");
  await session.waitForIdle();
  await Promise.all(sends);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(errors, [], `${label}: extension errors`);

  // review#5: the browser's tool picker re-applies a preset mid-session
  // (web-compat `set_tools`), exactly as the host does at creation.
  await session.setActiveToolsByName(withExtensionTools(session, before.active));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const activeAfterPreset = session.getActiveToolNames();

  const result = {
    activeAfterPreset,
    activeBefore: before.active,
    enabledBefore: before.enabled,
    activeAfter: session.getActiveToolNames(),
    allTools: session.getAllToolNames(),
    mounted: session.getMountedToolCommandNames(),
    hasCommand: session.extensionRunner?.getCommand("smart-todo") !== undefined,
    eventTypes: events.map((event) => event.type),
    smartEvents: events.filter((event) => SMART.test(JSON.stringify(event))).map((event) => event.type),
    entries: session.sessionManager.getBranch().map((entry) => (entry.customType ? `${entry.type}:${entry.customType}` : entry.type)),
    smartEntries: session.sessionManager.getEntries().filter((entry) => SMART.test(JSON.stringify(entry))).map((entry) => entry.customType ?? entry.type),
    extensionSends: sends.length,
    providerCalls,
  };
  await session.dispose();
  return result;
}

const builtin = (restricted) => resolveBuiltinExtensionOptions({
  restricted,
  factories: [createSmartTodo({ builtin: true })],
  discoveredExtensionPaths: [],
});

// review#5, the other half: once Smart TODO is switched on for the session, a
// preset change keeps its tool; switched off again, a preset change does not
// bring it back.
async function switched() {
  const errors = [];
  const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
  const { session } = await createAgentSession({
    cwd, agentDir, settings, sessionManager: SessionManager.inMemory(cwd), enableMCP: false, enableLsp: false, ...builtin(false),
  });
  await initializeExtensions(session, {
    mode: "rpc", trackExtensionSend: () => {},
    reportRuntimeError: (error) => errors.push(error), reportSendError: (_, error) => errors.push(String(error)),
  });
  const preset = session.getActiveToolNames();
  const runner = session.extensionRunner;
  const command = runner.getCommand("smart-todo");
  await command.handler("on", runner.createContext());
  const on = session.getActiveToolNames().includes("smart_todo");
  await session.setActiveToolsByName(withExtensionTools(session, preset));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const onAfterPreset = session.getActiveToolNames().includes("smart_todo");
  await command.handler("off", runner.createContext());
  const off = session.getActiveToolNames().includes("smart_todo");
  await session.setActiveToolsByName(withExtensionTools(session, preset));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const offAfterPreset = session.getActiveToolNames().includes("smart_todo");
  await session.dispose();
  assert.deepEqual(errors, [], "switched: extension errors");
  return { presetHasTool: preset.includes("smart_todo"), on, onAfterPreset, off, offAfterPreset };
}

const baseline = await observe("baseline", {});
const withBuiltin = await observe("builtin", builtin(false));
const restrictedOptions = builtin(true);
const restricted = await observe("restricted", { toolNames: [], restrictToolNames: true, ...restrictedOptions });

await Bun.write(process.argv[2], JSON.stringify({
  baseline, withBuiltin, restricted, switched: await switched(),
  builtinOptionKeys: Object.keys(builtin(false)),
  restrictedOptionKeys: Object.keys(restrictedOptions),
}));
