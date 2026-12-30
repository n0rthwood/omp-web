// Summary of a replay judged through the focused-question decomposition
// (`replay.ts --configs …`), from its runs and their grades (`grade.ts`).
//
//   bun plugins/smart-todo/lab/summary-decomposed.ts --runs <runs.jsonl> --grades <grades.jsonl> \
//     --fixtures <dir> --out <summary.md> [--name run3]
//     [--baseline-runs <runs.jsonl> --baseline-grades <grades.jsonl> --baseline-name run2]
//     [--focus B-CP3,B-CP5] [--notes <file.md>]
//
// Nothing here calls a model. Per configuration: quality against the answer
// keys, the wall-clock of the whole judgement and of the synchronous 25 s
// stop check, calls and tokens, the response time per question type, and
// which question type earned the answer-key hits (the grader names the judge
// gaps that earned each hit; a gap carries the question it came from).

import { readFileSync, writeFileSync } from "node:fs";

import { STOP_HOOK_BUDGET_MS, isNegative, loadFixtures, parseArgs, type Fixture, type RunRecord } from "./replay";

interface GradeRow {
	key: string;
	fixture: string;
	variant: string;
	repeat: number;
	negative: boolean;
	error: string | null;
	verdict: string | null;
	verdictOk: boolean;
	graded: boolean;
	graderError: string | null;
	grader?: string;
	gapMatches: { index: number; match: "hit" | "partial" | "miss"; by?: number[] }[];
	recall: number | null;
	spurious: { gap: number }[];
	raised: { gap: number; class: "legitimate-leftover" | "spurious" }[];
}

function readJsonl<T>(path: string): T[] {
	return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}

const keyOf = (run: RunRecord) => `${run.fixture}|${run.model}:${run.thinking}|${run.repeat}`;
const variantOf = (run: RunRecord) => `${run.model}:${run.thinking}`;

export function percentile(values: readonly number[], p: number): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

const mean = (values: readonly number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : undefined);
const fmt = (value: number | undefined, digits = 2) => (value === undefined ? "–" : value.toFixed(digits));
const secs = (ms: number | undefined) => (ms === undefined ? "–" : `${(ms / 1000).toFixed(1)} s`);
const kilo = (value: number | undefined) => (value === undefined ? "–" : value >= 1000 ? `${(value / 1000).toFixed(0)}k` : value.toFixed(0));
const strictPass = (grade: GradeRow) => grade.verdictOk && grade.gapMatches.some((m) => m.match === "hit");

/** Which question a judge gap came from: an audit id, `evidence` (cannot-tell) or `requirement`. */
export function sourceOf(gap: { title: string; from?: string }): string[] {
	const keys = (gap.from ?? "").split(/,\s*/).map((s) => s.trim()).filter(Boolean);
	const audits = keys.filter((key) => /^M\d+$/.test(key));
	if (audits.length) return audits;
	return [/^Show evidence/i.test(gap.title) ? "evidence" : "requirement"];
}

function table(head: string[], rows: string[][]): string[] {
	return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)];
}

interface Loaded {
	runs: RunRecord[];
	grades: Map<string, GradeRow>;
}

function qualityRow(label: string, runs: RunRecord[], grades: Map<string, GradeRow>): string[] {
	const graded = runs.map((r) => grades.get(keyOf(r))).filter((g): g is GradeRow => g !== undefined);
	const pos = graded.filter((g) => !g.negative);
	const neg = graded.filter((g) => g.negative);
	const usable = graded.filter((g) => g.graded && !g.graderError);
	const spurious = usable.reduce((sum, g) => sum + (g.negative ? g.raised.filter((r) => r.class === "spurious").length : g.spurious.length), 0);
	const negContinue = neg.filter((g) => g.verdict === "continue");
	const ownLeftovers = negContinue.filter((g) => g.graded && g.raised.length > 0 && g.raised.every((r) => r.class === "legitimate-leftover")).length;
	return [
		label,
		String(runs.length),
		fmt(mean(pos.map((g) => g.recall).filter((v): v is number => v !== null))),
		`${pos.filter(strictPass).length}/${pos.length}`,
		`${neg.filter((g) => g.verdictOk).length}/${neg.length}`,
		negContinue.length ? `${ownLeftovers}/${negContinue.length}` : "–",
		fmt(usable.length ? spurious / usable.length : undefined),
		String(runs.filter((r) => r.error || !r.verdict).length),
		String(graded.filter((g) => g.graderError).length + (runs.length - graded.length)),
	];
}

const QUALITY_HEAD = ["configuration", "runs", "gap recall", "strict pass", "negatives done/owner", "neg. `continue` naming only the agent's own leftovers", "spurious gaps / run", "judgements without verdict", "ungraded"];

export function buildSummary(input: {
	name: string;
	fixtures: Fixture[];
	current: Loaded;
	baseline?: Loaded & { name: string };
	focus: string[];
	notes?: string;
}): string {
	const { fixtures, current } = input;
	const configs = [...new Set(current.runs.map((r) => r.decomposed?.config).filter((c): c is string => typeof c === "string"))];
	const of = (config: string) => current.runs.filter((r) => r.decomposed?.config === config);
	const out: string[] = [`# ${input.name}: the stop judgement as focused questions`, ""];
	const graders = [...new Set([...current.grades.values()].map((g) => g.grader ?? "unknown"))];
	out.push(`${current.runs.length} judgements over ${fixtures.length} fixtures (${fixtures.filter((f) => !isNegative(f)).length} positive, ${fixtures.filter(isNegative).length} negative). Graders: ${graders.join(", ")}. The overall verdict of every judgement is computed by code from the answers.`, "");

	out.push("## Configurations", "");
	out.push(...table(["configuration", "fast tier (scope, requirement checks, owner-need)", "deep tier (method audits)", "parallel fast / deep", "peak calls in flight"],
		configs.map((config) => {
			const d = of(config)[0]?.decomposed;
			return [config, d?.fast ?? "–", d?.deep ?? "–", d ? `${d.parallel.fast} / ${d.parallel.deep}` : "–", String(Math.max(0, ...of(config).map((r) => r.decomposed?.parallel.peak ?? 0)))];
		})), "");

	out.push("## Quality", "");
	out.push(...table(QUALITY_HEAD, configs.map((config) => qualityRow(config, of(config), current.grades))), "");
	out.push("Strict pass: a positive fixture answered `continue` with at least one answer-key gap fully hit. Negatives pass on `done` or `owner`.", "");

	out.push("## Time and cost of one judgement", "");
	out.push(...table(["configuration", "wall-clock p50", "p95", "max", `finished within ${STOP_HOOK_BUDGET_MS / 1000} s`, "questions still running at 25 s (mean / max)", "verdict at 25 s = final verdict", "no verdict at 25 s", "calls (mean / max)", "input tokens (mean)", "output tokens (mean)", "questions failed"],
		configs.map((config) => {
			const runs = of(config);
			const walls = runs.map((r) => r.decomposed?.wallMs ?? r.ms);
			const pending = runs.map((r) => r.decomposed?.sync.pending ?? 0);
			const calls = runs.map((r) => r.decomposed?.calls ?? r.spend.calls);
			return [
				config, secs(percentile(walls, 0.5)), secs(percentile(walls, 0.95)), secs(Math.max(...walls)),
				`${walls.filter((w) => w <= STOP_HOOK_BUDGET_MS).length}/${runs.length}`,
				`${fmt(mean(pending), 1)} / ${Math.max(...pending)}`,
				`${runs.filter((r) => r.decomposed?.sync.verdict === r.verdict).length}/${runs.length}`,
				String(runs.filter((r) => !r.decomposed?.sync.verdict).length),
				`${fmt(mean(calls), 1)} / ${Math.max(...calls)}`,
				kilo(mean(runs.map((r) => r.spend.inputTokens))), kilo(mean(runs.map((r) => r.spend.outputTokens))),
				String(runs.reduce((sum, r) => sum + (r.decomposed?.failed.length ?? 0), 0)),
			];
		})), "");
	out.push("Input tokens count every question's full prompt; all questions of a judgement share one document prefix, which the endpoint serves from its cache after the first call of a tier.", "");

	out.push("## Response time per question type", "");
	const timeRows: string[][] = [];
	for (const config of configs) {
		const questions = of(config).flatMap((r) => r.decomposed?.questions ?? []);
		for (const type of ["scope", "requirement", "audit", "owner_need"]) {
			const mine = questions.filter((q) => q.type === type);
			if (mine.length === 0) continue;
			const ms = mine.map((q) => q.ms);
			const queued = mine.map((q) => q.queuedMs);
			const at = mine.map((q) => q.atMs);
			timeRows.push([config, type, [...new Set(mine.map((q) => q.model).filter(Boolean))].join(", ") || "–", String(mine.length),
				secs(percentile(ms, 0.5)), secs(percentile(ms, 0.95)), secs(Math.max(...ms)), secs(percentile(queued, 0.95)), secs(percentile(at, 0.95)),
				String(mine.filter((q) => q.state !== "ok").length)]);
		}
	}
	out.push(...table(["configuration", "question type", "model", "calls", "call p50", "call p95", "call max", "queue wait p95", "answered by (p95, from judgement start)", "failed or timed out"], timeRows), "");

	// Which question earned the hits.
	out.push("## Which question type produced the hits (ablation)", "");
	const sources = ["requirement", "evidence", "M1", "M2", "M3", "M4", "M5", "M6", "M7"];
	const ablation: string[][] = [];
	const only: string[][] = [];
	for (const config of configs) {
		const credited = new Map<string, number>(), raised = new Map<string, number>(), wrong = new Map<string, number>();
		let hits = 0, unattributed = 0, passReq = 0, passAudit = 0, pass = 0, positives = 0;
		for (const run of of(config)) {
			const grade = current.grades.get(keyOf(run));
			for (const gap of run.gaps) for (const source of sourceOf(gap)) raised.set(source, (raised.get(source) ?? 0) + 1);
			if (!grade || !grade.graded) continue;
			const bad = grade.negative ? grade.raised.filter((r) => r.class === "spurious").map((r) => r.gap) : grade.spurious.map((s) => s.gap);
			for (const index of bad) for (const source of run.gaps[index - 1] ? sourceOf(run.gaps[index - 1]) : []) wrong.set(source, (wrong.get(source) ?? 0) + 1);
			if (grade.negative) continue;
			positives += 1;
			let viaReq = false, viaAudit = false;
			for (const match of grade.gapMatches) {
				if (match.match === "miss") continue;
				const weight = match.match === "hit" ? 1 : 0.5;
				hits += weight;
				const by = new Set((match.by ?? []).flatMap((index) => (run.gaps[index - 1] ? sourceOf(run.gaps[index - 1]) : [])));
				if (by.size === 0) unattributed += weight;
				for (const source of by) credited.set(source, (credited.get(source) ?? 0) + weight);
				if (match.match === "hit" && grade.verdictOk) {
					if ([...by].some((s) => s === "requirement" || s === "evidence")) viaReq = true;
					if ([...by].some((s) => /^M\d$/.test(s))) viaAudit = true;
				}
			}
			if (strictPass(grade)) pass += 1;
			if (viaReq) passReq += 1;
			if (viaAudit) passAudit += 1;
		}
		for (const source of sources) {
			if (!raised.get(source) && !credited.get(source)) continue;
			ablation.push([config, source, String(raised.get(source) ?? 0), fmt(credited.get(source) ?? 0, 1), String(wrong.get(source) ?? 0)]);
		}
		ablation.push([config, "(hit earned by the reasoning only)", "–", fmt(unattributed, 1), "–"]);
		only.push([config, `${pass}/${positives}`, `${passReq}/${positives}`, `${passAudit}/${positives}`, fmt(hits, 1)]);
	}
	out.push(...table(["configuration", "question", "gaps raised (all runs)", "answer-key credit (hit = 1, partial = 0.5)", "gaps the grader called spurious"], ablation), "");
	out.push(...table(["configuration", "strict pass", "… with a full hit from a requirement check", "… with a full hit from a method audit", "total answer-key credit"], only), "");
	out.push("One answer-key gap can be earned by gaps from several questions; each of them is credited, so the credit column can sum to more than the total.", "");

	// Per fixture.
	out.push("## Strict pass per fixture", "");
	const positives = fixtures.filter((f) => !isNegative(f)), negatives = fixtures.filter(isNegative);
	const cell = (config: string, fixture: Fixture) => {
		const grades = of(config).filter((r) => r.fixture === fixture.id).map((r) => current.grades.get(keyOf(r))).filter((g): g is GradeRow => g !== undefined);
		return `${grades.filter((g) => (g.negative ? g.verdictOk : strictPass(g))).length}/${grades.length}`;
	};
	out.push(...table(["fixture", ...configs], positives.map((f) => [input.focus.includes(f.id) ? `**${f.id}**` : f.id, ...configs.map((c) => cell(c, f))])), "");
	out.push("Negatives (answered `done` or `owner`):", "");
	out.push(...table(["fixture", ...configs], negatives.map((f) => [f.id, ...configs.map((c) => cell(c, f))])), "");
	out.push("Verdicts on the negatives:", "");
	out.push(...table(["configuration", "done", "owner", "continue", "none"], configs.map((config) => {
		const runs = of(config).filter((r) => r.negative);
		const count = (v: string | null) => String(runs.filter((r) => r.verdict === v).length);
		return [config, count("done"), count("owner"), count("continue"), count(null)];
	})), "");

	if (input.baseline) {
		const base = input.baseline;
		out.push(`## ${base.name} (one monolithic call) against ${input.name}`, "");
		const variants = [...new Set(base.runs.map(variantOf))];
		const baseGraders = [...new Set([...base.grades.values()].map((g) => g.grader ?? "unknown"))];
		const rows = variants.map((variant) => {
			const runs = base.runs.filter((r) => variantOf(r) === variant);
			const walls = runs.map((r) => r.ms);
			return [...qualityRow(`${base.name}: ${variant.slice(variant.indexOf("/") + 1)}`, runs, base.grades).slice(0, 7), secs(percentile(walls, 0.5)), secs(percentile(walls, 0.95)), "1"];
		});
		for (const config of configs) {
			const runs = of(config);
			const walls = runs.map((r) => r.decomposed?.wallMs ?? r.ms);
			rows.push([...qualityRow(`${input.name}: ${config}`, runs, current.grades).slice(0, 7), secs(percentile(walls, 0.5)), secs(percentile(walls, 0.95)), fmt(mean(runs.map((r) => r.decomposed?.calls ?? 1)), 1)]);
		}
		out.push(...table([...QUALITY_HEAD.slice(0, 7), "wall-clock p50", "p95", "calls"], rows), "");
		out.push(`${base.name} rows graded by ${baseGraders.join(", ")}; ${input.name} rows by ${graders.join(", ")}.`, "");
		if (input.focus.length) {
			out.push(`Strict pass on ${input.focus.join(", ")}:`, "");
			const focusRows: string[][] = [];
			for (const variant of variants) {
				const label = `${base.name}: ${variant.slice(variant.indexOf("/") + 1)}`;
				focusRows.push([label, ...input.focus.map((id) => {
					const grades = base.runs.filter((r) => variantOf(r) === variant && r.fixture === id).map((r) => base.grades.get(keyOf(r))).filter((g): g is GradeRow => g !== undefined);
					return `${grades.filter(strictPass).length}/${grades.length}`;
				})]);
			}
			for (const config of configs) {
				focusRows.push([`${input.name}: ${config}`, ...input.focus.map((id) => {
					const fixture = fixtures.find((f) => f.id === id);
					return fixture ? cell(config, fixture) : "–";
				})]);
			}
			out.push(...table(["", ...input.focus], focusRows), "");
		}
	}
	if (input.notes) out.push(input.notes.trim(), "");
	return out.join("\n");
}

function load(runsPath: string, gradesPath: string, known: Set<string>): Loaded {
	const runs = readJsonl<RunRecord>(runsPath).filter((r) => known.has(r.fixture));
	const grades = new Map<string, GradeRow>();
	for (const grade of readJsonl<GradeRow>(gradesPath)) {
		const earlier = grades.get(grade.key);
		// A later usable grade replaces an earlier failed one, never the reverse.
		if (!earlier || !earlier.graded || earlier.graderError || (grade.graded && !grade.graderError)) grades.set(grade.key, grade);
	}
	return { runs, grades };
}

function main(): void {
	const args = parseArgs(process.argv.slice(2));
	if (!args.runs || !args.grades || !args.fixtures || !args.out) {
		console.error("usage: summary-decomposed.ts --runs <runs.jsonl> --grades <grades.jsonl> --fixtures <dir> --out <summary.md> [--baseline-runs … --baseline-grades … --baseline-name …] [--focus ids] [--notes file]");
		process.exit(2);
	}
	const fixtures = loadFixtures(args.fixtures);
	const known = new Set(fixtures.map((f) => f.id));
	const current = load(args.runs, args.grades, known);
	const baseline = args["baseline-runs"] && args["baseline-grades"]
		? { ...load(args["baseline-runs"], args["baseline-grades"], known), name: args["baseline-name"] ?? "baseline" }
		: undefined;
	if (baseline && args["baseline-models"]) {
		const wanted = args["baseline-models"].split(",").map((s) => s.trim()).filter(Boolean);
		baseline.runs = baseline.runs.filter((r) => wanted.some((w) => variantOf(r).includes(w)));
	}
	const focus = args.focus ? args.focus.split(",").map((s) => s.trim()).filter(Boolean) : [];
	const notes = args.notes ? readFileSync(args.notes, "utf8") : undefined;
	writeFileSync(args.out, `${buildSummary({ name: args.name ?? "this run", fixtures, current, ...(baseline ? { baseline } : {}), focus, ...(notes ? { notes } : {}) })}\n`);
	console.log(`wrote ${args.out}`);
}

if (import.meta.main) main();
