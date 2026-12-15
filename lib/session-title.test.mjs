import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { applyTitleLocale, buildManualTitleSource, fallbackTitle, findFirstUserMessage, findFirstTitleSource, generateSessionTitle, mergeTitleMessages, normalizeTitleLocale, selectTitleConversation, sessionTitleSystemPrompt, truncateTitle, isDeclinedTitle, prependIssueAnnotationPrefix, shouldAutoGenerateTitle } = await jiti.import("./session-title.ts");

test("finds the first user message with usable text", () => {
  const messages = [
    { role: "assistant", content: [{ type: "text", text: "hi" }] },
    { role: "user", content: [{ type: "image", data: "…", mimeType: "image/png" }] },
    { role: "user", content: [{ type: "text", text: "  Fix the SSE reconnect  " }] },
    { role: "user", content: "later" },
  ];
  assert.equal(findFirstUserMessage(messages), "Fix the SSE reconnect");
});

test("accepts plain string content", () => {
  assert.equal(findFirstUserMessage([{ role: "user", content: "Ship the release" }]), "Ship the release");
});

test("returns undefined when no user turn carries text", () => {
  assert.equal(findFirstUserMessage([{ role: "assistant", content: [{ type: "text", text: "hi" }] }]), undefined);
});

test("collapses whitespace and caps the title length", () => {
  assert.equal(truncateTitle("  Improve   worktree\ngrouping "), "Improve worktree grouping");
  assert.equal(Array.from(truncateTitle("x".repeat(200))).length, 150);
});

test("fallbackTitle selects the first non-empty prompt line", () => {
  assert.equal(fallbackTitle("\r\n  修复登录跳转问题  \r\n更多细节"), "修复登录跳转问题");
});

test("fallbackTitle collapses whitespace within the first line", () => {
  assert.equal(fallbackTitle("  Fix \t the   login redirect  \nDetails"), "Fix the login redirect");
});

test("fallbackTitle caps Unicode characters at 60 before the ellipsis", () => {
  const source = "修😀".repeat(31);
  assert.equal(fallbackTitle(source), `${"修😀".repeat(30)}…`);
  assert.equal(fallbackTitle("修".repeat(60)), "修".repeat(60));
});

test("fallbackTitle prepends issue annotations from the entire prompt", () => {
  assert.equal(fallbackTitle("修复 #12 的登录问题\n更多细节"), "(#12) 修复 #12 的登录问题");
  assert.equal(fallbackTitle("修复登录问题\n关联 #12"), "(#12) 修复登录问题");
});

test("fallbackTitle rejects a symbol-only first line and empty input", () => {
  assert.equal(fallbackTitle("  !? 😀 \nMore details"), "");
  assert.equal(fallbackTitle("\n \t\n"), "");
});

test("prependIssueAnnotationPrefix adds literal issue refs before local human-only titles", () => {
  assert.equal(
    prependIssueAnnotationPrefix("Fix login redirect", "Please fix #12; related context rel #10 and rel #7."),
    "(#12 · rel #10, #7) Fix login redirect",
  );
});

test("prependIssueAnnotationPrefix keeps local fallback titles within the 150 character web cap", () => {
  const result = prependIssueAnnotationPrefix("x".repeat(145), "Fix #14.");
  assert.equal(Array.from(result).length, 150);
  assert.match(result, /^\(#14/);
});

test("prependIssueAnnotationPrefix does not title a session from issue refs alone", () => {
  assert.equal(prependIssueAnnotationPrefix("", "Fix #14."), "");
});

test("prependIssueAnnotationPrefix places the annotation as a leading prefix, never a trailing suffix (regression guard for #47)", () => {
  const result = prependIssueAnnotationPrefix("Fix login redirect", "Please fix #12.");
  assert.match(result, /^\(#12\)\s/);
  assert.equal(result.endsWith("(#12)"), false);
});

test("prependIssueAnnotationPrefix leaves an exactly-150-character annotated title untruncated", () => {
  const base = "x".repeat(144);
  const result = prependIssueAnnotationPrefix(base, "Fix #14.");
  assert.equal(result, `(#14) ${base}`);
  assert.equal(Array.from(result).length, 150);
});

test("prependIssueAnnotationPrefix truncates a title past 150 characters without cutting the annotation prefix in half", () => {
  const result = prependIssueAnnotationPrefix("x".repeat(200), "Fix #14.");
  assert.equal(Array.from(result).length, 150);
  assert.equal(result.startsWith("(#14) "), true);
  assert.equal(result, `(#14) ${"x".repeat(144)}`);
});

test("falls back to the compaction summary after compaction removed all user messages", () => {
  const messages = [
    { role: "compactionSummary", summary: "  The session migrated worktrees and rebuilt the sidebar.  " },
  ];
  assert.equal(findFirstTitleSource(messages), "  The session migrated worktrees and rebuilt the sidebar.  ");
});

test("prefers a real user turn over the compaction summary", () => {
  const messages = [
    { role: "compactionSummary", summary: "stale summary" },
    { role: "user", content: "Fix the SSE reconnect" },
  ];
  assert.equal(findFirstTitleSource(messages), "Fix the SSE reconnect");
});

test("returns undefined when nothing can name the session", () => {
  assert.equal(findFirstTitleSource([{ role: "assistant", content: [{ type: "text", text: "hi" }] }]), undefined);
  assert.equal(findFirstTitleSource([{ role: "compactionSummary", summary: "" }]), undefined);
});

test("isDeclinedTitle treats a literal none (any case) as a decline", () => {
  assert.equal(isDeclinedTitle("none"), true);
  assert.equal(isDeclinedTitle("None"), true);
  assert.equal(isDeclinedTitle("none issue"), false);
});

// --- shouldAutoGenerateTitle (issue #20 auto-title gate) ---

const TASK_OPENER = "Fix the flaky login redirect in the web app by tracing the auth middleware";

function gateInput(overrides = {}) {
  return {
    message: TASK_OPENER,
    hasSessionName: false,
    piNoTitle: undefined,
    extensionCommandNames: new Set(),
    ...overrides,
  };
}

test("an unnamed session with a real task opener is eligible for auto-titling", () => {
  assert.equal(shouldAutoGenerateTitle(gateInput()), true);
});

test("an already-named session (user- or auto-titled) is never re-titled by the auto trigger", () => {
  // The gate only distinguishes "named or not" — this blocks both user renames
  // and re-triggering on a name the auto path itself just set.
  assert.equal(shouldAutoGenerateTitle(gateInput({ hasSessionName: true })), false);
});

test("low-signal openers (greetings, acks, bare numbers) never trigger auto-titling", () => {
  for (const message of ["hi", "hello", "thanks", "ok", "sure", "42", "  "]) {
    assert.equal(shouldAutoGenerateTitle(gateInput({ message })), false, `expected "${message}" to be low-signal`);
  }
});

test("PI_NO_TITLE disables auto-titling even for a real task opener", () => {
  assert.equal(shouldAutoGenerateTitle(gateInput({ piNoTitle: "1" })), false);
});

test("a local extension command opener is never auto-titled", () => {
  const extensionCommandNames = new Set(["standup"]);
  assert.equal(
    shouldAutoGenerateTitle(gateInput({ message: "/standup ship the release notes", extensionCommandNames })),
    false,
  );
  // Bare command with no arguments still matches.
  assert.equal(shouldAutoGenerateTitle(gateInput({ message: "/standup", extensionCommandNames })), false);
});

test("a slash-prefixed message that is not a registered extension command still generates", () => {
  assert.equal(
    shouldAutoGenerateTitle(gateInput({ message: "/foo trace the auth middleware bug", extensionCommandNames: new Set() })),
    true,
  );
});

test("an unnamed, non-low-signal, non-command opener generates even when other sessions' commands are registered", () => {
  const extensionCommandNames = new Set(["standup", "release"]);
  assert.equal(shouldAutoGenerateTitle(gateInput({ extensionCommandNames })), true);
});

// --- shared locale-aware prompt + manual selection (issue #81) ---

const DECLINE = "\u003ctitle\u003enone\u003c/title\u003e";

test("title prompts are locale-specific and share the SDK decline form", () => {
  const zh = sessionTitleSystemPrompt("zh-CN");
  const en = sessionTitleSystemPrompt("en");
  assert.notEqual(zh, en);
  assert.match(zh, /简体中文/);
  assert.match(en, /English/);
  assert.ok(zh.endsWith(DECLINE + "。"), "zh prompt declines with the SDK marker form");
  assert.ok(en.endsWith(DECLINE + "."), "en prompt declines with the SDK marker form");
});

test("normalizeTitleLocale maps Chinese variants to zh-CN and everything else to en", () => {
  assert.equal(normalizeTitleLocale("zh-CN"), "zh-CN");
  assert.equal(normalizeTitleLocale("zh"), "zh-CN");
  assert.equal(normalizeTitleLocale("en"), "en");
  assert.equal(normalizeTitleLocale("en-US"), "en");
  assert.equal(normalizeTitleLocale(undefined), "en");
  assert.equal(normalizeTitleLocale("fr-FR"), "en");
  assert.equal(normalizeTitleLocale(42), "en");
});

const userTurn = (text) => ({ role: "user", content: [{ type: "text", text }] });
const assistantTurn = (text, extra = {}) => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: "private reasoning" },
    { type: "text", text },
    { type: "toolCall", name: "read", arguments: { path: "x" } },
  ],
  ...extra,
});

test("selectTitleConversation keeps the last 3 user + last 3 valid assistant turns, chronological", () => {
  const messages = [
    userTurn("u1 first prompt"),
    assistantTurn("a1 first reply"),
    userTurn("u2 second prompt"),
    assistantTurn("a2 second reply"),
    userTurn("u3 third prompt"),
    assistantTurn("a3 tool-use reply", { stopReason: "toolUse" }),
    userTurn("u4 fourth prompt"),
    assistantTurn("a4 errored reply", { stopReason: "error" }),
    userTurn("u5 fifth prompt"),
    assistantTurn("a5 aborted reply", { stopReason: "aborted" }),
    userTurn("u6 sixth prompt"),
  ];
  assert.deepEqual(selectTitleConversation(messages), [
    { role: "assistant", text: "a1 first reply" },
    { role: "assistant", text: "a2 second reply" },
    { role: "assistant", text: "a3 tool-use reply" },
    { role: "user", text: "u4 fourth prompt" },
    { role: "user", text: "u5 fifth prompt" },
    { role: "user", text: "u6 sixth prompt" },
  ]);
});

test("selectTitleConversation uses the actual count when fewer turns exist", () => {
  assert.deepEqual(selectTitleConversation([userTurn("only prompt"), assistantTurn("only reply")]), [
    { role: "user", text: "only prompt" },
    { role: "assistant", text: "only reply" },
  ]);
  assert.deepEqual(selectTitleConversation([]), []);
});

test("buildManualTitleSource wraps multi-turn context in a chat envelope capped at 3+3", () => {
  const messages = [
    userTurn("u1 dropped prompt"), assistantTurn("a1 dropped reply"),
    userTurn("u2 kept prompt"), assistantTurn("a2 kept reply"),
    userTurn("u3 kept prompt"), assistantTurn("a3 kept reply"),
    userTurn("u4 kept prompt"), assistantTurn("a4 kept reply"),
  ];
  const source = buildManualTitleSource(messages);
  assert.ok(source.startsWith("\u003cchat\u003e"));
  assert.ok(source.endsWith("\u003c/chat\u003e"));
  assert.equal(source.split("\u003cuser\u003e").length - 1, 3);
  assert.equal(source.split("\u003cassistant\u003e").length - 1, 3);
  assert.ok(!source.includes("u1 dropped prompt"));
  assert.ok(!source.includes("private reasoning"), "thinking blocks never leak into title context");
  assert.ok(source.indexOf("u2 kept prompt") > source.indexOf("a2 kept reply") === false, "chronological order kept");
});

test("buildManualTitleSource keeps a lone user turn as plain text", () => {
  assert.equal(buildManualTitleSource([userTurn("just one prompt")]), "just one prompt");
});

test("buildManualTitleSource falls back to the compaction summary when no turns remain", () => {
  assert.equal(
    buildManualTitleSource([{ role: "compactionSummary", summary: "earlier work summary" }]),
    "earlier work summary",
  );
  assert.equal(buildManualTitleSource([]), undefined);
});

test("fallbackTitle skips chat envelope scaffolding to the first kept user line", () => {
  const source = buildManualTitleSource([
    userTurn("u1 dropped prompt"), assistantTurn("a1 dropped reply"),
    userTurn("u2 kept prompt"), assistantTurn("a2 kept reply"),
    userTurn("u3 kept prompt"), assistantTurn("a3 kept reply"),
    userTurn("u4 kept prompt"), assistantTurn("a4 kept reply"),
  ]);
  assert.equal(fallbackTitle(source), "u2 kept prompt");
});

test("applyTitleLocale installs the shared prompt for the normalized locale", () => {
  const installed = [];
  const fake = { setTitleSystemPrompt: (prompt) => installed.push(prompt) };
  applyTitleLocale(fake, "zh-CN");
  applyTitleLocale(fake, undefined);
  assert.deepEqual(installed, [sessionTitleSystemPrompt("zh-CN"), sessionTitleSystemPrompt("en")]);
  applyTitleLocale({}, "zh-CN"); // no seam: must not throw
});

test("generateSessionTitle installs the locale prompt on the session only when a locale is given", async () => {
  const installed = [];
  const fakeSession = {
    sessionId: "title-locale-session",
    model: undefined,
    modelRegistry: { getAvailable: () => [] },
    settings: {
      revision: 0,
      valueCache: [],
      warnState: { invalid: new Map(), items: new Map() },
      rawValue: (setting) => setting.id === "plan.defaultOnStartup" || setting.id === "plan.enabled" ? false : undefined,
    },
    sessionManager: { buildSessionContext: () => ({ messages: [{ role: "user", content: "修复登录跳转问题" }] }) },
    setTitleSystemPrompt: (prompt) => installed.push(prompt),
  };
  assert.equal(await generateSessionTitle(fakeSession, undefined, "zh-CN"), null, "empty registry declines");
  assert.deepEqual(installed, [sessionTitleSystemPrompt("zh-CN")]);
  assert.equal(await generateSessionTitle(fakeSession, "修复登录跳转问题"), null);
  assert.equal(installed.length, 1, "no locale learned: session title prompt untouched");
});

test("mergeTitleMessages appends the unflushed live tail after the durable prefix, deduped", () => {
  const stamped = (role, text, timestamp) => ({ role, timestamp, content: [{ type: "text", text }] });
  const durable = [
    stamped("user", "u1 flushed prompt", 1000),
    stamped("assistant", "a1 flushed reply", 1001),
    stamped("user", "u2 flushed prompt", 1002),
    stamped("assistant", "a2 flushed reply", 1003),
  ];
  const live = [
    ...durable.map((m) => ({ ...m })),
    stamped("user", "u3 unflushed prompt", 1004),
    stamped("assistant", "a3 unflushed reply", 1005),
    stamped("user", "u4 unflushed prompt", 1006),
    stamped("assistant", "a4 unflushed reply", 1007),
  ];
  const merged = mergeTitleMessages(durable, live);
  assert.equal(merged.length, 8, "shared prefix appears once, live tail appended");
  assert.deepEqual(merged.map((m) => m.timestamp), [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007]);
  const source = buildManualTitleSource(merged);
  assert.ok(source.includes("u4 unflushed prompt"), "newest unflushed turn reaches the title context");
  assert.ok(!source.includes("u1 flushed prompt"), "selection still caps at the last 3 user turns");
});

test("mergeTitleMessages passes through whichever side has messages", () => {
  const only = [userTurn("solo live prompt")];
  assert.deepEqual(mergeTitleMessages([], only), only);
  assert.deepEqual(mergeTitleMessages(only, []), only);
  assert.deepEqual(mergeTitleMessages(only, only.map((m) => ({ ...m }))), only, "identical lists dedupe to one copy");
});
