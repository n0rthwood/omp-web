// Lab HTTP driver: the pure parts only. No network, no session host.
import assert from "node:assert/strict";
import { test } from "bun:test";

import {
	accumulateStats,
	busyReasons,
	compactTranscript,
	createSettleTracker,
	createSseParser,
	describeUiRequest,
	emptyStats,
	expandAtFile,
	foldSmartEntries,
	htmlToText,
	isLoopbackHost,
	main,
	newestSmartProjection,
	parseArgs,
	parseEnvValue,
	parseTools,
	stripPrependedPrelude,
	summarizeSmart,
	widgetDecisionCount,
} from "../lab/drive.ts";

// --- argument parsing ------------------------------------------------------

test("parseArgs reads the command, valued flags, = form and boolean flags", () => {
	const parsed = parseArgs(["new", "--cwd", "/work", "--smart-todo", "--model=gpt", "--message", "hello world", "--goal=--starts with dashes"]);
	assert.equal(parsed.command, "new");
	assert.deepEqual(parsed.flags, { cwd: "/work", "smart-todo": true, model: "gpt", message: "hello world", goal: "--starts with dashes" });
	assert.deepEqual(parsed.positionals, []);
});

test("parseArgs keeps a single-dash value and an = inside a value", () => {
	const parsed = parseArgs(["prompt", "--message", "- a bullet", "--data", '{"a":"b=c"}']);
	assert.equal(parsed.flags.message, "- a bullet");
	assert.equal(parsed.flags.data, '{"a":"b=c"}');
});

test("parseArgs rejects a valued flag without a value and reports stray positionals", () => {
	assert.throws(() => parseArgs(["prompt", "--message"]), /--message needs a value/);
	assert.throws(() => parseArgs(["prompt", "--message", "--session", "x"]), /--message needs a value/);
	assert.deepEqual(parseArgs(["command", "--text", "/smart-todo", "show"]).positionals, ["show"]);
});

test("main fails with JSON, not a throw, on bad input and never needs the network for it", async () => {
	assert.deepEqual((await main(["frobnicate"], {})).code, 1);
	const noTarget = await main(["health"], {});
	assert.equal(noTarget.code, 1);
	assert.match(String(noTarget.output.error), /no target/);
	const stray = await main(["command", "--text", "/smart-todo", "show"], { DRIVE_BASE: "http://127.0.0.1:1" });
	assert.match(String(stray.output.error), /unexpected argument: show/);
	assert.equal((await main([], {})).code, 2);
});

test("parseTools maps presets and lists, and leaves the default to the server", () => {
	assert.equal(parseTools(undefined), undefined);
	assert.deepEqual(parseTools("default"), ["read", "bash", "edit", "write"]);
	assert.deepEqual(parseTools("full"), ["read", "bash", "edit", "write", "grep", "glob"]);
	assert.deepEqual(parseTools("none"), []);
	assert.deepEqual(parseTools("read, bash ,task"), ["read", "bash", "task"]);
	assert.throws(() => parseTools(" , "), /--tools/);
});

test("isLoopbackHost", () => {
	for (const host of ["127.0.0.1", "127.9.9.9", "localhost", "a.localhost", "[::1]"]) assert.equal(isLoopbackHost(host), true, host);
	for (const host of ["172.30.3.109", "example.com", "1270.0.0.1"]) assert.equal(isLoopbackHost(host), false, host);
});

// --- @file expansion -------------------------------------------------------

test("expandAtFile reads @path, drops one trailing newline, and keeps literals", () => {
	const files = { "/g.txt": "line one\nline two\n", "/crlf.txt": "x\r\n", "/two.txt": "x\n\n" };
	const read = (path) => {
		if (!(path in files)) throw new Error("ENOENT");
		return files[path];
	};
	assert.equal(expandAtFile("plain text", read), "plain text");
	assert.equal(expandAtFile("@/g.txt", read), "line one\nline two");
	assert.equal(expandAtFile("@/crlf.txt", read), "x");
	assert.equal(expandAtFile("@/two.txt", read), "x\n");
	assert.equal(expandAtFile("@@mention at the start", read), "@mention at the start");
	assert.equal(expandAtFile("mail me @ noon", read), "mail me @ noon");
	assert.throws(() => expandAtFile("@/missing", read), /cannot read \/missing/);
	assert.throws(() => expandAtFile("@", read), /file path/);
});

// --- password file ---------------------------------------------------------

test("parseEnvValue strips one pair of double quotes, as systemd does", () => {
	const text = ['OMP_WEB_HOSTNAME="0.0.0.0"', 'OMP_WEB_PASSWORD="s3cr=t with spaces"', "OMP_WEB_TERMINALS=1", ""].join("\n");
	assert.equal(parseEnvValue(text, "OMP_WEB_PASSWORD"), "s3cr=t with spaces");
	assert.equal(parseEnvValue(text, "OMP_WEB_HOSTNAME"), "0.0.0.0");
	assert.equal(parseEnvValue(text, "OMP_WEB_TERMINALS"), "1");
	assert.equal(parseEnvValue(text, "MISSING"), undefined);
});

test("parseEnvValue handles escapes, single quotes, export, comments, CRLF and the last assignment", () => {
	assert.equal(parseEnvValue('K="a\\"b\\\\c"', "K"), 'a"b\\c');
	assert.equal(parseEnvValue("K='a\"b'", "K"), 'a"b');
	assert.equal(parseEnvValue("# K=no\nexport K=yes\r\n", "K"), "yes");
	assert.equal(parseEnvValue("K=first\nK=second\n", "K"), "second");
	assert.equal(parseEnvValue('K="unterminated', "K"), '"unterminated');
	assert.equal(parseEnvValue("KK=1\nK=2", "K"), "2");
	assert.equal(parseEnvValue('K=""', "K"), "");
});

// --- settle detection ------------------------------------------------------

const idle = (at, extra = {}) => ({ at, reachable: true, busy: [], asks: 0, decisions: 0, ...extra });
const busy = (at, extra = {}) => ({ at, reachable: true, busy: ["streaming"], asks: 0, decisions: 0, ...extra });

function tracker(until = ["settled"], quietMs = 20_000, timeoutMs = 600_000) {
	return createSettleTracker({ until: new Set(until), quietMs, timeoutMs, startedAt: 0 });
}

function replay(t, samples) {
	for (const sample of samples) {
		const outcome = t.push(sample);
		if (outcome) return { outcome, at: sample.at };
	}
	return null;
}

test("settle: an idle session settles only after the full quiet period was observed", () => {
	const t = tracker();
	assert.equal(t.push(idle(0)), null);
	assert.equal(t.push(idle(10_000)), null);
	assert.equal(t.push(idle(19_999)), null);
	assert.deepEqual(t.push(idle(20_000)), { reason: "settled", waitedMs: 20_000, idleForMs: 20_000 });
});

test("settle: the stop hook continuing right after an apparent stop restarts the quiet period", () => {
	// run … stop at 30 s … the Smart TODO stop hook starts another run at 36 s … real stop at 60 s
	const samples = [busy(0), busy(15_000), idle(30_000), idle(33_000), busy(36_000), busy(45_000), idle(60_000), idle(70_000), idle(79_000), idle(80_000), idle(90_000)];
	const result = replay(tracker(), samples);
	assert.equal(result.at, 80_000);
	assert.deepEqual(result.outcome, { reason: "settled", waitedMs: 80_000, idleForMs: 20_000 });
});

test("settle: a late resume 19 s into the quiet period still resets it", () => {
	const result = replay(tracker(), [busy(0), idle(1000), idle(10_000), idle(20_000), busy(20_500), idle(25_000), idle(44_999), idle(45_000)]);
	assert.equal(result.at, 45_000);
	assert.equal(result.outcome.idleForMs, 20_000);
});

test("settle: a run that starts and ends between two probes is caught through stream activity", () => {
	const t = tracker();
	t.push(idle(0));
	t.push(idle(15_000));
	t.activity(17_000); // agent_start / message_end seen on the event stream
	assert.equal(t.idleSince(), null);
	assert.equal(t.push(idle(18_000)), null);
	assert.equal(t.push(idle(21_000)), null); // 21 s after the first idle probe, but only 3 s of proven quiet
	assert.equal(t.push(idle(37_999)), null);
	assert.deepEqual(t.push(idle(38_000)), { reason: "settled", waitedMs: 38_000, idleForMs: 20_000 });
});

test("settle: an unreachable probe proves nothing and restarts the quiet period", () => {
	const t = tracker();
	t.push(idle(0));
	t.push({ at: 10_000, reachable: false, busy: [], asks: 0, decisions: 0 });
	assert.equal(t.push(idle(20_000)), null);
	assert.equal(t.push(idle(39_000)), null);
	assert.equal(t.push(idle(40_000)).reason, "settled");
});

test("settle: never past the timeout, and the timeout says what was still busy", () => {
	const t = tracker(["settled"], 20_000, 30_000);
	assert.equal(t.push(busy(0)), null);
	assert.equal(t.push(busy(29_999)), null);
	assert.deepEqual(t.push(busy(30_000)), { reason: "timeout", waitedMs: 30_000, busy: ["streaming"] });
	const down = tracker(["settled"], 20_000, 5000);
	assert.deepEqual(down.push({ at: 6000, reachable: false, busy: [], asks: 0, decisions: 0 }), { reason: "timeout", waitedMs: 6000, busy: ["unreachable"] });
	// Idle but with a quiet period longer than the timeout: timeout, not settled.
	const short = tracker(["settled"], 20_000, 5000);
	short.push(idle(0));
	assert.equal(short.push(idle(5000)).reason, "timeout");
});

test("settle: a pending dialog ends a settled wait at once (a blocked run cannot settle)", () => {
	assert.deepEqual(tracker(["settled"]).push(busy(3000, { asks: 1 })), { reason: "ask", waitedMs: 3000 });
	assert.deepEqual(tracker(["ask"]).push(busy(3000, { asks: 1 })), { reason: "ask", waitedMs: 3000 });
	// until=ask alone never returns "settled".
	const onlyAsk = tracker(["ask"], 1000, 50_000);
	assert.equal(onlyAsk.push(idle(0)), null);
	assert.equal(onlyAsk.push(idle(30_000)), null);
	// until=decision alone ignores dialogs and idleness.
	const onlyDecision = tracker(["decision"], 1000, 50_000);
	assert.equal(onlyDecision.push(busy(0, { asks: 1 })), null);
	assert.equal(onlyDecision.push(idle(30_000)), null);
	assert.deepEqual(onlyDecision.push(busy(31_000, { decisions: 2 })), { reason: "decision", waitedMs: 31_000 });
});

test("settle: an open owner decision is ignored unless asked for", () => {
	const t = tracker(["settled"]);
	assert.equal(t.push(idle(0, { decisions: 1 })), null);
	assert.equal(t.push(idle(20_000, { decisions: 1 })).reason, "settled");
	assert.equal(tracker(["settled", "decision"]).push(idle(0, { decisions: 1 })).reason, "decision");
});

test("busyReasons reads every continuation signal of GET /api/agent/[id]", () => {
	assert.deepEqual(busyReasons({ running: false }), []);
	assert.deepEqual(busyReasons({ running: true, state: { isStreaming: false, isPromptRunning: false, isSettled: true, subagents: [{ status: "completed" }] } }), []);
	assert.deepEqual(
		busyReasons({ running: true, state: { isStreaming: true, isPromptRunning: true, isCompacting: true, isBashRunning: true, pendingMessageCount: 1, isSettled: false, hasPendingAsyncWork: true, subagents: [{ status: "running" }] } }),
		["streaming", "prompt_running", "compacting", "bash_running", "queued_messages", "not_settled", "pending_async_work", "subagents_running"],
	);
	assert.deepEqual(busyReasons({ running: true, state: { queuedMessageCount: 2 } }), ["queued_messages"]);
	assert.deepEqual(busyReasons(null), []);
});

test("widgetDecisionCount reads the Smart TODO widget line", () => {
	const widget = (line) => [{ key: "other", lines: ["3 owner decisions"] }, { key: "smart-todo", lines: ["t0  goal", line], placement: "belowEditor" }];
	assert.equal(widgetDecisionCount(widget("2/5 closed · 1 undecided · 3 requirements open · 1 owner decision")), 1);
	assert.equal(widgetDecisionCount(widget("2/5 closed · 1 undecided · 3 requirements open · 12 owner decisions")), 12);
	assert.equal(widgetDecisionCount(widget("2/5 closed · 1 undecided · 3 requirements open")), 0);
	assert.equal(widgetDecisionCount(undefined), 0);
});

// --- SSE -------------------------------------------------------------------

test("createSseParser joins chunks, skips heartbeats and malformed frames", () => {
	const events = [];
	const feed = createSseParser((event) => events.push(event));
	feed('data: {"type":"conn');
	feed('ected","sessionId":"s"}\n\n:\n\ndata: not json\n\ndata: {"type":"agent_start"}\n');
	assert.deepEqual(events, [{ type: "connected", sessionId: "s" }]);
	feed("\n");
	assert.deepEqual(events.map((event) => event.type), ["connected", "agent_start"]);
});

// --- transcript compaction -------------------------------------------------

test("compactTranscript keeps role, time, bounded text, tool calls and results", () => {
	const long = "x".repeat(5000);
	const messages = [
		{ role: "user", content: "do the thing", timestamp: 1_700_000_000_000 },
		{
			role: "assistant", provider: "p", model: "m", stopReason: "toolUse", timestamp: 1_700_000_001_000,
			content: [
				{ type: "thinking", thinking: "secret reasoning" },
				{ type: "text", text: long },
				{ type: "toolCall", toolCallId: "c1", toolName: "bash", input: { command: long, timeout: 30, nested: { a: [1, 2] } } },
				{ type: "toolCall", id: "c2", name: "task", arguments: { assignment: "node:t1 look" } },
			],
		},
		{ role: "toolResult", toolCallId: "c1", toolName: "bash", isError: true, content: [{ type: "text", text: long }, { type: "image", data: "AAAA" }] },
		{ role: "custom", customType: "smart-todo:owner", display: true, content: long, details: { version: 2, revision: 7, nodes: [], requirements: [] } },
		{ role: "bashExecution", command: "ls", output: "a\nb", exitCode: 0 },
		{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "aborted", errorMessage: "boom" },
		"not a message",
	];
	const items = compactTranscript(messages, ["e1", "e2", "e3", "e4", "e5"], { textChars: 100 });
	assert.equal(items.length, 6);
	assert.deepEqual(items[0], { role: "user", id: "e1", time: "2023-11-14T22:13:20.000Z", text: "do the thing" });
	assert.equal(items[1].text, `${"x".repeat(100)}…[+4900]`);
	assert.ok(!JSON.stringify(items[1]).includes("secret reasoning"));
	assert.equal(items[1].stopReason, undefined);
	assert.deepEqual(items[1].toolCalls[1], { name: "task", args: { assignment: "node:t1 look" } });
	assert.equal(items[1].toolCalls[0].name, "bash");
	assert.equal(items[1].toolCalls[0].args.command, `${"x".repeat(200)}…[+4800]`);
	assert.equal(items[1].toolCalls[0].args.timeout, 30);
	assert.equal(items[1].toolCalls[0].args.nested, '{"a":[1,2]}');
	assert.deepEqual({ name: items[2].name, ok: items[2].ok, length: items[2].text.length }, { name: "bash", ok: false, length: 300 + "…[+4707]".length });
	assert.equal(items[3].customType, "smart-todo:owner");
	assert.equal(items[3].smartTodoRevision, 7);
	assert.equal(items[3].text.length, 500 + "…[+4500]".length);
	assert.deepEqual(items[4], { role: "bashExecution", id: "e5", command: "ls", exitCode: 0, text: "a\nb" });
	assert.deepEqual(items[5], { role: "assistant", text: "done", stopReason: "aborted", error: "boom" });
});

test("accumulateStats counts steps, tool calls by name, task dispatches and usage across pages", () => {
	const page1 = [
		{ role: "user", content: "go", timestamp: 1000 },
		{ role: "assistant", provider: "p", model: "m", stopReason: "toolUse", content: [{ type: "toolCall", toolName: "task", input: {} }, { type: "toolCall", toolName: "bash", input: {} }], usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 1, cost: { total: 0.5 } } },
		{ role: "toolResult", toolName: "bash", isError: true, content: [] },
		{ role: "custom", customType: "async-result", content: "report" },
	];
	const page2 = [
		{ role: "assistant", provider: "p", model: "m", stopReason: "stop", timestamp: 5000, content: [{ type: "text", text: "final answer" }, { type: "toolCall", toolName: "task", input: {} }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } } },
	];
	const stats = accumulateStats(accumulateStats(emptyStats(), page1), page2);
	assert.equal(stats.userMessages, 1);
	assert.equal(stats.assistantSteps, 2);
	assert.deepEqual(stats.toolCalls, { task: 2, bash: 1 });
	assert.equal(stats.taskDispatches, 2);
	assert.equal(stats.toolErrors, 1);
	assert.equal(stats.subagentResults, 1);
	assert.deepEqual(stats.custom, { "async-result": 1 });
	assert.deepEqual(stats.tokens, { input: 11, output: 3, cacheRead: 5, cacheWrite: 1, cost: 0.75 });
	assert.deepEqual(stats.lastAssistant, { text: "final answer", time: "1970-01-01T00:00:05.000Z", model: "p/m", stopReason: "stop" });
});

test("stripPrependedPrelude undoes the out-of-position prelude of a bounded tail window", () => {
	const prelude = { role: "custom", customType: "eager-task-prelude", content: "x" };
	const page = { messages: [prelude, { role: "user", content: "a" }, { role: "assistant", content: [] }], entryIds: ["p", "e7", "e8"], hasEarlier: true, headEntryId: "p" };
	assert.deepEqual(stripPrependedPrelude(page, true), { messages: page.messages.slice(1), entryIds: ["e7", "e8"], hasEarlier: true, headEntryId: "e7" });
	assert.equal(stripPrependedPrelude(page, false), page); // before/after pages are body-bounded
	const whole = { ...page, hasEarlier: false };
	assert.equal(stripPrependedPrelude(whole, true), whole); // the whole transcript fits: the prelude is in position
});

// --- extension UI ----------------------------------------------------------

test("htmlToText renders an ask form as text with one marker per control", () => {
	const html = '<form><h3>Deploy &amp; verify?</h3><p>Pick one<br>carefully</p><label><input type="radio" name="choice" value="a" checked> Ship now</label><label><input type=radio name=choice value=b> Wait</label><input type="hidden" name="k" value="v"><select name="env"><option value="p">Prod</option><option>Stage</option></select><textarea name="note"></textarea><script>alert(1)</script></form>';
	assert.equal(htmlToText(html), ["Deploy & verify?", "Pick one", "carefully", "(o) choice=a [default] Ship now", "(o) choice=b Wait", "[select env]", "- p: Prod", "- Stage", "[textarea note]"].join("\n"));
});

test("describeUiRequest gives the id, a text rendering and how to answer", () => {
	const form = describeUiRequest({ type: "extension_ui_request", id: "u1", method: "form", html: "<p>Q?</p><input name=a>", expiresAt: 1_700_000_000_000 });
	assert.deepEqual({ id: form.id, method: form.method, text: form.text, expiresAt: form.expiresAt }, { id: "u1", method: "form", text: "Q?\n[text a]", expiresAt: "2023-11-14T22:13:20.000Z" });
	assert.match(form.answerWith, /--data/);
	const ask = describeUiRequest({ id: "u2", method: "ask", questions: [{ id: "q1", header: "Env", question: "Where?", recommended: 1, options: [{ label: "prod", description: "live" }, { label: "stage" }] }] });
	assert.equal(ask.text, "[q1] Env: Where?\n  0. prod — live\n  1. stage [recommended]");
	assert.match(ask.answerWith, /--ask/);
	assert.equal(describeUiRequest({ id: "u3", method: "confirm", title: "Sure?", message: "really" }).text, "Sure?\nreally");
	assert.equal(describeUiRequest({ id: "u4", method: "select", title: "Pick", options: [{ label: "one" }, "two"] }).text, "Pick\n  0. one\n  1. two");
	assert.equal(describeUiRequest({ id: "u5", method: "form", html: `<p>${"y".repeat(50)}</p>` }, 10).text, `${"y".repeat(10)}…[+40]`);
});

// --- Smart TODO ------------------------------------------------------------

const state = (revision, extra = {}) => ({
	version: 2, revision, focus: "t1", seq: 9, pendingContext: false,
	goal: { source: "native", text: "ship it" }, goalHistory: [],
	nodes: [
		{ id: "t0", parentId: null, title: "ship it", kind: "goal", status: "in_progress", origin: "user" },
		{ id: "t1", parentId: "t0", title: "build", kind: "task", status: "completed", origin: "agent" },
		{ id: "t2", parentId: "t0", title: "measure on device", kind: "task", status: "proposed", origin: "judge", ownerCheck: true, serves: ["R2"] },
		{ id: "t3", parentId: "t0", title: "cleanup", kind: "task", status: "dropped", origin: "agent" },
	],
	requirements: [
		{ id: "R1", text: "works", quote: "must work", status: "met", evidence: "tests pass", source: { kind: "goal", seq: 1 }, origin: "owner" },
		{ id: "R2", text: "on device", quote: "on the Jetson", status: "open", source: { kind: "goal", seq: 1 }, origin: "owner", ownerCheck: true },
	],
	verdicts: [1, 2, 3, 4, 5].map((n) => ({ id: `v${n}`, kind: n === 5 ? "stop" : "acceptance", conclusion: `c${n}`, reasoning: "r".repeat(n === 5 ? 2000 : 5), quotes: [], seq: n })),
	decisions: [
		{ id: "d1", question: "old?", why: "w", options: ["a"], status: "answered", answer: "a", seq: 2 },
		{ id: "d2", question: "which board?", why: "two exist", options: ["nano", "orin"], recommendation: "orin", status: "open", seq: 8 },
	],
	spend: { calls: revision, inputTokens: 100, outputTokens: 20 },
	...extra,
});

test("foldSmartEntries follows the extension's own rebuild: newest state, switch, spend, reset boundary", () => {
	const entries = [
		{ type: "custom", id: "a", customType: "smart-todo-switch", data: { on: true } },
		{ type: "custom", id: "b", customType: "smart-todo-state", data: state(1), timestamp: "2026-01-01T00:00:00.000Z" },
		{ type: "message", id: "c", message: { role: "user", content: "x" } },
		{ type: "custom", id: "d", customType: "smart-todo-state", data: state(2), timestamp: "2026-01-01T00:01:00.000Z" },
		{ type: "custom", id: "e", customType: "smart-todo-spend", data: { calls: 7, inputTokens: 1, outputTokens: 1 } },
		{ type: "custom", id: "f", customType: "smart-todo-dispatch", data: { jobs: {} } },
		{ type: "custom", id: "g", customType: "smart-todo-state", data: { not: "a state" } },
	];
	const cache = foldSmartEntries({ revisions: 0 }, entries);
	assert.equal(cache.state.revision, 2);
	assert.equal(cache.stateAt, "2026-01-01T00:01:00.000Z");
	assert.equal(cache.revisions, 2);
	assert.equal(cache.on, true);
	assert.deepEqual(cache.spend, { calls: 7, inputTokens: 1, outputTokens: 1 });
	// Incremental: a later delta folds onto the cached view.
	foldSmartEntries(cache, [{ type: "custom", id: "h", customType: "smart-todo-switch", data: { on: false } }, { type: "custom", id: "i", customType: "smart-todo-state", data: state(3) }]);
	assert.deepEqual({ revision: cache.state.revision, on: cache.on, revisions: cache.revisions, calls: cache.spend.calls }, { revision: 3, on: false, revisions: 3, calls: 3 });
	foldSmartEntries(cache, [{ type: "reset_boundary", id: "j" }]);
	assert.equal(cache.state, undefined);
});

test("summarizeSmart lists requirements, open and undecided nodes, open decisions and the newest verdicts", () => {
	const summary = summarizeSmart(state(4));
	assert.equal(summary.revision, 4);
	assert.deepEqual(summary.requirementCounts, { met: 1, open: 1 });
	assert.deepEqual(summary.requirements[1], { id: "R2", status: "open", text: "on device", ownerCheck: true });
	assert.deepEqual(summary.nodeCounts, { total: 4, open: 2 });
	assert.deepEqual(summary.openNodes.map((n) => n.id), ["t0", "t2"]);
	assert.deepEqual(summary.undecided, ["t2"]);
	assert.deepEqual(summary.openDecisions, [{ id: "d2", question: "which board?", why: "two exist", options: ["nano", "orin"], recommendation: "orin" }]);
	assert.deepEqual(summary.verdicts.map((v) => v.id), ["v5", "v4", "v3", "v2"]);
	assert.equal(summary.verdicts[0].kind, "stop");
	assert.equal(summary.verdicts[0].reasoning.length, 800 + "…[+1200]".length);
	assert.deepEqual(summary.spend, { calls: 4, inputTokens: 100, outputTokens: 20 });
});

test("newestSmartProjection finds the newest card or smart_todo tool result carrying a projection", () => {
	const projection = (revision) => ({ version: 2, revision, nodes: [], requirements: [], decisions: [], verdicts: [] });
	const messages = [
		{ role: "custom", customType: "smart-todo:owner", content: "card", details: projection(1), timestamp: 1000 },
		{ role: "toolResult", toolName: "smart_todo", content: [], details: projection(2) },
		{ role: "toolResult", toolName: "bash", content: [], details: { version: 2 } },
		{ role: "custom", customType: "smart-todo:reminder", content: "no details" },
	];
	assert.deepEqual(newestSmartProjection(messages), { details: projection(2), from: "toolResult:smart_todo" });
	assert.deepEqual(newestSmartProjection(messages.slice(0, 1)), { details: projection(1), from: "card:smart-todo:owner", time: "1970-01-01T00:00:01.000Z" });
	assert.equal(newestSmartProjection(messages.slice(2)), undefined);
});
