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
import { CLAIMS_LABEL, NO_CLAIMS, claimRow } from "../src/render";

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

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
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
