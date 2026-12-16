import assert from "node:assert/strict";
import test from "node:test";

const { readLitellmModelUsage } = await import("./litellm-usage.ts");

const payload = (rows) => new Response(JSON.stringify(rows), { status: 200 });
const rows = [
  { model: "small", sum_api_requests: 2, sum_total_tokens: 20 },
  { model: "large", sum_api_requests: 1, sum_total_tokens: 100 },
];

test("maps today and rolling 7d LiteLLM activity", async () => {
  const urls = [];
  const usage = await readLitellmModelUsage({
    baseUrl: "https://proxy.test/",
    adminKey: "secret-admin",
    now: Date.parse("2026-12-16T12:00:00Z"),
    fetchImpl: async (url, init) => {
      urls.push([String(url), init]);
      return payload(rows);
    },
  });
  assert.equal(urls.length, 2);
  assert.match(urls[0][0], /start_date=2026-12-16&end_date=2026-12-16/);
  assert.match(urls[1][0], /start_date=2026-12-10&end_date=2026-12-16/);
  assert.deepEqual(usage?.models.map(({ model, requests, totalTokens }) => ({ model, requests, totalTokens })), [
    { model: "large", requests: 1, totalTokens: 100 },
    { model: "small", requests: 2, totalTokens: 20 },
  ]);
  assert.equal(usage?.today.totalTokens, 120);
  assert.equal(usage?.total.totalTokens, 120);
  assert.equal(usage?.source, "litellm");
  assert.ok(!JSON.stringify(usage).includes("secret-admin"));
});

test("returns null without admin key or for upstream/schema failures", async () => {
  assert.equal(await readLitellmModelUsage({ baseUrl: "https://proxy.test" }), null);
  for (const response of [new Response("", { status: 403 }), new Response("", { status: 500 }), new Response("not-json", { status: 200 })]) {
    assert.equal(await readLitellmModelUsage({ baseUrl: "https://proxy.test", adminKey: "secret", fetchImpl: async () => response }), null);
  }
  assert.equal(await readLitellmModelUsage({
    baseUrl: "https://proxy.test",
    adminKey: "secret",
    fetchImpl: async () => payload([{ model: "bad", sum_api_requests: "1", sum_total_tokens: 2 }]),
  }), null);
});

test("strips the OpenAI-compatible /v1 prefix: admin routes live at the proxy root", async () => {
  const urls = [];
  await readLitellmModelUsage({
    baseUrl: "http://proxy.test:4010/v1",
    adminKey: "secret",
    now: Date.parse("2026-12-16T12:00:00Z"),
    fetchImpl: async (url) => { urls.push(String(url)); return payload(rows); },
  });
  assert.equal(urls.length, 2);
  assert.ok(urls.every((u) => u.startsWith("http://proxy.test:4010/global/activity/model?")));
});
