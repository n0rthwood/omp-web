import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { review, summarize } from "./reviewer";
import type { Settings } from "./settings";
import { applyReview, type SmartTodoState } from "./state";

interface ReviewHost {
  current(): SmartTodoState | undefined;
  settings(): Settings;
  enabled(): boolean;
  charge(ctx: ExtensionContext, delta: SmartTodoState["spend"]): void;
  publish(ctx: ExtensionContext, next: SmartTodoState, changed: boolean, status?: string, model?: string): void;
}

// One queue per extension instance, not per process. Never await a provider in
// an event handler. A newer revision supersedes decisions, not billed usage.
export function reviewQueue(host: ReviewHost, request = review) {
  let timer: Timer | undefined;
  let controller: AbortController | undefined;
  let queued: ExtensionContext | undefined;
  let sessionId: string | undefined;
  let lines: string[] = [];
  let turns = 0;
  let attempted = -1;

  function schedule(ctx: ExtensionContext, force = false) {
    const state = host.current();
    const settings = host.settings();
    if (!state || state.disabled || !settings.reviewTokenBudget || !lines.length || !host.enabled() ||
        (!force && turns < settings.reviewEveryTurns) || state.seq === attempted ||
        state.spend.inputTokens + state.spend.outputTokens >= settings.reviewTokenBudget ||
        state.nodes[0].status !== "in_progress") return;
    queued = ctx;
    if (controller) return;
    sessionId = ctx.sessionManager.getSessionId();
    if (timer) ctx.clearTimer(timer);
    timer = ctx.setTimeout(() => {
      timer = undefined;
      queued = undefined;
      void run(ctx);
    }, 250);
  }

  async function run(ctx: ExtensionContext) {
    const base = host.current();
    const owner = ctx.sessionManager.getSessionId();
    if (!base || base.disabled || sessionId !== owner || !host.enabled() ||
        base.nodes[0].status !== "in_progress") return;
    const policy = host.settings();
    const job = new AbortController();
    controller = job;
    attempted = base.seq;
    turns = 0;
    const sent = lines;
    lines = [];
    const timeout = ctx.setTimeout(() => job.abort(), 25_000);
    try {
      const result = await request(ctx, base, sent, policy, job.signal);
      const current = host.current();
      if (owner !== ctx.sessionManager.getSessionId()) return;
      if (controller !== job || !current || !host.enabled()) {
        if (result.spend.reviews) host.charge(ctx, result.spend);
        return;
      }
      const spend = {
        reviews: current.spend.reviews + result.spend.reviews,
        inputTokens: current.spend.inputTokens + result.spend.inputTokens,
        outputTokens: current.spend.outputTokens + result.spend.outputTokens,
      };
      if (current.revision !== base.revision) {
        const sameGoal = base.goal.nativeGoalId === current.goal.nativeGoalId && base.goal.text === current.goal.text;
        if (sameGoal) lines = [...sent, ...lines].slice(-32);
        host.publish(ctx, { ...current, spend }, false, result.error, result.model);
        if (sameGoal) queued = ctx;
        return;
      }
      let next = current;
      let status = job.signal.aborted ? "review timeout" : result.error;
      if (!status) {
        try {
          next = applyReview(current, result.output, policy);
        } catch {
          status = "invalid review";
        }
      }
      // Merely reporting "on track" is not a reason to interrupt a run.
      const notify = next !== current && (next.nodes.length !== current.nodes.length ||
        next.proposals.length !== current.proposals.length || next.nodes.some(n => n.updatedSeq > current.seq) ||
        !!next.flag || next.lastProgress === "stalled" || next.lastProgress === "off_track");
      host.publish(ctx, {
        ...next, spend, lastReviewSeq: base.seq,
        rollingSummary: status ? current.rollingSummary : result.summary,
        pendingContext: notify || current.pendingContext,
      }, notify, status, result.model);
    } finally {
      ctx.clearTimer(timeout);
      if (controller === job) {
        controller = undefined;
        if (queued) schedule(queued, true);
      }
    }
  }

  return {
    observe(message: unknown) {
      const line = summarize(message);
      // The task result itself is not forwarded. A pure wait/view step has
      // no fresh evidence: keep the budget for the agent's actual findings.
      if (!line || /^assistant: \[tools: (?:wait|smart_todo view)\]$|^tool (?:wait|smart_todo): ok$/.test(line)) return;
      if (lines.length === 32) lines.shift();
      lines.push(line);
    },
    endTurn(ctx: ExtensionContext) {
      turns++;
      schedule(ctx);
    },
    schedule,
    cancel(ctx: ExtensionContext) {
      if (timer) ctx.clearTimer(timer);
      timer = undefined;
      controller?.abort();
      controller = undefined;
      queued = undefined;
      lines = [];
      turns = 0;
      attempted = -1;
      sessionId = undefined;
    },
  };
}
