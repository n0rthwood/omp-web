import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebCompat } from "./web-compat.ts";

function makeCompat(t) {
  const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
  const savedNoTitle = process.env.PI_NO_TITLE;
  const runDir = mkdtempSync(join(tmpdir(), "omp-title-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  delete process.env.PI_NO_TITLE;

  const frames = [];
  const forwarded = [];
  const names = [];
  let name;
  let registryReads = 0;
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: (setting) => setting.id === "plan.defaultOnStartup" || setting.id === "plan.enabled" ? false : undefined,
    reloadFromDisk: async () => {},
  };
  const sessionManager = {
    getEntries: () => [],
    getHeader: () => ({ id: "title-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => name,
    getSessionFile: () => "",
    setSessionName: async (title, source) => {
      name = title;
      names.push([title, source]);
      return true;
    },
    buildSessionContext: () => ({ messages: [] }),
  };
  const titlePrompts = [];
  const session = {
    agent: { state: { messages: [] } },
    extensionRunner: { getRegisteredCommands: () => [] },
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    getTodoPhases: () => [],
    getPlanModeState: () => undefined,
    sessionId: "title-session",
    sessionFile: "",
    sessionManager,
    settings,
    modelRegistry: { getAvailable: () => { registryReads++; return []; } },
    setTitleSystemPrompt: (prompt) => { titlePrompts.push(prompt); },
  };
  const compat = createWebCompat({
    session,
    sessionManager,
    settings,
    cwd: runDir,
    transport: {
      emitHostFrame: (frame) => frames.push(frame),
      forwardToSdk: (frame) => forwarded.push(frame),
      hasOpenPrompt: () => false,
      releasePrompt: () => {},
      socketPath: join(runDir, "title.sock"),
      socketKey: "title",
    },
    eventBus: { on: () => () => {} },
    getDecoration: () => undefined,
    onShutdown: () => {},
  });
  t.after(() => {
    compat.dispose();
    if (savedRunDir === undefined) delete process.env.OMP_WEB_HOST_RUN_DIR;
    else process.env.OMP_WEB_HOST_RUN_DIR = savedRunDir;
    if (savedNoTitle === undefined) delete process.env.PI_NO_TITLE;
    else process.env.PI_NO_TITLE = savedNoTitle;
    rmSync(runDir, { recursive: true, force: true });
  });
  compat.handleOutboundFrame({ type: "available_commands_update", commands: [] });
  return { compat, session, frames, forwarded, names, registryReads: () => registryReads, titlePrompts };
}

async function until(predicate, what) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test("prompt admission titles immediately via SDK decline fallback, never again at completion", async (t) => {
  const { compat, frames, forwarded, names, registryReads } = makeCompat(t);
  compat.handleInboundFrame({ type: "prompt", id: "p1", message: "修复登录跳转问题", promptId: "d1" });
  await until(() => forwarded.length === 1, "prompt forwarding");
  assert.equal(names.length, 0, "unadmitted prompts stay unnamed");
  compat.handleOutboundFrame({ type: "response", id: "p1", command: "prompt", success: true, data: null });
  await until(() => frames.some((frame) => frame.type === "session_renamed"), "admission title");
  assert.deepEqual(names, [["修复登录跳转问题", "auto"]]);
  assert.equal(registryReads(), 1, "real SDK reached the empty model registry");
  assert.deepEqual(compat.pendingPromptIdentities(), [{ id: "p1", promptId: "d1" }]);
  compat.handleOutboundFrame({ type: "prompt_result", id: "p1", status: "completed" });
  await Bun.sleep(10);
  assert.deepEqual(names, [["修复登录跳转问题", "auto"]]);
  assert.equal(registryReads(), 1);
  assert.deepEqual(frames.find((frame) => frame.type === "host_prompt_identity"), {
    type: "host_prompt_identity", id: "p1", promptId: "d1",
  });
  assert.deepEqual(compat.pendingPromptIdentities(), []);
});

test("low-signal gate skips remain absolute even with a fallback available", async (t) => {
  const { compat, forwarded, names, registryReads } = makeCompat(t);
  compat.handleInboundFrame({ type: "prompt", id: "p1", message: "hi" });
  await until(() => forwarded.length === 1, "greeting forwarding");
  compat.handleOutboundFrame({ type: "response", id: "p1", command: "prompt", success: true, data: null });
  await Bun.sleep(10);
  assert.deepEqual(names, []);
  assert.equal(registryReads(), 0);
});

test("manual title uses the live first user message before the journal flush", async (t) => {
  const { compat, session, frames, names, registryReads, titlePrompts } = makeCompat(t);
  session.agent.state.messages = [{ role: "user", content: [{ type: "text", text: "给会话起标题" }] }];
  compat.handleInboundFrame({ type: "auto_name", id: "a1" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a1"), "manual title response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a1");
  assert.equal(response.success, true);
  assert.equal(response.data.title, "给会话起标题");
  assert.deepEqual(names, [["给会话起标题", "user"]]);
  assert.equal(registryReads(), 1, "manual generation also uses the real SDK decline path");
  assert.deepEqual(titlePrompts, [], "no locale learned from an old client: session title prompt untouched");
});

test("auto title learns the UI locale from the prompt frame and installs the shared prompt", async (t) => {
  const { compat, forwarded, names, titlePrompts } = makeCompat(t);
  compat.handleInboundFrame({ type: "prompt", id: "p1", message: "修复登录跳转问题", promptId: "d1", locale: "zh-CN" });
  await until(() => forwarded.length === 1, "prompt forwarding");
  assert.equal(titlePrompts.length, 1, "locale learned at prompt capture");
  assert.match(titlePrompts[0], /简体中文/);
  assert.ok(titlePrompts[0].endsWith("\u003ctitle\u003enone\u003c/title\u003e。"));
  compat.handleOutboundFrame({ type: "response", id: "p1", command: "prompt", success: true, data: null });
  await until(() => names.length === 1, "admission title");
  assert.deepEqual(names, [["修复登录跳转问题", "auto"]]);
});

test("manual title summarizes the last 3 user prompts and last 3 assistant replies with the frame locale", async (t) => {
  const { compat, session, frames, names, titlePrompts } = makeCompat(t);
  const turn = (role, text) => ({ role, content: [{ type: "text", text }] });
  session.agent.state.messages = [
    turn("user", "u1 规划发布流程"), turn("assistant", "a1 发布计划已列好"),
    turn("user", "u2 接着写发布说明"), turn("assistant", "a2 说明草稿完成"),
    turn("user", "u3 然后修登录跳转问题"), turn("assistant", "a3 跳转已修好"),
    turn("user", "u4 再补测试覆盖"), turn("assistant", "a4 测试补齐了"),
    turn("user", "u5 最后更新文档"), turn("assistant", "a5 文档更新完"),
  ];
  compat.handleInboundFrame({ type: "auto_name", id: "a1", locale: "en" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a1"), "manual title response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a1");
  assert.equal(response.success, true);
  // SDK declines with an empty registry, so the deterministic fallback names
  // the session from the first KEPT user turn (u3 of the last three).
  assert.equal(response.data.title, "u3 然后修登录跳转问题");
  assert.deepEqual(names, [["u3 然后修登录跳转问题", "user"]]);
  assert.ok(titlePrompts.length >= 1, "frame locale installs the shared prompt on the session");
  assert.ok(titlePrompts.every((prompt) => /English/.test(prompt)));
});

test("manual title merges journal context with the unflushed live tail before selecting", async (t) => {
  const { compat, session, frames, names, titlePrompts } = makeCompat(t);
  const stamped = (role, text, timestamp) => ({ role, timestamp, content: [{ type: "text", text }] });
  const durable = [
    stamped("user", "u1 已落盘的提问", 2000),
    stamped("assistant", "a1 已落盘的回复", 2001),
    stamped("user", "u2 已落盘的追问", 2002),
    stamped("assistant", "a2 已落盘的回复", 2003),
  ];
  session.sessionManager.buildSessionContext = () => ({ messages: durable });
  session.agent.state.messages = [
    ...durable.map((m) => ({ ...m })),
    stamped("user", "u3 未落盘的新提问", 2004),
    stamped("assistant", "a3 未落盘的新回复", 2005),
    stamped("user", "u4 未落盘的最新提问", 2006),
    stamped("assistant", "a4 未落盘的最新回复", 2007),
  ];
  compat.handleInboundFrame({ type: "auto_name", id: "a1" });
  await until(() => frames.some((frame) => frame.type === "response" && frame.id === "a1"), "manual title response");
  const response = frames.find((frame) => frame.type === "response" && frame.id === "a1");
  assert.equal(response.success, true);
  // Merged users are u1..u4, so the last-three selection starts at u2; a
  // durable-only source would have titled from u1 and missed the tail.
  assert.equal(response.data.title, "u2 已落盘的追问");
  assert.deepEqual(names, [["u2 已落盘的追问", "user"]]);
  assert.deepEqual(titlePrompts, []);
});
