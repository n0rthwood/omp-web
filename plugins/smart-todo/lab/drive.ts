// Command-line driver for an agent experiment against an omp-web instance.
//
//   ~/.bun/bin/bun plugins/smart-todo/lab/drive.ts <command> [flags]
//
// One command per action, one compact JSON document on stdout, exit code 0 on
// success and non-zero with `{"error": …}` on failure. See DRIVE.md for the
// API sequence behind every command (with route citations).
//
// Transport: node:http / node:https only. Bun's `fetch` sends every request,
// loopback included, through HTTP_PROXY / HTTPS_PROXY and ignores NO_PROXY;
// Bun's node:http does not read the proxy environment at all (measured on Bun
// 1.4.5 with a recording proxy: fetch → proxy, node:http → direct, both for
// 127.0.0.1 and for a LAN address).
//
// The password and the Authorization header never reach stdout, stderr, the
// state directory or an error message.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in tests/lab-drive.test.mjs)
// ---------------------------------------------------------------------------

export type Json = Record<string, unknown>;

export class DriveError extends Error {
	constructor(message: string, readonly extra: Json = {}) {
		super(message);
		this.name = "DriveError";
	}
}

export function isRecord(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…[+${text.length - max}]`;
}

/** Flags that never take a value. */
export const BOOLEAN_FLAGS: readonly string[] = [
	"smart-todo", "cancel", "attach", "no-validate-cwd", "force", "help", "no-sse", "full",
];

export interface ParsedArgs {
	command: string;
	flags: Record<string, string | true>;
	positionals: string[];
}

/**
 * `--key value`, `--key=value` and bare boolean flags. A value may start with
 * `-` or `--` only in the `--key=value` form (a prompt that begins with a dash).
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
	const flags: Record<string, string | true> = {};
	const positionals: string[] = [];
	let command = "";
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (!arg.startsWith("--") || arg === "--") {
			if (!command) command = arg;
			else positionals.push(arg);
			continue;
		}
		const eq = arg.indexOf("=");
		if (eq > 2) {
			flags[arg.slice(2, eq)] = arg.slice(eq + 1);
			continue;
		}
		const key = arg.slice(2);
		if (BOOLEAN_FLAGS.includes(key)) {
			flags[key] = true;
			continue;
		}
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) throw new DriveError(`--${key} needs a value (use --${key}=<value> for a value that starts with --)`);
		flags[key] = next;
		i++;
	}
	return { command, flags, positionals };
}

/**
 * `@path` reads the file (one trailing newline dropped), `@@text` is the
 * literal `@text`, anything else is returned unchanged.
 */
export function expandAtFile(value: string, read: (path: string) => string = (path) => readFileSync(path, "utf8")): string {
	if (value.startsWith("@@")) return value.slice(1);
	if (!value.startsWith("@")) return value;
	const path = value.slice(1);
	if (!path) throw new DriveError("@ needs a file path");
	let text: string;
	try {
		text = read(path);
	} catch {
		throw new DriveError(`cannot read ${path}`);
	}
	return text.replace(/\r?\n$/, "");
}

/**
 * Value of `key` in a systemd-style env file. systemd strips one pair of
 * surrounding quotes; so does this. Returns undefined when the key is absent.
 */
export function parseEnvValue(text: string, key: string): string | undefined {
	let found: string | undefined;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const body = line.startsWith("export ") ? line.slice(7).trimStart() : line;
		const eq = body.indexOf("=");
		if (eq <= 0 || body.slice(0, eq).trim() !== key) continue;
		let value = body.slice(eq + 1).trim();
		const quote = value[0];
		if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) {
			value = value.slice(1, -1);
			if (quote === '"') value = value.replace(/\\(["\\$`])/g, "$1");
		}
		found = value;
	}
	return found;
}

/** `default|full|none` or a comma list; undefined = let the server decide. */
export function parseTools(value: string | undefined): string[] | undefined {
	if (value === undefined) return undefined;
	const v = value.trim();
	if (v === "default") return ["read", "bash", "edit", "write"];
	if (v === "full") return ["read", "bash", "edit", "write", "grep", "glob"];
	if (v === "none") return [];
	const names = v.split(",").map((name) => name.trim()).filter(Boolean);
	if (names.length === 0) throw new DriveError("--tools needs default|full|none or a comma list of tool names");
	return names;
}

export function isLoopbackHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
}

// --- transcript compaction -------------------------------------------------

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of list(content)) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (isRecord(block) && block.type === "image") parts.push("[image]");
	}
	return parts.join("\n");
}

function isoTime(value: unknown): string | undefined {
	const ms = num(value);
	if (ms === undefined) return undefined;
	const date = new Date(ms);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

const KEY_ARG_CHARS = 200;

/** A tool call's arguments, each value bounded; long strings are cut, objects are sized. */
export function keyArgs(input: unknown): Json {
	const out: Json = {};
	if (!isRecord(input)) return out;
	for (const [key, value] of Object.entries(input)) {
		if (typeof value === "string") out[key] = clip(value, KEY_ARG_CHARS);
		else if (typeof value === "number" || typeof value === "boolean" || value === null) out[key] = value;
		else if (Array.isArray(value)) out[key] = clip(JSON.stringify(value), KEY_ARG_CHARS);
		else if (isRecord(value)) out[key] = clip(JSON.stringify(value), KEY_ARG_CHARS);
	}
	return out;
}

export interface CompactOptions {
	textChars?: number;
	resultChars?: number;
	customChars?: number;
}

/**
 * Compact one page of the web transcript (`context.messages` with the parallel
 * `context.entryIds`). Tool calls arrive normalized as
 * `{type:"toolCall", toolCallId, toolName, input}`; the raw journal shape
 * `{id, name, arguments}` is accepted too.
 */
export function compactTranscript(messages: readonly unknown[], entryIds: readonly unknown[] = [], options: CompactOptions = {}): Json[] {
	const textChars = options.textChars ?? 1200;
	const resultChars = options.resultChars ?? 300;
	const customChars = options.customChars ?? 500;
	const items: Json[] = [];
	messages.forEach((message, index) => {
		if (!isRecord(message)) return;
		const role = str(message.role) ?? "unknown";
		const item: Json = { role };
		const id = str(entryIds[index]);
		if (id) item.id = id;
		const time = isoTime(message.timestamp);
		if (time) item.time = time;
		if (role === "assistant") {
			const text = textOf(message.content).trim();
			if (text) item.text = clip(text, textChars);
			const calls: Json[] = [];
			for (const block of list(message.content)) {
				if (!isRecord(block) || block.type !== "toolCall") continue;
				calls.push({ name: str(block.toolName) ?? str(block.name) ?? "?", args: keyArgs(block.input ?? block.arguments) });
			}
			if (calls.length) item.toolCalls = calls;
			if (typeof message.stopReason === "string" && message.stopReason !== "stop" && message.stopReason !== "toolUse") item.stopReason = message.stopReason;
			if (typeof message.errorMessage === "string") item.error = clip(message.errorMessage, 300);
		} else if (role === "toolResult") {
			item.name = str(message.toolName) ?? "?";
			item.ok = message.isError !== true;
			item.text = clip(textOf(message.content).trim(), resultChars);
		} else if (role === "custom") {
			item.customType = str(message.customType) ?? "?";
			item.text = clip(textOf(message.content).trim(), customChars);
			if (isRecord(message.details) && message.details.version === 2 && Array.isArray(message.details.nodes)) item.smartTodoRevision = message.details.revision;
		} else if (role === "bashExecution") {
			item.command = clip(str(message.command) ?? "", 300);
			item.exitCode = message.exitCode ?? null;
			item.text = clip(str(message.output) ?? "", resultChars);
		} else {
			item.text = clip(textOf(message.content).trim(), textChars);
		}
		items.push(item);
	});
	return items;
}

// --- running counts --------------------------------------------------------

export interface Stats {
	userMessages: number;
	assistantSteps: number;
	toolCalls: Record<string, number>;
	toolErrors: number;
	taskDispatches: number;
	subagentResults: number;
	custom: Record<string, number>;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
	lastAssistant?: { text: string; time?: string; model?: string; stopReason?: string };
	lastUserTime?: string;
}

export function emptyStats(): Stats {
	return {
		userMessages: 0, assistantSteps: 0, toolCalls: {}, toolErrors: 0, taskDispatches: 0, subagentResults: 0,
		custom: {}, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
	};
}

/** Fold one transcript page into the running counts (mutates and returns `stats`). */
export function accumulateStats(stats: Stats, messages: readonly unknown[]): Stats {
	for (const message of messages) {
		if (!isRecord(message)) continue;
		if (message.role === "user") {
			stats.userMessages++;
			const time = isoTime(message.timestamp);
			if (time) stats.lastUserTime = time;
		} else if (message.role === "assistant") {
			stats.assistantSteps++;
			for (const block of list(message.content)) {
				if (!isRecord(block) || block.type !== "toolCall") continue;
				const name = str(block.toolName) ?? str(block.name) ?? "?";
				stats.toolCalls[name] = (stats.toolCalls[name] ?? 0) + 1;
				if (name === "task") stats.taskDispatches++;
			}
			const usage = message.usage;
			if (isRecord(usage)) {
				stats.tokens.input += num(usage.input) ?? 0;
				stats.tokens.output += num(usage.output) ?? 0;
				stats.tokens.cacheRead += num(usage.cacheRead) ?? 0;
				stats.tokens.cacheWrite += num(usage.cacheWrite) ?? 0;
				if (isRecord(usage.cost)) stats.tokens.cost += num(usage.cost.total) ?? 0;
			}
			const text = textOf(message.content).trim();
			if (text) {
				stats.lastAssistant = {
					text: clip(text, 1500),
					...(isoTime(message.timestamp) ? { time: isoTime(message.timestamp) } : {}),
					...(str(message.model) ? { model: `${str(message.provider) ?? "?"}/${str(message.model)}` } : {}),
					...(str(message.stopReason) ? { stopReason: str(message.stopReason) } : {}),
				};
			}
		} else if (message.role === "toolResult") {
			if (message.isError === true) stats.toolErrors++;
		} else if (message.role === "custom") {
			const type = str(message.customType) ?? "?";
			stats.custom[type] = (stats.custom[type] ?? 0) + 1;
			if (type === "async-result") stats.subagentResults++;
		}
	}
	return stats;
}

// --- extension UI dialogs --------------------------------------------------

/** Dialog methods that block the run until the browser answers. */
export const BLOCKING_UI_METHODS: readonly string[] = ["select", "confirm", "input", "editor", "form", "ask", "plan_review", "custom"];

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function attr(tag: string, name: string): string | undefined {
	const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
	return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/** Plain-text rendering of an ask form's HTML: prose plus one marker per control. */
export function htmlToText(html: string): string {
	let text = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
	text = text.replace(/<input\b[^>]*>/gi, (tag) => {
		const type = (attr(tag, "type") ?? "text").toLowerCase();
		const name = attr(tag, "name") ?? "";
		const value = attr(tag, "value");
		if (type === "hidden") return "";
		if (type === "radio" || type === "checkbox") return `\n(${type === "radio" ? "o" : "x"}) ${name}=${value ?? "on"}${/\bchecked\b/i.test(tag) ? " [default]" : ""} `;
		return ` [${type} ${name}${value !== undefined ? `=${value}` : ""}] `;
	});
	text = text.replace(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi, (_all, attrs: string, body: string) => ` [textarea ${attr(attrs, "name") ?? ""}${body.trim() ? `=${body.trim()}` : ""}] `);
	text = text.replace(/<select\b([^>]*)>/gi, (_all, attrs: string) => `\n[select ${attr(attrs, "name") ?? ""}${/\bmultiple\b/i.test(attrs) ? " multiple" : ""}]`);
	text = text.replace(/<option\b([^>]*)>/gi, (_all, attrs: string) => `\n  - ${attr(attrs, "value") !== undefined ? `${attr(attrs, "value")}: ` : ""}`);
	text = text.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|label|h[1-6]|tr|fieldset|legend|select|form|section)>/gi, "\n");
	text = text.replace(/<[^>]+>/g, "");
	text = text.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (all, code: string) => {
		const known = ENTITIES[code.toLowerCase()];
		if (known !== undefined) return known;
		if (code[0] === "#") {
			const point = code[1]?.toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
			return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : all;
		}
		return all;
	});
	return text.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
}

/** Compact, answerable description of one pending `extension_ui_request`. */
export function describeUiRequest(request: Json, maxChars = 4000): Json {
	const method = str(request.method) ?? "?";
	const out: Json = { id: request.id, method };
	if (num(request.expiresAt) !== undefined) out.expiresAt = isoTime(request.expiresAt);
	let text = "";
	if (method === "form") {
		text = htmlToText(str(request.html) ?? "");
		out.answerWith = "--data '{\"<field name>\": <value>, …}'";
	} else if (method === "ask") {
		const lines: string[] = [];
		for (const question of list(request.questions)) {
			if (!isRecord(question)) continue;
			lines.push(`[${str(question.id) ?? "?"}] ${str(question.header) ? `${str(question.header)}: ` : ""}${str(question.question) ?? ""}${question.multi === true ? " (multi)" : ""}`);
			list(question.options).forEach((option, index) => {
				const label = isRecord(option) ? str(option.label) ?? "" : String(option);
				const description = isRecord(option) ? str(option.description) : undefined;
				lines.push(`  ${index}. ${label}${description ? ` — ${description}` : ""}${question.recommended === index ? " [recommended]" : ""}`);
			});
		}
		text = lines.join("\n");
		out.answerWith = "--ask '{\"kind\":\"submit\",\"results\":[{\"id\",\"question\",\"options\":[labels],\"multi\":false,\"selectedOptions\":[labels],\"customInput\"?}]}' or --ask '{\"kind\":\"chat\",\"discussion\":[{\"id\",\"text\"}]}'";
	} else if (method === "select") {
		const options = list(request.options).map((option, index) => `  ${index}. ${isRecord(option) ? str(option.label) ?? "" : String(option)}`);
		text = [str(request.title) ?? "", ...options].join("\n");
		out.answerWith = "--value '<option label>'";
	} else if (method === "confirm") {
		text = [str(request.title) ?? "", str(request.message) ?? ""].filter(Boolean).join("\n");
		out.answerWith = "--confirmed true|false";
	} else if (method === "input" || method === "editor") {
		text = [str(request.title) ?? "", str(request.placeholder) ?? str(request.prefill) ?? ""].filter(Boolean).join("\n");
		out.answerWith = "--value '<text>'";
	} else if (method === "plan_review") {
		text = [str(request.title) ?? "", str(request.planFilePath) ?? "", str(request.planContent) ?? ""].filter(Boolean).join("\n");
		out.answerWith = "--value '<choice>' (see components/ChatWindow.tsx plan review)";
	} else {
		text = list(request.lines).map(String).join("\n");
	}
	out.text = clip(text, maxChars);
	return out;
}

// --- Smart TODO ------------------------------------------------------------

export const SMART_ENTRY_TYPES: readonly string[] = ["smart-todo-state", "smart-todo-switch", "smart-todo-spend", "smart-todo-dispatch"];
const OPEN_STATUSES: readonly string[] = ["candidate", "proposed", "pending", "in_progress", "blocked"];

export interface SmartCache {
	state?: Json;
	stateAt?: string;
	revisions: number;
	on?: boolean;
	spend?: Json;
}

/**
 * Fold journal entries (oldest first) into the newest Smart TODO view, the way
 * the extension's own rebuild reads them: newest `smart-todo-state` after the
 * last `reset_boundary`, newest switch, newest spend account.
 */
export function foldSmartEntries(cache: SmartCache, entries: readonly unknown[]): SmartCache {
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		if (entry.type === "reset_boundary") {
			delete cache.state;
			delete cache.stateAt;
			continue;
		}
		if (entry.type !== "custom") continue;
		const data = entry.data;
		if (entry.customType === "smart-todo-state" && isRecord(data) && Array.isArray(data.nodes)) {
			cache.state = data;
			cache.stateAt = str(entry.timestamp);
			cache.revisions++;
			if (isRecord(data.spend)) cache.spend = data.spend;
		} else if (entry.customType === "smart-todo-switch" && isRecord(data)) {
			cache.on = data.on === true;
		} else if (entry.customType === "smart-todo-spend" && isRecord(data)) {
			cache.spend = data;
		}
	}
	return cache;
}

/** Compact view of a Smart TODO state (the full journal state or a card's `uiProjection`). */
export function summarizeSmart(state: Json, options: { verdicts?: number; reasoningChars?: number } = {}): Json {
	const requirements = list(state.requirements).filter(isRecord);
	const nodes = list(state.nodes).filter(isRecord);
	const decisions = list(state.decisions).filter(isRecord);
	const verdicts = list(state.verdicts).filter(isRecord);
	const open = nodes.filter((node) => OPEN_STATUSES.includes(str(node.status) ?? ""));
	const reqCounts: Record<string, number> = {};
	for (const requirement of requirements) {
		const status = str(requirement.status) ?? "?";
		reqCounts[status] = (reqCounts[status] ?? 0) + 1;
	}
	return {
		revision: state.revision,
		goal: isRecord(state.goal) ? { source: state.goal.source, text: clip(str(state.goal.text) ?? "", 400) } : null,
		focus: state.focus ?? null,
		...(state.disabled !== undefined ? { disabled: state.disabled } : {}),
		requirementCounts: reqCounts,
		requirements: requirements.map((r) => ({
			id: r.id, status: r.status, text: clip(str(r.text) ?? "", 200),
			...(r.ownerCheck === true ? { ownerCheck: true } : {}),
			...(str(r.evidence) ? { evidence: clip(str(r.evidence)!, 200) } : {}),
		})),
		nodeCounts: { total: nodes.length, open: open.length },
		openNodes: open.map((n) => ({
			id: n.id, status: n.status, kind: n.kind, title: clip(str(n.title) ?? "", 120),
			...(n.ownerCheck === true ? { ownerCheck: true } : {}),
			...(Array.isArray(n.serves) ? { serves: n.serves } : {}),
		})),
		undecided: open.filter((n) => n.status === "candidate" || n.status === "proposed").map((n) => n.id),
		openDecisions: decisions.filter((d) => d.status === "open").map((d) => ({
			id: d.id, question: d.question, why: d.why, options: d.options,
			...(d.recommendation !== undefined ? { recommendation: d.recommendation } : {}),
			...(d.nodeId !== undefined ? { nodeId: d.nodeId } : {}),
		})),
		verdicts: verdicts.slice(-(options.verdicts ?? 4)).reverse().map((v) => ({
			id: v.id, kind: v.kind, ...(v.subject !== undefined ? { subject: v.subject } : {}),
			conclusion: v.conclusion, reasoning: clip(str(v.reasoning) ?? "", options.reasoningChars ?? 800),
			...(v.model !== undefined ? { model: v.model } : {}),
		})),
		spend: state.spend ?? null,
	};
}

/** Newest Smart TODO card projection in a transcript page (`details` of a card or of a `smart_todo` tool result). */
export function newestSmartProjection(messages: readonly unknown[]): { details: Json; from: string; time?: string } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isRecord(message) || !isRecord(message.details)) continue;
		const details = message.details;
		if (details.version !== 2 || !Array.isArray(details.nodes) || !Array.isArray(details.requirements)) continue;
		const from = message.role === "custom" ? `card:${str(message.customType) ?? "?"}` : `toolResult:${str(message.toolName) ?? "?"}`;
		return { details, from, ...(isoTime(message.timestamp) ? { time: isoTime(message.timestamp) } : {}) };
	}
	return undefined;
}

/** Open owner decisions advertised by the Smart TODO widget line in `get_state.extensionWidgets`. */
export function widgetDecisionCount(widgets: unknown): number {
	for (const widget of list(widgets)) {
		if (!isRecord(widget) || widget.key !== "smart-todo") continue;
		for (const line of list(widget.lines)) {
			const match = /(\d+) owner decisions?\b/.exec(String(line));
			if (match) return Number(match[1]);
		}
	}
	return 0;
}

// --- settle detection ------------------------------------------------------

/** Why the session is not idle, from one `GET /api/agent/[id]` answer. Empty = idle. */
export function busyReasons(agent: unknown): string[] {
	if (!isRecord(agent) || agent.running !== true || !isRecord(agent.state)) return [];
	const state = agent.state;
	const reasons: string[] = [];
	if (state.isStreaming === true) reasons.push("streaming");
	if (state.isPromptRunning === true) reasons.push("prompt_running");
	if (state.isCompacting === true) reasons.push("compacting");
	if (state.isBashRunning === true) reasons.push("bash_running");
	if ((num(state.pendingMessageCount) ?? 0) > 0 || (num(state.queuedMessageCount) ?? 0) > 0) reasons.push("queued_messages");
	if (state.isSettled === false) reasons.push("not_settled");
	if (state.hasPendingAsyncWork === true) reasons.push("pending_async_work");
	if (list(state.subagents).some((s) => isRecord(s) && (s.status === "pending" || s.status === "running"))) reasons.push("subagents_running");
	return reasons;
}

export type WaitCondition = "settled" | "ask" | "decision";

export interface SettleSample {
	/** ms clock of the observation. */
	at: number;
	/** False when the probe failed: nothing is known, the quiet period restarts. */
	reachable: boolean;
	busy: string[];
	asks: number;
	decisions: number;
}

export interface SettleOutcome {
	reason: "settled" | "ask" | "decision" | "timeout";
	waitedMs: number;
	idleForMs?: number;
	busy?: string[];
}

export interface SettleTracker {
	push(sample: SettleSample): SettleOutcome | null;
	/** A run-activity event seen between probes (SSE): the quiet period restarts. */
	activity(at: number): void;
	idleSince(): number | null;
}

/**
 * The settle rule. The session is settled only after it has been OBSERVED idle
 * continuously for `quietMs`: every probe in that span reachable and idle, and
 * no run-activity event in between. A run that starts right after an apparent
 * stop (Smart TODO's stop hook continuing the run, a late judge verdict
 * resuming it, a native-goal continuation, a queued follow-up) resets the span.
 * A pending blocking dialog ends the wait whenever `settled` or `ask` is
 * wanted: a session blocked on a dialog can never settle.
 */
export function createSettleTracker(options: { until: ReadonlySet<WaitCondition>; quietMs: number; timeoutMs: number; startedAt: number }): SettleTracker {
	let idleSince: number | null = null;
	let lastBusy: string[] = [];
	return {
		activity() {
			idleSince = null;
		},
		idleSince: () => idleSince,
		push(sample) {
			const waitedMs = sample.at - options.startedAt;
			if (sample.reachable) {
				lastBusy = sample.busy;
				if (sample.asks > 0 && (options.until.has("ask") || options.until.has("settled"))) return { reason: "ask", waitedMs };
				if (sample.decisions > 0 && options.until.has("decision")) return { reason: "decision", waitedMs };
				if (sample.busy.length > 0) idleSince = null;
				else if (idleSince === null) idleSince = sample.at;
				if (options.until.has("settled") && idleSince !== null && sample.at - idleSince >= options.quietMs) {
					return { reason: "settled", waitedMs, idleForMs: sample.at - idleSince };
				}
			} else {
				idleSince = null;
			}
			if (waitedMs >= options.timeoutMs) return { reason: "timeout", waitedMs, busy: sample.reachable ? lastBusy : ["unreachable"] };
			return null;
		},
	};
}

/** SSE frame types that prove the agent is (or just was) working. */
export const ACTIVITY_EVENTS: readonly string[] = [
	"agent_start", "message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_end",
	"auto_compaction_start", "compaction_start", "subagent_lifecycle", "subagent_progress",
];

/** Incremental `text/event-stream` parser: feed chunks, get the JSON of each complete `data:` event. */
export function createSseParser(onEvent: (event: Json) => void): (chunk: string) => void {
	let buffer = "";
	return (chunk) => {
		buffer += chunk;
		for (;;) {
			const end = buffer.indexOf("\n\n");
			if (end < 0) return;
			const block = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
			if (!data) continue;
			try {
				const parsed: unknown = JSON.parse(data);
				if (isRecord(parsed)) onEvent(parsed);
			} catch {
				// A malformed frame is skipped; the poll fallback covers what it carried.
			}
		}
	};
}

export interface Page {
	messages: unknown[];
	entryIds: string[];
	hasEarlier: boolean;
	headEntryId: string | null;
}

/**
 * A bounded default (`tail=`) window with earlier history has the session's
 * chain-head `eager-task-prelude` PREPENDED out of position
 * (lib/session-history.ts, "Injected system preludes"), and `headEntryId`
 * names that prelude — paging `before` it would return nothing. Drop it and
 * point the head at the first in-window entry; the prelude comes back at its
 * real position when the walk reaches it.
 */
export function stripPrependedPrelude(page: Page, isTailWindow: boolean): Page {
	const first = page.messages[0];
	if (!isTailWindow || !page.hasEarlier || page.messages.length < 2) return page;
	if (!isRecord(first) || first.role !== "custom" || first.customType !== "eager-task-prelude") return page;
	return { messages: page.messages.slice(1), entryIds: page.entryIds.slice(1), hasEarlier: true, headEntryId: page.entryIds[1] ?? null };
}

// ---------------------------------------------------------------------------
// HTTP layer (node:http / node:https only — never fetch)
// ---------------------------------------------------------------------------

interface Target {
	base: URL;
	auth?: string;
	origin?: string;
}

interface HttpResult {
	status: number;
	text: string;
}

function requestHeaders(target: Target, extra: Record<string, string>): Record<string, string> {
	return {
		Accept: "application/json",
		...(target.auth ? { Authorization: target.auth } : {}),
		// No Origin by default: lib/request-security.ts checks the origin only
		// when the header (or Sec-Fetch-Site) is present, and then requires it to
		// equal `<request protocol>//<Host>`.
		...(target.origin ? { Origin: target.origin } : {}),
		...extra,
	};
}

function rawRequest(target: Target, method: string, path: string, body: unknown, timeoutMs: number): Promise<HttpResult> {
	const url = new URL(path, target.base);
	const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
	const transport = url.protocol === "https:" ? https : http;
	return new Promise((resolvePromise, reject) => {
		let done = false;
		const finish = (fn: () => void) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			fn();
		};
		const req = transport.request({
			protocol: url.protocol,
			hostname: url.hostname,
			port: url.port || (url.protocol === "https:" ? 443 : 80),
			path: `${url.pathname}${url.search}`,
			method,
			agent: false,
			headers: requestHeaders(target, payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}),
		}, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => finish(() => resolvePromise({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") })));
			res.on("error", () => finish(() => reject(new DriveError(`${method} ${url.pathname}: response stream failed`))));
		});
		const timer = setTimeout(() => {
			finish(() => reject(new DriveError(`${method} ${url.pathname}: timed out after ${timeoutMs} ms`)));
			req.destroy();
		}, timeoutMs);
		req.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(new DriveError(`${method} ${url.pathname}: ${error.code ?? error.message}`))));
		if (payload) req.write(payload);
		req.end();
	});
}

/** One JSON API call. Throws a DriveError carrying the HTTP status and the server's own `error`. */
async function api(target: Target, method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<Json> {
	const result = await rawRequest(target, method, path, body, timeoutMs);
	let parsed: unknown;
	try {
		parsed = result.text ? JSON.parse(result.text) : {};
	} catch {
		parsed = undefined;
	}
	const pathname = path.split("?")[0];
	if (result.status < 200 || result.status >= 300 || (isRecord(parsed) && typeof parsed.error === "string")) {
		const reason = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : clip(result.text.replace(/\s+/g, " "), 200);
		throw new DriveError(`${method} ${pathname}: HTTP ${result.status}${reason ? `: ${reason}` : ""}`, {
			status: result.status,
			...(isRecord(parsed) && parsed.code !== undefined ? { code: parsed.code } : {}),
		});
	}
	if (!isRecord(parsed)) throw new DriveError(`${method} ${pathname}: HTTP ${result.status} with a non-JSON body`, { status: result.status });
	return parsed;
}

const agentPath = (id: string) => `/api/agent/${encodeURIComponent(id)}`;
const sessionPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}`;

/** `POST /api/agent/[id]` — resolves with the route's `data`. */
async function sendCommand(target: Target, id: string, command: Json, timeoutMs = 30_000): Promise<unknown> {
	return (await api(target, "POST", agentPath(id), command, timeoutMs)).data;
}

interface EventStream {
	close(): void;
	/** Resolves when the stream ended (server close, error, idle timeout or close()). */
	ended: Promise<string>;
}

/**
 * `GET /api/agent/[id]/events`. NOTE: this route starts a session host when
 * none is live, so callers open it only for a session they already know is
 * live (or one they are about to prompt). The server heartbeats every 30 s; a
 * stream silent for `idleMs` is treated as dead.
 */
function openEvents(target: Target, id: string, onEvent: (event: Json) => void, idleMs = 75_000): EventStream {
	const url = new URL(`${agentPath(id)}/events`, target.base);
	const transport = url.protocol === "https:" ? https : http;
	let finish: (why: string) => void = () => {};
	const ended = new Promise<string>((resolvePromise) => {
		finish = resolvePromise;
	});
	let closed = false;
	let idle: ReturnType<typeof setTimeout> | undefined;
	const end = (why: string) => {
		if (closed) return;
		closed = true;
		clearTimeout(idle);
		req.destroy();
		finish(why);
	};
	const arm = () => {
		clearTimeout(idle);
		idle = setTimeout(() => end("idle"), idleMs);
	};
	const req = transport.request({
		protocol: url.protocol,
		hostname: url.hostname,
		port: url.port || (url.protocol === "https:" ? 443 : 80),
		path: url.pathname,
		method: "GET",
		agent: false,
		headers: requestHeaders(target, { Accept: "text/event-stream" }),
	}, (res) => {
		if (res.statusCode !== 200) {
			res.resume();
			end(`http_${res.statusCode ?? 0}`);
			return;
		}
		const parse = createSseParser(onEvent);
		res.setEncoding("utf8");
		res.on("data", (chunk: string) => {
			arm();
			parse(chunk);
		});
		res.on("end", () => end("closed"));
		res.on("error", () => end("error"));
	});
	req.on("error", () => end("error"));
	arm();
	req.end();
	return { close: () => end("closed_by_client"), ended };
}

// ---------------------------------------------------------------------------
// Driver context and local state
// ---------------------------------------------------------------------------

interface SessionFile {
	tailCursor?: string | null;
	stats?: { cursor: string | null; stats: Stats };
	smart?: { cursor: string | null; cache: SmartCache };
}

interface Ctx {
	target: Target;
	flags: Record<string, string | true>;
	stateDir: string;
}

function flag(ctx: Ctx, name: string): string | undefined {
	const value = ctx.flags[name];
	return typeof value === "string" ? value : undefined;
}

function numberFlag(ctx: Ctx, name: string, fallback: number): number {
	const raw = flag(ctx, name);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0) throw new DriveError(`--${name} must be a non-negative number`);
	return value;
}

function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`);
}

function sessionFilePath(ctx: Ctx, id: string): string {
	return join(ctx.stateDir, `session-${id.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
}

function loadSessionFile(ctx: Ctx, id: string): SessionFile {
	return readJson<SessionFile>(sessionFilePath(ctx, id)) ?? {};
}

function saveSessionFile(ctx: Ctx, id: string, file: SessionFile): void {
	writeJson(sessionFilePath(ctx, id), file);
}

function requireSession(ctx: Ctx): string {
	const explicit = flag(ctx, "session");
	if (explicit) return explicit;
	const last = readJson<{ sessionId?: string }>(join(ctx.stateDir, "last.json"));
	if (last?.sessionId) return last.sessionId;
	throw new DriveError("no session: pass --session <id> (nothing recorded in the state dir yet)");
}

/** Append one record to the experiment's log of human interventions. */
function logAction(ctx: Ctx, action: string, record: Json): void {
	appendFileSync(join(ctx.stateDir, "actions.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), action, base: ctx.target.base.origin, ...record })}\n`);
}

function textFlag(ctx: Ctx, name: string): string | undefined {
	const raw = flag(ctx, name);
	return raw === undefined ? undefined : expandAtFile(raw);
}

const sleep = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));

// ---------------------------------------------------------------------------
// Shared API sequences
// ---------------------------------------------------------------------------

/** `GET /api/agent/[id]` — never starts a host (it only attaches to a live one). */
async function agentState(ctx: Ctx, id: string): Promise<Json> {
	return api(ctx.target, "GET", agentPath(id), undefined, 15_000);
}

/**
 * Pending blocking dialogs. They exist only on the event stream: the route
 * sends `connected` and then, in the same tick, every outstanding dialog as
 * current state. Only called for a live session (the route would start one).
 */
async function pendingDialogs(ctx: Ctx, id: string, budgetMs = 8000): Promise<{ dialogs: Json[]; connected: boolean }> {
	const dialogs = new Map<string, Json>();
	let connected = false;
	let settle: () => void = () => {};
	const gotConnected = new Promise<void>((resolvePromise) => {
		settle = resolvePromise;
	});
	const stream = openEvents(ctx.target, id, (event) => {
		if (event.type === "connected") {
			connected = true;
			settle();
		} else if (event.type === "extension_ui_request" && typeof event.id === "string" && BLOCKING_UI_METHODS.includes(str(event.method) ?? "")) {
			dialogs.set(event.id, event);
		} else if (event.type === "extension_ui_cancelled" && typeof event.requestId === "string") {
			dialogs.delete(event.requestId);
		}
	});
	await Promise.race([gotConnected, stream.ended, sleep(budgetMs)]);
	if (connected) await Promise.race([stream.ended, sleep(400)]);
	stream.close();
	return { dialogs: [...dialogs.values()], connected };
}

async function contextPage(ctx: Ctx, id: string, query: string): Promise<Page> {
	const body = await api(ctx.target, "GET", `${sessionPath(id)}/context?${query}`, undefined, 60_000);
	const context = isRecord(body.context) ? body.context : {};
	const page = isRecord(body.historyPage) ? body.historyPage : {};
	return stripPrependedPrelude({
		messages: list(context.messages),
		entryIds: list(context.entryIds).map(String),
		hasEarlier: page.hasEarlier === true,
		headEntryId: str(page.headEntryId) ?? null,
	}, query.startsWith("tail="));
}

/** True unless the server says the cursor entry is gone (compacted away, other branch, rewritten). */
async function cursorKnown(ctx: Ctx, id: string, cursor: string): Promise<boolean> {
	try {
		await api(ctx.target, "GET", `${sessionPath(id)}/context?around=${encodeURIComponent(cursor)}&limit=1`, undefined, 30_000);
		return true;
	} catch (error) {
		if (error instanceof DriveError && error.extra.code === "history_target_unavailable") return false;
		throw error;
	}
}

/**
 * Transcript items after `cursor`, oldest first. With no cursor (or a lost
 * one) the whole visible transcript is paged backwards, 100 at a time.
 */
async function transcriptSince(ctx: Ctx, id: string, cursor: string | null | undefined, maxPages = 400): Promise<{ messages: unknown[]; entryIds: string[]; cursor: string | null; reset: boolean; truncated: boolean }> {
	if (cursor && await cursorKnown(ctx, id, cursor)) {
		const page = await contextPage(ctx, id, `after=${encodeURIComponent(cursor)}`);
		return { messages: page.messages, entryIds: page.entryIds, cursor: page.entryIds.at(-1) ?? cursor, reset: false, truncated: false };
	}
	const pages: Page[] = [];
	let page = await contextPage(ctx, id, "tail=100");
	pages.push(page);
	while (page.hasEarlier && page.headEntryId && pages.length < maxPages) {
		page = await contextPage(ctx, id, `before=${encodeURIComponent(page.headEntryId)}&limit=100`);
		if (page.messages.length === 0) break;
		pages.push(page);
	}
	pages.reverse();
	const messages = pages.flatMap((p) => p.messages);
	const entryIds = pages.flatMap((p) => p.entryIds);
	return { messages, entryIds, cursor: entryIds.at(-1) ?? null, reset: Boolean(cursor), truncated: page.hasEarlier && pages.length >= maxPages };
}

async function refreshStats(ctx: Ctx, id: string): Promise<{ stats: Stats; note?: string }> {
	const file = loadSessionFile(ctx, id);
	const delta = await transcriptSince(ctx, id, file.stats?.cursor);
	const base = delta.reset || !file.stats ? emptyStats() : file.stats.stats;
	const stats = accumulateStats(base, delta.messages);
	file.stats = { cursor: delta.cursor, stats };
	saveSessionFile(ctx, id, file);
	const note = delta.truncated ? "transcript longer than the page cap; counts cover the newest part"
		: delta.reset ? "count cursor was lost (compaction or branch change); recounted from the visible transcript" : undefined;
	return { stats, ...(note ? { note } : {}) };
}

function sshRead(host: string, remoteCommand: string, timeoutMs: number): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		execFile("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, remoteCommand], { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 }, (error, stdout) => {
			// grep exits 1 when nothing matches: that is an empty answer, not a failure.
			if (error && !(typeof error.code === "number" && error.code === 1 && !stdout)) reject(new DriveError(`ssh ${host}: ${error.killed ? "timed out" : `exit ${String(error.code ?? "?")}`}`));
			else resolvePromise(stdout);
		});
	});
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Smart TODO journal entries read straight from the journal file on the host. */
async function sshSmartEntries(ctx: Ctx, id: string): Promise<{ entries: Json[]; from: string }> {
	const host = flag(ctx, "ssh-host")!;
	const glob = flag(ctx, "journal-glob");
	let pathArg: string;
	if (glob) {
		if (!/^[A-Za-z0-9_.\/*?~-]+$/.test(glob)) throw new DriveError("--journal-glob may contain only letters, digits and _ . / * ? ~ -");
		pathArg = glob;
	} else {
		const detail = await api(ctx.target, "GET", `${sessionPath(id)}?tail=1`, undefined, 60_000);
		const filePath = str(detail.filePath);
		if (!filePath) throw new DriveError("the session has no journal path; pass --journal-glob");
		pathArg = shellQuote(filePath);
	}
	const stdout = await sshRead(host, `grep -h -e '"customType":"smart-todo-' -e '"type":"reset_boundary"' -- ${pathArg}`, 120_000);
	const entries: Json[] = [];
	for (const line of stdout.split("\n")) {
		if (!line) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (isRecord(parsed)) entries.push(parsed);
		} catch {
			// A torn last line of a journal being written is skipped.
		}
	}
	return { entries, from: `ssh:${host}` };
}

interface SmartRead {
	source: "journal-entries" | "ssh-journal" | "transcript-projection" | "none";
	authoritative: boolean;
	cache: SmartCache;
	projection?: { details: Json; from: string; time?: string };
	entries?: Json[];
	note?: string;
}

/**
 * Newest Smart TODO state, best source first:
 *  1. live host (or --attach): `get_entries` over POST /api/agent/[id], incremental via `since`;
 *  2. --ssh-host: the journal file itself;
 *  3. otherwise the newest card / tool-result `details` projection in the transcript.
 */
async function readSmart(ctx: Ctx, id: string, live: boolean, wantHistory = false): Promise<SmartRead> {
	if (flag(ctx, "ssh-host")) {
		const { entries } = await sshSmartEntries(ctx, id);
		return { source: "ssh-journal", authoritative: true, cache: foldSmartEntries({ revisions: 0 }, entries), entries };
	}
	if (live || ctx.flags.attach === true) {
		const file = loadSessionFile(ctx, id);
		let entries: unknown[] | undefined;
		let cache: SmartCache = file.smart?.cache ?? { revisions: 0 };
		if (file.smart?.cursor && !wantHistory) {
			try {
				const data = await sendCommand(ctx.target, id, { type: "get_entries", since: file.smart.cursor }, 120_000);
				entries = isRecord(data) ? list(data.entries) : [];
			} catch (error) {
				if (!(error instanceof DriveError) || !/Unknown entries cursor/.test(error.message)) throw error;
			}
		}
		if (entries === undefined) {
			const data = await sendCommand(ctx.target, id, { type: "get_entries" }, 180_000);
			entries = isRecord(data) ? list(data.entries) : [];
			cache = { revisions: 0 };
		}
		cache = foldSmartEntries(cache, entries);
		const last = entries.at(-1);
		const cursor = isRecord(last) && typeof last.id === "string" ? last.id : file.smart?.cursor ?? null;
		const fresh = loadSessionFile(ctx, id);
		fresh.smart = { cursor, cache };
		saveSessionFile(ctx, id, fresh);
		return {
			source: "journal-entries", authoritative: true, cache,
			...(wantHistory ? { entries: entries.filter((e): e is Json => isRecord(e) && e.type === "custom" && SMART_ENTRY_TYPES.includes(str(e.customType) ?? "")) } : {}),
		};
	}
	// No live host: reading the entries would start one. Fall back to the transcript.
	let page = await contextPage(ctx, id, "tail=100");
	let projection = newestSmartProjection(page.messages);
	for (let i = 0; !projection && page.hasEarlier && page.headEntryId && i < 10; i++) {
		page = await contextPage(ctx, id, `before=${encodeURIComponent(page.headEntryId)}&limit=100`);
		projection = newestSmartProjection(page.messages);
	}
	const note = "no live session host: this is the newest card projection in the transcript (bounded text, newest verdict only, open decisions only). Pass --attach to start a host and read the journal entries, or --ssh-host to read the journal file.";
	return projection
		? { source: "transcript-projection", authoritative: false, cache: { revisions: 0 }, projection, note }
		: { source: "none", authoritative: false, cache: { revisions: 0 }, note: `no Smart TODO card in the newest transcript pages; ${note}` };
}

function smartView(read: SmartRead): Json {
	const state = read.cache.state ?? read.projection?.details;
	return {
		source: read.source,
		authoritative: read.authoritative,
		...(read.cache.on !== undefined ? { on: read.cache.on } : {}),
		...(read.cache.stateAt ? { stateAt: read.cache.stateAt } : read.projection?.time ? { stateAt: read.projection.time } : {}),
		...(read.projection ? { from: read.projection.from } : {}),
		...(read.source === "journal-entries" || read.source === "ssh-journal" ? { stateRevisionsSeen: read.cache.revisions } : {}),
		state: state ? summarizeSmart(state) : null,
		...(read.cache.spend && !state ? { spend: read.cache.spend } : {}),
		...(read.note ? { note: read.note } : {}),
	};
}

/** Send a prompt the way the composer does and watch the stream briefly for its own outcome. */
async function sendPrompt(ctx: Ctx, id: string, message: string, options: { streaming?: string; watchMs: number; connect: boolean }): Promise<Json> {
	const promptId = randomUUID();
	let outcome: "prompt_done" | "prompt_error" | null = null;
	let errorMessage: string | undefined;
	const notices: string[] = [];
	let resolveOutcome: () => void = () => {};
	const settled = new Promise<void>((resolvePromise) => {
		resolveOutcome = resolvePromise;
	});
	let resolveConnected: () => void = () => {};
	const connected = new Promise<void>((resolvePromise) => {
		resolveConnected = resolvePromise;
	});
	const stream = options.connect
		? openEvents(ctx.target, id, (event) => {
			if (event.type === "connected") resolveConnected();
			else if ((event.type === "prompt_done" || event.type === "prompt_error") && event.promptId === promptId) {
				if (event.type === "prompt_error") {
					outcome = "prompt_error";
					errorMessage = str(event.errorMessage) ?? "prompt failed";
				} else if (outcome === null) outcome = "prompt_done";
				resolveOutcome();
			} else if (event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string") {
				notices.push(clip(event.message, 500));
			}
		})
		: undefined;
	try {
		if (stream) await Promise.race([connected, stream.ended, sleep(8000)]);
		await sendCommand(ctx.target, id, {
			type: "prompt", promptId, message,
			...(options.streaming ? { streamingBehavior: options.streaming } : {}),
		}, 60_000);
		if (stream && options.watchMs > 0) await Promise.race([settled, stream.ended, sleep(options.watchMs)]);
		// prompt_error is followed by prompt_done for the same id: let it land.
		if (outcome !== null) await sleep(50);
	} finally {
		stream?.close();
	}
	if (outcome === "prompt_error") throw new DriveError(`prompt rejected by the session: ${errorMessage ?? "unknown"}`, { promptId, accepted: false });
	return { accepted: true, promptId, outcome, ...(notices.length ? { notices } : {}) };
}

async function waitPromptIdle(ctx: Ctx, id: string, timeoutMs: number): Promise<void> {
	const started = Date.now();
	for (;;) {
		const agent = await agentState(ctx, id);
		const state = isRecord(agent.state) ? agent.state : {};
		if (agent.running !== true || (state.isPromptRunning !== true && state.isStreaming !== true)) return;
		if (Date.now() - started > timeoutMs) throw new DriveError(`the session was still running a prompt after ${timeoutMs} ms`);
		await sleep(500);
	}
}

async function commandNames(ctx: Ctx, id: string): Promise<string[]> {
	const data = await sendCommand(ctx.target, id, { type: "get_commands" }, 60_000);
	const names: string[] = [];
	for (const command of isRecord(data) ? list(data.commands) : []) {
		if (!isRecord(command)) continue;
		if (typeof command.name === "string") names.push(command.name.replace(/^\//, ""));
		for (const alias of list(command.aliases)) names.push(String(alias).replace(/^\//, ""));
	}
	return names;
}

function sessionUrls(ctx: Ctx, id: string, cwd?: string): Json {
	const origin = ctx.target.base.origin;
	return {
		url: cwd ? `${origin}/p/${encodeURIComponent(cwd)}/s/${encodeURIComponent(id)}` : `${origin}/?session=${encodeURIComponent(id)}`,
		legacyUrl: `${origin}/?session=${encodeURIComponent(id)}`,
	};
}

function goalView(value: unknown): Json | null {
	if (!isRecord(value) || !isRecord(value.goal)) return null;
	const goal = value.goal;
	return {
		id: goal.id, status: goal.status, objective: clip(str(goal.objective) ?? "", 400),
		tokensUsed: goal.tokensUsed, timeUsedSeconds: goal.timeUsedSeconds,
		...(goal.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
		mode: value.mode,
	};
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdHealth(ctx: Ctx): Promise<Json> {
	return api(ctx.target, "GET", "/api/health", undefined, 15_000);
}

async function cmdNew(ctx: Ctx): Promise<Json> {
	const cwdArg = flag(ctx, "cwd");
	if (!cwdArg) throw new DriveError("new needs --cwd <dir>");
	const provider = flag(ctx, "provider");
	const modelId = flag(ctx, "model");
	if (Boolean(provider) !== Boolean(modelId)) throw new DriveError("--provider and --model go together");
	const thinkingLevel = flag(ctx, "thinking");
	const toolNames = parseTools(flag(ctx, "tools"));
	const goal = textFlag(ctx, "goal")?.trim();
	const message = textFlag(ctx, "message");
	const smart = ctx.flags["smart-todo"] === true;
	const planMode = flag(ctx, "plan-mode") ?? "off";
	if (goal !== undefined && !goal) throw new DriveError("--goal is empty");
	if (message !== undefined && !message.trim()) throw new DriveError("--message is empty");

	const record: Json = { cwd: cwdArg, provider, modelId, thinkingLevel, toolNames, goal, smartTodo: smart, message, steps: [] as string[] };
	const steps = record.steps as string[];
	let sessionId: string | undefined;
	try {
		// 1. Make the directory an allowed root, as the browser's cwd picker does.
		let cwd = cwdArg;
		if (ctx.flags["no-validate-cwd"] !== true) {
			const validated = await api(ctx.target, "POST", "/api/cwd/validate", { cwd: cwdArg }, 30_000);
			cwd = str(validated.cwd) ?? cwdArg;
			steps.push("cwd_validated");
		}
		// 2. Create the session runtime without sending anything.
		const created = await api(ctx.target, "POST", "/api/agent/new", {
			cwd, type: "ensure_session",
			...(toolNames ? { toolNames } : {}),
			...(provider && modelId ? { provider, modelId } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
		}, 180_000);
		sessionId = str(created.sessionId);
		if (!sessionId) throw new DriveError("POST /api/agent/new returned no sessionId");
		record.sessionId = sessionId;
		steps.push("session_created");
		mkdirSync(ctx.stateDir, { recursive: true });
		writeJson(join(ctx.stateDir, "last.json"), { sessionId, base: ctx.target.base.origin, cwd, createdAt: new Date().toISOString() });

		const out: Json = {
			sessionId, ...sessionUrls(ctx, sessionId, cwd), cwd,
			model: created.model ?? null, thinkingLevel: created.thinkingLevel ?? null, planMode: created.planMode ?? null,
		};

		// 3. The SDK refuses a goal in plan mode ("Exit plan mode before starting a goal.").
		if (isRecord(created.planMode) && created.planMode.enabled === true && planMode === "off") {
			out.planMode = (await sendCommand(ctx.target, sessionId, { type: "set_plan_mode", enabled: false })) ?? { enabled: false };
			out.planModeExited = true;
			steps.push("plan_mode_exited");
		}
		// 4. Native goal, before any prompt.
		if (goal) {
			const result = await sendCommand(ctx.target, sessionId, { type: "goal", op: "create", objective: goal });
			const state = isRecord(result) ? result.state : undefined;
			out.goal = goalView(state);
			if (!isRecord(out.goal) || out.goal.status !== "active") throw new DriveError("the goal command did not leave an active goal", { goal: out.goal });
			steps.push("goal_created");
		}
		// 5. Smart TODO on, before any prompt. An extension command is not an
		//    ACP builtin, so the composer sends it as a prompt; refuse to do that
		//    unless the host lists the command (otherwise the text would reach the model).
		if (smart) {
			const names = await commandNames(ctx, sessionId);
			if (!names.includes("smart-todo")) throw new DriveError("the session host does not list a /smart-todo command (extension not loaded?); nothing was sent to the model");
			const sent = await sendPrompt(ctx, sessionId, "/smart-todo on", { watchMs: 30_000, connect: ctx.flags["no-sse"] !== true });
			await waitPromptIdle(ctx, sessionId, 60_000);
			const tools = await sendCommand(ctx.target, sessionId, { type: "get_tools" });
			const toolActive = list(tools).some((tool) => isRecord(tool) && tool.name === "smart_todo" && tool.active === true);
			out.smartTodo = { on: toolActive, toolActive, outcome: sent.outcome, ...(sent.notices ? { notices: sent.notices } : {}) };
			if (!toolActive) throw new DriveError("/smart-todo on ran but the smart_todo tool is not active", { smartTodo: out.smartTodo });
			steps.push("smart_todo_on");
		}
		// 6. The first prompt.
		if (message !== undefined) {
			out.prompt = await sendPrompt(ctx, sessionId, message, { watchMs: numberFlag(ctx, "confirm-ms", 1500), connect: ctx.flags["no-sse"] !== true });
			steps.push("prompt_sent");
		}
		out.steps = steps;
		logAction(ctx, "new", { ...record, ok: true });
		return out;
	} catch (error) {
		mkdirSync(ctx.stateDir, { recursive: true });
		logAction(ctx, "new", { ...record, ok: false, error: error instanceof Error ? error.message : String(error) });
		if (error instanceof DriveError) throw new DriveError(error.message, { ...error.extra, ...(sessionId ? { sessionId } : {}), completedSteps: steps });
		throw error;
	}
}

async function cmdPrompt(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const message = textFlag(ctx, "message");
	if (message === undefined || !message.trim()) throw new DriveError("prompt needs --message <text or @file>");
	const streaming = flag(ctx, "streaming");
	if (streaming !== undefined && streaming !== "steer" && streaming !== "followUp") throw new DriveError("--streaming must be steer or followUp");
	const agent = await agentState(ctx, id);
	const busy = busyReasons(agent).filter((reason) => reason === "streaming" || reason === "prompt_running" || reason === "compacting" || reason === "bash_running");
	if (busy.length > 0 && !streaming && ctx.flags.force !== true) {
		throw new DriveError(`the session is busy (${busy.join(", ")}); pass --streaming steer|followUp to queue into the running turn, or wait`, { busy });
	}
	const record: Json = { sessionId: id, message, ...(streaming ? { streamingBehavior: streaming } : {}) };
	try {
		const sent = await sendPrompt(ctx, id, message, { ...(streaming ? { streaming } : {}), watchMs: numberFlag(ctx, "confirm-ms", 1500), connect: ctx.flags["no-sse"] !== true });
		logAction(ctx, "prompt", { ...record, promptId: sent.promptId, ok: true });
		return { sessionId: id, ...sent };
	} catch (error) {
		logAction(ctx, "prompt", { ...record, ok: false, error: error instanceof Error ? error.message : String(error) });
		throw error;
	}
}

async function cmdCommand(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const text = textFlag(ctx, "text")?.trim();
	if (!text || !text.startsWith("/")) throw new DriveError("command needs --text \"/name args\"");
	const name = /^\/([^\s]+)/.exec(text)?.[1] ?? "";
	const record: Json = { sessionId: id, text };
	try {
		// The composer first offers the text to the host's builtin executor…
		const result = await sendCommand(ctx.target, id, { type: "execute_slash_command", message: text }, 120_000);
		if (isRecord(result) && result.handled === true) {
			const output = list(result.output).map(String).filter((line) => line.trim());
			const out: Json = { sessionId: id, handled: "builtin", output };
			// …and sends the prompt a builtin hands back (ChatInput does the same).
			if (typeof result.prompt === "string" && result.prompt) {
				out.prompt = await sendPrompt(ctx, id, result.prompt, { watchMs: 1500, connect: ctx.flags["no-sse"] !== true });
				record.followUpPrompt = result.prompt;
			}
			logAction(ctx, "command", { ...record, handled: "builtin", ok: true });
			return out;
		}
		// …then falls back to sending it as a prompt, which is where extension
		// commands (/smart-todo) run. Guarded: an unknown command would be model input.
		if (ctx.flags.force !== true) {
			const names = await commandNames(ctx, id);
			if (!names.includes(name)) throw new DriveError(`/${name} is not a command of this session; nothing was sent (pass --force to send the text as a prompt anyway)`);
		}
		const sent = await sendPrompt(ctx, id, text, { watchMs: numberFlag(ctx, "confirm-ms", 30_000), connect: ctx.flags["no-sse"] !== true });
		logAction(ctx, "command", { ...record, handled: "prompt", promptId: sent.promptId, ok: true });
		return { sessionId: id, handled: "prompt", ...sent };
	} catch (error) {
		logAction(ctx, "command", { ...record, ok: false, error: error instanceof Error ? error.message : String(error) });
		throw error;
	}
}

async function cmdStatus(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const agent = await agentState(ctx, id);
	const live = agent.running === true;
	const state = isRecord(agent.state) ? agent.state : {};
	const busy = busyReasons(agent);
	const running = await api(ctx.target, "GET", "/api/agent/running", undefined, 15_000).catch(() => ({} as Json));
	const detail = await api(ctx.target, "GET", `${sessionPath(id)}?tail=1`, undefined, 60_000);
	const info = isRecord(detail.info) ? detail.info : {};
	const dialogs = live && ctx.flags["no-sse"] !== true ? await pendingDialogs(ctx, id) : { dialogs: [], connected: false };
	const { stats, note } = await refreshStats(ctx, id);
	const smart = await readSmart(ctx, id, live).catch((error: unknown) => ({ source: "none" as const, authoritative: false, cache: { revisions: 0 }, note: error instanceof Error ? error.message : String(error) }));
	const subagents = list(state.subagents).filter(isRecord);
	const subagentCounts: Record<string, number> = {};
	for (const subagent of subagents) {
		const status = str(subagent.status) ?? "?";
		subagentCounts[status] = (subagentCounts[status] ?? 0) + 1;
	}
	let sessionStats: unknown;
	if (live) sessionStats = await sendCommand(ctx.target, id, { type: "get_session_stats" }, 30_000).catch(() => undefined);
	const queued = isRecord(state.queuedMessages) ? state.queuedMessages : {};
	const lastAt = stats.lastAssistant?.time ? Date.parse(stats.lastAssistant.time) : Number.NaN;
	return {
		sessionId: id,
		name: info.name ?? null,
		cwd: info.cwd ?? null,
		hostLive: live,
		running: busy.length > 0,
		inRunningFeed: list(running.runningSessionIds).includes(id),
		busy,
		isStreaming: state.isStreaming === true,
		isPromptRunning: state.isPromptRunning === true,
		isSettled: live ? state.isSettled ?? null : true,
		model: isRecord(state.model) ? `${String(state.model.provider)}/${String(state.model.id)}` : stats.lastAssistant?.model ?? null,
		thinkingLevel: state.thinkingLevel ?? null,
		planMode: isRecord(state.planMode) ? state.planMode.enabled === true : isRecord(detail.planMode) ? detail.planMode.enabled === true : null,
		goal: goalView(state.goal),
		pendingDialogs: dialogs.dialogs.map((dialog) => describeUiRequest(dialog)),
		...(live && !dialogs.connected && ctx.flags["no-sse"] !== true ? { pendingDialogsNote: "event stream did not connect in time; dialogs unknown" } : {}),
		...(!live ? { pendingDialogsNote: "no live session host, so no dialog can be pending" } : {}),
		queued: { steering: list(queued.steering).map((m) => clip(String(m), 200)), followUp: list(queued.followUp).map((m) => clip(String(m), 200)) },
		lastAssistant: stats.lastAssistant ?? null,
		...(Number.isFinite(lastAt) ? { lastAssistantAgeS: Math.round((Date.now() - lastAt) / 1000) } : {}),
		counts: {
			userMessages: stats.userMessages, assistantSteps: stats.assistantSteps, toolCalls: stats.toolCalls,
			toolErrors: stats.toolErrors, taskDispatches: stats.taskDispatches, subagentResults: stats.subagentResults,
			custom: stats.custom, subagents: subagentCounts,
			...(note ? { note } : {}),
		},
		tokens: {
			transcript: stats.tokens,
			...(isRecord(sessionStats) && isRecord(sessionStats.tokens) ? { session: sessionStats.tokens, cost: sessionStats.cost } : {}),
			...(isRecord(state.contextUsage) ? { context: state.contextUsage } : isRecord(detail.contextUsage) ? { context: detail.contextUsage } : {}),
		},
		extensionStatuses: list(state.extensionStatuses).filter(isRecord).map((s) => `${String(s.key)}: ${clip(String(s.text ?? ""), 240)}`),
		smart: smartView(smart),
	};
}

async function cmdWait(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const timeoutMs = numberFlag(ctx, "timeout-s", 600) * 1000;
	const quietMs = numberFlag(ctx, "quiet-s", 20) * 1000;
	const pollMs = Math.max(500, numberFlag(ctx, "poll-s", 3) * 1000);
	const until = new Set<WaitCondition>();
	for (const part of (flag(ctx, "until") ?? "settled").split(",").map((p) => p.trim()).filter(Boolean)) {
		if (part !== "settled" && part !== "ask" && part !== "decision") throw new DriveError("--until takes settled, ask, decision (comma list)");
		until.add(part);
	}
	const startedAt = Date.now();
	const tracker = createSettleTracker({ until, quietMs, timeoutMs, startedAt });
	const dialogs = new Map<string, Json>();
	let stream: EventStream | undefined;
	let streamConnected = false;
	let reconnects = 0;
	let probes = 0;
	let probeFailures = 0;
	let lastDecisions = 0;
	let lastError: string | undefined;

	const connect = () => {
		streamConnected = false;
		// Pending dialogs are re-sent as current state after every `connected`.
		dialogs.clear();
		const opened = openEvents(ctx.target, id, (event) => {
			const type = str(event.type) ?? "";
			if (type === "connected") streamConnected = true;
			else if (type === "extension_ui_request" && typeof event.id === "string" && BLOCKING_UI_METHODS.includes(str(event.method) ?? "")) dialogs.set(event.id, event);
			else if (type === "extension_ui_cancelled" && typeof event.requestId === "string") dialogs.delete(event.requestId);
			if (ACTIVITY_EVENTS.includes(type)) tracker.activity(Date.now());
		});
		stream = opened;
		void opened.ended.then(() => {
			if (stream === opened) {
				stream = undefined;
				streamConnected = false;
			}
		});
	};

	try {
		for (;;) {
			let sample: SettleSample;
			try {
				const agent = await agentState(ctx, id);
				probes++;
				const live = agent.running === true;
				const state = isRecord(agent.state) ? agent.state : {};
				// The event stream starts a host when none is live: open it only for a live session.
				if (live && !stream && ctx.flags["no-sse"] !== true) {
					if (probes > 1) reconnects++;
					connect();
				}
				if (!live) dialogs.clear();
				lastDecisions = live ? widgetDecisionCount(state.extensionWidgets) : lastDecisions;
				sample = { at: Date.now(), reachable: true, busy: busyReasons(agent), asks: dialogs.size, decisions: lastDecisions };
			} catch (error) {
				probeFailures++;
				lastError = error instanceof Error ? error.message : String(error);
				sample = { at: Date.now(), reachable: false, busy: [], asks: 0, decisions: 0 };
			}
			const outcome = tracker.push(sample);
			if (outcome) {
				return {
					sessionId: id,
					reason: outcome.reason,
					waitedS: Math.round(outcome.waitedMs / 100) / 10,
					...(outcome.idleForMs !== undefined ? { idleForS: Math.round(outcome.idleForMs / 100) / 10 } : {}),
					...(outcome.reason === "timeout" ? { busy: outcome.busy ?? [] } : {}),
					...(outcome.reason === "ask" ? { pendingDialogs: [...dialogs.values()].map((dialog) => describeUiRequest(dialog)) } : {}),
					...(outcome.reason === "decision" ? { openDecisions: lastDecisions, next: "run `smart` for the decision text" } : {}),
					until: [...until], quietS: quietMs / 1000, probes, probeFailures, sseReconnects: reconnects, sseConnected: streamConnected,
					...(lastError && probeFailures > 0 ? { lastProbeError: lastError } : {}),
				};
			}
			await sleep(pollMs);
		}
	} finally {
		(stream as EventStream | undefined)?.close();
	}
}

async function cmdSmart(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const agent = await agentState(ctx, id);
	const read = await readSmart(ctx, id, agent.running === true);
	const view = smartView(read);
	if (ctx.flags.full === true) view.fullState = read.cache.state ?? read.projection?.details ?? null;
	return { sessionId: id, hostLive: agent.running === true, ...view };
}

async function cmdTail(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const file = loadSessionFile(ctx, id);
	const since = flag(ctx, "since");
	const max = Math.max(1, Math.floor(numberFlag(ctx, "max", 40)));
	const cursor = since === "start" ? null : since ?? file.tailCursor ?? undefined;
	let messages: unknown[];
	let entryIds: string[];
	let reset = false;
	let note: string | undefined;
	if (cursor === undefined) {
		// First call: begin at the newest `max` items instead of replaying the whole session.
		const page = await contextPage(ctx, id, `tail=${Math.min(100, max)}`);
		({ messages, entryIds } = page);
		note = page.hasEarlier ? "first call: started at the tail (pass --since start to read from the beginning)" : undefined;
	} else {
		const delta = await transcriptSince(ctx, id, cursor);
		({ messages, entryIds, reset } = delta);
		if (reset) note = "the cursor entry is gone (compaction or branch change); restarted from the visible transcript";
	}
	const more = messages.length > max;
	if (more) {
		messages = messages.slice(0, max);
		entryIds = entryIds.slice(0, max);
	}
	const next = entryIds.at(-1) ?? cursor ?? null;
	const fresh = loadSessionFile(ctx, id);
	fresh.tailCursor = next;
	saveSessionFile(ctx, id, fresh);
	return {
		sessionId: id, count: messages.length, more, cursor: next,
		...(note ? { note } : {}),
		items: compactTranscript(messages, entryIds, { textChars: Math.floor(numberFlag(ctx, "text-chars", 1200)) }),
	};
}

async function cmdAnswer(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const requestId = flag(ctx, "request");
	if (!requestId) throw new DriveError("answer needs --request <id>");
	const response: Json = {};
	const data = textFlag(ctx, "data");
	const ask = textFlag(ctx, "ask");
	const value = textFlag(ctx, "value");
	const confirmed = flag(ctx, "confirmed");
	const parse = (name: string, raw: string): unknown => {
		try {
			return JSON.parse(raw);
		} catch {
			throw new DriveError(`--${name} is not valid JSON`);
		}
	};
	if (ctx.flags.cancel === true) response.cancelled = true;
	else if (data !== undefined) {
		const parsed = parse("data", data);
		if (!isRecord(parsed)) throw new DriveError("--data must be a JSON object");
		response.data = parsed;
	} else if (ask !== undefined) response.value = JSON.stringify(parse("ask", ask));
	else if (value !== undefined) response.value = value;
	else if (confirmed !== undefined) {
		if (confirmed !== "true" && confirmed !== "false") throw new DriveError("--confirmed must be true or false");
		response.confirmed = confirmed === "true";
	} else throw new DriveError("answer needs one of --data <json> | --ask <json> | --value <text> | --confirmed true|false | --cancel");

	const agent = await agentState(ctx, id);
	if (agent.running !== true) throw new DriveError("no live session host: there is no pending dialog to answer");
	let method: unknown;
	if (ctx.flags.force !== true && ctx.flags["no-sse"] !== true) {
		const pending = await pendingDialogs(ctx, id);
		const match = pending.dialogs.find((dialog) => dialog.id === requestId);
		if (!match) throw new DriveError(`request ${requestId} is not pending`, { pending: pending.dialogs.map((dialog) => ({ id: dialog.id, method: dialog.method })) });
		method = match.method;
	}
	const record: Json = { sessionId: id, request: requestId, ...(method ? { method } : {}), response };
	try {
		await sendCommand(ctx.target, id, { type: "extension_ui_response", id: requestId, ...response });
		logAction(ctx, "answer", { ...record, ok: true });
		return { sessionId: id, request: requestId, sent: response, ...(method ? { method } : {}) };
	} catch (error) {
		logAction(ctx, "answer", { ...record, ok: false, error: error instanceof Error ? error.message : String(error) });
		throw error;
	}
}

async function cmdAbort(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const agent = await agentState(ctx, id);
	if (agent.running !== true) {
		logAction(ctx, "abort", { sessionId: id, ok: true, sent: false, reason: "no live session host" });
		return { sessionId: id, aborted: false, reason: "no live session host (nothing is running)" };
	}
	const before = busyReasons(agent);
	try {
		await sendCommand(ctx.target, id, { type: "abort" }, 30_000);
		logAction(ctx, "abort", { sessionId: id, ok: true, sent: true, busyBefore: before });
	} catch (error) {
		logAction(ctx, "abort", { sessionId: id, ok: false, error: error instanceof Error ? error.message : String(error) });
		throw error;
	}
	await sleep(1000);
	const after = await agentState(ctx, id).catch(() => ({} as Json));
	return { sessionId: id, aborted: true, busyBefore: before, busyAfter: busyReasons(after) };
}

async function cmdExport(ctx: Ctx): Promise<Json> {
	const id = requireSession(ctx);
	const outArg = flag(ctx, "out");
	if (!outArg) throw new DriveError("export needs --out <dir>");
	const out = resolve(outArg);
	mkdirSync(out, { recursive: true });
	const agent = await agentState(ctx, id);
	const live = agent.running === true;
	// The no-pagination shape: the whole active-branch context plus the tree.
	const session = await api(ctx.target, "GET", sessionPath(id), undefined, 300_000);
	writeJson(join(out, "session.json"), session);
	const context = isRecord(session.context) ? session.context : {};
	const files = ["session.json"];
	if (live) {
		writeJson(join(out, "agent-state.json"), agent);
		files.push("agent-state.json");
	}
	const smart = await readSmart(ctx, id, live, true);
	const result: Json = { sessionId: id, out, hostLive: live, messages: list(context.messages).length, smartSource: smart.source };
	if (smart.entries) {
		writeFileSync(join(out, "smart-todo-entries.jsonl"), smart.entries.map((entry) => JSON.stringify(entry)).join("\n") + (smart.entries.length ? "\n" : ""));
		files.push("smart-todo-entries.jsonl");
		result.smartEntries = smart.entries.length;
		result.smartStateRevisions = smart.entries.filter((entry) => entry.customType === "smart-todo-state").length;
	} else {
		// No journal entries without a live host: keep every card projection the transcript holds.
		const cards = list(context.messages).filter((m): m is Json => isRecord(m) && isRecord(m.details) && m.details.version === 2 && Array.isArray(m.details.nodes))
			.map((m) => ({ role: m.role, customType: m.customType, toolName: m.toolName, time: isoTime(m.timestamp), details: m.details }));
		writeJson(join(out, "smart-todo-cards.json"), cards);
		files.push("smart-todo-cards.json");
		result.smartCards = cards.length;
		result.note = smart.note;
	}
	if (smart.cache.state) {
		writeJson(join(out, "smart-todo-latest.json"), smart.cache.state);
		files.push("smart-todo-latest.json");
	}
	const actions = join(ctx.stateDir, "actions.jsonl");
	if (existsSync(actions)) {
		writeFileSync(join(out, "actions.jsonl"), readFileSync(actions));
		files.push("actions.jsonl");
	}
	result.files = files;
	return result;
}

const COMMANDS: Record<string, (ctx: Ctx) => Promise<Json>> = {
	health: cmdHealth, new: cmdNew, prompt: cmdPrompt, command: cmdCommand, status: cmdStatus, wait: cmdWait,
	smart: cmdSmart, tail: cmdTail, answer: cmdAnswer, abort: cmdAbort, export: cmdExport,
};

export const USAGE = [
	"usage: bun plugins/smart-todo/lab/drive.ts <command> [flags]",
	"common: --base <url> (env DRIVE_BASE) --user omp --password-file <env file> --password-key OMP_WEB_PASSWORD (or env DRIVE_PASSWORD) --session <id> --state-dir <dir>",
	"commands: health | new --cwd --provider --model [--thinking] [--tools] [--goal] [--smart-todo] [--message] | prompt --message [--streaming steer|followUp] | command --text \"/…\" | status | wait [--timeout-s] [--until settled,ask,decision] [--quiet-s] | smart [--full] [--attach] [--ssh-host --journal-glob] | tail [--since <cursor>|start] [--max] | answer --request <id> (--data <json>|--ask <json>|--value <text>|--confirmed true|false|--cancel) | abort | export --out <dir>",
	"values: <text> or @file (use @@ for a literal leading @). See plugins/smart-todo/lab/DRIVE.md.",
].join("\n");

function buildTarget(flags: Record<string, string | true>, env: NodeJS.ProcessEnv): Target {
	const baseRaw = (typeof flags.base === "string" ? flags.base : undefined) ?? env.DRIVE_BASE;
	if (!baseRaw) throw new DriveError("no target: pass --base <url> or set DRIVE_BASE");
	let base: URL;
	try {
		base = new URL(baseRaw);
	} catch {
		throw new DriveError("--base is not a URL");
	}
	if (base.protocol !== "http:" && base.protocol !== "https:") throw new DriveError("--base must be http or https");
	let password = env.DRIVE_PASSWORD;
	const file = typeof flags["password-file"] === "string" ? flags["password-file"] : undefined;
	if (file) {
		const key = typeof flags["password-key"] === "string" ? flags["password-key"] : "OMP_WEB_PASSWORD";
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			throw new DriveError(`cannot read the password file ${file}`);
		}
		password = parseEnvValue(text, key);
		if (!password) throw new DriveError(`${key} is not set in ${file}`);
	}
	const user = typeof flags.user === "string" ? flags.user : "omp";
	return {
		base,
		...(password ? { auth: `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}` } : {}),
		...(typeof flags.origin === "string" ? { origin: flags.origin === "base" ? base.origin : flags.origin } : {}),
	};
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; output: Json }> {
	try {
		const parsed = parseArgs(argv);
		if (!parsed.command || parsed.flags.help === true || parsed.command === "help") return { code: parsed.command ? 0 : 2, output: { usage: USAGE } };
		const run = COMMANDS[parsed.command];
		if (!run) throw new DriveError(`unknown command: ${parsed.command}`, { usage: USAGE });
		if (parsed.positionals.length > 0) throw new DriveError(`unexpected argument: ${parsed.positionals[0]} (quote values; flags are --name value)`);
		const stateDir = resolve(typeof parsed.flags["state-dir"] === "string" ? parsed.flags["state-dir"] : ".gh-issue/lab/drive");
		const target = buildTarget(parsed.flags, env);
		mkdirSync(stateDir, { recursive: true });
		const ctx: Ctx = { target, flags: parsed.flags, stateDir };
		return { code: 0, output: await run(ctx) };
	} catch (error) {
		if (error instanceof DriveError) return { code: 1, output: { error: error.message, ...error.extra } };
		return { code: 1, output: { error: error instanceof Error ? error.message : String(error) } };
	}
}

if (import.meta.main) {
	const { code, output } = await main(process.argv.slice(2));
	process.stdout.write(`${JSON.stringify(output)}\n`);
	process.exit(code);
}
