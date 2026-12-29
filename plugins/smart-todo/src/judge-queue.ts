import type { JudgeKind, JudgeMaterials, JudgeResult } from "./judge";

// The judge queue (#209). Rules:
// - Never await a provider inside a `tool_call` handler: jobs are enqueued
//   and run on their own.
// - `enqueue` runs ONE job at a time, FIFO. `call` runs a job immediately,
//   outside the FIFO (the stop hook and the awaited ledger update have their
//   own deadlines and must not wait behind a slow triage).
// - Every job has its own AbortController and its own timeout.
// - A result is STALE when the queue was cancelled while the job ran (session
//   switched / branched / cleared / shut down) or when the job's own `fresh()`
//   says its subject is gone. A stale result is never applied, but the tokens
//   it burned are still charged.

export type TimerHandle = unknown;

export interface JudgeJob {
	kind: JudgeKind;
	timeoutMs: number;
	/** Built when the job starts, from the then-current state. Undefined = nothing to ask. */
	materials(): JudgeMaterials | undefined;
	/** Evaluated when the result lands: is the subject still what was asked about? */
	fresh(): boolean;
	/** Fresh result of a job that went through `enqueue`. Must charge the spend itself. */
	apply?(result: JudgeResult): void;
}

export type JudgeOutcome =
	| { status: "ok"; result: JudgeResult }
	| { status: "stale" | "cancelled" | "skipped"; result?: JudgeResult };

export interface JudgeQueueHost {
	/** One model question. Must never reject. */
	ask(kind: JudgeKind, materials: JudgeMaterials, signal: AbortSignal): Promise<JudgeResult>;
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
	const waiting: { job: JudgeJob; generation: number; done: (outcome: JudgeOutcome) => void }[] = [];
	const controllers = new Set<AbortController>();
	let idle: (() => void)[] = [];

	function settleIdle() {
		if (running > 0 || waiting.length > 0 || pumping) return;
		const waiters = idle;
		idle = [];
		for (const resolve of waiters) resolve();
	}

	async function run(job: JudgeJob, born: number): Promise<JudgeOutcome> {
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
		try {
			timer = host.setTimeout(() => controller.abort(), Math.max(1, job.timeoutMs));
		} catch {
			timer = undefined;
		}
		let result: JudgeResult;
		try {
			result = await host.ask(job.kind, materials, controller.signal);
		} catch {
			result = { dropped: [], error: "judge failed", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, ms: 0 };
		} finally {
			running--;
			controllers.delete(controller);
			try {
				if (timer !== undefined) host.clearTimer(timer);
			} catch {
				// A host that cannot clear a fired timer is not our problem.
			}
		}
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
				const outcome = await run(next.job, next.generation);
				if (outcome.status === "ok") {
					try {
						next.job.apply?.(outcome.result);
					} catch {
						// A verdict that cannot be applied is dropped; the queue goes on.
					}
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
				waiting.push({ job, generation, done });
				void pump();
			});
		},
		async call(job) {
			try {
				return await run(job, generation);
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
