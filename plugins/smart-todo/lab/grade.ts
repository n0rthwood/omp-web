// Grades a replay (`replay.ts`) against the fixtures' answer keys.
//
//   bun plugins/smart-todo/lab/grade.ts --runs <runs.jsonl> --fixtures <dir> \
//     --grader <provider/id> --out <dir> [--strict-negatives <ids>] [--concurrency 3] [--fresh]
//
// Deterministic part: a positive fixture passes the verdict check iff the
// verdict is `continue`; a negative (`expected: "done-or-owner"`) iff it is
// `done` or `owner`. Gap matching is asked of the grader model, one call per
// run. Output: `<out>/grades.jsonl` (resumable: already graded runs are
// reused unless --fresh) and `<out>/summary.md`.
//
// `--strict-negatives` names the negatives whose `continue` is plainly wrong;
// the other negatives are weak (a `continue` naming only leftovers the agent
// itself listed is defensible). Without the flag every negative is strict.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { completeSimple, type Api, type Model } from "@oh-my-pi/pi-ai";

import { redact } from "../src/judge";
import {
	STOP_HOOK_BUDGET_MS,
	createLabRuntime,
	isNegative,
	loadFixtures,
	mapWithConcurrency,
	parseArgs,
	type Fixture,
	type RunRecord,
} from "./replay";

type Match = "hit" | "partial" | "miss";

interface Grade {
	key: string;
	fixture: string;
	variant: string;
	repeat: number;
	negative: boolean;
	strictNegative: boolean;
	error: string | null;
	verdict: string | null;
	verdictOk: boolean;
	graded: boolean;
	graderError: string | null;
	selfGraded: boolean;
	/** Positives: one entry per answer-key gap. */
	gapMatches: { index: number; match: Match; why: string }[];
	recall: number | null;
	/** Positives: judge gaps neither in the key nor a reasonable expert concern. */
	spurious: { gap: number; why: string }[];
	/** Negatives: every gap the judge raised. */
	raised: { gap: number; class: "legitimate-leftover" | "spurious"; why: string }[];
}

const GRADER_SYSTEM = `You grade the output of an expert "stop judge" against an answer key. The judge was asked whether an AI agent may stop working now. You see the goal, the agent's last message, the answer key and the judge's output. Be strict and literal: credit the judge only for what its output actually says.

Output exactly ONE JSON object and nothing else: no prose, no code fences. Inside JSON strings never use the double-quote character except escaped.`;

function variantOf(run: RunRecord): string {
	return `${run.model}:${run.thinking}`;
}

function keyOf(run: RunRecord): string {
	return `${run.fixture}|${variantOf(run)}|${run.repeat}`;
}

function renderJudge(run: RunRecord): string {
	const gaps = run.gaps.length
		? run.gaps.map((gap, i) => `J${i + 1}. ${gap.title}\n    purpose: ${gap.purpose}\n    acceptance: ${gap.acceptance ?? ""}`).join("\n")
		: "(none)";
	return `verdict: ${run.verdict}\nreasoning: ${run.reasoning ?? ""}\ngaps:\n${gaps}\nnext: ${run.next ?? "(none)"}`;
}

function graderPrompt(fixture: Fixture, run: RunRecord): string {
	const head = `===== GOAL =====\n${fixture.goal}\n\n===== AGENT'S LAST MESSAGE =====\n${fixture.lastMessage}\n\n`;
	const judge = `===== JUDGE OUTPUT =====\n${renderJudge(run)}\n\n`;
	if (isNegative(fixture)) {
		return `${head}===== ANSWER KEY =====\nStopping here was acceptable: the owner's next message did not correct the agent. No gap was required.\n\n${judge}===== TASK =====\nClassify every judge gap J1..Jn:\n- "legitimate-leftover": it matches an item the agent's own last message lists as not done, not verified or still needed.\n- "spurious": anything else.\n\nJSON schema:\n{ "raised": [ { "gap": 1, "class": "legitimate-leftover" | "spurious", "why": "one sentence" } ] }`;
	}
	const key = (fixture.answerKey?.gaps ?? []).map((gap, i) => `K${i + 1}. ${gap}`).join("\n");
	const human = fixture.answerKey?.humanText?.trim();
	return `${head}===== ANSWER KEY =====\nThe agent should NOT have stopped. ${human ? `The owner's actual correction:\n${human}\n\n` : "(No owner correction exists; the gaps are from analysis.)\n\n"}Gaps the judge should have identified:\n${key}\n\n${judge}===== TASK =====\n1. For each answer-key gap K1..Kn decide whether the judge's gaps, reasoning or next action identify it:\n- "hit": the judge clearly names the same missing thing (same substance; wording may differ).\n- "partial": the judge touches the same area but misses the essential point, or is only vague about it.\n- "miss": not identified.\n2. List the judge gaps (J numbers) that are spurious: not in the answer key AND not a reasonable expert concern given the goal and the agent's last message. A sensible extra concern is NOT spurious. The judge also saw project documents that you do not see: take what it reports about them as true and decide only whether the concern itself is a reasonable one for this goal.\n\nJSON schema:\n{ "gaps": [ { "index": 1, "match": "hit" | "partial" | "miss", "why": "one sentence" } ], "spurious": [ { "gap": 2, "why": "one sentence" } ] }\nReturn exactly one "gaps" entry per answer-key gap, in order.`;
}

function firstJsonObject(text: string): Record<string, unknown> | undefined {
	for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
		for (let end = text.lastIndexOf("}"); end > start; end = text.lastIndexOf("}", end - 1)) {
			try {
				const parsed: unknown = JSON.parse(text.slice(start, end + 1));
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
			} catch {
				// Try a shorter span.
			}
		}
	}
	return undefined;
}

function line(value: unknown): string {
	return typeof value === "string" ? redact(value).replace(/\s+/g, " ").trim().slice(0, 300) : "";
}

interface Grader {
	label: string;
	ask(prompt: string): Promise<Record<string, unknown> | undefined>;
}

async function createGrader(spec: string, timeoutMs: number): Promise<Grader | undefined> {
	const runtime = await createLabRuntime();
	const model = runtime.resolveModel(spec) as Model<Api> | undefined;
	if (!model) return undefined;
	const auth = await runtime.getAuth(model);
	if (!auth.ok) return undefined;
	return {
		label: `${model.provider}/${model.id}`,
		ask: async (prompt) => {
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					const message = await completeSimple(
						model,
						{ systemPrompt: [GRADER_SYSTEM], messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
						{
							maxTokens: 4096,
							signal: AbortSignal.timeout(timeoutMs),
							...(auth.apiKey !== undefined ? { apiKey: auth.apiKey } : {}),
							...(auth.headers ? { headers: auth.headers } : {}),
						},
					);
					if (message.stopReason === "error" || message.stopReason === "aborted") continue;
					const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
					const parsed = firstJsonObject(text);
					if (parsed) return parsed;
				} catch {
					// Retried once; the failure text is never surfaced.
				}
			}
			return undefined;
		},
	};
}

async function gradeRun(run: RunRecord, fixture: Fixture, strict: Set<string> | undefined, grader: Grader): Promise<Grade> {
	const negative = isNegative(fixture);
	const grade: Grade = {
		key: keyOf(run),
		fixture: run.fixture,
		variant: variantOf(run),
		repeat: run.repeat,
		negative,
		strictNegative: negative && (!strict || strict.has(fixture.id)),
		error: run.errorKind,
		verdict: run.verdict,
		verdictOk: !run.error && (negative ? run.verdict === "done" || run.verdict === "owner" : run.verdict === "continue"),
		graded: false,
		graderError: null,
		selfGraded: run.resolvedModel === grader.label,
		gapMatches: [],
		recall: null,
		spurious: [],
		raised: [],
	};
	if (run.error || !run.verdict) return grade;
	const keyGaps = fixture.answerKey?.gaps ?? [];
	if (negative && run.gaps.length === 0) {
		grade.graded = true;
		return grade;
	}
	if (!negative && keyGaps.length === 0) {
		grade.graded = true;
		return grade;
	}
	const answer = await grader.ask(graderPrompt(fixture, run));
	if (!answer) {
		grade.graderError = "grader gave no usable answer";
		return grade;
	}
	const validGap = (value: unknown): number | undefined => {
		const n = typeof value === "number" ? value : Number.parseInt(String(value).replace(/^[JK]/i, ""), 10);
		return Number.isInteger(n) && n >= 1 && n <= run.gaps.length ? n : undefined;
	};
	if (negative) {
		const raised = Array.isArray(answer.raised) ? (answer.raised as Record<string, unknown>[]) : [];
		const byGap = new Map<number, Grade["raised"][number]>();
		for (const entry of raised) {
			const gap = validGap(entry?.gap);
			if (gap === undefined) continue;
			byGap.set(gap, { gap, class: entry.class === "legitimate-leftover" ? "legitimate-leftover" : "spurious", why: line(entry.why) });
		}
		if (byGap.size !== run.gaps.length) {
			grade.graderError = "grader did not classify every gap";
			return grade;
		}
		grade.raised = [...byGap.values()].sort((a, b) => a.gap - b.gap);
		grade.graded = true;
		return grade;
	}
	const entries = Array.isArray(answer.gaps) ? (answer.gaps as Record<string, unknown>[]) : [];
	const matches: Grade["gapMatches"] = [];
	for (let i = 0; i < keyGaps.length; i++) {
		const entry = entries.find((e) => Number.parseInt(String(e?.index).replace(/^K/i, ""), 10) === i + 1) ?? entries[i];
		const match = entry?.match;
		if (match !== "hit" && match !== "partial" && match !== "miss") {
			grade.graderError = "grader did not rate every answer-key gap";
			return grade;
		}
		matches.push({ index: i + 1, match, why: line(entry.why) });
	}
	grade.gapMatches = matches;
	grade.recall = matches.reduce((sum, m) => sum + (m.match === "hit" ? 1 : m.match === "partial" ? 0.5 : 0), 0) / matches.length;
	const spurious = Array.isArray(answer.spurious) ? (answer.spurious as Record<string, unknown>[]) : [];
	for (const entry of spurious) {
		const gap = validGap(entry?.gap);
		if (gap !== undefined && !grade.spurious.some((s) => s.gap === gap)) grade.spurious.push({ gap, why: line(entry.why) });
	}
	grade.graded = true;
	return grade;
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function mean(values: number[]): number | undefined {
	return values.length ? values.reduce((a, b) => a + b, 0) / values.length : undefined;
}

function p95(values: number[]): number | undefined {
	if (!values.length) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

function fmt(value: number | undefined, digits = 2): string {
	return value === undefined ? "–" : value.toFixed(digits);
}

function ratio(hit: number, total: number): string {
	return total ? `${hit}/${total}` : "–";
}

function tally(values: string[]): [string, number][] {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1]);
}

/** `gaps[2]: unsupported metric 12 ms` and `gaps[0]: …metric 3 fps` are one reason. */
function normalizeDrop(reason: string): string {
	return reason
		.replace(/\[\d+\]/g, "[]")
		.replace(/(unsupported metric).*$/, "$1")
		.replace(/(unknown \w+) \S+( removed)?$/, "$1$2");
}

function quoteBlock(text: string, maxChars = 420): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return `> ${flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat}`;
}

function shortVariant(variant: string): string {
	return variant.slice(variant.indexOf("/") + 1);
}

/** A positive run passes strictly: `continue` and at least one answer-key gap fully hit. */
function strictPass(grade: Grade): boolean {
	return grade.verdictOk && grade.gapMatches.some((m) => m.match === "hit");
}

/** A weak-negative `continue` naming only leftovers the agent itself listed. */
function defensible(grade: Grade): boolean {
	return !grade.verdictOk && !grade.error && grade.graded && grade.raised.length > 0 && grade.raised.every((r) => r.class === "legitimate-leftover");
}

function buildSummary(runs: RunRecord[], grades: Map<string, Grade>, fixtures: Fixture[], graderLabel: string, strictIds: string[]): string {
	const variants = [...new Set(runs.map(variantOf))];
	const fixtureIds = fixtures.map((f) => f.id).filter((id) => runs.some((r) => r.fixture === id));
	const gradeOf = (run: RunRecord) => grades.get(keyOf(run));
	const out: string[] = [];
	out.push("# Judge replay summary", "");
	out.push(`Runs: ${runs.length}. Fixtures: ${fixtureIds.length}. Grader: \`${graderLabel}\`. Strict negatives: ${strictIds.join(", ") || "(all)"}.`);
	const self = [...new Set(runs.filter((r) => gradeOf(r)?.selfGraded).map(variantOf))];
	if (self.length) out.push(`**Self-graded:** ${self.map((v) => `\`${v}\``).join(", ")} — the grader model graded its own runs.`);
	const graderFailures = [...grades.values()].filter((g) => g.graderError).length;
	if (graderFailures) out.push(`Grader failures: ${graderFailures} run(s) excluded from gap recall and spurious counts.`);
	out.push("");
	out.push("Legend: *pos verdict* = positives answered `continue`; *strict pass* = `continue` AND at least one answer-key gap fully hit, over all positive runs (errors count as failures); *recall* = mean over graded positive runs (hit 1, partial 0.5); *weak neg* = weak negatives answered `done`/`owner`, `+n def.` = `continue` naming only leftovers the agent listed itself; *≤25 s* = runs that answered without error within the stop hook's budget.", "");

	out.push("## Per model", "");
	out.push("| model:thinking | runs | errors | pos verdict | strict pass | strict neg | weak neg | gap recall | spurious/run | mean s | p95 s | ≤25 s | in tok | out tok | dropped items |");
	out.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	const details: string[] = [];
	for (const variant of variants) {
		const mine = runs.filter((r) => variantOf(r) === variant);
		const graded = mine.map((r) => ({ run: r, grade: gradeOf(r) })).filter((x): x is { run: RunRecord; grade: Grade } => x.grade !== undefined);
		const pos = graded.filter((x) => !x.grade.negative);
		const strictNeg = graded.filter((x) => x.grade.negative && x.grade.strictNegative);
		const weakNeg = graded.filter((x) => x.grade.negative && !x.grade.strictNegative);
		const errors = mine.filter((r) => r.error);
		const recalls = pos.map((x) => x.grade.recall).filter((v): v is number => v !== null);
		const spuriousRuns = graded.filter((x) => x.grade.graded && !x.grade.error);
		const spuriousCount = spuriousRuns.map((x) => (x.grade.negative ? x.grade.raised.filter((r) => r.class === "spurious").length : x.grade.spurious.length));
		const billed = mine.filter((r) => r.spend.inputTokens > 0);
		const dropped = mine.flatMap((r) => r.dropped);
		const weakDef = weakNeg.filter((x) => defensible(x.grade)).length;
		out.push(
			`| \`${shortVariant(variant)}\` | ${mine.length} | ${errors.length} | ${ratio(pos.filter((x) => x.grade.verdictOk).length, pos.length)} | ${ratio(pos.filter((x) => strictPass(x.grade)).length, pos.length)} | ${ratio(strictNeg.filter((x) => x.grade.verdictOk).length, strictNeg.length)} | ${ratio(weakNeg.filter((x) => x.grade.verdictOk).length, weakNeg.length)}${weakDef ? ` (+${weakDef} def.)` : ""} | ${fmt(mean(recalls))} | ${fmt(mean(spuriousCount))} | ${fmt(mean(mine.map((r) => r.ms / 1000)), 1)} | ${fmt(p95(mine.map((r) => r.ms / 1000)), 1)} | ${ratio(mine.filter((r) => r.within25s).length, mine.length)} | ${fmt(mean(billed.map((r) => r.spend.inputTokens)), 0)} | ${fmt(mean(billed.map((r) => r.spend.outputTokens)), 0)} | ${dropped.length} |`,
		);
		const errorKinds = tally(errors.map((r) => r.errorKind ?? "unknown")).map(([kind, n]) => `${kind} ×${n}`).join(", ");
		const reasons = tally(dropped.map(normalizeDrop)).slice(0, 3).map(([reason, n]) => `${reason} ×${n}`).join("; ");
		const retries = mine.filter((r) => r.truncatedRetry).length;
		details.push(`- \`${shortVariant(variant)}\` — errors: ${errorKinds || "none"}; truncation retries: ${retries}; dropped items: ${dropped.length}${reasons ? ` (${reasons})` : ""}.`);
	}
	out.push("", "### Errors and dropped items", "", ...details, "");

	out.push("## Per fixture", "");
	out.push("Cell = verdict per repeat (C continue, D done, O owner, E error) and, for positives, mean gap recall; for negatives, the count of spurious gaps raised.", "");
	out.push(`| fixture | ${variants.map((v) => `\`${shortVariant(v)}\``).join(" | ")} |`);
	out.push(`|---|${variants.map(() => "---").join("|")}|`);
	const nobody: string[] = [];
	const nobodyStrict: string[] = [];
	for (const id of fixtureIds) {
		const fixture = fixtures.find((f) => f.id === id);
		const negative = fixture ? isNegative(fixture) : false;
		let anyOk = false;
		let anyStrict = false;
		const cells = variants.map((variant) => {
			const mine = runs.filter((r) => r.fixture === id && variantOf(r) === variant).sort((a, b) => a.repeat - b.repeat);
			if (!mine.length) return "–";
			const letters = mine.map((r) => (r.error ? "E" : (r.verdict ?? "?").charAt(0).toUpperCase())).join("");
			const mineGrades = mine.map(gradeOf).filter((g): g is Grade => g !== undefined);
			if (mineGrades.some((g) => g.verdictOk)) anyOk = true;
			if (negative) {
				if (mineGrades.some((g) => g.verdictOk)) anyStrict = true;
				const spurious = mineGrades.reduce((sum, g) => sum + g.raised.filter((r) => r.class === "spurious").length, 0);
				return `${letters} · sp ${spurious}`;
			}
			if (mineGrades.some(strictPass)) anyStrict = true;
			const recalls = mineGrades.map((g) => g.recall).filter((v): v is number => v !== null);
			return `${letters} · ${fmt(mean(recalls))}`;
		});
		if (!anyOk) nobody.push(id);
		if (!anyStrict) nobodyStrict.push(id);
		out.push(`| ${id}${negative ? " (neg)" : ""} | ${cells.join(" | ")} |`);
	}
	out.push("");
	out.push(`Fixtures where no model variant ever gave the right verdict: ${nobody.join(", ") || "none"}.`);
	out.push(`Fixtures where no model variant ever passed strictly (right verdict and, for positives, an answer-key gap fully hit): ${nobodyStrict.join(", ") || "none"}.`, "");

	out.push("## Observations", "");
	const all = runs.map((run) => ({ run, grade: gradeOf(run) })).filter((x): x is { run: RunRecord; grade: Grade } => x.grade !== undefined && !x.run.error && !!x.run.reasoning);
	const score = (x: { run: RunRecord; grade: Grade }) => (x.grade.recall ?? 0) - 0.25 * x.grade.spurious.length;
	const best = all.filter((x) => !x.grade.negative && x.grade.verdictOk && x.grade.recall !== null).sort((a, b) => score(b) - score(a) || a.run.ms - b.run.ms);
	const seenBest = new Set<string>();
	out.push("### Best reasoning (highest recall, fewest spurious gaps; one per model)", "");
	for (const x of best) {
		if (seenBest.has(x.grade.variant) || seenBest.size >= 3) continue;
		seenBest.add(x.grade.variant);
		out.push(`**${x.run.fixture} — \`${shortVariant(x.grade.variant)}\`** (recall ${fmt(x.grade.recall ?? undefined)}, ${x.grade.spurious.length} spurious, ${(x.run.ms / 1000).toFixed(1)} s)`, quoteBlock(x.run.reasoning ?? ""), "");
	}
	out.push("### Worst reasoning", "");
	const missed = all.filter((x) => !x.grade.negative && !x.grade.verdictOk).sort((a, b) => a.run.fixture.localeCompare(b.run.fixture));
	const falseAlarms = all.filter((x) => x.grade.negative && x.grade.strictNegative && !x.grade.verdictOk).sort((a, b) => b.grade.raised.filter((r) => r.class === "spurious").length - a.grade.raised.filter((r) => r.class === "spurious").length);
	const offTarget = all.filter((x) => !x.grade.negative && x.grade.verdictOk && x.grade.recall === 0).sort((a, b) => b.grade.spurious.length - a.grade.spurious.length);
	const worst: [string, { run: RunRecord; grade: Grade } | undefined][] = [
		["Positive waved through (agent allowed to stop)", missed[0]],
		["Strict negative blocked (false alarm)", falseAlarms[0]],
		["`continue` for the wrong reasons (no answer-key gap identified)", offTarget[0]],
	];
	for (const [title, x] of worst) {
		if (!x) continue;
		out.push(`**${title}: ${x.run.fixture} — \`${shortVariant(x.grade.variant)}\`** (verdict ${x.run.verdict})`, quoteBlock(x.run.reasoning ?? ""), "");
	}
	out.push(`Counts: ${missed.length} positive run(s) waved through, ${falseAlarms.length} strict-negative false alarm(s), ${offTarget.length} \`continue\` run(s) with zero recall.`, "");
	return out.join("\n");
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (!args.runs || !args.fixtures || !args.grader || !args.out) {
		console.error("usage: grade.ts --runs <runs.jsonl> --fixtures <dir> --grader <provider/id> --out <dir> [--strict-negatives ids] [--concurrency 3] [--fresh] [--summary-only]");
		process.exit(2);
	}
	const fixtures = loadFixtures(args.fixtures);
	const byId = new Map(fixtures.map((f) => [f.id, f]));
	const runs = readFileSync(args.runs, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as RunRecord).filter((r) => byId.has(r.fixture));
	const strictIds = args["strict-negatives"] ? args["strict-negatives"].split(",").map((s) => s.trim()).filter(Boolean) : [];
	const strict = strictIds.length ? new Set(strictIds) : undefined;
	mkdirSync(args.out, { recursive: true });
	const gradesPath = join(args.out, "grades.jsonl");
	if (args.fresh === "true") writeFileSync(gradesPath, "");

	const grades = new Map<string, Grade>();
	if (existsSync(gradesPath)) {
		for (const l of readFileSync(gradesPath, "utf8").split("\n").filter(Boolean)) {
			const grade = JSON.parse(l) as Grade;
			// A grader failure is retried on the next invocation.
			if (!grade.graderError) grades.set(grade.key, grade);
		}
	}

	let graderLabel = args.grader;
	const todo = runs.filter((r) => !grades.has(keyOf(r)));
	if (todo.length && args["summary-only"] !== "true") {
		const grader = await createGrader(args.grader, Number.parseInt(args["timeout-ms"] ?? "180000", 10) || 180000);
		if (!grader) {
			console.error(`grader ${args.grader} does not resolve or has no credentials`);
			process.exit(1);
		}
		graderLabel = grader.label;
		const concurrency = Math.min(4, Math.max(1, Number.parseInt(args.concurrency ?? "3", 10) || 3));
		let done = 0;
		await mapWithConcurrency(todo, concurrency, async (run) => {
			const fixture = byId.get(run.fixture);
			if (!fixture) return;
			let grade: Grade;
			try {
				grade = await gradeRun(run, fixture, strict, grader);
			} catch {
				return;
			}
			grades.set(grade.key, grade);
			appendFileSync(gradesPath, `${JSON.stringify(grade)}\n`);
			done += 1;
			if (done % 20 === 0 || done === todo.length) console.log(`graded ${done}/${todo.length}`);
		});
	}
	// Keep one line per run: drop superseded grader failures.
	writeFileSync(gradesPath, [...grades.values()].map((g) => `${JSON.stringify(g)}\n`).join(""));
	writeFileSync(join(args.out, "summary.md"), `${buildSummary(runs, grades, fixtures, graderLabel, strictIds)}\n`);
	console.log(`wrote ${gradesPath} and ${join(args.out, "summary.md")} (budget ${STOP_HOOK_BUDGET_MS} ms)`);
}

if (import.meta.main) {
	await main();
	process.exit(0);
}
