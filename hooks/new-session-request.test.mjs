// Issue #172 regression: a new session created with an explicit composer pick
// must never reach POST /api/agent/new without provider+modelId — the pick is
// what starts the host on the chosen model (--model), and the route rejects a
// half-sent pick (provider XOR modelId). The body is built by
// buildNewSessionRequestBody, the single source for that POST's body, so the
// pick invariant is tested there.
import assert from "node:assert/strict";
import test from "node:test";
import { buildNewSessionRequestBody } from "./useAgentSession.ts";

test("a pick always serializes as provider+modelId together", () => {
  const body = buildNewSessionRequestBody("/work/proj", {
    toolNames: ["read", "bash"],
    selectedModel: { provider: "anthropic", modelId: "claude-fable-5-2" },
    selectedThinkingLevel: null,
  });
  assert.equal(body.provider, "anthropic");
  assert.equal(body.modelId, "claude-fable-5-2");
  assert.equal(body.cwd, "/work/proj");
  assert.equal(body.type, "ensure_session");
  assert.deepEqual(body.toolNames, ["read", "bash"]);
  const wire = JSON.parse(JSON.stringify(body));
  assert.ok(wire.provider && wire.modelId, "the serialized request must carry the pick");
});

test("no pick sends neither provider nor modelId (the server resolves the configured default)", () => {
  const body = buildNewSessionRequestBody("/work/proj", {
    toolNames: ["read"],
    selectedModel: null,
    selectedThinkingLevel: null,
  });
  assert.ok(!("provider" in body), "provider must be absent without a pick");
  assert.ok(!("modelId" in body), "modelId must be absent without a pick");
  assert.ok(!("thinkingLevel" in body), "thinkingLevel must be absent without an explicit pin");
});

test("an explicit thinking level survives only when set", () => {
  const withLevel = buildNewSessionRequestBody("/w", {
    toolNames: [],
    selectedModel: { provider: "p", modelId: "m" },
    selectedThinkingLevel: "high",
  });
  assert.equal(withLevel.thinkingLevel, "high");
  const without = buildNewSessionRequestBody("/w", {
    toolNames: [],
    selectedModel: null,
    selectedThinkingLevel: null,
  });
  assert.ok(!("thinkingLevel" in without));
});
