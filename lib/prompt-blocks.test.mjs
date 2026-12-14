import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_PROMPT_BLOCKS_BYTES,
  capPromptBlocks,
  pickPromptBlocks,
  promptBlocksSidecarPath,
  readPromptBlocksSidecar,
  validatePromptBlocksSidecar,
  writePromptBlocksSidecar,
} from "./prompt-blocks.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omp185-blocks-"));
  mkdirSync(join(root, "sessions"), { recursive: true });
  return { root, sessionFile: join(root, "sessions", "s1.jsonl"), close: () => rmSync(root, { recursive: true, force: true }) };
}

test("sidecar write/read roundtrip with header, no tmp leftovers", () => {
  const f = fixture();
  try {
    const written = writePromptBlocksSidecar(f.sessionFile, ["alpha", "beta"], { sdkVersion: "19.4.11", capturedAt: "2026-12-14T00:00:00.000Z" });
    assert.equal(written.schemaVersion, 1);
    assert.equal(written.sdkVersion, "19.4.11");
    assert.equal(written.truncated, undefined);
    assert.equal(promptBlocksSidecarPath(f.sessionFile), `${f.sessionFile}.prompt-blocks.json`);
    assert.deepEqual(readPromptBlocksSidecar(f.sessionFile), written);
    const leftovers = readdirSync(join(f.root, "sessions")).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, []);
  } finally { f.close(); }
});

test("missing or corrupt sidecar reads as null", () => {
  const f = fixture();
  try {
    assert.equal(readPromptBlocksSidecar(f.sessionFile), null);
    writeFileSync(promptBlocksSidecarPath(f.sessionFile), "not json");
    assert.equal(readPromptBlocksSidecar(f.sessionFile), null);
    writeFileSync(promptBlocksSidecarPath(f.sessionFile), JSON.stringify({ schemaVersion: 2, capturedAt: "x", sdkVersion: "1", blocks: [] }));
    assert.equal(readPromptBlocksSidecar(f.sessionFile), null);
  } finally { f.close(); }
});

test("validation rejects non-string blocks, bad timestamps and truncated flags", () => {
  const base = { schemaVersion: 1, capturedAt: "2026-12-14T00:00:00.000Z", sdkVersion: "19.4.11", blocks: ["a"] };
  assert.deepEqual(validatePromptBlocksSidecar(base).blocks, ["a"]);
  assert.equal(validatePromptBlocksSidecar({ ...base, blocks: ["a", 3] }), null);
  assert.equal(validatePromptBlocksSidecar({ ...base, blocks: "a" }), null);
  assert.equal(validatePromptBlocksSidecar({ ...base, capturedAt: "" }), null);
  assert.equal(validatePromptBlocksSidecar({ ...base, sdkVersion: 1 }), null);
  assert.equal(validatePromptBlocksSidecar({ ...base, truncated: "yes" }), null);
  assert.equal(validatePromptBlocksSidecar({ ...base, truncated: true }).truncated, true);
  assert.equal(validatePromptBlocksSidecar(null), null);
  assert.equal(validatePromptBlocksSidecar("x"), null);
});

test("cap truncates oversized renders in order and flags truncation", () => {
  const big = "x".repeat(MAX_PROMPT_BLOCKS_BYTES + 100);
  const capped = capPromptBlocks(["first", big, "never"]);
  assert.equal(capped.truncated, true);
  assert.equal(capped.blocks[0], "first");
  assert.equal(capped.blocks.length, 2);
  assert.ok(Buffer.byteLength(capped.blocks.join(""), "utf8") <= MAX_PROMPT_BLOCKS_BYTES);
  const small = capPromptBlocks(["a", "b"]);
  assert.deepEqual(small, { blocks: ["a", "b"], truncated: false });
  const f = fixture();
  try {
    const written = writePromptBlocksSidecar(f.sessionFile, [big], { sdkVersion: "1" });
    assert.equal(written.truncated, true);
    assert.ok(Buffer.byteLength(written.blocks.join(""), "utf8") <= MAX_PROMPT_BLOCKS_BYTES);
    assert.equal(readPromptBlocksSidecar(f.sessionFile).truncated, true);
  } finally { f.close(); }
});

test("fallback order is live, then persisted, then journal", () => {
  const persisted = { schemaVersion: 1, capturedAt: "2026-12-14T00:00:00.000Z", sdkVersion: "19.4.11", blocks: ["persisted-block"] };
  assert.deepEqual(pickPromptBlocks(["live-block"], persisted), { blocks: ["live-block"], source: "live", sidecar: null });
  assert.deepEqual(pickPromptBlocks(null, persisted), { blocks: ["persisted-block"], source: "persisted", sidecar: persisted });
  assert.deepEqual(pickPromptBlocks([], persisted).source, "persisted");
  assert.deepEqual(pickPromptBlocks(undefined, persisted).blocks, ["persisted-block"]);
  assert.deepEqual(pickPromptBlocks(null, null), { blocks: null, source: "journal", sidecar: null });
  assert.equal(pickPromptBlocks([], { ...persisted, blocks: [] }).source, "journal");
});

test("dead-session stub: sidecar written by a host round-trips through the picker", () => {
  const f = fixture();
  try {
    writePromptBlocksSidecar(f.sessionFile, ["rendered base", "rendered append"], { sdkVersion: "19.4.11" });
    const picked = pickPromptBlocks(null, readPromptBlocksSidecar(f.sessionFile));
    assert.equal(picked.source, "persisted");
    assert.deepEqual(picked.blocks, ["rendered base", "rendered append"]);
    assert.ok(existsSync(promptBlocksSidecarPath(f.sessionFile)));
  } finally { f.close(); }
});
