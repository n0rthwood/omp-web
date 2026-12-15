import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectRecapReports } from "./idle-recap.ts";
import { agentEndLine, makeRecapHost, openClient, until } from "./idle-recap-fixture.mjs";

const store = await import("../../lib/static-mapping-store.ts");

function isolatedStore() {
  const dir = mkdtempSync(join(tmpdir(), "omp-recap-reports-"));
  return { dir, file: join(dir, "mappings.json"), root: join(dir, "static") };
}

async function withStore(paths, fn) {
  const saved = {
    OMP_WEB_STATIC_MAPPINGS_FILE: process.env.OMP_WEB_STATIC_MAPPINGS_FILE,
    OMP_WEB_STATIC_ROOT: process.env.OMP_WEB_STATIC_ROOT,
    OMP_WEB_MACHINE_ID: process.env.OMP_WEB_MACHINE_ID,
  };
  process.env.OMP_WEB_STATIC_MAPPINGS_FILE = paths.file;
  process.env.OMP_WEB_STATIC_ROOT = paths.root;
  process.env.OMP_WEB_MACHINE_ID = "recap-host";
  globalThis.__ompStaticMappingsCache = undefined;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.__ompStaticMappingsCache = undefined;
  }
}

function createCall(id, operation = "create") {
  return {
    role: "assistant",
    content: [{
      type: "toolCall",
      toolCallId: id,
      toolName: "bash",
      input: {
        command: `printf '%s\\n' '{"command":"${operation}"}' | bun /home/joysort/omp/ompweb/ops/static-content/cli.ts`,
      },
    }],
  };
}

function createResult(id, publicPath, isError = false) {
  return {
    role: "toolResult",
    toolCallId: id,
    isError,
    content: [{ type: "text", text: JSON.stringify({ mapping: { publicPath }, publicPath }) }],
  };
}

async function fireRecap(t, messages) {
  const host = await makeRecapHost(t, { reply: () => "Reports are ready.", messages: messages.length > 0 ? messages : undefined });
  const client = await openClient(host.transport);
  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => client.recaps().length === 1, "report recap frame");
  return { host, client };
}

test("recap lists all active reports stamped to this session, excluding other and expired rows", { timeout: 30000 }, async (t) => {
  const paths = isolatedStore();
  try {
    await withStore(paths, async () => {
      store.createStaticMapping({ id: "report-a", label: "First report", persistent: true, sessionId: "recap-session", projectRoot: "/opt/projects/main" });
      await Bun.sleep(2);
      store.createStaticMapping({ id: "report-b", label: "Second report", persistent: true, sessionId: "recap-session", projectRoot: "/opt/projects/main" });
      store.createStaticMapping({ id: "other-report", label: "Other session", persistent: true, sessionId: "other-session", projectRoot: "/opt/projects/main" });
      store.createStaticMapping({ id: "expired-report", label: "Expired", expiresAt: new Date(Date.now() - 1000).toISOString(), sessionId: "recap-session", projectRoot: "/opt/projects/main" });

      const { host, client } = await fireRecap(t, []);
      assert.deepEqual(client.recaps()[0].reports.map((report) => report.id), ["report-a", "report-b"]);
      assert.equal(client.recaps()[0].reports[0].publicPath, "/static/recap-host/report-a/index.html");
      assert.match(host.calls[0].promptText, /Published reports from this session:/);
      assert.match(host.calls[0].promptText, /First report: \/static\/recap-host\/report-a\/index\.html/);
    });
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("journal fallback recovers legacy create output but ignores list output and errored results", { timeout: 30000 }, async (t) => {
  const paths = isolatedStore();
  try {
    await withStore(paths, async () => {
      const legacy = store.createStaticMapping({ id: "legacy-report", label: "Legacy report", persistent: true, projectRoot: "/opt/projects/main" });
      const listed = store.createStaticMapping({ id: "listed-report", label: "Listed report", persistent: true, projectRoot: "/opt/projects/main" });
      const errored = store.createStaticMapping({ id: "errored-report", label: "Errored report", persistent: true, projectRoot: "/opt/projects/main" });
      const messages = [
        createCall("create-legacy"),
        createResult("create-legacy", legacy && store.toStaticMapping(legacy).publicPath),
        createCall("list-other", "list"),
        createResult("list-other", store.toStaticMapping(listed).publicPath),
        createCall("create-error"),
        createResult("create-error", store.toStaticMapping(errored).publicPath, true),
      ];
      const { client } = await fireRecap(t, messages);
      assert.deepEqual(client.recaps()[0].reports.map((report) => report.id), ["legacy-report"]);
    });
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("report metadata stays with buffered recap redelivery", { timeout: 30000 }, async (t) => {
  const paths = isolatedStore();
  try {
    await withStore(paths, async () => {
      const mapping = store.createStaticMapping({ id: "buffered-report", label: "Buffered report", persistent: true, sessionId: "recap-session", projectRoot: "/opt/projects/main" });
      const { host, client } = await fireRecap(t, []);
      client.send({ type: "recap_redeliver", id: "reports-redeliver" });
      await until(() => client.response("reports-redeliver") !== undefined, "reports redelivery response");
      assert.deepEqual(client.recaps()[1].reports, [{
        id: mapping.id,
        label: "Buffered report",
        publicPath: store.toStaticMapping(mapping).publicPath,
        createdAt: mapping.createdAt,
      }]);
      assert.equal(host.calls.length, 1);
    });
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("report recovery only admits create tool calls for the current transcript", async () => {
  const paths = isolatedStore();
  try {
    await withStore(paths, async () => {
      const mapping = store.createStaticMapping({ id: "direct-report", persistent: true, projectRoot: "/opt/projects/main" });
      const reports = collectRecapReports({
        sessionId: "recap-session",
        messages: [
          createCall("list-only", "list"),
          createResult("list-only", store.toStaticMapping(mapping).publicPath),
        ],
      });
      assert.deepEqual(reports, []);
    });
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});
