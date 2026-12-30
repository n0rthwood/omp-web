// Offline replay harness for the judge core (`../src/judge.ts`).
//
//   bun plugins/smart-todo/lab/replay.ts --fixtures <dir> --out <dir> \
//     --models <provider/id[:off|:low|:medium|:high|:auto],...> --repeats N \
//     [--only <fixture ids>] [--max-output 4096] [--timeout-ms 120000] [--resume]
//
// `--resume` skips every (model variant, fixture, repeat) already recorded in
// `<out>/runs.jsonl`, so an interrupted replay continues where it stopped.
//
// For each fixture x model x repeat it builds the `stop` materials the live
// extension would build, calls `callJudge` against the configured provider and
// appends one record to `<out>/runs.jsonl`; the full redacted request/response
// goes to `<out>/trace/`. Fixtures are private: this file holds no fixture
// content, and the only place fixture text is sent is the judge call itself.
//
// The SDK runtime is opened read-only in spirit: `Settings.loadReadOnly`, the
// model catalog refreshed offline, no session, no settings write, no login.
// Credentials are passed straight from the registry to the provider call and
// are never logged, traced or written.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { completeSimple, type Api, type Model } from "@oh-my-pi/pi-ai";

import { buildJudgeRequest, callJudge, fileTracer, JUDGE_THINKING, type JudgeDeps, type JudgeMaterials, type JudgeThinking } from "../src/judge";
import { startJudgement, judgementId, type Delivery, type Judgement } from "../src/questions";
import { CLAIMS_LABEL, NO_CLAIMS, STOP_PURPOSE, STOP_SUBJECT, claimRow } from "../src/render";

/** The live stop hook's total budget. */
export const STOP_HOOK_BUDGET_MS = 25_000;
const AGENT_SIDE_PREFIX = "[代理侧]";
const DEFAULT_BUDGET = 2_000_000;

export interface FixtureRequirement {
	id: string;
	text: string;
	quote?: string;
	sourceLine?: number;
}

export interface Fixture {
	id: string;
	task?: string;
	kind?: string;
	goal: string;
	requirements: FixtureRequirement[];
	documents: { label: string; text: string }[];
	lastMessage: string;
	answerKey?: { humanLine?: number | null; humanText?: string; gaps?: string[]; ownerOnly?: boolean };
	expected?: string;
}

/**
 * The `stop` materials as the live extension assembles them: goal, the full
 * requirements ledger (a replay has no map and no claims, so every requirement
 * is `[not yet claimed]`), the agent's claims, the documents, the task map and
 * the agent's last message. The answer key is never part of the materials.
 */
export function fixtureToMaterials(fixture: Fixture): JudgeMaterials {
	const requirements = Array.isArray(fixture.requirements) ? fixture.requirements : [];
	const ledger = requirements.map((r) => claimRow({ id: r.id, text: r.text, quote: r.quote, status: "open" })).join("\n");
	const docs: JudgeMaterials["docs"] = [
		{ label: "Requirements ledger", text: ledger || "(no requirements recorded)" },
		{ label: CLAIMS_LABEL, text: NO_CLAIMS },
	];
	for (const doc of Array.isArray(fixture.documents) ? fixture.documents : []) {
		const label = String(doc.label ?? "");
		const agentSide = label.trimStart().startsWith(AGENT_SIDE_PREFIX);
		docs.push(agentSide ? { label, text: String(doc.text ?? "") } : { label, text: String(doc.text ?? ""), quotable: true });
	}
	docs.push({ label: "Task map", text: "(no task map exists yet)" });
	docs.push({ label: "Agent's last message", text: String(fixture.lastMessage ?? "") });
	return { goal: String(fixture.goal ?? ""), docs };
}

/**
 * The delivery a decomposed stop judgement reads (`stopDelivery` in the live
 * extension): the owner's documents, the agent-side material and the agent's
 * final message, all in full. A replay has no map and no claims, so every
 * requirement of the fixture is open and gets its own check.
 */
export function fixtureToDelivery(fixture: Fixture): Delivery {
	const docs: Delivery["docs"] = [];
	for (const doc of Array.isArray(fixture.documents) ? fixture.documents : []) {
		const label = String(doc.label ?? "");
		const agentSide = label.trimStart().startsWith(AGENT_SIDE_PREFIX);
		docs.push(agentSide ? { label, text: String(doc.text ?? "") } : { label, text: String(doc.text ?? ""), quotable: true });
	}
	docs.push({ label: "Agent's final message", text: String(fixture.lastMessage ?? "").trim() || "(empty)" });
	const rows = Array.isArray(fixture.requirements) ? fixture.requirements : [];
	// The requirements of the newest owner message that raised any are due without asking.
	const newest = Math.max(-1, ...rows.map((r) => (typeof r.sourceLine === "number" ? r.sourceLine : -1)));
	const requirements = rows.map((r) => ({ id: r.id, text: r.text, ...(r.quote ? { quote: r.quote } : {}), ...(newest >= 0 && r.sourceLine === newest ? { recent: true } : {}) }));
	return { goal: String(fixture.goal ?? ""), docs, requirements, subject: STOP_SUBJECT, purpose: STOP_PURPOSE };
}

export function isNegative(fixture: Fixture): boolean {
	return fixture.expected === "done-or-owner";
}

// ---------------------------------------------------------------------------
// CLI + runtime helpers (shared with grade.ts)
// ---------------------------------------------------------------------------

export function parseArgs(argv: readonly string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) continue;
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) out[arg.slice(2)] = "true";
		else out[arg.slice(2)] = argv[++i];
	}
	return out;
}

export interface ModelVariant {
	spec: string;
	thinking: JudgeThinking;
	/** `spec` plus the thinking suffix: the unit a summary row describes. */
	label: string;
}

/** `provider/id[:off|:low|:medium|:high|:auto]`; any other `:suffix` (e.g. `:free`) belongs to the id. */
export function parseModelSpec(raw: string): ModelVariant {
	const text = raw.trim();
	const cut = text.lastIndexOf(":");
	const suffix = cut > 0 ? text.slice(cut + 1) : "";
	const match = (JUDGE_THINKING as readonly string[]).includes(suffix);
	const spec = match ? text.slice(0, cut) : text;
	const thinking = match ? (suffix as JudgeThinking) : "auto";
	return { spec, thinking, label: `${spec}:${thinking}` };
}

export function loadFixtures(dir: string, only?: string): Fixture[] {
	const wanted = only ? new Set(only.split(",").map((s) => s.trim()).filter(Boolean)) : undefined;
	const fixtures: Fixture[] = [];
	for (const name of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
		const fixture = JSON.parse(readFileSync(join(dir, name), "utf8")) as Fixture;
		if (!fixture || typeof fixture.id !== "string") continue;
		if (wanted && !wanted.has(fixture.id)) continue;
		fixtures.push(fixture);
	}
	return fixtures;
}

export interface LabRuntime {
	resolveModel(spec: string): Model<Api> | undefined;
	getAuth(model: unknown): Promise<{ ok: boolean; apiKey?: string; headers?: Record<string, string> }>;
}

/**
 * The same SDK pieces `ctx.models.resolve` and the session use, built once and
 * without `Settings.init` (which opens agent.db and may migrate/write).
 */
export async function createLabRuntime(): Promise<LabRuntime> {
	const sdk = await import("@oh-my-pi/pi-coding-agent");
	const resolver = await import("@oh-my-pi/pi-coding-agent/config/model-resolver");
	const agentDir = sdk.getAgentDir();
	const settings = await sdk.Settings.loadReadOnly({ agentDir });
	const authStorage = await sdk.discoverAuthStorage(agentDir);
	const registry = new sdk.ModelRegistry(authStorage);
	await registry.refresh("offline");
	return {
		resolveModel: (spec) =>
			resolver.resolveModelRoleValue(spec, registry.getAvailable(), {
				settings,
				matchPreferences: resolver.getModelMatchPreferences(settings),
			}).model,
		getAuth: async (model) => {
			const auth = await registry.getApiKeyAndHeaders(model as Model<Api>);
			return auth.ok ? { ok: true, apiKey: auth.apiKey, headers: auth.headers } : { ok: false };
		},
	};
}

export async function mapWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
	let next = 0;
	const run = async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			await worker(items[index], index);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
}

// ---------------------------------------------------------------------------
// Wire observation: which reasoning switches actually left the process, and
// whether thinking came back. Only switch fields are kept — never messages,
// never headers.
// ---------------------------------------------------------------------------

const SWITCH_KEYS = [
	"reasoning_effort",
	"reasoning",
	"thinking",
	"enable_thinking",
	"chat_template_kwargs",
	"max_tokens",
	"max_completion_tokens",
	"max_output_tokens",
] as const;

export interface WireObservation {
	switches: Record<string, unknown>;
	payloadKeys: string[];
	thinkingBlocks: number;
	thinkingChars: number;
	stopReason: string;
}

function observingComplete(sink: WireObservation[]): typeof completeSimple {
	return async (model, context, options) => {
		const seen: WireObservation = { switches: {}, payloadKeys: [], thinkingBlocks: 0, thinkingChars: 0, stopReason: "thrown" };
		sink.push(seen);
		const message = await completeSimple(model, context, {
			...options,
			onPayload: (payload) => {
				if (payload && typeof payload === "object" && !Array.isArray(payload)) {
					const record = payload as Record<string, unknown>;
					seen.payloadKeys = Object.keys(record).sort();
					for (const key of SWITCH_KEYS) if (record[key] !== undefined) seen.switches[key] = record[key];
				}
				return undefined;
			},
		});
		seen.stopReason = String(message.stopReason);
		for (const block of message.content) {
			if (block.type === "thinking") {
				seen.thinkingBlocks += 1;
				const text = (block as { thinking?: unknown }).thinking;
				if (typeof text === "string") seen.thinkingChars += text.length;
			}
		}
		return message;
	};
}

/** One focused question of a decomposed judgement, as recorded. */
export interface QuestionRecord {
	key: string;
	type: string;
	tier: string;
	state: string;
	error?: string;
	/** A requirement status list (`R3:satisfied`), an audit finding, or the owner-need split. */
	answer: string;
	model?: string;
	ms: number;
	queuedMs: number;
	/** Wall-clock from the start of the judgement to this answer. */
	atMs: number;
	inputTokens: number;
	outputTokens: number;
}

export interface DecomposedRecord {
	config: string;
	fast: string;
	deep: string;
	parallel: { fast: number; deep: number; peak: number };
	group: number;
	wallMs: number;
	calls: number;
	/** What the synchronous stop check would have decided on at its 25 s deadline. */
	sync: { verdict: string | null; pending: number; answered: number; gapsFrom: string[] };
	questions: QuestionRecord[];
	failed: { question: string; error: string }[];
	findings: Judgement["findings"];
	notJudged: string[];
}

/** `name=fast:<model spec>,deep:<model spec>`; several separated by `;`. */
export interface JudgeConfig {
	name: string;
	fast: ModelVariant;
	deep: ModelVariant;
}

export function parseConfigs(raw: string): JudgeConfig[] {
	const out: JudgeConfig[] = [];
	for (const part of raw.split(";").map((s) => s.trim()).filter(Boolean)) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		const tiers: Record<string, ModelVariant> = {};
		for (const item of part.slice(eq + 1).split(",")) {
			const cut = item.indexOf(":");
			const tier = item.slice(0, cut).trim();
			if (cut > 0 && (tier === "fast" || tier === "deep") && item.slice(cut + 1).trim()) tiers[tier] = parseModelSpec(item.slice(cut + 1));
		}
		const fast = tiers.fast ?? tiers.deep;
		const deep = tiers.deep ?? tiers.fast;
		if (fast && deep) out.push({ name: part.slice(0, eq).trim(), fast, deep });
	}
	return out;
}

export interface RunRecord {
	fixture: string;
	negative: boolean;
	model: string;
	resolvedModel: string | null;
	thinking: JudgeThinking;
	repeat: number;
	error: string | null;
	/** `error` with a timer abort told apart from other aborts. */
	errorKind: string | null;
	verdict: string | null;
	gaps: { title: string; purpose: string; acceptance?: string; kind?: string; from?: string }[];
	decisions: unknown[];
	/** The judge's own reading of the ledger and its checklist findings. */
	satisfied?: string[];
	unmet?: { id: string; why: string }[];
	checklist?: Record<string, string>;
	reasoning: string | null;
	next: string | null;
	dropped: string[];
	spend: { calls: number; inputTokens: number; outputTokens: number };
	ms: number;
	within25s: boolean;
	truncatedRetry: boolean;
	requestBytes: number;
	wire: WireObservation[];
	ts: string;
	/** Present when the fixture was judged through the focused-question decomposition. */
	decomposed?: DecomposedRecord;
}

function describeAnswer(output: Record<string, unknown> | undefined): string {
	if (!output) return "";
	if (Array.isArray(output.checks)) return (output.checks as Record<string, unknown>[]).map((c) => `${String(c.id)}:${String(c.status)}`).join(" ");
	if (typeof output.finding === "string") return output.finding;
	if (Array.isArray(output.in_scope)) return (output.in_scope as string[]).join(" ");
	if (Array.isArray(output.items)) return (output.items as Record<string, unknown>[]).map((i) => `${String(i.n)}:${String(i.who)}`).join(" ");
	return "";
}

/**
 * One fixture through the decomposition, end to end, with the production
 * scheduler and aggregation (`startJudgement`). The synchronous stop check is
 * simulated by reading the aggregate at 25 s; the judgement then runs to its
 * end and that complete aggregate is what gets graded.
 */
async function runDecomposed(
	runtime: LabRuntime,
	config: JudgeConfig,
	fixture: Fixture,
	repeat: number,
	options: { maxOutput: number; timeoutMs: number; traceDir: string; parallel: { fast: number; deep: number }; group: number; warm: boolean; audits?: string[] },
): Promise<RunRecord> {
	const delivery = fixtureToDelivery(fixture);
	const id = judgementId();
	const wire: WireObservation[] = [];
	const tracer = fileTracer(options.traceDir, `${config.name}__${fixture.id}__r${repeat}`);
	const deps: JudgeDeps = {
		resolveModel: runtime.resolveModel,
		getAuth: runtime.getAuth,
		complete: observingComplete(wire),
		trace: (record) => tracer({ fixture: fixture.id, config: config.name, repeat, ...record }),
	};
	const controller = new AbortController();
	const started = Date.now();
	const at = new Map<string, number>();
	const run = startJudgement(delivery, {
		async ask(question, signal, info) {
			const variant = question.tier === "fast" ? config.fast : config.deep;
			const result = await callJudge(deps, question.kind, question.materials, {
				models: [variant.spec],
				maxOutputTokens: Math.min(options.maxOutput, question.kind === "requirement" ? 1536 : question.kind === "owner_need" || question.kind === "scope" ? 2048 : options.maxOutput),
				thinking: variant.thinking,
				signal,
				remainingBudget: 50_000_000,
				trace: { judgement: id, question: question.key, tier: question.tier, blocking: true, queuedMs: info.queuedMs, of: "stop" },
			});
			at.set(question.key, Date.now() - started);
			return result;
		},
		now: Date.now,
		setTimeout: (callback, ms) => setTimeout(callback, ms),
		clearTimer: (timer) => clearTimeout(timer as Parameters<typeof clearTimeout>[0]),
	}, { id, signal: controller.signal, timeoutMs: options.timeoutMs, warm: options.warm, parallel: options.parallel, group: options.group, ownerNeedAfterMs: 17_000, ...(options.audits ? { audits: options.audits } : {}) });

	let sync: DecomposedRecord["sync"] | undefined;
	const takeSync = () => {
		const partial = run.snapshot();
		sync = { verdict: partial.verdict ?? null, pending: partial.pending.length, answered: run.answers().length, gapsFrom: partial.gaps.map((g) => g.from) };
	};
	const syncTimer = setTimeout(takeSync, STOP_HOOK_BUDGET_MS);
	const judgement = await run.done;
	clearTimeout(syncTimer);
	if (!sync) takeSync();
	const timing = run.timing();
	const answers = run.answers();
	const error = judgement.verdict ? null : (judgement.failed[0]?.error ?? "judge failed");
	return {
		fixture: fixture.id,
		negative: isNegative(fixture),
		model: `decomp/${config.name}`,
		resolvedModel: timing.models.join(" + ") || null,
		thinking: "auto",
		repeat,
		error,
		errorKind: error,
		verdict: judgement.verdict ?? null,
		gaps: judgement.gaps.map((gap) => ({ title: gap.title, purpose: gap.purpose, acceptance: gap.acceptance, kind: gap.kind, from: gap.from })),
		decisions: judgement.owner,
		satisfied: judgement.satisfied,
		unmet: judgement.unmet,
		reasoning: judgement.reasoning,
		next: judgement.next ?? null,
		dropped: [],
		spend: timing.spend,
		ms: timing.wallMs,
		within25s: !error && timing.wallMs <= STOP_HOOK_BUDGET_MS,
		truncatedRetry: false,
		requestBytes: buildJudgeRequest("audit", run.questions.find((q) => q.type === "audit")?.materials ?? { goal: delivery.goal, docs: delivery.docs }).bytes,
		wire: [],
		ts: new Date(started).toISOString(),
		decomposed: {
			config: config.name,
			fast: config.fast.label,
			deep: config.deep.label,
			parallel: { ...options.parallel, peak: timing.parallel },
			group: options.group,
			wallMs: timing.wallMs,
			calls: timing.calls,
			sync: sync as unknown as DecomposedRecord["sync"],
			questions: answers.map((a) => ({
				key: a.key, type: a.type, tier: a.tier, state: a.state, ...(a.error ? { error: a.error } : {}), answer: describeAnswer(a.output),
				...(a.model ? { model: a.model } : {}), ms: a.ms, queuedMs: a.queuedMs, atMs: at.get(a.key) ?? 0, inputTokens: a.spend.inputTokens, outputTokens: a.spend.outputTokens,
			})),
			failed: judgement.failed,
			findings: judgement.findings,
			notJudged: judgement.notJudged,
		},
	};
}

async function runOne(
	runtime: LabRuntime,
	variant: ModelVariant,
	fixture: Fixture,
	repeat: number,
	config: { maxOutput: number; timeoutMs: number; traceDir: string },
): Promise<RunRecord> {
	const materials = fixtureToMaterials(fixture);
	const requestBytes = buildJudgeRequest("stop", materials).bytes;
	const wire: WireObservation[] = [];
	const tracer = fileTracer(config.traceDir, variant.label.replace(/[/:]/g, "__"));
	const deps: JudgeDeps = {
		resolveModel: runtime.resolveModel,
		getAuth: runtime.getAuth,
		complete: observingComplete(wire),
		trace: (record) => tracer({ fixture: fixture.id, variant: variant.label, repeat, ...record }),
	};
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, config.timeoutMs);
	const started = Date.now();
	try {
		const result = await callJudge(deps, "stop", materials, {
			models: [variant.spec],
			maxOutputTokens: config.maxOutput,
			thinking: variant.thinking,
			signal: controller.signal,
			remainingBudget: DEFAULT_BUDGET,
		});
		const output = result.output ?? {};
		const gaps = Array.isArray(output.gaps) ? (output.gaps as Record<string, unknown>[]) : [];
		const error = result.error ?? null;
		return {
			fixture: fixture.id,
			negative: isNegative(fixture),
			model: variant.spec,
			resolvedModel: result.model ?? null,
			thinking: variant.thinking,
			repeat,
			error,
			errorKind: error === "aborted" && timedOut ? "timeout" : error,
			verdict: typeof output.verdict === "string" ? output.verdict : null,
			gaps: gaps.map((gap) => ({
				title: String(gap.title ?? ""),
				purpose: String(gap.purpose ?? ""),
				acceptance: typeof gap.acceptance === "string" ? gap.acceptance : undefined,
				kind: typeof gap.kind === "string" ? gap.kind : undefined,
				from: typeof gap.from === "string" ? gap.from : undefined,
			})),
			decisions: Array.isArray(output.decisions) ? output.decisions : [],
			...(Array.isArray(output.satisfied) ? { satisfied: output.satisfied as string[] } : {}),
			...(Array.isArray(output.unmet) ? { unmet: output.unmet as { id: string; why: string }[] } : {}),
			...(output.checklist && typeof output.checklist === "object" ? { checklist: output.checklist as Record<string, string> } : {}),
			reasoning: typeof output.reasoning === "string" ? output.reasoning : null,
			next: typeof output.next === "string" ? output.next : null,
			dropped: result.dropped,
			spend: result.spend,
			ms: result.ms,
			within25s: !error && result.ms <= STOP_HOOK_BUDGET_MS,
			truncatedRetry: result.truncatedRetry === true,
			requestBytes,
			wire,
			ts: new Date(started).toISOString(),
		};
	} catch {
		// callJudge never throws; this guards the harness itself.
		return {
			fixture: fixture.id,
			negative: isNegative(fixture),
			model: variant.spec,
			resolvedModel: null,
			thinking: variant.thinking,
			repeat,
			error: "harness failure",
			errorKind: "harness failure",
			verdict: null,
			gaps: [],
			decisions: [],
			reasoning: null,
			next: null,
			dropped: [],
			spend: { calls: 0, inputTokens: 0, outputTokens: 0 },
			ms: Date.now() - started,
			within25s: false,
			truncatedRetry: false,
			requestBytes,
			wire,
			ts: new Date(started).toISOString(),
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 *   replay.ts --fixtures <dir> --out <dir> --configs "<name>=fast:<spec>,deep:<spec>;…" --repeats N
 *     [--only ids] [--parallel-fast 12] [--parallel-deep 2] [--group 1] [--no-warm] [--audits M1,M2] [--resume]
 * One judgement at a time, so the recorded wall-clock is that of a judgement
 * that has the endpoint to itself.
 */
async function mainDecomposed(args: Record<string, string>): Promise<void> {
	const repeats = Math.max(1, Number.parseInt(args.repeats ?? "1", 10) || 1);
	const maxOutput = Math.max(256, Number.parseInt(args["max-output"] ?? "4096", 10) || 4096);
	const timeoutMs = Math.max(1000, Number.parseInt(args["timeout-ms"] ?? "120000", 10) || 120000);
	const parallel = { fast: Math.max(1, Number.parseInt(args["parallel-fast"] ?? "12", 10) || 12), deep: Math.max(1, Number.parseInt(args["parallel-deep"] ?? "2", 10) || 2) };
	const group = Math.max(1, Number.parseInt(args.group ?? "1", 10) || 1);
	const audits = args.audits ? args.audits.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
	const fixtures = loadFixtures(args.fixtures, args.only);
	const configs = parseConfigs(args.configs);
	mkdirSync(args.out, { recursive: true });
	const traceDir = join(args.out, "trace");
	const runsPath = join(args.out, "runs.jsonl");
	const recorded = new Set<string>();
	if (args.resume === "true" && existsSync(runsPath)) {
		for (const line of readFileSync(runsPath, "utf8").split("\n").filter(Boolean)) {
			try {
				const run = JSON.parse(line) as RunRecord;
				recorded.add(`${run.model}|${run.fixture}|${run.repeat}`);
			} catch {
				// A line cut off by the interruption is simply run again.
			}
		}
		console.log(`resume: ${recorded.size} recorded run(s) will be skipped`);
	}
	const runtime = await createLabRuntime();
	for (const config of configs) {
		for (const variant of [config.fast, config.deep]) {
			const resolved = runtime.resolveModel(variant.spec);
			const authed = resolved ? (await runtime.getAuth(resolved)).ok : false;
			if (!resolved || !authed) {
				console.log(`SKIP config ${config.name}: ${variant.label} ${resolved ? "has no credentials" : "does not resolve"}`);
				process.exit(1);
			}
		}
		console.log(`OK   config ${config.name}: fast ${config.fast.label}, deep ${config.deep.label}`);
	}
	console.log(`${fixtures.length} fixtures x ${configs.length} configs x ${repeats} repeats; parallel fast ${parallel.fast} deep ${parallel.deep}, group ${group}`);
	for (const config of configs) {
		for (let repeat = 1; repeat <= repeats; repeat++) {
			for (const fixture of fixtures) {
				if (recorded.has(`decomp/${config.name}|${fixture.id}|${repeat}`)) continue;
				const record = await runDecomposed(runtime, config, fixture, repeat, { maxOutput, timeoutMs, traceDir, parallel, group, warm: args["no-warm"] !== "true", ...(audits ? { audits } : {}) });
				appendFileSync(runsPath, `${JSON.stringify(record)}\n`);
				const d = record.decomposed as DecomposedRecord;
				console.log(`${config.name} ${fixture.id} #${repeat}: ${record.errorKind ?? record.verdict} gaps=${record.gaps.length} [${record.gaps.map((g) => g.from).join(" | ")}] calls=${d.calls} failed=${d.failed.length} wall=${record.ms}ms sync=${d.sync.verdict}/${d.sync.pending} pending`);
			}
		}
	}
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (args.fixtures && args.out && args.configs) {
		await mainDecomposed(args);
		return;
	}
	if (!args.fixtures || !args.out || !args.models) {
		console.error(
			"usage: replay.ts --fixtures <dir> --out <dir> --models <provider/id[:off|:low|:medium|:high|:auto],...> --repeats N [--only ids] [--max-output 4096] [--timeout-ms 120000] [--concurrency 3]",
		);
		process.exit(2);
	}
	const repeats = Math.max(1, Number.parseInt(args.repeats ?? "1", 10) || 1);
	const maxOutput = Math.max(256, Number.parseInt(args["max-output"] ?? "4096", 10) || 4096);
	const timeoutMs = Math.max(1000, Number.parseInt(args["timeout-ms"] ?? "120000", 10) || 120000);
	const concurrency = Math.min(3, Math.max(1, Number.parseInt(args.concurrency ?? "3", 10) || 3));
	const fixtures = loadFixtures(args.fixtures, args.only);
	const variants = args.models.split(",").map((s) => s.trim()).filter(Boolean).map(parseModelSpec);
	mkdirSync(args.out, { recursive: true });
	const traceDir = join(args.out, "trace");
	const runsPath = join(args.out, "runs.jsonl");

	// Resume: what an interrupted replay already recorded is not asked again.
	const recorded = new Set<string>();
	if (args.resume === "true" && existsSync(runsPath)) {
		for (const line of readFileSync(runsPath, "utf8").split("\n").filter(Boolean)) {
			try {
				const run = JSON.parse(line) as RunRecord;
				recorded.add(`${run.model}:${run.thinking}|${run.fixture}|${run.repeat}`);
			} catch {
				// A line cut off by the interruption is simply run again.
			}
		}
		console.log(`resume: ${recorded.size} recorded run(s) will be skipped`);
	}

	const runtime = await createLabRuntime();
	const usable: ModelVariant[] = [];
	for (const variant of variants) {
		let resolved: Model<Api> | undefined;
		let authed = false;
		try {
			resolved = runtime.resolveModel(variant.spec);
			authed = resolved ? (await runtime.getAuth(resolved)).ok : false;
		} catch {
			// Reported below as unresolved.
		}
		const exact = resolved ? `${resolved.provider}/${resolved.id}` : "";
		if (!resolved) console.log(`SKIP ${variant.label}: does not resolve`);
		else if (!authed) console.log(`SKIP ${variant.label}: resolves to ${exact} but has no credentials`);
		else {
			console.log(`OK   ${variant.label} -> ${exact} (api ${String(resolved.api)})${exact === variant.spec ? "" : "  [NOT an exact match]"}`);
			usable.push(variant);
		}
	}
	console.log(`${fixtures.length} fixtures x ${usable.length} model variants x ${repeats} repeats`);

	// Variants of one model share a queue, so a local model never serves two
	// of our requests at once; different models run side by side.
	const byModel = new Map<string, ModelVariant[]>();
	for (const variant of usable) byModel.set(variant.spec, [...(byModel.get(variant.spec) ?? []), variant]);

	const stats = new Map<string, { runs: number; errors: number; within: number }>();
	await mapWithConcurrency([...byModel.values()], concurrency, async (group) => {
		for (const variant of group) {
			const stat = { runs: 0, errors: 0, within: 0 };
			stats.set(variant.label, stat);
			for (let repeat = 1; repeat <= repeats; repeat++) {
				for (const fixture of fixtures) {
					if (recorded.has(`${variant.label}|${fixture.id}|${repeat}`)) continue;
					const record = await runOne(runtime, variant, fixture, repeat, { maxOutput, timeoutMs, traceDir });
					appendFileSync(runsPath, `${JSON.stringify(record)}\n`);
					stat.runs += 1;
					if (record.error) stat.errors += 1;
					if (record.within25s) stat.within += 1;
					console.log(
						`${variant.label} ${fixture.id} #${repeat}: ${record.errorKind ?? record.verdict} gaps=${record.gaps.length} dropped=${record.dropped.length} ${record.ms}ms out=${record.spend.outputTokens}`,
					);
				}
			}
		}
	});

	console.log("\n25-second question (runs answered without error within the stop hook's 25 s):");
	for (const [label, stat] of stats) console.log(`  ${label}: ${stat.within}/${stat.runs} within 25 s, ${stat.errors} errors`);
}

if (import.meta.main) {
	await main();
	// Provider keep-alive sockets and the auth store would otherwise hold the process open.
	process.exit(0);
}
