// Reviewer tests. The provider seam is injected explicitly via review()'s
// last argument, so nothing here leaks into other Bun suites. The state
// module is type-only for the reviewer, so fixtures are plain objects.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { review, summarize, redact } from "../src/reviewer.ts";

const calls = [];
const REVIEW_MODEL = { id: "small-1", provider: "test", api: "openai-completions" };
const SESSION_MODEL = { id: "big-1", provider: "test", api: "openai-completions" };
const SETTINGS = { reviewModel: "@smol", reviewTokenBudget: 24_000, allowSameModel: false };

function makeCtx({ model = REVIEW_MODEL, sessionModel = SESSION_MODEL } = {}) {
	return {
		model: sessionModel,
		models: {
			resolve: (spec) => (spec === "@smol" || spec === "small-1" ? model : undefined),
			current: () => sessionModel,
		},
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: { "x-test": "1" } }) },
	};
}

function makeState(overrides = {}) {
	return {
		version: 1,
		goal: { source: "plugin", text: "Migrate joysort2026 from x86 to arm64/Jetson" },
		goalHistory: [],
		nodes: [
			{ id: "t0", parentId: null, title: "Migrate joysort2026", kind: "goal", status: "in_progress", origin: "user", createdSeq: 1, updatedSeq: 1 },
			{ id: "t1", parentId: "t0", title: "Compatibility migration", kind: "subgoal", status: "in_progress", origin: "agent", rationale: "Packages must build first", createdSeq: 2, updatedSeq: 2 },
		],
		focus: "t1",
		proposals: [],
		rollingSummary: "",
		seq: 3,
		lastReviewSeq: 0,
		revision: 1,
		pendingContext: false,
		spend: { reviews: 0, inputTokens: 0, outputTokens: 0 },
		...overrides,
	};
}

function assistantMessage(text, overrides = {}) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test",
		model: "small-1",
		usage: { input: 120, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 160 },
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

const VALID_OUTPUT = {
	progress: "on_track",
	focus: "t1",
	apply: [{ op: "note", id: "t1", text: "Benchmark next" }],
	propose: [],
	flag: { kind: "none", note: "" },
};

function completeFor(behaviorFn) {
	calls.length = 0;
	return async (model, context, options) => {
		calls.push({ model, context, options });
		return behaviorFn(model, context, options);
	};
}

function doReview({ behavior, ctx, state, lines, settings, signal } = {}) {
	return review(
		ctx ?? makeCtx(),
		state ?? makeState(),
		lines ?? ["user: hi"],
		settings ?? SETTINGS,
		signal ?? new AbortController().signal,
		completeFor(behavior ?? (() => assistantMessage(JSON.stringify(VALID_OUTPUT)))),
	);
}

// --- redact ---

test("redact strips common secret shapes and keeps prose", () => {
	assert.equal(redact("Bearer abcdefghijklmnop"), "Bearer [REDACTED]");
	assert.match(redact("api_key=supersecretvalue here"), /api_key=\[REDACTED\]/);
	assert.match(redact('password: "hunter2"'), /password=\[REDACTED\]/);
	assert.match(redact("key sk-proj-abcdefghijklmnopqrstuv"), /\[REDACTED\]/);
	assert.match(redact("token github_pat_abcdefghijklmnopqrstuvwx"), /\[REDACTED\]/);
	assert.match(redact("token eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2lnbmF0dXJl"), /\[REDACTED\]/);
	assert.match(redact("https://user:hunter2@example.com/path"), /https:\/\/\[REDACTED\]@example\.com/);
	assert.match(redact("key " + String.fromCharCode(65, 75, 73, 65) + "IOSFODNN7EXAMPLE"), /\[REDACTED\]/);
	assert.match(redact("token " + "xox" + "b-1234567890-abcdef"), /\[REDACTED\]/);
	assert.match(redact("long opaque token abcdefghijklmnopqrstuvwxyz0123456789"), /\[REDACTED\]/);
	assert.equal(redact("Migrate joysort2026 from x86 to arm64/Jetson"), "Migrate joysort2026 from x86 to arm64/Jetson");
});

test("redact scrubs every pair of a multi-cookie header, including after semicolons", () => {
	// The second pair sits after a semicolon and must not survive as a
	// bare name=value fragment once the first pair is redacted.
	assert.equal(
		redact("Cookie: session=COOKIE-ONE-7c1d; prefs=COOKIE-TWO-3e9a; theme=dark"),
		"Cookie=[REDACTED]",
	);
	assert.equal(
		redact("cookie=firstval-11; second=secondval-22; third=thirdval-33"),
		"cookie=[REDACTED]",
	);
	assert.equal(
		redact("Set-Cookie: session=COOKIE-ONE-7c1d; Path=/; HttpOnly; other=COOKIE-TWO-3e9a"),
		"Set-Cookie=[REDACTED]",
	);
	assert.equal(
		redact('Cookie: "session=COOKIE-ONE-7c1d; prefs=COOKIE-TWO-3e9a"'),
		"Cookie=[REDACTED]",
	);
	assert.equal(
		summarize({ role: "user", content: "Cookie: session=COOKIE-ONE-7c1d; prefs=COOKIE-TWO-3e9a; theme=dark" }),
		"user: Cookie=[REDACTED]",
	);
});

// --- summarize ---

test("summarize(user message) keeps bounded user text", () => {
	assert.equal(summarize({ role: "user", content: "Benchmark Jetson first" }), "user: Benchmark Jetson first");
	assert.equal(
		summarize({ role: "user", content: [{ type: "text", text: "api_key=hunter2value please use it" }] }),
		"user: api_key=[REDACTED] please use it",
	);
	assert.equal(summarize({ role: "user", content: "synthetic", synthetic: true }), "");
});

test("summarize(assistant) keeps text and tool names, drops thinking", () => {
	const line = summarize({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "SECRET-PLAN abcdefghijklmnopqrstuvwxyz0123456789" },
			{ type: "text", text: "Baseline is 3.1 tok/s" },
			{ type: "toolCall", name: "bash", arguments: { command: "echo sk-abcdefghijklmnopqrstuv" } },
		],
	});
	assert.equal(line, "assistant: Baseline is 3.1 tok/s [tools: bash]");
	assert.doesNotMatch(line, /SECRET|sk-/);
});

test("summarize(assistant) records bounded smart_todo op and id", () => {
	const line = summarize({
		role: "assistant",
		content: [
			{ type: "toolCall", name: "smart_todo", arguments: { op: "done", id: "t1.1", evidence: "api_key=supersecretvalue" } },
			{ type: "toolCall", name: "smart_todo", arguments: { op: "delete", id: "../escape" } },
		],
	});
	assert.equal(line, "assistant: [tools: smart_todo done t1.1, smart_todo]");
	assert.doesNotMatch(line, /supersecretvalue|delete/);
});

test("summarize(toolResult) reports name, ok/error and one allowlisted metric only", () => {
	const line = summarize({
		role: "toolResult",
		toolName: "bash",
		isError: false,
		content: [{ type: "text", text: "Benchmark: 3.1 tok/s, api_key=supersecretvalue, 999 other numbers" }],
	});
	assert.equal(line, "tool bash: ok metric=3.1 tok/s");
	assert.equal(
		summarize({ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "api_key=supersecretvalue" }] }),
		"tool bash: error",
	);
});

test("summarize(tools) does not mine a password-shaped percentage, but keeps the next line's measurement", () => {
	for (const toolName of ["bash", "eval"]) {
		// A password shaped like 12345678% is a credential, not a sample:
		// it must neither become a metric nor shadow a real measurement.
		assert.equal(
			summarize({ role: "toolResult", toolName, isError: false, content: [{ type: "text", text: "password=12345678%" }] }),
			`tool ${toolName}: ok`,
		);
		assert.equal(
			summarize({ role: "toolResult", toolName, isError: false, content: [{ type: "text", text: "password: 12345678%" }] }),
			`tool ${toolName}: ok`,
		);
		assert.equal(
			summarize({ role: "toolResult", toolName, isError: false, content: [{ type: "text", text: "password=12345678%\nBenchmark: 3.1 tok/s" }] }),
			`tool ${toolName}: ok metric=3.1 tok/s`,
		);
		assert.equal(
			summarize({
				role: "toolResult",
				toolName,
				isError: false,
				content: [
					{ type: "text", text: "password=12345678%" },
					{ type: "text", text: "Benchmark: 5.5 tok/s" },
				],
			}),
			`tool ${toolName}: ok metric=5.5 tok/s`,
		);
	}
	assert.equal(summarize({ role: "user", content: "password=12345678%" }), "user: password=[REDACTED]");
});

test("summarize ignores plugin-generated, developer and unknown messages", () => {
	assert.equal(summarize({ role: "developer", content: "goal prelude" }), "");
	assert.equal(summarize({ customType: "smart-todo:context", content: "map" }), "");
	assert.equal(summarize({ customType: "smart-todo:reminder", content: "map" }), "");
	assert.equal(summarize({ type: "custom", customType: "other", content: "x" }), "");
	assert.equal(summarize(null), "");
	assert.equal(summarize("user: hi"), "");
});

test("summarize bounds a 5 MB user message and redacts the head", () => {
	const line = summarize({
		role: "user",
		content: `api_key=supersecretvalue ${"x".repeat(5_000_000)}`,
	});
	assert.ok(Buffer.byteLength(line, "utf8") <= 280, line);
	assert.doesNotMatch(line, /supersecretvalue/);
});

// --- review: happy path ---

test("review sends only a capped digest through the injected complete, no tools or history", async () => {
	const result = await doReview({ lines: ["user: Benchmark Jetson first"] });

	assert.equal(result.error, undefined);
	assert.deepEqual(result.output, VALID_OUTPUT);
	assert.deepEqual(result.spend, { reviews: 1, inputTokens: 120, outputTokens: 40 });
	assert.equal(result.model, "test/small-1");
	assert.ok(Buffer.byteLength(result.summary, "utf8") <= 320);

	assert.equal(calls.length, 1);
	const { model, context, options } = calls[0];
	assert.equal(model, REVIEW_MODEL);
	assert.equal(context.messages.length, 1);
	assert.equal("tools" in context, false);
	assert.equal("systemPrompt" in context, false);
	const prompt = context.messages[0].content;
	assert.ok(Buffer.byteLength(prompt, "utf8") <= 16_384);
	assert.match(prompt, /"focus": "t1\.2" \| null/);
	assert.match(prompt, /"flag": \{ "kind": "none" \| "drift" \| "blocker"/);
	assert.match(prompt, /add a new subgoal/);
	assert.match(prompt, /Do not duplicate/);
	assert.match(prompt, /same language as the goal/);
	assert.match(prompt, /Migrate joysort2026 from x86 to arm64\/Jetson/);
	assert.match(prompt, /Benchmark Jetson first/);
	assert.equal(options.apiKey, "test-key");
	assert.deepEqual(options.headers, { "x-test": "1" });
	assert.equal(options.maxTokens, 2_048);
	assert.ok(options.signal instanceof AbortSignal);
});

test("review digest carries open proposals and the state flag, redacted", async () => {
	await doReview({
		state: makeState({
			proposals: [{ id: "p1", op: "done", nodeId: "t1", evidence: "benchmark passed", seq: 2 }],
			flag: { kind: "drift", note: "api_key=supersecretvalue" },
		}),
	});
	const prompt = calls[0].context.messages[0].content;
	assert.match(prompt, /- p1 done t1 \(benchmark passed\)/);
	assert.match(prompt, /Current flag: drift/);
	assert.doesNotMatch(prompt, /supersecretvalue/);
});

test("review digest does not render a per-node flag", async () => {
	await doReview({
		state: makeState({
			nodes: [
				{ id: "t1", parentId: "t0", title: "Work", kind: "task", status: "in_progress", origin: "agent", createdSeq: 1, updatedSeq: 1, flag: { kind: "blocker", note: "INVENTED-NODE-FLAG" } },
			],
		}),
	});
	assert.doesNotMatch(calls[0].context.messages[0].content, /INVENTED-NODE-FLAG/);
});

test("review budgets maxTokens against the digest and refuses a near-exhausted budget", async () => {
	// Measure the actual fixture digest first: a healthy call with a
	// multi-byte Chinese activity line, so the byte budget is derived from
	// the real UTF-8 prompt, not a guessed constant.
	const healthy = await doReview({ lines: ["user: 已完成迁移验证"] });
	assert.equal(healthy.error, undefined);
	assert.equal(calls.length, 1);
	const digestBytes = Buffer.byteLength(calls[0].context.messages[0].content, "utf8");
	assert.ok(digestBytes > 0);

	// Live-exercise shape: 23,620 of a 24,000 budget already spent leaves
	// 380 tokens. The digest alone consumes more than that, so the reviewer
	// must make no request and report zero usage, with a budget error.
	const near = await doReview({
		lines: ["user: 已完成迁移验证"],
		state: makeState({ spend: { reviews: 3, inputTokens: 23_620, outputTokens: 0 } }),
	});
	assert.equal(near.error, "insufficient review budget");
	assert.match(near.error, /budget/);
	assert.deepEqual(near.spend, { reviews: 0, inputTokens: 0, outputTokens: 0 });
	assert.equal(calls.length, 0);

	// Even less remaining behaves identically.
	const less = await doReview({
		lines: ["user: 已完成迁移验证"],
		state: makeState({ spend: { reviews: 3, inputTokens: 23_900, outputTokens: 0 } }),
	});
	assert.equal(less.error, "insufficient review budget");
	assert.match(less.error, /budget/);
	assert.deepEqual(less.spend, { reviews: 0, inputTokens: 0, outputTokens: 0 });
	assert.equal(calls.length, 0);

	// Positive reduced budget: remaining = digest bytes + 512 leaves exactly
	// one request whose maxTokens is clamped to the reduced budget (<= 512).
	const full = await doReview({ lines: ["user: 已完成迁移验证"] });
	assert.equal(full.error, undefined);
	const used = full.spend.inputTokens + full.spend.outputTokens;
	const reduced = await doReview({
		lines: ["user: 已完成迁移验证"],
		state: makeState({ spend: { reviews: 3, inputTokens: SETTINGS.reviewTokenBudget - digestBytes - 512 - used, outputTokens: used } }),
		settings: { ...SETTINGS },
	});
	assert.equal(reduced.error, undefined);
	assert.equal(calls.length, 1);
	assert.ok(calls[0].options.maxTokens > 0);
	assert.ok(calls[0].options.maxTokens <= 512);
});

// --- review: skips ---

test("review skips an unresolved model without calling the provider", async () => {
	const result = await doReview({ settings: { ...SETTINGS, reviewModel: "nope" } });
	assert.equal(result.error, "review model unresolved");
	assert.equal(result.model, undefined);
	assert.deepEqual(result.spend, { reviews: 0, inputTokens: 0, outputTokens: 0 });
	assert.equal(calls.length, 0);
});

test("review skips the session model unless allowSameModel", async () => {
	const skipped = await doReview({ ctx: makeCtx({ model: SESSION_MODEL }) });
	assert.equal(skipped.error, "review model matches session model");
	assert.equal(skipped.model, undefined);
	assert.equal(calls.length, 0);

	const allowed = await doReview({ ctx: makeCtx({ model: SESSION_MODEL }), settings: { ...SETTINGS, allowSameModel: true } });
	assert.equal(allowed.error, undefined);
	assert.equal(allowed.model, "test/big-1");
	assert.equal(calls.length, 1);
});

test("review skips when the token budget is exhausted or disabled", async () => {
	assert.equal(
		(await doReview({ state: makeState({ spend: { reviews: 1, inputTokens: 20_000, outputTokens: 4_000 } }) })).error,
		"review budget exhausted",
	);
	assert.equal((await doReview({ settings: { ...SETTINGS, reviewTokenBudget: 0 } })).error, "review budget exhausted");
	assert.equal(calls.length, 0);
});

test("review skips when credentials are unavailable", async () => {
	const ctx = makeCtx();
	ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, error: 'No API key found for "test" (sk-secretvalue)' });
	const result = await doReview({ ctx });
	assert.equal(result.error, "review credentials unavailable");
	assert.doesNotMatch(result.error, /sk-/);
	assert.equal(result.model, undefined);
	assert.equal(calls.length, 0);
});

// --- review: failures still return spend ---

test("review returns spend and model on invalid JSON and does not leak provider text", async () => {
	const result = await doReview({
		behavior: () => assistantMessage("not json at all", { usage: { input: 50, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 62 } }),
	});
	assert.equal(result.error, "invalid review output");
	assert.equal(result.output, undefined);
	assert.deepEqual(result.spend, { reviews: 1, inputTokens: 50, outputTokens: 12 });
	assert.equal(result.model, "test/small-1");
});

test("review counts usage on a failed stopReason, error stays generic", async () => {
	const result = await doReview({
		behavior: () =>
			assistantMessage("", {
				stopReason: "error",
				errorMessage: "401 api_key=supersecretvalue",
				usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 35 },
			}),
	});
	assert.equal(result.error, "review failed");
	assert.doesNotMatch(result.error, /supersecretvalue|401/);
	assert.deepEqual(result.spend, { reviews: 1, inputTokens: 30, outputTokens: 5 });
	assert.equal(result.model, "test/small-1");
});

test("review never throws when the injected complete throws", async () => {
	const result = await doReview({
		behavior: () => {
			throw new Error("boom api_key=supersecretvalue");
		},
	});
	assert.equal(result.error, "review failed");
	assert.deepEqual(result.spend, { reviews: 1, inputTokens: 0, outputTokens: 0 });
	assert.equal(result.model, "test/small-1");
	assert.doesNotMatch(JSON.stringify(result), /supersecretvalue/);
});

test("review counts thinking tokens in outputTokens", async () => {
	const result = await doReview({
		behavior: () =>
			assistantMessage(JSON.stringify(VALID_OUTPUT), {
				usage: { input: 100, output: 900, cacheRead: 0, cacheWrite: 0, totalTokens: 1000, reasoningTokens: 700 },
			}),
	});
	assert.equal(result.error, undefined);
	assert.deepEqual(result.spend, { reviews: 1, inputTokens: 100, outputTokens: 900 });
});

// --- review: abort ---

test("review with a pre-aborted signal makes no provider call", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await doReview({ signal: controller.signal });
	assert.equal(result.error, "aborted");
	assert.equal(result.model, undefined);
	assert.deepEqual(result.spend, { reviews: 0, inputTokens: 0, outputTokens: 0 });
	assert.equal(calls.length, 0);
});

test("review counts usage when the call resolves aborted", async () => {
	const result = await doReview({
		behavior: () =>
			assistantMessage("", {
				stopReason: "aborted",
				usage: { input: 44, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 53 },
			}),
	});
	assert.equal(result.error, "aborted");
	assert.deepEqual(result.spend, { reviews: 1, inputTokens: 44, outputTokens: 9 });
	assert.equal(result.model, "test/small-1");
});

// --- review: provider-bound safety with 5 MB input ---

test("review prompt stays capped and redacted for a 5 MB line and dirty state", async () => {
	const result = await doReview({
		lines: [`user: api_key=supersecretvalue ${"y".repeat(5_000_000)}`],
		state: makeState({
			rollingSummary: "previous: Bearer abcdefghijklmnop",
			nodes: [
				{ id: "t1", parentId: "t0", title: "Use token ghp_abcdefghijklmnopqrstuvwx now", kind: "subgoal", status: "in_progress", origin: "agent", rationale: "sk-abcdefghijklmnopqrstuv", createdSeq: 1, updatedSeq: 1 },
			],
		}),
	});
	assert.equal(result.error, undefined);
	const prompt = calls[0].context.messages[0].content;
	assert.ok(Buffer.byteLength(prompt, "utf8") <= 16_384, Buffer.byteLength(prompt, "utf8"));
	assert.doesNotMatch(prompt, /supersecretvalue|abcdefghijklmnop|ghp_|sk-/);
	assert.match(prompt, /Migrate joysort2026/);
});

test("review digest on a crowded map keeps the latest complete activity lines in order within cap", async () => {
	// 128 nodes crowd the map far past the prompt cap; the latest
	// activity must still survive as whole lines, oldest first.
	const nodes = Array.from({ length: 128 }, (_, i) => ({
		id: `t${i}`,
		parentId: null,
		title: `Node title ${i} ${"word ".repeat(20)}`,
		kind: "task",
		status: "in_progress",
		origin: "agent",
		createdSeq: i + 1,
		updatedSeq: i + 1,
	}));
	const lines = Array.from({ length: 60 }, (_, i) => {
		const n = String(i + 1).padStart(2, "0");
		return `user: activity-${n} ${"detail ".repeat(28)}end-${n}`;
	});
	const result = await doReview({ state: makeState({ nodes }), lines });

	assert.equal(result.error, undefined);
	const prompt = calls[0].context.messages[0].content;
	assert.ok(Buffer.byteLength(prompt, "utf8") <= 16_384, Buffer.byteLength(prompt, "utf8"));
	const activity = prompt.slice(prompt.indexOf("Recent activity:"));
	assert.ok(activity.length > 0, "expected a Recent activity section");
	const indices = [...activity.matchAll(/activity-(\d\d)/g)].map((m) => Number(m[1]));
	// A complete chronological suffix of the 60 input lines: whatever
	// number fits, it ends at the newest line and has no gaps or
	// partial lines, and it always keeps at least the last three.
	assert.ok(indices.length >= 3, `expected at least 3 activity lines, got ${indices.length}`);
	assert.equal(indices[indices.length - 1], 60);
	for (let i = 1; i < indices.length; i++) assert.equal(indices[i], indices[i - 1] + 1);
	for (const i of indices) {
		assert.match(activity, new RegExp(`end-${String(i).padStart(2, "0")}(?!\\d)`));
	}
	assert.doesNotMatch(activity, /\[truncated\]/);
	assert.doesNotMatch(prompt, /activity-0[1-6]\b/);
	assert.match(prompt, /Migrate joysort2026/);
});

// --- metric provenance: scheduler durations are not measurements ---

test("summarize(wait/task toolResults) drops scheduler duration instead of forwarding it as a metric", () => {
	for (const toolName of ["wait", "task"]) {
		assert.equal(
			summarize({
				role: "toolResult",
				toolName,
				isError: false,
				content: [{ type: "text", text: '<task-result duration="9.7s">done</task-result>' }],
			}),
			`tool ${toolName}: ok`,
		);
	}
});

test("summarize(smart_todo toolResult) does not mine goal targets from an echoed recap", () => {
	assert.equal(
		summarize({
			role: "toolResult",
			toolName: "smart_todo",
			isError: false,
			content: [{ type: "text", text: "Recap: target 10 tok/s; last run 9.7 tok/s" }],
		}),
		"tool smart_todo: ok",
	);
});

const METRIC_TARGET_LINES = ["user: target 10 tok/s", "tool wait: ok metric=9.7 s"];

for (const [label, mutate] of [
	["add rationale", (output) => { output.apply = [{ op: "add", ref: "r1", parentId: "t1", title: "Speed up", kind: "task", rationale: "Measured 9.7 tok/s, below target" }]; }],
	["flag.note", (output) => { output.flag = { kind: "drift", note: "Measured 9.7 tok/s, below target" }; }],
	["note text", (output) => { output.apply = [{ op: "note", id: "t1", text: "Measured 9.7 tok/s, below target" }]; }],
	["proposal evidence", (output) => { output.propose = [{ op: "done", id: "t1", evidence: "Measured 9.7 tok/s" }]; }],
]) {
	test(`review discards unverified 9.7 tok/s claim in ${label} atomically`, async () => {
		const output = JSON.parse(JSON.stringify(VALID_OUTPUT));
		mutate(output);
		const result = await doReview({
			lines: METRIC_TARGET_LINES,
			behavior: () => assistantMessage(JSON.stringify(output)),
		});
		assert.ok(result.error, "expected an error for an unverified metric claim");
		assert.equal(result.output, undefined);
		assert.equal(result.summary, "");
		assert.deepEqual(result.spend, { reviews: 1, inputTokens: 120, outputTokens: 40 });
		assert.equal(result.model, "test/small-1");
	});
}

for (const [label, note] of [
	["number and unit split by a newline", "Measured 9.7\ntok/s, below target"],
	["number on a fresh line", "Measured\n9.7 tok/s, below target"],
]) {
	test(`review discards a 9.7 tok/s claim split by a newline in flag.note (${label}) atomically`, async () => {
		// The newline only exists after JSON decoding; a raw-JSON scan
		// would see the \n escape and miss the claim. The decision also
		// carries otherwise-valid apply/propose entries: all of it must
		// be discarded, while the provider spend is still counted.
		const output = JSON.parse(JSON.stringify(VALID_OUTPUT));
		output.apply = [{ op: "note", id: "t1", text: "Benchmark next" }];
		output.propose = [{ op: "done", id: "t1", evidence: "Benchmark next" }];
		output.flag = { kind: "drift", note };
		const result = await doReview({
			lines: METRIC_TARGET_LINES,
			behavior: () => assistantMessage(JSON.stringify(output)),
		});
		assert.ok(result.error, "expected an error for an unverified metric claim");
		assert.equal(result.output, undefined);
		assert.equal(result.summary, "");
		assert.deepEqual(result.spend, { reviews: 1, inputTokens: 120, outputTokens: 40 });
		assert.equal(result.model, "test/small-1");
		assert.equal(calls.length, 1);
	});
}

test("review allows a measured 3.1 tok/s from source text alongside a 10 tok/s target", async () => {
	const output = JSON.parse(JSON.stringify(VALID_OUTPUT));
	output.apply = [{ op: "add", ref: "r1", parentId: "t1", title: "Speed up", kind: "task", rationale: "Measured 3.1 tok/s, below target 10 tok/s" }];
	const result = await doReview({
		lines: ["user: target 10 tok/s", "tool bash: ok metric=3.1 tok/s"],
		behavior: () => assistantMessage(JSON.stringify(output)),
	});
	assert.equal(result.error, undefined);
	assert.deepEqual(result.output, output);
});

test("review allows a measured 3.1tok/s claim spelled without a space in an add", async () => {
	const output = JSON.parse(JSON.stringify(VALID_OUTPUT));
	output.apply = [{ op: "add", ref: "r1", parentId: "t1", title: "Speed up", kind: "task", rationale: "Measured 3.1tok/s, below target 10 tok/s" }];
	const result = await doReview({
		lines: ["user: target 10 tok/s", "tool bash: ok metric=3.1 tok/s"],
		behavior: () => assistantMessage(JSON.stringify(output)),
	});
	assert.equal(result.error, undefined);
	assert.deepEqual(result.output, output);
});
test("review summary redacts flag notes and stays within 320 bytes", async () => {
	const result = await doReview({
		behavior: () =>
			assistantMessage(
				JSON.stringify({
					...VALID_OUTPUT,
					flag: { kind: "drift", note: `api_key=supersecretvalue ${"z".repeat(400)}` },
				}),
			),
	});
	assert.equal(result.error, undefined);
	assert.doesNotMatch(result.summary, /supersecretvalue/);
	assert.ok(Buffer.byteLength(result.summary, "utf8") <= 320);
});
