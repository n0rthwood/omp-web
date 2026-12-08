import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentCommandError, apiErrorMessage, isPromptRejectedError, requestRecapRedelivery, sendAgentCommand } = await jiti.import("./agent-client.ts");

test("agent command HTTP rejections are distinguishable from transport failures", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => new Response(
    JSON.stringify({
      error: "Authentication failed",
      code: "prompt_rejected",
      accepted: false,
    }),
    { status: 500, headers: { "Content-Type": "application/json" } },
  );

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => {
      assert.equal(error instanceof AgentCommandError, true);
      assert.equal(error.status, 500);
      assert.equal(error.message, "Authentication failed");
      assert.equal(error.code, "prompt_rejected");
      assert.equal(error.accepted, false);
      assert.equal(isPromptRejectedError(error), true);
      return true;
    },
  );

  const transportError = new TypeError("connection reset");
  globalThis.fetch = async () => {
    throw transportError;
  };

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => {
      assert.equal(error, transportError);
      assert.equal(error instanceof AgentCommandError, false);
      assert.equal(isPromptRejectedError(error), false);
      return true;
    },
  );
});

test("only an explicit negative prompt acknowledgement is definitive", () => {
  assert.equal(
    isPromptRejectedError(new AgentCommandError("proxy failure", 502)),
    false,
  );
  assert.equal(
    isPromptRejectedError(new AgentCommandError("generic API failure", 500, "internal_error", false)),
    false,
  );
});

test("api error messages prefer the server's reason over the bare status (#83)", () => {
  assert.equal(
    apiErrorMessage(500, { error: "SQLiteError: database disk image is malformed" }),
    "SQLiteError: database disk image is malformed",
  );
  assert.equal(apiErrorMessage(400, { error: "Directory does not exist: /nope" }), "Directory does not exist: /nope");
  assert.equal(apiErrorMessage(502, {}), "HTTP 502");
  assert.equal(apiErrorMessage(500, null), "HTTP 500");
  assert.equal(apiErrorMessage(400, { error: "" }), "HTTP 400");
  assert.equal(apiErrorMessage(500, { error: 42 }), "HTTP 500");
});

test("requestRecapRedelivery posts the mount handshake and reports whether the host held a recap (#175)", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const requests = [];
  let data = { delivered: true };
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  assert.equal(await requestRecapRedelivery("sess 1"), true);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/api\/agent\/sess%201$/);
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(requests[0].body, { type: "recap_redeliver" });

  data = { delivered: false };
  assert.equal(await requestRecapRedelivery("sess-1"), false, "nothing buffered");
  data = null;
  assert.equal(await requestRecapRedelivery("sess-1"), false, "an old host's empty reply is not a delivery");

  // An older host answers "Unsupported command": the helper rejects, callers swallow it.
  globalThis.fetch = async () => new Response(
    JSON.stringify({ error: "Unsupported command: recap_redeliver" }),
    { status: 500, headers: { "Content-Type": "application/json" } },
  );
  await assert.rejects(requestRecapRedelivery("sess-1"), AgentCommandError);
});
