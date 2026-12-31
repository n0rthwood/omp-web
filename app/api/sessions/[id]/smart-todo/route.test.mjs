// GET /api/sessions/[id]/smart-todo: journal-only read for the panel.
// Auth (untrusted host), visibility guard, response shape, no-state
// and unknown-session handling. rpc-manager / session-reader /
// web-session-guard are stubbed at their seams; the journal scan is
// real. Individually runnable:
// bun test app/api/sessions/\[id\]/smart-todo/route.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test, afterAll } from "bun:test";

const workDir = mkdtempSync(join(tmpdir(), "omp-get-smart-todo-"));
const journalFile = join(workDir, "sess-get.jsonl");
const fixture = { session: null, blocked: null, resolvePath: journalFile };

const realRpc = await import("@/lib/rpc-manager");
mock.module("@/lib/rpc-manager", () => ({
  ...realRpc,
  getRpcSession: () => fixture.session,
}));
mock.module("@/lib/session-reader", () => ({
  resolveSessionPath: async () => fixture.resolvePath,
}));
mock.module("@/lib/web-session-guard", () => ({
  requireVisibleSession: async () => fixture.blocked,
}));

const { GET } = await import("./route.ts");

afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const TS = (sec) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();

function writeJournal(state) {
  writeFileSync(journalFile, [
    JSON.stringify({ type: "session", version: 3, id: "sess-get", timestamp: TS(0), cwd: workDir }),
    ...(state ? [JSON.stringify({ type: "custom", customType: "smart-todo-state", timestamp: TS(1), data: state })] : []),
  ].join("\n") + "\n");
}

function get(id = "sess-get", host = "localhost") {
  return new Request(`http://${host}/api/sessions/${id}/smart-todo`, { method: "GET", headers: { host } });
}

const params = (id = "sess-get") => ({ params: Promise.resolve({ id }) });

test("GET returns the newest journal state with no-store caching", async () => {
  fixture.blocked = null;
  fixture.resolvePath = journalFile;
  const state = { version: 3, revision: 7, branchId: "br-1", goalId: "g-1", nodes: [{ id: "t0", title: "Goal" }], decisions: [], verdicts: [] };
  writeJournal(state);
  const res = await GET(get(), params());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.deepEqual(body.state, state);
  assert.deepEqual(body.running, []);
  assert.deepEqual(body.earlierVerdicts, []);
  assert.ok(body.history && typeof body.history === "object");
  assert.deepEqual(body.history.totals.nodes, 1);
});

test("GET with no Smart TODO state returns a null-state shape, not an error", async () => {
  writeJournal(null);
  const res = await GET(get(), params());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, null);
  assert.deepEqual(body.running, []);
  assert.ok(body.history);
});

test("GET rejects untrusted hosts and hidden sessions before reading", async () => {
  writeJournal({ version: 3, revision: 1, nodes: [] });
  assert.equal((await GET(get("sess-get", "evil.example"), params())).status, 403);
  fixture.blocked = new Response(JSON.stringify({ error: "hidden" }), { status: 403 });
  const blocked = await GET(get(), params());
  assert.equal(blocked.status, 403);
  assert.deepEqual(await blocked.json(), { error: "hidden" });
  fixture.blocked = null;
});

test("GET returns 404 for an unknown session", async () => {
  fixture.resolvePath = null;
  const res = await GET(get("nope"), params("nope"));
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "Session not found" });
  fixture.resolvePath = journalFile;
});
