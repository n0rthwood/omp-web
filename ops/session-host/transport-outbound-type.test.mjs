// #175 blocker B1 regression: the idle recap was armed from the size-gated
// onOutboundFrame tap, which never sees a frame past TAP_PREFIX_BYTES (1 KiB)
// unless its type is in OUTBOUND_FULL_FRAME_TYPES — and a real `agent_end`
// carries `messages`, so it is always past the prefix (tens of MiB in long
// sessions) and must NOT be decoded. The decode-free onOutboundType channel
// reports the frame TYPE for frames of ANY size:
//   T1 a >1 KiB agent_end (2 KiB .. 3 MiB) reports "agent_end" once, while the
//      size-gated onOutboundFrame is NOT needed (and never decodes it);
//   T2 small lifecycle frames keep reaching onOutboundFrame exactly as before;
//   T3 a protocol-v2 chunk sequence (real SDK encoder, > 1 MiB) reports its
//      logical type once, at the first chunk, without decoding the payload;
//   T4 a throwing callback can never break the SDK writer (tap never throws).
// Individually runnable: bun test ops/session-host/transport-outbound-type.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RpcFrameEncoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { chunkedFrameType } from "./transport.ts";

const savedRunDir = process.env.OMP_WEB_HOST_RUN_DIR;
let keyCounter = 0;

async function makeTransport(t, extraOptions = {}) {
  const runDir = mkdtempSync(join(tmpdir(), "omp-outbound-type-"));
  process.env.OMP_WEB_HOST_RUN_DIR = runDir;
  const { createSessionTransport } = await import("./transport.ts");
  const key = `otype-${Date.now()}-${++keyCounter}`;
  const transport = await createSessionTransport({
    sessionId: key, helloSessionId: `real-${key}`, sessionFile: "", cwd: runDir,
    onFrame: () => {},
    ...extraOptions,
  });
  t.after(async () => {
    await transport.close();
    if (savedRunDir === undefined) delete process.env.OMP_WEB_HOST_RUN_DIR;
    else process.env.OMP_WEB_HOST_RUN_DIR = savedRunDir;
    rmSync(runDir, { recursive: true, force: true });
  });
  return transport;
}

/** A real-shaped agent_end: `messages` of `textBytes` characters, one NDJSON line. */
function agentEndLine(textBytes) {
  return `${JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(textBytes) }] }] })}\n`;
}

test("T1: agent_end past the tap prefix reaches the type channel with no decode and no onOutboundFrame (#175 B1)", async (t) => {
  const types = [];
  const frames = [];
  const activity = [];
  const transport = await makeTransport(t, {
    onOutboundType: (type) => types.push(type),
    onOutboundFrame: (frame) => frames.push(frame),
    onActivity: (type) => activity.push(type),
  });

  for (const textBytes of [2 * 1024, 64 * 1024, 3 * 1024 * 1024]) {
    const line = agentEndLine(textBytes);
    assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
    assert.equal(transport.stdoutAdapter.write(line), true, "adapter always accepts (#98)");
  }

  assert.deepEqual(types, ["agent_end", "agent_end", "agent_end"], "type reported once per frame, for frames of any size");
  assert.deepEqual(activity, ["agent_end", "agent_end", "agent_end"], "idle-reap activity whitelist unchanged");
  assert.deepEqual(frames, [], "the size-gated frame tap never decodes agent_end — the type channel does not need it");
});

test("T1b: a large non-lifecycle frame reports its type too, never its body", async (t) => {
  const types = [];
  const frames = [];
  const transport = await makeTransport(t, {
    onOutboundType: (type) => types.push(type),
    onOutboundFrame: (frame) => frames.push(frame),
  });
  const huge = `${JSON.stringify({ type: "message_update", message: { role: "assistant", content: "y".repeat(2 * 1024 * 1024) } })}\n`;
  transport.stdoutAdapter.write(huge);
  assert.deepEqual(types, ["message_update"]);
  assert.deepEqual(frames, [], "multi-MiB message frames stay undecoded");
});

test("T2: small lifecycle frames reach both the type channel and the frame tap, in that order (behaviour unchanged)", async (t) => {
  const order = [];
  const transport = await makeTransport(t, {
    onOutboundType: (type) => order.push(`type:${type}`),
    onOutboundFrame: (frame) => order.push(`frame:${frame.type}`),
  });
  transport.stdoutAdapter.write('{"type":"agent_start"}\n');
  transport.stdoutAdapter.write('{"type":"auto_compaction_start","reason":"threshold","action":"context-full"}\n');
  transport.stdoutAdapter.write('{"type":"agent_end","messages":[]}\n');
  assert.deepEqual(order, [
    "type:agent_start", "frame:agent_start",
    "type:auto_compaction_start", "frame:auto_compaction_start",
    "type:agent_end", "frame:agent_end",
  ]);
});

test("T3: a protocol-v2 chunk sequence reports its LOGICAL type once, at the first chunk (real SDK encoder)", async (t) => {
  const types = [];
  const frames = [];
  const transport = await makeTransport(t, {
    onOutboundType: (type) => types.push(type),
    onOutboundFrame: (frame) => frames.push(frame),
  });

  // No streamed message_end snapshots ⇒ compaction cannot shrink the frame, so
  // a > 1 MiB agent_end really ships as rpc_chunk lines (protocol v2).
  const encoder = new RpcFrameEncoder();
  encoder.setProtocolVersion(2);
  const lines = [...encoder.encodeFrames({
    type: "agent_end",
    messages: [{ role: "assistant", content: [{ type: "text", text: "z".repeat(1.5 * 1024 * 1024) }] }],
  })];
  assert.ok(lines.length > 1, "fixture must chunk");
  assert.ok(lines.every((line) => line.startsWith('{"type":"rpc_chunk"')), "every physical line is a chunk");
  assert.equal(chunkedFrameType(lines[0].slice(0, 1024)), "agent_end", "head of the first chunk names the logical frame");

  for (const line of lines) assert.equal(transport.stdoutAdapter.write(line), true);
  assert.deepEqual(types, ["agent_end"], "one report per logical frame, not per chunk");
  // (A short final chunk line may still pass the small-frame tap as a bare
  // rpc_chunk object; the logical frame is never reassembled or decoded.)
  assert.deepEqual(frames.filter((frame) => frame.type !== "rpc_chunk"), [], "the chunked payload is never decoded into a frame");

  // A following non-chunk frame is classified independently.
  transport.stdoutAdapter.write('{"type":"agent_start"}\n');
  assert.deepEqual(types, ["agent_end", "agent_start"]);
});

test("T3b: chunk head decoding is bounded and tolerant", () => {
  const frameJson = JSON.stringify({ type: "agent_end", messages: [] });
  const head = Buffer.from(frameJson).toString("base64");
  assert.equal(chunkedFrameType(`{"type":"rpc_chunk","chunkId":"rpc-1","index":0,"count":2,"byteLength":1,"data":"${head}"}`), "agent_end");
  assert.equal(chunkedFrameType('{"type":"rpc_chunk","chunkId":"rpc-1","index":0,"data":""}'), undefined, "no payload ⇒ no type");
  assert.equal(chunkedFrameType('{"type":"rpc_chunk","index":0,"data":"!!!!"}'), undefined, "non-base64 ⇒ no type");
  // Garbage that decodes cleanly but is not a frame head.
  assert.equal(chunkedFrameType(`{"type":"rpc_chunk","index":0,"data":"${Buffer.from("not a frame at all").toString("base64")}"}`), undefined);
});

test("T4: a throwing type callback never breaks the SDK writer", async (t) => {
  const transport = await makeTransport(t, {
    onOutboundType: () => { throw new Error("recap wiring exploded"); },
  });
  const before = transport.currentSeq();
  assert.equal(transport.stdoutAdapter.write('{"type":"agent_end","messages":[]}\n'), true);
  assert.ok(transport.currentSeq() > before, "the frame still entered the ring");
});
