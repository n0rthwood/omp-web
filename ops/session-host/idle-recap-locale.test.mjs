// #189: the idle recap follows the UI locale passed at host spawn, not the
// conversation language. Real transport + web-compat + idle recap (fixture);
// the ephemeral-turn prompt is what the model is told to answer in.
// Individually runnable: bun test ops/session-host/idle-recap-locale.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { buildRecapPrompt, recapOutputLanguage } from "./idle-recap.ts";
import { agentEndLine, makeRecapHost, openClient, until } from "./idle-recap-fixture.mjs";

test("prompt construction names Chinese for zh-CN and English otherwise (#189)", () => {
  assert.equal(recapOutputLanguage("zh-CN"), "Chinese (简体中文)");
  assert.equal(recapOutputLanguage("en"), "English");
  assert.equal(recapOutputLanguage(undefined), "English");

  const zh = buildRecapPrompt("ship the fix", "zh-CN");
  assert.match(zh, /Write the recap in Chinese \(简体中文\)\./);
  assert.doesNotMatch(zh, /Write the recap in English\./);

  const en = buildRecapPrompt("ship the fix", "en");
  assert.match(en, /Write the recap in English\./);
  assert.match(buildRecapPrompt("ship the fix"), /Write the recap in English\./, "missing locale defaults to English");
});

test("a zh-CN host instructs the recap turn in Chinese; the default host in English (#189)", { timeout: 30000 }, async (t) => {
  const zhHost = await makeRecapHost(t, { reply: () => "修复登录跳转；下一步补回归测试。", locale: "zh-CN" });
  const zhClient = await openClient(zhHost.transport);
  zhHost.transport.stdoutAdapter.write(agentEndLine());
  await until(() => zhClient.recaps().length === 1, "zh-CN recap frame");
  assert.equal(zhHost.calls.length, 1);
  assert.match(zhHost.calls[0].promptText, /Write the recap in Chinese \(简体中文\)\./);

  const enHost = await makeRecapHost(t, { reply: () => "Fixed the login redirect; add the regression test next." });
  const enClient = await openClient(enHost.transport);
  enHost.transport.stdoutAdapter.write(agentEndLine());
  await until(() => enClient.recaps().length === 1, "default-locale recap frame");
  assert.equal(enHost.calls.length, 1);
  assert.match(enHost.calls[0].promptText, /Write the recap in English\./);
});
