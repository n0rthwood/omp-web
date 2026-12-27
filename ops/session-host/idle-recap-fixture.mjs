// Shared fixture for the #175 idle-recap lifecycle tests (not itself a test —
// bun only collects *.test.* files). It wires a REAL transport + REAL
// web-compat (+ the real idle recap inside it) exactly like main.ts does; only
// the SDK session is a fake. recap.idleSeconds clamps to 1 s, so every case
// that waits for the timer takes ~1.2 s.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionTransport } from "./transport.ts";
import { createWebCompat } from "./web-compat.ts";

const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
const savedNoTitle = process.env.PI_NO_TITLE;
let keyCounter = 0;

export async function until(pred, what, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/**
 * Host under test. `reply(args)` is the ephemeral-turn reply (string or
 * promise); `calls` records every runEphemeralTurn invocation, `recorded`
 * every SessionManager.recordRecap (history.db) write.
 */
export async function makeRecapHost(t, { reply, locale, messages, branchEntries }) {
  const runDir = mkdtempSync(join(tmpdir(), "omp-recap-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  process.env.PI_NO_TITLE = "1";
  const calls = [];
  const recorded = [];
  const settings = {
    revision: 0,
    valueCache: [],
    warnState: { invalid: new Map(), items: new Map() },
    rawValue: (setting) => {
      if (setting.id === "recap.idleSeconds") return 1;
      if (setting.id === "plan.defaultOnStartup" || setting.id === "plan.enabled") return false;
      return undefined;
    },
  };
  const sessionManager = {
    getEntries: () => [],
    getHeader: () => ({ id: "recap-session", cwd: runDir, timestamp: new Date().toISOString() }),
    getSessionName: () => undefined,
    getSessionFile: () => "",
    buildSessionContext: () => ({ messages: [] }),
    recordRecap: (text) => { recorded.push(text); },
    // When supplied, branch entries are authoritative for the recap turn
    // (#203); absent, the fake has no branch accessors and countRecapTurn
    // falls back to session.messages.
    ...(branchEntries !== undefined ? { getBranchView: () => branchEntries } : {}),
  };
  const session = {
    agent: { state: { messages: [] } },
    extensionRunner: { getRegisteredCommands: () => [] },
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    getTodoPhases: () => [],
    getPlanModeState: () => undefined,
    getGoalModeState: () => undefined,
    sessionId: "recap-session",
    sessionFile: "",
    sessionManager,
    settings,
    modelRegistry: { getAvailable: () => [] },
    model: { provider: "fake", id: "fake-model" },
    messages: messages ?? [{ role: "user", content: "fix the login redirect" }],
    runEphemeralTurn: async (args) => {
      calls.push(args);
      return { replyText: await reply(args) };
    },
  };

  let compat;
  const transport = await createSessionTransport({
    sessionId: `recap-${Date.now()}-${++keyCounter}`, helloSessionId: "recap-session", sessionFile: "", cwd: runDir,
    onFrame: (frame) => compat.handleInboundFrame(frame),
    onOutboundFrame: (frame) => compat.handleOutboundFrame(frame),
    // main.ts wiring: the decode-free type channel drives the recap lifecycle.
    onOutboundType: (type) => compat.handleOutboundType(type),
    onAttach: () => {
      compat.emitSessionInfo();
      compat.deliverBufferedRecap();
    },
  });
  compat = createWebCompat({
    session, sessionManager, settings, cwd: runDir, transport,
    eventBus: { on: () => () => {} },
    getDecoration: () => undefined,
    onShutdown: () => {},
    ...(locale ? { locale } : {}),
  });
  t.after(async () => {
    compat.dispose();
    await transport.close();
    if (savedRunDir === undefined) delete process.env.OMP_WEB_HOST_RUN_DIR;
    else process.env.OMP_WEB_HOST_RUN_DIR = savedRunDir;
    if (savedNoTitle === undefined) delete process.env.PI_NO_TITLE;
    else process.env.PI_NO_TITLE = savedNoTitle;
    rmSync(runDir, { recursive: true, force: true });
  });
  return { compat, transport, calls, recorded };
}

/** Real UDS client: attaches like the web wrapper and parses every NDJSON line. */
export async function openClient(transport) {
  const state = { frames: [], pending: "", socket: null };
  state.socket = await Bun.connect({
    unix: transport.socketPath,
    socket: {
      // Journal-mode attach, exactly like the web wrapper (rpc-manager.ts): no
      // ring replay, so a recap frame reaches the client ONLY when the host
      // emits it (live, on attach delivery, or on request).
      open(socket) { socket.write(`${JSON.stringify({ type: "host_attach", lastSeenSeq: -1, historyMode: "journal" })}\n`); },
      data(_socket, chunk) {
        state.pending += Buffer.from(chunk).toString("utf8");
        for (let nl = state.pending.indexOf("\n"); nl !== -1; nl = state.pending.indexOf("\n")) {
          const line = state.pending.slice(0, nl);
          state.pending = state.pending.slice(nl + 1);
          if (line.length > 0) state.frames.push(JSON.parse(line));
        }
      },
      drain() {},
      close() {},
      error() {},
      end() {},
    },
  });
  state.send = (frame) => { state.socket.write(`${JSON.stringify(frame)}\n`); };
  state.recaps = () => state.frames.filter((frame) => frame.type === "recap");
  state.response = (id) => state.frames.find((frame) => frame.type === "response" && frame.id === id);
  await until(() => state.frames.some((frame) => frame.type === "host_attach"), "attach ack");
  return state;
}

/** A real-shaped agent_end: always past the 1 KiB tap prefix. */
export function agentEndLine(textBytes = 8 * 1024) {
  return `${JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(textBytes) }] }] })}\n`;
}
