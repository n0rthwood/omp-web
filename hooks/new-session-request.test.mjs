// Issue #172 regression: a new session created with an explicit composer pick
// must reach POST /api/agent/new carrying provider+modelId, because that pair
// is what starts the host on the chosen model (`--model`); with no pick the
// request must carry neither, so the server resolves the configured
// `modelRoles.default` rather than a model left over from another conversation.
//
// The serialize tests pin buildNewSessionRequestBody, the single source of that
// POST's body. The wiring test pins the production callsite: the original #172
// failure was ensureNewSession sending a body with no model at all, which a
// helper-only test cannot catch.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildNewSessionRequestBody } from "./useAgentSession.ts";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const ensureSource = source.slice(
  source.indexOf("const ensureNewSession = useCallback"),
  source.indexOf("const uploadSessionFiles = useCallback"),
);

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

test("the real new-session POST is built from the composer pick", () => {
  assert.ok(ensureSource.length > 0, "ensureNewSession must exist");

  // The POST must go through the builder — an inline body is exactly how the
  // pick got dropped in #172.
  assert.match(
    ensureSource,
    /body: JSON\.stringify\(buildNewSessionRequestBody\(newSessionCwd, \{ toolNames, selectedModel, selectedThinkingLevel \}\)\)/,
    "ensureNewSession must build its body with buildNewSessionRequestBody",
  );
  assert.doesNotMatch(
    ensureSource,
    /body: JSON\.stringify\(\{\s*cwd: newSessionCwd/,
    "ensureNewSession must not hand-roll the request body",
  );

  // The pick comes from the user's override ref only. Reading a displayed or
  // remembered default here would leak a previous conversation's model.
  assert.match(
    ensureSource,
    /const selectedModel = newSessionModelOverrideRef\.current;/,
    "the pick must come from newSessionModelOverrideRef",
  );
  assert.match(ensureSource, /if \(selectedModel\) setPendingModel\(selectedModel\);/);
});