// Test-only bridge between the wiring tests and the focused-question judge
// (#209 run 3). A stop or acceptance judgement is no longer one model call: it
// is a set of narrow questions aggregated by code. The wiring tests still say
// what they want the judgement to come out as in ONE object (the old `stop` /
// `acceptance` shape); this module answers every narrow question so that the
// mechanical aggregate comes out as that object says.
//
//   stop: { verdict, reasoning, gaps?, decisions?, satisfied?, unmet?, next? }
//   acceptance: { achieved, reasoning, gaps?, owner? }
//
// continue  → gaps[i] becomes the finding of audit M(i+1); with no gap, M1
//             reports one built from `next` / `reasoning`.
// owner     → decisions[i] becomes an `owner` finding of audit M(i+1).
// done      → every audit finds nothing, every requirement is satisfied.

const TAG = /\[judgement (\w+) · question ([^\]]+)\]/;

/** What a focused request asks, read from its question block; undefined for a non-focused request. */
export function questionOf(user) {
  const at = user.lastIndexOf("===== YOUR QUESTION =====");
  if (at < 0) return undefined;
  const block = user.slice(at);
  const tag = TAG.exec(block);
  if (!tag) return undefined;
  const type = block.includes("Question type: scope") ? "scope"
    : block.includes("Question type: requirement check") ? "requirement"
    : block.includes("Question type: method audit") ? "audit"
    : block.includes("Question type: owner-need") ? "owner_need" : "unknown";
  return {
    type, judgement: tag[1], key: tag[2], block,
    of: block.includes("the report of node") ? "acceptance" : "stop",
    ids: type === "scope" ? [...block.matchAll(/^(R\d+)(?: \(from the newest request\))?: /gm)].map(m => m[1])
      : type === "requirement" ? [...block.matchAll(/^Requirement (R\d+)/gm)].map(m => m[1]) : [],
  };
}

const gapOf = (gap, reasoning) => ({ title: gap.title, purpose: gap.purpose ?? reasoning, ...(gap.acceptance ? { acceptance: gap.acceptance } : {}) });

/** The answer to one focused question that makes the aggregate come out as `legacy` says. */
export function translate(q, legacy) {
  if (!legacy || typeof legacy !== "object") return undefined;
  const reasoning = typeof legacy.reasoning === "string" && legacy.reasoning ? legacy.reasoning : "r";
  if (q.type === "scope") return { in_scope: q.ids, reasoning };
  if (q.type === "owner_need") return { items: [...q.block.matchAll(/^(\d+)\. /gm)].map(m => ({ n: Number(m[1]), who: "agent", why: "work for the agent" })) };
  const index = q.type === "audit" ? Number(q.key.slice(1)) - 1 : -1;
  if (q.of === "acceptance") {
    if (q.type === "requirement") return { checks: q.ids.map(id => ({ id, status: legacy.achieved ? "satisfied" : "not_in_scope", reasoning })) };
    const gaps = Array.isArray(legacy.gaps) ? legacy.gaps : [];
    if (gaps[index]) return { finding: "gap", reasoning, gap: gapOf(gaps[index], reasoning) };
    if (legacy.owner && index === 6) return { finding: "owner", reasoning: legacy.owner.why ?? reasoning, gap: { title: legacy.owner.question, purpose: legacy.owner.why ?? reasoning } };
    if (!legacy.achieved && gaps.length === 0 && !legacy.owner && index === 0) return { finding: "gap", reasoning, gap: { title: "Achieve the purpose of the node", purpose: reasoning, acceptance: "The purpose is achieved" } };
    return { finding: "none", reasoning };
  }
  if (q.type === "requirement") {
    const unmet = Array.isArray(legacy.unmet) ? legacy.unmet : [];
    const satisfied = Array.isArray(legacy.satisfied) ? legacy.satisfied : [];
    return {
      checks: q.ids.map(id => {
        const miss = unmet.find(u => u.id === id);
        if (miss) return { id, status: "not_satisfied", reasoning, missing: miss.why };
        return { id, status: legacy.verdict === "done" || satisfied.includes(id) ? "satisfied" : "not_in_scope", reasoning };
      }),
    };
  }
  if (legacy.verdict === "continue") {
    const gaps = Array.isArray(legacy.gaps) ? legacy.gaps : [];
    const unmet = Array.isArray(legacy.unmet) ? legacy.unmet : [];
    if (gaps[index]) return { finding: "gap", reasoning, gap: gapOf(gaps[index], reasoning) };
    if (gaps.length === 0 && unmet.length === 0 && index === 0) return { finding: "gap", reasoning, gap: { title: legacy.next ?? "Continue the work", purpose: reasoning, acceptance: "The work is finished" } };
    return { finding: "none", reasoning };
  }
  if (legacy.verdict === "owner") {
    const decisions = Array.isArray(legacy.decisions) ? legacy.decisions : [];
    if (decisions[index]) return { finding: "owner", reasoning: decisions[index].why ?? reasoning, gap: { title: decisions[index].question, purpose: decisions[index].why ?? reasoning } };
    if (decisions.length === 0 && index === 0) return { finding: "owner", reasoning, gap: { title: reasoning, purpose: reasoning } };
    return { finding: "none", reasoning };
  }
  return { finding: "none", reasoning };
}

/**
 * Wraps a scripted judge `(kind, user, call) => output` (kinds: ledger,
 * triage, acceptance, stop) into the answer function for every model call.
 * The scripted judge is asked ONCE per judgement; `onJudgement(call)` sees
 * that one logical call, `onQuestion(q)` every narrow one.
 */
export function legacyJudge(judge, { onJudgement = () => {}, onQuestion = () => {} } = {}) {
  const judgements = new Map();
  return async (kind, user, call) => {
    const q = questionOf(user);
    if (!q) return judge(kind, user, call);
    let entry = judgements.get(q.judgement);
    if (!entry) {
      const logical = { ...call, kind: q.of, judgement: q.judgement };
      onJudgement(logical);
      entry = { legacy: Promise.resolve().then(() => judge(q.of, user, logical)) };
      if (judgements.size > 256) judgements.clear();
      judgements.set(q.judgement, entry);
    }
    onQuestion(q);
    const legacy = await entry.legacy;
    // A scripted raw message (an error, a cut-off answer) is every question's answer.
    if (typeof legacy === "string" || (legacy && legacy.role === "assistant")) return legacy;
    return translate(q, legacy);
  };
}

/**
 * A judge for `fixture({ raw: true })`: every focused question is answered
 * "nothing found" (requirement satisfied, audit none, every gap the agent's)
 * unless `overrides[key]` says otherwise (a value, a promise, or a function
 * of the question). `other(kind, user, call)` answers the non-focused kinds.
 */
export function scripted(overrides = {}, other = () => undefined) {
  return (kind, user, call) => {
    const q = questionOf(user);
    if (!q) return other(kind, user, call);
    const override = overrides[q.key] ?? overrides[q.type];
    if (override !== undefined) return typeof override === "function" ? override(q, call) : override;
    return translate(q, { verdict: "done", reasoning: "Nothing found." });
  };
}
