// #175 client half of the idle recap:
//   - appendRecapNotice shows a recap exactly once per tab: a `recap_redeliver`
//     handshake from ANOTHER tab re-emits the host's buffered recap to every
//     subscribed stream, so a tab that already rendered it live must not stack
//     a duplicate;
//   - the mount handshake is requested once per mount, only for an existing
//     live session, and only after the stream is connected (the redelivered
//     frame reaches the page over that stream and takes the normal "recap" path).
// The wiring tests pin the production callsites: the helper-only tests cannot
// catch a handshake sent before the stream subscribes or for a not-yet-created
// (isNew) session. Individually runnable: bun test hooks/recap-notice.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { appendRecapNotice } from "./useAgentSession.ts";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");

test("a recap text is shown once; a redelivered duplicate returns the same state", () => {
  const first = appendRecapNotice([], "Fixing the login redirect.", "n1");
  assert.deepEqual(first, [{ id: "n1", text: "Fixing the login redirect." }]);
  const again = appendRecapNotice(first, "Fixing the login redirect.", "n2");
  assert.equal(again, first, "identical text must not change React state (no re-render, no second notice)");
});

test("distinct recaps stack in arrival order; dedupe looks at every notice on screen", () => {
  let notices = appendRecapNotice([], "first", "n1");
  notices = appendRecapNotice(notices, "second", "n2");
  assert.deepEqual(notices.map((notice) => notice.text), ["first", "second"]);
  // The host only ever redelivers its LATEST recap; an older one on screen is
  // not a reason to show it twice, and neither is the newest.
  assert.equal(appendRecapNotice(notices, "first", "n3"), notices);
  assert.equal(appendRecapNotice(notices, "second", "n3"), notices);
  assert.equal(appendRecapNotice(notices, "third", "n3").length, 3);
});

test('case "recap" keeps the session-id guard and appends through the dedupe helper', () => {
  const start = source.indexOf('case "recap": {');
  assert.ok(start >= 0, "recap case present");
  const body = source.slice(start, source.indexOf('case "extension_ui_cancelled":', start));
  assert.match(body, /eventSessionId !== sessionIdRef\.current\) break/);
  assert.match(body, /setRecapNotices\(\(prev\) => appendRecapNotice\(prev, text, createClientId\(\)\)\)/);
  assert.ok(!/\[\.\.\.prev, \{ id:/.test(body), "no second, un-deduped rendering path");
});

test("the mount handshake runs once per mount, after the stream connects, never for a new session", () => {
  const bootstrapStart = source.indexOf("const bootstrap = async () => {");
  const bootstrapEnd = source.indexOf("void bootstrap();", bootstrapStart);
  assert.ok(bootstrapStart >= 0 && bootstrapEnd > bootstrapStart, "bootstrap slice found");
  const bootstrap = source.slice(bootstrapStart, bootstrapEnd);

  const callRe = /requestRecapRedelivery\(sid\)/g;
  const calls = [...bootstrap.matchAll(callRe)].map((match) => match.index);
  assert.equal(calls.length, 2, "one per live-stream branch (mutually exclusive: the first returns)");
  assert.equal([...source.matchAll(/requestRecapRedelivery\(/g)].length, 2, "requested nowhere else (not for isNew, not per prompt)");

  for (const index of calls) {
    const before = bootstrap.slice(0, index);
    const lineStart = bootstrap.lastIndexOf("\n", index);
    const guard = bootstrap.slice(lineStart, index);
    assert.match(guard, /status === "connected"/, "only on a connected stream");
    assert.ok(before.lastIndexOf("releaseLiveBuffer();") > before.lastIndexOf("connectEvents("), "after the live buffer is released");
  }

  // The effect only reaches bootstrap for an existing session: a not-yet-
  // created (isNew) conversation has `session === null` and returns early.
  const effectStart = source.lastIndexOf("useEffect(() => {", bootstrapStart);
  assert.match(source.slice(effectStart, bootstrapStart), /if \(!session\) \{\s*return \(\) => \{/);
});
