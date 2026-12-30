import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildIsolatedHome } from "../../../lib/live-verification/harness-support.mjs";
import { fixture, started, tick } from "./fixture.mjs";
import { agentReadDelivery, jobDeliveries, parseEnvelopes, textDeliveries } from "../src/dispatch.ts";
import { applyVerdict, DEFAULT_LIMITS, mutate, mutateInternal, syncGoal } from "../src/state.ts";
import { ledgerMaterials } from "../src/render.ts";

// The three defects of the first live run (#209). All data here is synthetic.
//   live#1  a background child's report reaches the parent through `wait` /
//           `read agent://` / `read proc://`, not only as an `async-result`
//           message, and must land on the bound node exactly once.
//   live#2  see stop-second-opinion.test.mjs.
//   live#3  the goal objective and the owner's first message are one ledger
//           call, and a restated requirement is not added.

/** Already-committed native goal, journalled (fresh native goals go
 *  through onboarding; these tests pin ledger-call mechanics). */
async function seedNativeState(f, id, objective) {
  f.entries.push({ type: "custom", customType: "smart-todo-state", data: syncGoal(undefined, { id, objective, status: "active" }) });
  await f.emit("session_switch");
}
const REPORT = (name, extra = "") => [
  "## Result", `${name}: measured on the board.`,
  "## Evidence", "bench.log, three runs",
  "## Method", "Timed the pipeline end to end.",
  "## Caveats and unverified", `- ${name} was only run for 60 s`,
  "## Discovered must-do work", `- Calibrate the camera used by ${name}`,
  "## Details", `nothing further${extra}`,
].join("\n");
const envelope = (id, body, { status = "completed", tag = "output", extra = "" } = {}) =>
  `<task-result id="${id}" agent="task" status="${status}" model="stub/x" duration="5m3s">\n${extra}<${tag}${tag === "preview" ? ` full-output="agent://${id}"` : ""}>\n${body}\n</${tag}>\n</task-result>`;
/** A `JobSnapshot` row as SDK `snapshotJobs` builds it. */
const job = (id, status, fields = {}) => ({ id, type: "task", status, label: id, durationMs: 1000, agentUrlId: id, ...fields });
/** The text `buildJobResult` renders for a `wait`. */
const waitText = rows => [
  `## Completed (${rows.length})`, "",
  ...rows.flatMap(row => [`### ${row.id} [task] — ${row.status}`, `Label: ${row.id}`, "Delivery: delivered by this wait — it finished while you were waiting.", ...(row.resultText ? ["```", row.resultText, "```"] : []), ...(row.errorText ? [`Error: ${row.errorText}`] : []), ""]),
].join("\n");

const TREE = [
  { ref: "a", title: "Audit the data", purpose: "Know whether the splits leak" },
  { ref: "b", title: "Benchmark the board", purpose: "Know whether it is fast enough" },
];
const JUDGE = {
  ledger: () => ({ reasoning: "The owner wants it shipped.", add: [{ text: "The port ships", quote: "Ship the Jetson port" }], modify: [], waive: [], answers: [] }),
  triage: user => ({ reasoning: "Needed.", candidates: [...user.matchAll(/^(t\d+(?:\.\d+)*): /gm)].map(m => ({ id: m[1], verdict: "required", reasoning: "The goal depends on it.", purpose: "The result cannot be trusted without it", acceptance: "Done and recorded" })) }),
  acceptance: () => ({ achieved: false, method_ok: true, reasoning: "The follow-up is still open.", quotes: [], gaps: [] }),
  stop: () => ({ verdict: "continue", reasoning: "Work is open.", gaps: [], decisions: [], next: "Go on." }),
};

/** A running session with two background children bound to t1 and t2. */
async function dispatched(options = {}) {
  const f = await started({ judge: (kind, user) => (options.judge ?? JUDGE)[kind]?.(user), settings: options.settings ?? {} }, "Ship the Jetson port", TREE);
  f.setIdle(false);
  await f.emit("agent_start");
  await tick(12);
  await f.emit("turn_start");
  const input = { context: "shared", tasks: [{ name: "AuditA", agent: "task", task: "node:t1 audit", solutionSpace: "" }, { name: "BenchB", agent: "task", task: "node:t2 bench", solutionSpace: "" }] };
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c1", input });
  const spawned = await f.emit("tool_result", {
    toolName: "task", toolCallId: "c1", input: call.input, isError: false, content: [{ type: "text", text: "Spawned 2 background agents using task." }],
    details: { results: [], progress: [{ index: 0, id: "AuditA" }, { index: 1, id: "BenchB" }], async: { state: "running", jobId: "AuditA", type: "task" } },
  });
  const wait = (rows, { details = true, id = `w${f.entries.length}` } = {}) => f.emit("tool_result", {
    toolName: "wait", toolCallId: id, input: {}, isError: false, content: [{ type: "text", text: waitText(rows) }],
    details: details ? { op: "wait", meta: { source: { type: "report", value: "background jobs snapshot" } }, jobs: rows } : undefined,
  });
  const read = (path, text, details = {}) => f.emit("tool_result", {
    toolName: "read", toolCallId: `r${f.entries.length}`, input: { path }, isError: false, content: [{ type: "text", text }],
    details: { contentType: "text/markdown", rowPrefixes: false, meta: { source: { type: "internal", value: path } }, ...details },
  });
  const node = id => f.state().nodes.find(n => n.id === id);
  const judged = kind => f.calls.filter(c => c.kind === kind);
  return { f, spawned, wait, read, node, judged };
}
const stopEvent = text => ({
  messages: [], turn_id: 0, session_id: "s", stop_hook_active: false, signal: new AbortController().signal,
  last_assistant_message: { role: "assistant", content: [{ type: "text", text }] },
});
const status = f => f.statuses.at(-1)?.[1] ?? "";

// ---------------------------------------------------------------------------
// live#1: real session
// ---------------------------------------------------------------------------

function sdkBun() {
  const newEnough = version => {
    const [major, minor, patch] = version.split(".").map(Number);
    return major > 1 || (major === 1 && (minor > 3 || (minor === 3 && patch >= 14)));
  };
  if (newEnough(Bun.version)) return process.execPath;
  for (const candidate of [process.env.BUN_INSTALL && join(process.env.BUN_INSTALL, "bin", "bun"), join(homedir(), ".bun", "bin", "bun")]) {
    if (!candidate || !existsSync(candidate)) continue;
    const probe = Bun.spawnSync([candidate, "--version"]);
    if (probe.exitCode === 0 && newEnough(probe.stdout.toString().trim())) return candidate;
  }
  return process.execPath;
}

test("live#1 real isolated AgentSession: background children consumed through wait, the async delivery, read agent:// and a cancel each land on their bound node once", { timeout: 120000 }, async () => {
  const home = buildIsolatedHome("smart-todo-wait");
  const resultFile = join(home.home, "result.json");
  try {
    const proc = Bun.spawn({
      cmd: [sdkBun(), "run", join(import.meta.dir, "session-wait.mjs"), resultFile],
      cwd: home.cwd,
      env: { HOME: home.home, PATH: process.env.PATH ?? "" },
      stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 100000);
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    assert.equal(exitCode, 0, stderr.slice(-4000));
    const result = JSON.parse(readFileSync(resultFile, "utf8"));

    // 1. Background spawn → consumed via the `wait` tool → report on the bound
    //    node → a candidate from the discovery → triage (and acceptance) queued.
    const wait = result.wait;
    assert.deepEqual(wait.asyncSpawn, [true], "the task tool spawned background jobs");
    assert.equal(wait.deliveredByWait, 2, "both results reached the parent as `wait` tool results");
    assert.equal(wait.asyncResultMessages, 0, "and never as an async-result message");
    assert.deepEqual(wait.reports, [["t1", "ProbeA", "ProbeA: the probe ran to the end.", false], ["t2", "ProbeB", "ProbeB: the probe ran to the end.", false]]);
    assert.deepEqual(wait.harvested, [["t1", "proposed"], ["t2", "proposed"]], "each discovery became a candidate and the triage verdict was applied");
    assert.deepEqual(wait.judged, ["acceptance", "acceptance", "ledger", "triage", "triage"]);
    assert.equal(wait.triageSawReport, true, "the judge read the whole report");
    assert.equal(wait.noteToModel, true, "the main model was told where each report went");
    assert.deepEqual(wait.dispatch.jobs, {});
    assert.deepEqual(Object.entries(wait.dispatch.done).map(([id, row]) => [id, row.node, row.state]).sort(), [["ProbeA", "t1", "stored"], ["ProbeB", "t2", "stored"]]);

    // 2. The turn ends while the child runs: the SDK holds the run for its
    //    job (agent_pause, wake sources) and emits no session_stop, so no stop
    //    judge call and no continuation is spent; the async-result follow-up
    //    then delivers the report.
    const delivered = result.delivered;
    assert.deepEqual(delivered.whileRunning, { stopCalls: 0, wake: 1, pauses: 1, ends: 0, continuations: 0 });
    assert.equal(delivered.asyncResultMessages, 1);
    assert.equal(delivered.waitCalls, 0);
    assert.deepEqual(delivered.reports, [["t1", "ProbeC", "ProbeC: the probe ran to the end."]]);
    assert.deepEqual(delivered.harvested, [["t1", "proposed"]]);
    assert.ok(delivered.stopSawReports.length > 0 && delivered.stopSawReports.every(n => n === 1), "the stop judge only ran once the report was on the map");

    // 3. `read agent://<id>` delivers the whole output; the copy the SDK
    //    delivers afterwards is the same report and changes nothing. A child
    //    cancelled through proc://<id>/kill is a failed report on its node.
    const read = result.read;
    assert.equal(read.readDelivered, 1);
    assert.ok(read.laterCopies >= 1, "the same result reached the parent a second time");
    assert.equal(read.storedOnce, 1, "one triage: the report was harvested exactly once");
    assert.equal(read.acceptanceCalls, 1, "the cancelled child is not judged");
    assert.deepEqual(read.t1, ["ProbeD", false]);
    assert.equal(read.killStatus, "cancelled");
    assert.deepEqual(read.t2, { failed: true, status: "in_progress", result: "The subagent was cancelled." });
    assert.deepEqual(read.harvested, ["t1"], "nothing is harvested from a cancelled run");
    assert.equal(read.failNote, true);
    assert.deepEqual(Object.entries(read.dispatch.done).map(([id, row]) => [id, row.node, row.state]).sort(), [["ProbeD", "t1", "stored"], ["ProbeE", "t2", "failed"]]);
  } finally {
    rmSync(home.home, { recursive: true, force: true });
    rmSync(home.cwd, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// live#1: synthetic results
// ---------------------------------------------------------------------------

test("live#1 parsing: structured job rows, text-only job reports, a cut envelope, agent:// reads", () => {
  const rows = [job("A", "completed", { resultText: `${envelope("A", "## Result\nok")}\n\nA is now idle — message it via \`write agent://A\`` }), job("B", "failed", { errorText: "provider error 500" }), job("C", "running"), { id: "sh1", type: "bash", status: "completed", resultText: "exit 0" }];
  assert.deepEqual(jobDeliveries({ op: "wait", jobs: rows }), {
    deliveries: [{ ids: ["A"], status: "completed", output: "## Result\nok" }, { ids: ["B"], status: "failed", error: "provider error 500" }],
    running: ["C"],
  });
  // The job id differs from the agent id (a collided job id is suffixed): both name the child.
  assert.deepEqual(jobDeliveries({ job: job("A-2", "completed", { agentUrlId: "A", resultText: envelope("A", "x") }) }).deliveries[0].ids, ["A-2", "A"]);
  assert.deepEqual(jobDeliveries(undefined), { deliveries: [], running: [] });

  const text = waitText([job("A", "completed", { resultText: envelope("A", "## Result\nok") }), job("B", "cancelled"), job("D", "failed", { errorText: "boom" })]);
  assert.deepEqual(textDeliveries(text), [
    { ids: ["A"], status: "completed", output: "## Result\nok" },
    { ids: ["B"], status: "cancelled" },
    { ids: ["D"], status: "failed", error: "boom" },
  ]);

  // A carrier that cut the text mid-envelope: what is there is a preview.
  const cut = `<task-result id="A" agent="task" status="completed" duration="1s">\n<output>\n## Result\nhalf of the`;
  assert.deepEqual(parseEnvelopes(cut), [{ id: "A", status: "completed", output: "## Result\nhalf of the", preview: true, fullOutput: "agent://A" }]);
  const failed = parseEnvelopes(envelope("A", "partial", { status: "failed (exit 1)", extra: "<error>stream closed</error>\n" }));
  assert.deepEqual(failed, [{ id: "A", status: "failed (exit 1)", output: "partial", error: "stream closed" }]);
  assert.equal(textDeliveries(envelope("A", "x", { status: "cancelled", extra: "<abort-reason>killed by the parent</abort-reason>\n" }))[0].error, "killed by the parent");

  const meta = url => ({ meta: { source: { type: "internal", value: url } } });
  assert.deepEqual(agentReadDelivery("agent://A", "## Result\nok\n", meta("agent://A")), { ids: ["A"], status: "completed", output: "## Result\nok" });
  assert.deepEqual(agentReadDelivery("agent://A", "## Result\nok", { ...meta("agent://A"), truncation: { lines: 10 } }), { ids: ["A"], status: "completed", output: "## Result\nok", preview: true, fullOutput: "agent://A" });
  // Not the whole output of a finished run.
  assert.equal(agentReadDelivery("agent://A", "# A (running)\n\nNo final output yet: `agent://A` shows progress until the run publishes its output.\n\n## Latest assistant text\n\n## Result\nnot yet", meta("agent://A")), undefined);
  assert.equal(agentReadDelivery("agent://A", "> `A` is running a newer turn. The output below is from its PREVIOUS run (published 3m ago), not the current one.\n## Result\nold", meta("agent://A")), undefined);
  assert.equal(agentReadDelivery("agent://A/report", "ok", meta("agent://A")), undefined);
  assert.equal(agentReadDelivery("agent://A:1-20", "ok", meta("agent://A")), undefined);
  assert.equal(agentReadDelivery("history://A", "ok", meta("history://A")), undefined);
  assert.equal(agentReadDelivery("/tmp/file.md", "## Result\nok", {}), undefined);
});

test("live#1 wait: two results in one wait land on their own nodes, with candidates, triage and acceptance, and a note to the model", async () => {
  const { f, spawned, wait, node, judged } = await dispatched();
  assert.match(spawned.additionalContext, /Background work is bound to t1, t2/);
  assert.match(status(f), /reports 0\/2/, "the footer shows the dispatches before any report");
  const out = await wait([
    job("AuditA", "completed", { resultText: `${envelope("AuditA", REPORT("AuditA"))}\n\nAuditA is now idle` }),
    job("BenchB", "completed", { resultText: envelope("BenchB", REPORT("BenchB")) }),
  ]);
  assert.match(out.additionalContext, /\[Smart TODO\] Report from AuditA stored on t1\./);
  assert.match(out.additionalContext, /\[Smart TODO\] Report from BenchB stored on t2\./);
  assert.match(out.additionalContext, /New candidates from its caveats and discoveries/);
  assert.deepEqual([node("t1").report.agentId, node("t1").report.result, node("t1").report.ref.startsWith("w")], ["AuditA", "AuditA: measured on the board.", true]);
  assert.equal(node("t2").report.result, "BenchB: measured on the board.");
  assert.deepEqual(f.state().nodes.filter(n => n.origin === "report").map(n => n.sourceNodeId).sort(), ["t1", "t1", "t2", "t2"]);
  await tick(20);
  assert.equal(judged("triage").length, 2);
  assert.equal(judged("acceptance").length, 2);
  assert.match(judged("triage")[0].user, /bench\.log, three runs/, "the judge reads the whole report");
  assert.ok(f.state().nodes.filter(n => n.origin === "report").every(n => n.status === "proposed"));
  assert.match(status(f), /reports 2\/2/);
  assert.deepEqual(f.entries.filter(e => e.customType === "smart-todo-dispatch").at(-1).data, {
    jobs: {}, done: { AuditA: { node: "t1", state: "stored", hash: f.entries.filter(e => e.customType === "smart-todo-dispatch").at(-1).data.done.AuditA.hash }, BenchB: { node: "t2", state: "stored", hash: f.entries.filter(e => e.customType === "smart-todo-dispatch").at(-1).data.done.BenchB.hash } },
  });
});

test("live#1 wait without details: the envelopes of the text are read; the same result delivered again (async-result, read proc://, read agent://) changes nothing", async () => {
  const { f, wait, read, node, judged } = await dispatched();
  const row = job("AuditA", "completed", { resultText: envelope("AuditA", REPORT("AuditA")) });
  const out = await wait([row], { details: false });
  assert.match(out.additionalContext, /Report from AuditA stored on t1/);
  await tick(20);
  const revision = f.state().revision;
  const calls = f.calls.length;
  // The same job again, every other way the SDK can hand it over.
  assert.equal(await wait([job("AuditA", "completed")]), undefined, "already delivered: no output in this copy");
  await f.emit("message_end", { message: { role: "custom", customType: "async-result", content: `<system-notice>\nBackground job AuditA has completed.\n${envelope("AuditA", REPORT("AuditA"))}\n</system-notice>`, details: { jobs: [{ jobId: "AuditA", type: "task", status: "completed", agentId: "AuditA" }] } } });
  assert.equal(await f.emit("tool_result", { toolName: "read", toolCallId: "p1", input: { path: "proc://AuditA" }, isError: false, content: [{ type: "text", text: "AuditA [task] — completed — AuditA" }], details: { proc: { job: row, log: row.resultText } } }), undefined);
  assert.equal(await read("agent://AuditA", `${REPORT("AuditA")}\n`), undefined);
  await tick(20);
  assert.equal(f.state().revision, revision, "stored exactly once");
  assert.equal(f.calls.length, calls, "and judged exactly once");
  assert.equal(judged("triage").length, 1);
  assert.equal(node("t2").report, undefined);
  assert.match(status(f), /reports 1\/2/);
});

test("live#1 a failed child and a cancelled child are recorded as failed reports: not accepted, not judged, the model is told", async () => {
  const { f, wait, node, judged } = await dispatched();
  const out = await wait([
    job("AuditA", "failed", { resultText: envelope("AuditA", "## Result\nGot halfway.\n## Caveats and unverified\n- half a caveat", { status: "failed (exit 1)", extra: "<error>provider stream error</error>\n" }) }),
    job("BenchB", "cancelled"),
  ]);
  assert.match(out.additionalContext, /The subagent from AuditA bound to t1 FAILED: "provider stream error"\./);
  assert.match(out.additionalContext, /recorded on t1 as a failed report: t1 is NOT accepted/);
  assert.match(out.additionalContext, /dispatch the work again with task \(name node:t1 in the assignment\)/);
  assert.match(out.additionalContext, /The subagent from BenchB bound to t2 was CANCELLED\./);
  assert.equal(node("t1").report.failed, true);
  assert.match(node("t1").report.result, /^The subagent failed: provider stream error\. Output before it stopped: Got halfway\./);
  assert.equal(node("t1").status, "in_progress", "the node stays open");
  assert.deepEqual([node("t2").report.failed, node("t2").report.result], [true, "The subagent was cancelled."]);
  assert.deepEqual(f.state().nodes.filter(n => n.origin === "report"), [], "nothing is harvested from a failed run");
  await tick(20);
  assert.equal(judged("triage").length + judged("acceptance").length, 0);
  assert.match(status(f), /reports 0\/2 \(2 failed\)/);
  assert.match((await f.tool({ op: "view" })).content[0].text, /t1 "Audit the data".*\[report FAILED: not a result\]/);
  // The same failure reported again is not a second record.
  const revision = f.state().revision;
  assert.equal(await wait([job("BenchB", "cancelled")]), undefined);
  assert.equal(f.state().revision, revision);
});

test("live#1 a preview in wait is stored as incomplete; the whole output read from agent:// replaces it and is judged once", async () => {
  const { f, wait, read, node, judged } = await dispatched();
  const head = "## Result\nAuditA: measured on the board.\n## Evidence\nbench.log, three";
  const first = await wait([job("AuditA", "completed", { resultText: envelope("AuditA", head, { tag: "preview" }) })]);
  assert.match(first.additionalContext, /The report from AuditA for t1 is INCOMPLETE/);
  assert.match(first.additionalContext, /read the full output \(agent:\/\/AuditA\)/);
  assert.equal(node("t1").report.incomplete, true);
  await tick(20);
  assert.equal(judged("triage").length + judged("acceptance").length, 0, "a head is not judged");
  assert.match(status(f), /reports 0\/2 \(1 incomplete, 1 NOT stored\)/);
  // The running child's progress view is not a report.
  assert.equal(await read("agent://BenchB", "# BenchB (running)\n\nNo final output yet: `agent://BenchB` shows progress until the run publishes its output.\n\n## Latest assistant text\n\n## Result\nnot a result"), undefined);
  assert.equal(node("t2").report, undefined);
  // Another preview of the same child is no better than the first.
  assert.equal(await wait([job("AuditA", "completed", { resultText: envelope("AuditA", `${head} runs`, { tag: "preview" }) })]), undefined);
  const full = await read("agent://AuditA", REPORT("AuditA", "\n".padEnd(9000, "x")));
  assert.match(full.additionalContext, /Report from AuditA stored on t1\./);
  assert.equal(node("t1").report.incomplete, undefined);
  assert.deepEqual(node("t1").report.caveats, ["AuditA was only run for 60 s"]);
  await tick(20);
  assert.equal(judged("triage").length, 1);
  assert.equal(judged("acceptance").length, 1);
  assert.match(status(f), /reports 1\/2$|reports 1\/2 /);
  assert.doesNotMatch(status(f), /incomplete|NOT stored/);
});

test("live#1 stop self-check: a bound child that finished without its report on the map makes the continue-context ask for smart_todo report, once", async () => {
  const { f, wait, judged } = await dispatched();
  // The job list says both finished; neither result carried the output.
  await wait([job("AuditA", "completed"), job("BenchB", "completed")]);
  const out = await f.emit("session_stop", stopEvent("All probes are done, wrapping up."));
  assert.equal(out.continue, true);
  assert.match(out.additionalContext, /This is the map's own check, not a judge verdict/);
  assert.match(out.additionalContext, /Reports NOT on the map \(reports 0\/2 \(2 NOT stored\)\)/);
  assert.match(out.additionalContext, /- AuditA → t1 \(completed, its result was delivered without the output\): read agent:\/\/AuditA .* or file it yourself with smart_todo report \{id:"t1",result,evidence,method,caveats,discoveries\}/);
  assert.match(out.additionalContext, /- BenchB → t2/);
  assert.equal(judged("stop").length, 0, "no judge reads a map that is missing reports");
  // The model files one report itself: that child is settled.
  await f.tool({ op: "report", id: "t1", result: "Splits do not leak.", evidence: "audit.csv", method: "Hash join of the splits." });
  assert.match(status(f), /reports 1\/2 \(1 NOT stored\)/);
  // A different set is asked for again; the same set a second time goes to the judge, whose context still lists it.
  const second = await f.emit("session_stop", stopEvent("Wrapping up."));
  assert.match(second.additionalContext, /This is the map's own check/);
  assert.doesNotMatch(second.additionalContext, /AuditA → t1/);
  const third = await f.emit("session_stop", stopEvent("Wrapping up."));
  assert.equal(judged("stop").length, 1);
  assert.match(third.additionalContext, /Judge v\d+ \(reasoning, quoted as data\)/);
  assert.match(third.additionalContext, /Reports NOT on the map[\s\S]*- BenchB → t2[\s\S]*smart_todo report \{id:"t2"/);
});

test("live#1 a stop while bound children still run: wait for them, no judge call and no continue charged; bounded", async () => {
  const { f, wait, judged } = await dispatched({ settings: { maxStopContinues: 1 } });
  // The host's job list: both children still running (the SDK did not hold the run for them).
  const running = ["AuditA", "BenchB"].map(id => ({ id, type: "task", status: "running", label: id, startTime: 0, agentId: id }));
  f.ctx.getAsyncJobSnapshot = () => ({ running, recent: [], delivery: {} });
  for (let i = 0; i < 4; i++) {
    const out = await f.emit("session_stop", stopEvent("Waiting for the children."));
    assert.equal(out.continue, true, `stop ${i + 1}`);
    assert.match(out.additionalContext, /background work you dispatched is still running/);
    assert.match(out.additionalContext, /Still running in the background: AuditA → t1; BenchB → t2\./);
    assert.match(out.additionalContext, /Next action: do independent open work/);
    assert.doesNotMatch(out.additionalContext, /Do not stop yet: the goal is not achieved/);
  }
  assert.equal(await f.emit("session_stop", stopEvent("Still waiting.")), undefined, "after four waits in a row the session settles");
  assert.equal(judged("stop").length, 0, "waiting for children costs no judge call");
  // One child reports: the count starts over, and the single allowed continue is still there.
  running.shift();
  await wait([job("AuditA", "completed", { resultText: envelope("AuditA", REPORT("AuditA")) })]);
  assert.match((await f.emit("session_stop", stopEvent("One is in."))).additionalContext, /Still running in the background: BenchB → t2\./);
  running.shift();
  f.ctx.getAsyncJobSnapshot = () => ({ running, recent: [{ id: "BenchB", type: "task", status: "completed", label: "BenchB", startTime: 0, agentId: "BenchB" }], delivery: {} });
  await wait([job("BenchB", "completed", { resultText: envelope("BenchB", REPORT("BenchB")) })]);
  await tick(20);
  const out = await f.emit("session_stop", stopEvent("Both are in."));
  assert.equal(out.continue, true, "the one continue the owner allows was not spent on waiting");
  assert.match(out.additionalContext, /Do not stop yet: the goal is not achieved/);
  assert.equal(judged("stop").length, 1);
  assert.equal(await f.emit("session_stop", stopEvent("Both are in.")), undefined, "and now it is spent");
});

test("live#1 the host's job list names a finished child whose result never arrived; a run start shows the report count", async () => {
  const { f } = await dispatched();
  f.ctx.getAsyncJobSnapshot = () => ({ running: [{ id: "BenchB", type: "task", status: "running", label: "BenchB", startTime: 0, agentId: "BenchB" }], recent: [{ id: "AuditA", type: "task", status: "completed", label: "AuditA", startTime: 0, endTime: 5, agentId: "AuditA" }], delivery: {} });
  const out = await f.emit("session_stop", stopEvent("Done."));
  assert.match(out.additionalContext, /- AuditA → t1 \(completed, its result never reached the map\)/);
  assert.match(out.additionalContext, /Still running in the background: BenchB → t2\./);
  await f.emit("agent_end", { messages: [] });
  // The next run start: one position line with the count, and what is owed.
  const injected = await f.emit("before_agent_start", { reason: "prompt", prompt: "Continue working toward the active goal.", systemPrompt: [] });
  assert.match(injected.message.content, /reports 0\/2 \(1 running, 1 NOT stored\)/);
  assert.match(injected.message.content, /Reports NOT on the map/);
});

test("live#1 a reload keeps the bookkeeping: a result delivered again after a rebuild is still the same report", async () => {
  const { f, wait } = await dispatched();
  await wait([job("AuditA", "completed", { resultText: envelope("AuditA", REPORT("AuditA")) })]);
  await tick(20);
  await f.emit("session_branch");
  f.setIdle(false);
  await f.emit("agent_start");
  await f.emit("turn_start");
  const revision = f.state().revision;
  assert.equal(await wait([job("AuditA", "completed", { resultText: envelope("AuditA", REPORT("AuditA")) })]), undefined);
  assert.equal(f.state().revision, revision);
  const out = await wait([job("BenchB", "completed", { resultText: envelope("BenchB", REPORT("BenchB")) })]);
  assert.match(out.additionalContext, /Report from BenchB stored on t2/);
  assert.match(status(f), /reports 2\/2/);
});

test("live#1 an inline (foreground) task result counts as a stored dispatch", async () => {
  const f = await started({ settings: { judgeTokenBudget: 0 } }, "Ship the Jetson port", TREE);
  const call = await f.emit("tool_call", { toolName: "task", toolCallId: "c9", input: { agent: "task", task: "node:t1 audit", solutionSpace: "" } });
  await f.emit("tool_result", { toolName: "task", toolCallId: "c9", input: call.input, isError: false, content: [], details: { results: [{ index: 0, id: "Ada", exitCode: 0, output: REPORT("Ada") }] } });
  assert.match(status(f), /reports 1\/1/);
  const failed = await f.emit("tool_call", { toolName: "task", toolCallId: "c10", input: { agent: "task", task: "node:t2 bench", solutionSpace: "" } });
  const out = await f.emit("tool_result", { toolName: "task", toolCallId: "c10", input: failed.input, isError: false, content: [], details: { results: [{ index: 0, id: "Bo", exitCode: 1, error: "out of memory", output: "" }] } });
  assert.match(out.additionalContext, /The subagent from Bo bound to t2 FAILED: "out of memory"/);
  assert.equal(f.state().nodes.find(n => n.id === "t2").report.failed, true);
  assert.match(status(f), /reports 1\/2 \(1 failed\)/);
});

// ---------------------------------------------------------------------------
// live#3: duplicate requirements
// ---------------------------------------------------------------------------

const OBJECTIVE = "Make the detector run on the Jetson and keep x86 working";

test("live#3 the goal objective and the owner's first message are read in ONE ledger call", async () => {
  const ledger = kind => (kind === "ledger" ? {
    reasoning: "Two demands, said twice.",
    add: [{ text: "The detector runs on the Jetson", quote: "run on the Jetson" }, { text: "x86 keeps working", quote: "x86 still has to work" }],
    modify: [], waive: [], answers: [],
  } : undefined);
  const f = fixture({ judge: ledger });
  await f.emit("session_start");
  await seedNativeState(f, "g", OBJECTIVE);
  await tick(12);
  assert.equal(f.calls.length, 0, "no owner message and no run yet: the goal-only seed is held");
  await f.prompt("Get the detector going on the Jetson; x86 still has to work.");
  await tick(12);
  assert.equal(f.calls.length, 1, "one call, not one for the goal and one for the message");
  assert.match(f.calls[0].user, /Goal objective \(the owner's words\) =====\nMake the detector run on the Jetson and keep x86 working/);
  assert.match(f.calls[0].user, /Owner message =====\nGet the detector going on the Jetson; x86 still has to work\./);
  // The quote's own document is the requirement's source.
  assert.deepEqual(f.state().requirements.map(r => [r.id, r.quote, r.source.kind]), [["R1", "run on the Jetson", "goal"], ["R2", "x86 still has to work", "owner_message"]]);
  // A later message is its own call and sees the ledger.
  await f.emit("agent_end", { messages: [] });
  await f.prompt("Also write the report in Chinese.");
  await tick(12);
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(f.calls[1].user, /Goal objective/);
  assert.match(f.calls[1].user, /Current requirements =====\nR1 \[open\] The detector runs on the Jetson/);
});

test("live#3 a prompt the host did not announce still shares its ledger call with the goal; a run without any owner message seeds from the goal alone", async () => {
  const ledger = kind => (kind === "ledger" ? { reasoning: "x", add: [{ text: "The detector runs on the Jetson", quote: "run on the Jetson" }], modify: [], waive: [], answers: [] } : undefined);
  const f = fixture({ judge: ledger });
  await f.emit("session_start");
  await seedNativeState(f, "g", OBJECTIVE);
  // No `input` event: the run start cannot tell whose prompt this is.
  await f.emit("before_agent_start", { reason: "prompt", prompt: "Please run on the Jetson.", systemPrompt: [] });
  await f.emit("agent_start");
  await tick(12);
  assert.equal(f.calls.length, 0, "the seed waits for the message of this run");
  const message = { role: "user", content: "Please run on the Jetson." };
  f.entries.push({ type: "message", message });
  await f.emit("message_end", { message });
  await tick(12);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].user, /Goal objective \(the owner's words\)/);
  assert.match(f.calls[0].user, /Owner message =====\nPlease run on the Jetson\./);

  const g = fixture({ judge: ledger });
  await g.emit("session_start");
  await seedNativeState(g, "g", OBJECTIVE);
  await g.emit("before_agent_start", { reason: "prompt", prompt: "Continue working toward the active goal.", systemPrompt: [] });
  await g.emit("agent_start");
  await tick(12);
  assert.equal(g.calls.length, 0);
  // The model answers and no owner message came: the goal alone seeds the ledger.
  await g.emit("assistant_message", { message: { role: "assistant", content: [{ type: "text", text: "On it." }] } });
  await tick(12);
  assert.equal(g.calls.length, 1);
  assert.match(g.calls[0].user, /Goal objective \(the owner's words\)/);
  assert.doesNotMatch(g.calls[0].user, /Owner message/);
});

test("live#3 the ledger prompt shows the existing requirements and forbids restating one", async () => {
  const f = await started({ judge: kind => (kind === "ledger" ? { reasoning: "x", add: [], modify: [], waive: [], answers: [] } : undefined) }, "Ship the Jetson port");
  await f.tool({ op: "req_add", text: "Must run on the Jetson", quote: "run on the Jetson", source: { kind: "owner_message" } });
  await f.prompt("And it must run on the Jetson, as I said.");
  await tick(12);
  const call = f.calls.filter(c => c.kind === "ledger").at(-1);
  assert.match(call.system, /Do not add a requirement that restates an existing one/);
  assert.match(call.system, /Use "modify" only for an owner change/);
  assert.match(call.system, /add only the new, independently checkable part/);
  assert.match(call.user, /Current requirements =====\nR1 \[open\] Ship the Jetson port — quote: "Ship the Jetson port"\nR2 \[open\] Must run on the Jetson — quote: "run on the Jetson"/);
  const state = mutateInternal(undefined, { op: "init", goal: "g" }, DEFAULT_LIMITS, "user");
  assert.equal(ledgerMaterials(state, { goal: true, messages: ["m"] }).docs[0].label, "Current requirements");
});

test("live#3 applyVerdict drops a ledger add that restates an existing requirement: same text or the same owner quote", () => {
  let state = mutateInternal(undefined, { op: "init", goal: OBJECTIVE }, DEFAULT_LIMITS, "user");
  state = mutate(state, { op: "req_add", text: "The detector runs on the Jetson", quote: "run on the Jetson", source: { kind: "goal" } }, DEFAULT_LIMITS, "agent");
  const out = applyVerdict(state, "ledger", {
    reasoning: "The message repeats the objective.",
    add: [
      { text: "the detector runs on the Jetson.", quote: "detector run on the Jetson" },
      { text: "Jetson support is required", quote: "Run on the  Jetson!" },
      { text: "x86 keeps working", quote: "keep x86 working" },
      { text: "No regression on x86", quote: "keep x86 working" },
    ],
    modify: [], waive: [], answers: [],
  }, { source: { kind: "owner_message" } }, DEFAULT_LIMITS);
  assert.deepEqual(out.applied, ["ledger add #3: added R2", "ledger add #4: added R3"], "two demands quoted from one sentence in the same pass are both kept");
  assert.deepEqual(out.dropped, ["ledger add #1: duplicate of R1", "ledger add #2: restates R1 (same owner quote)"]);
  assert.deepEqual(out.state.requirements.map(r => r.id), ["R1", "R2", "R3"]);
  // The next pass restates one of them with the same quote.
  const again = applyVerdict(out.state, "ledger", { reasoning: "x", add: [{ text: "x86 must not break", quote: "keep x86 working" }], modify: [], waive: [], answers: [] }, { source: { kind: "owner_message" } }, DEFAULT_LIMITS);
  assert.deepEqual(again.dropped, ["ledger add #1: restates R2 (same owner quote)"]);
  assert.equal(again.state.requirements.length, 3);
  assert.equal(again.state.verdicts.at(-1).conclusion, "0 added, 0 modified, 0 waived, 0 answered", "the note is on the record");
});
