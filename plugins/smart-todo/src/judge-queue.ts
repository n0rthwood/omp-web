import type { JudgeKind, JudgeMaterials, JudgeResult } from "./judge";

// The judge queue (#209). Rules:
// - Never await a provider inside a `tool_call` handler: jobs are enqueued
//   and run on their own.
// - Two tiers: `fast` (scope, requirement checks, the owner-need check, the ledger)
//   and `deep` (method audits, triage). The host maps a tier to a model list
//   and a thinking level.
// - A stop or acceptance judgement is DECOMPOSED (`questions.ts`): its job
//   carries `run`, which asks the focused questions itself (in parallel, with
//   its own caps) and returns the mechanical aggregate as one result. The
//   queue still owns its place in the FIFO, its abort and its staleness.
// - `enqueue` runs ONE job at a time, FIFO. `call` runs a job immediately,
//   outside the FIFO (the stop hook and the awaited ledger update have their
//   own deadlines and must not wait behind a slow triage).
// - Every job has its own AbortController and its own timeout.
// - A result is STALE when the queue was cancelled while the job ran (session
//   switched / branched / cleared / shut down) or when the job's own `fresh()`
//   says its subject is gone. A stale result is never applied, but the tokens
//   it burned are still charged.

export type TimerHandle = unknown;

/** `fast`: requirement checks, owner-need, the ledger. `deep`: method audits, triage. */
export type JudgeTier = "fast" | "deep";

/** The tier a question runs on unless the job says otherwise. */
export function tierOf(kind: JudgeKind, tier?: JudgeTier): JudgeTier {
	return tier ?? (kind === "ledger" || kind === "scope" || kind === "requirement" || kind === "owner_need" || kind === "stop" || kind === "plan" || kind === "btw" ? "fast" : "deep");
}

/** What the host learns about one call besides the question. */
export interface AskInfo {
	/** The main agent is waiting for this call. */
	blocking: boolean;
	/** How long the job waited in the queue before it started. */
	queuedMs: number;
}

export interface JudgeJob {
	kind: JudgeKind;
	/** Overrides the kind's default tier. */
	tier?: JudgeTier;
	/** The main agent waits for this job (the awaited ledger update, the stop check). */
	blocking?: boolean;
	/**
	 * A decomposed judgement: called instead of `host.ask`, with the job's abort
	 * signal. `materials()` still decides whether there is anything to ask.
	 * Must never reject, and books the usage of its own calls: the result it
	 * returns carries no spend.
	 */
	run?(signal: AbortSignal, info: AskInfo): Promise<JudgeResult>;
	timeoutMs: number;
	/** Built when the job starts, from the then-current state. Undefined = nothing to ask. */
	materials(): JudgeMaterials | undefined;
	/** Evaluated when the result lands: is the subject still what was asked about? */
	fresh(): boolean;
	/** Fresh result of a job that went through `enqueue`. Must charge the spend itself. */
	apply?(result: JudgeResult): void;
	/**
	 * Called with the outcome of EVERY dispatch — ok, timeout, stale,
	 * cancelled or skipped — after `apply` for ok results. Non-ok
	 * outcomes never reach `apply`, so durable settlement (obligation
	 * finish, bounded requeue) lives here, not in `apply`.
	 */
	settle?(outcome: JudgeOutcome): void;
}

export type JudgeOutcome =
	| { status: "ok"; result: JudgeResult }
	| { status: "timeout"; result: JudgeResult }
	| { status: "stale" | "cancelled" | "skipped"; result?: JudgeResult };

export interface JudgeQueueHost {
	/** One model question. Must never reject. */
	ask(kind: JudgeKind, materials: JudgeMaterials, signal: AbortSignal, tier: JudgeTier, info: AskInfo): Promise<JudgeResult>;
	/** Clock for `queuedMs`; `Date.now` when absent. */
	now?(): number;
	/** Book the usage of a result that is not applied. */
	charge(spend: JudgeResult["spend"]): void;
	setTimeout(callback: () => void, ms: number): TimerHandle;
	clearTimer(timer: TimerHandle): void;
}

export interface JudgeQueue {
	enqueue(job: JudgeJob): Promise<JudgeOutcome>;
	call(job: JudgeJob): Promise<JudgeOutcome>;
	/** Abort everything in flight and drop everything waiting. */
	cancel(): void;
	/** Jobs waiting or running. */
	size(): number;
	/** Resolves when nothing is waiting or running (tests, shutdown). */
	drained(): Promise<void>;
}

export function judgeQueue(host: JudgeQueueHost): JudgeQueue {
	let generation = 0;
	let running = 0;
	let pumping = false;
	const waiting: { job: JudgeJob; generation: number; queuedAt: number; done: (outcome: JudgeOutcome) => void }[] = [];
	const controllers = new Set<AbortController>();
	let idle: (() => void)[] = [];

	function settleIdle() {
		if (running > 0 || waiting.length > 0 || pumping) return;
		const waiters = idle;
		idle = [];
		for (const resolve of waiters) resolve();
	}

	const clock = () => {
		try {
			return host.now ? host.now() : Date.now();
		} catch {
			return Date.now();
		}
	};

	async function run(job: JudgeJob, born: number, queuedAt: number): Promise<JudgeOutcome> {
		if (born !== generation) return { status: "cancelled" };
		let materials: JudgeMaterials | undefined;
		try {
			materials = job.materials();
		} catch {
			materials = undefined;
		}
		if (!materials) return { status: "skipped" };
		const controller = new AbortController();
		controllers.add(controller);
		running++;
		let timer: TimerHandle;
		// Race the provider against an explicit timeout outcome: aborting is
		// only a hint — a provider that never settles on abort must not hold
		// the slot. On timeout the slot is released at once and any late
		// provider result is ignored.
		const { promise: timeout, resolve: resolveTimeout } = Promise.withResolvers<"timeout">();
		try {
			timer = host.setTimeout(() => { controller.abort(); resolveTimeout("timeout"); }, Math.max(1, job.timeoutMs));
		} catch {
			timer = undefined;
			resolveTimeout("timeout");
		}
		let raced: { kind: "result"; result: JudgeResult } | { kind: "timeout" };
		try {
			const info: AskInfo = { blocking: job.blocking === true, queuedMs: Math.max(0, clock() - queuedAt) };
			const provider = (async () => job.run
				? job.run(controller.signal, info)
				: host.ask(job.kind, materials, controller.signal, tierOf(job.kind, job.tier), info))();
			// A late settle after a timeout must never surface as an
			// unhandled rejection or change the outcome.
			provider.catch(() => {});
			raced = await Promise.race([
				provider.then((result) => ({ kind: "result" as const, result })),
				timeout.then(() => ({ kind: "timeout" as const })),
			]);
		} catch {
			raced = { kind: "result", result: { dropped: [], error: "judge failed", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, ms: 0 } };
		} finally {
			running--;
			controllers.delete(controller);
			try {
				if (timer !== undefined) host.clearTimer(timer);
			} catch {
				// A host that cannot clear a fired timer is not our problem.
			}
		}
		if (raced.kind === "timeout") {
			return { status: "timeout", result: { dropped: [], error: "judge timed out", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, ms: 0 } };
		}
		const result = raced.result;
		let stale = born !== generation;
		if (!stale) {
			try {
				stale = !job.fresh();
			} catch {
				stale = true;
			}
		}
		if (stale) {
			try {
				if (result.spend.calls > 0) host.charge(result.spend);
			} catch {
				// Accounting must not break the queue.
			}
			return { status: born !== generation ? "cancelled" : "stale", result };
		}
		return { status: "ok", result };
	}

	async function pump() {
		if (pumping) return;
		pumping = true;
		try {
			for (let next = waiting.shift(); next; next = waiting.shift()) {
				const outcome = await run(next.job, next.generation, next.queuedAt);
				if (outcome.status === "ok") {
					try {
						next.job.apply?.(outcome.result);
					} catch {
						// A verdict that cannot be applied is dropped; the queue goes on.
					}
				}
				try {
					next.job.settle?.(outcome);
				} catch {
					// Settlement must not break the queue.
				}
				next.done(outcome);
			}
		} finally {
			pumping = false;
			settleIdle();
		}
	}

	return {
		enqueue(job) {
			return new Promise<JudgeOutcome>((done) => {
				waiting.push({ job, generation, queuedAt: clock(), done });
				void pump();
			});
		},
		async call(job) {
			try {
				const outcome = await run(job, generation, clock());
				if (outcome.status === "ok") {
					try {
						job.apply?.(outcome.result);
					} catch {
						// A verdict that cannot be applied is dropped; the queue goes on.
					}
				}
				try {
					job.settle?.(outcome);
				} catch {
					// Settlement must not break the queue.
				}
				return outcome;
			} finally {
				settleIdle();
			}
		},
		cancel() {
			generation++;
			for (const controller of controllers) controller.abort();
			for (const entry of waiting.splice(0)) entry.done({ status: "cancelled" });
			settleIdle();
		},
		size: () => waiting.length + running,
		drained() {
			if (running === 0 && waiting.length === 0 && !pumping) return Promise.resolve();
			return new Promise<void>((resolve) => idle.push(resolve));
		},
	};
}
