// #175 client half of the idle recap:
//   - appendRecapNotice shows a recap exactly once per tab: a `recap_redeliver`
//     handshake from ANOTHER tab re-emits the host's buffered recap to every
//     subscribed stream, so a tab that already rendered it live must not stack
//     a duplicate;
//   - recap redelivery is requested only after the #176 resync coordinator has
//     installed the durable window and released the live buffer: once per mount
//     for an existing live session, and again after foreground/online recovery.
// The wiring tests pin the production callsites: the helper-only tests cannot
// catch a handshake sent before the stream subscribes or for a not-yet-created
// (isNew) session. Individually runnable: bun test hooks/recap-notice.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { appendRecapNotice } from "./useAgentSession.ts";
import { enLocale } from "../lib/i18n/messages/en.ts";
import { zhCNLocale } from "../lib/i18n/messages/zh-CN.ts";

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

test("recap redelivery waits for a successful durable resync, never for a new session", () => {
  const bootstrapStart = source.indexOf("const bootstrap = async () => {");
  const bootstrapEnd = source.indexOf("void bootstrap();", bootstrapStart);
  assert.ok(bootstrapStart >= 0 && bootstrapEnd > bootstrapStart, "bootstrap slice found");
  const bootstrap = source.slice(bootstrapStart, bootstrapEnd);

  const bootstrapCalls = [...bootstrap.matchAll(/requestRecapRedelivery\(sid\)/g)].map((match) => match.index);
  assert.equal(bootstrapCalls.length, 2, "one per live-stream bootstrap branch");
  for (const index of bootstrapCalls) {
    const before = bootstrap.slice(0, index);
    const lineStart = bootstrap.lastIndexOf("\n", index);
    assert.match(bootstrap.slice(lineStart, index), /if \(installed\)/, "only after resync installed and released");
    assert.ok(before.lastIndexOf("await resyncOnce(sid)") >= 0, "bootstrap uses the durable resync coordinator");
  }

  const foregroundStart = source.indexOf("const resyncOnReturn = () => {");
  const foregroundEnd = source.indexOf("const onVisible = () => {", foregroundStart);
  assert.ok(foregroundStart >= 0 && foregroundEnd > foregroundStart, "foreground recovery slice found");
  const foreground = source.slice(foregroundStart, foregroundEnd);
  const resync = foreground.indexOf("const installed = await resyncOnce(sid);");
  const guard = foreground.indexOf("if (cancelled || !installed || sessionIdRef.current !== sid) return;");
  const redelivery = foreground.indexOf("await requestRecapRedelivery(sid)");
  assert.ok(resync >= 0 && guard > resync && redelivery > guard, "foreground redelivery waits for successful resync");
  assert.equal([...source.matchAll(/requestRecapRedelivery\(/g)].length, 3, "requested only by bootstrap and foreground recovery");

  // The effect only reaches bootstrap for an existing session: a not-yet-
  // created (isNew) conversation has `session === null` and returns early.
  const effectStart = source.lastIndexOf("useEffect(() => {", bootstrapStart);
  assert.match(source.slice(effectStart, bootstrapStart), /if \(!session\) \{\s*return \(\) => \{/);
});

test("the recap notice label and tooltip are localized, not hardcoded English (#189)", async () => {
  const chatWindow = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(chatWindow, /title=\{t\("chat\.recapTooltip"\)\}/);
  assert.match(chatWindow, /\{t\("chat\.recapLabel"\)\}/);
  assert.doesNotMatch(chatWindow, /Recap while you were away/, "no hardcoded English tooltip");
  assert.doesNotMatch(chatWindow, /※ recap:/, "no hardcoded English label");

  assert.equal(enLocale.messages["chat.recapTooltip"], "Recap while you were away");
  assert.equal(enLocale.messages["chat.recapLabel"], "※ recap: ");
  assert.match(zhCNLocale.messages["chat.recapTooltip"], /回顾/);
  assert.match(zhCNLocale.messages["chat.recapLabel"], /回顾/);
  assert.doesNotMatch(zhCNLocale.messages["chat.recapLabel"], /recap/);
});
