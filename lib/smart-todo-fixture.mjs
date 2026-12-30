// Synthetic Smart TODO v2 state shared by the model / panel / journal tests.

export function node(overrides = {}) {
  return { id: "t1", parentId: "t0", title: "Port the build", kind: "subgoal", status: "in_progress", origin: "agent", createdSeq: 1, updatedSeq: 1, ...overrides };
}

export function fullState(overrides = {}) {
  return {
    version: 2,
    goal: { source: "plugin", text: "Migrate the sorter to arm64", requestExcerpt: "Please migrate the sorter to arm64." },
    goalHistory: [],
    focus: "t1.2",
    seq: 40,
    revision: 12,
    pendingContext: false,
    spend: { calls: 7, inputTokens: 42_000, outputTokens: 9_100 },
    requirements: [
      { id: "R1", text: "Runs on arm64", quote: "it must run on the Jetson", source: { kind: "goal", seq: 1 }, origin: "owner", status: "met", evidence: "CI job arm64 green", nodes: ["t2"] },
      { id: "R2", text: "No throughput regression", quote: "not slower than today", source: { kind: "goal", seq: 1 }, origin: "owner", status: "open", ownerCheck: true },
      { id: "R3", text: "Keep the x86 build", quote: "do not break x86", source: { kind: "goal", seq: 1 }, origin: "owner", status: "waived" },
    ],
    decisions: [
      { id: "d1", question: "Which throughput floor is acceptable?", why: "Only the owner knows the line rate.", options: ["Keep 30 fps", "Accept 24 fps"], recommendation: "Keep 30 fps", nodeId: "t1.2", status: "open", seq: 30 },
      { id: "d2", question: "Ship without the vendor SDK?", why: "Licence.", options: [], status: "answered", answer: "Yes, ship without it.", seq: 20 },
    ],
    verdicts: [
      { id: "v1", kind: "triage", subject: "t1.1", conclusion: "1 required, 0 not required", reasoning: "The caveat changes the result.", quotes: [], seq: 10, model: "judge/small" },
      {
        id: "v2", kind: "acceptance", subject: "t1", conclusion: "not achieved: 2 gaps", reasoning: "The benchmark measured x86 only.", quotes: ["measured on x86"], seq: 20, model: "judge/large",
        findings: [
          { question: "Does the method measure the purpose?", subject: "t1.1", finding: "No", reasoning: "It ran on the wrong architecture." },
          { question: "Is the evidence first-hand?", finding: "Yes" },
        ],
      },
    ],
    nodes: [
      { id: "t0", parentId: null, title: "Migrate the sorter to arm64", kind: "goal", status: "in_progress", origin: "user", createdSeq: 0, updatedSeq: 0 },
      node({ purpose: "A reproducible arm64 build", acceptance: "Image boots and passes smoke", serves: ["R1", "R2"], verdictId: "v2", archived: { completed: 3, dropped: 1, last: 9 } }),
      node({ id: "t1.1", parentId: "t1", title: "Benchmark baseline", kind: "task", status: "completed", evidence: "bench.json", report: { result: "30 fps on x86", evidence: "bench.json", method: "10 runs", caveats: ["x86 only"], discoveries: ["GPU idle"] } }),
      node({ id: "t1.2", parentId: "t1", title: "Cross-compile the vision stack", kind: "task", status: "in_progress", ownerCheck: true, serves: ["R2"] }),
      node({ id: "t1.3", parentId: "t1", title: "Measure on the Jetson", kind: "task", status: "proposed", origin: "judge", purpose: "Close the acceptance gap" }),
      node({ id: "t1.4", parentId: "t1", title: "Check thermal throttling", kind: "task", status: "candidate", origin: "report", report: { result: "partial", evidence: "", method: "", caveats: [], discoveries: [], incomplete: true } }),
      node({ id: "t2", parentId: "t0", title: "CI for arm64", kind: "subgoal", status: "completed", serves: ["R1"] }),
      node({ id: "t2.1", parentId: "t2", title: "Runner image", kind: "task", status: "completed" }),
      node({ id: "t2.2", parentId: "t2", title: "Old runner", kind: "task", status: "dropped", rationale: "Superseded" }),
      node({ id: "t3", parentId: "t0", title: "Vendor SDK licence", kind: "task", status: "blocked", rationale: "Waiting for legal", report: { result: "failed", evidence: "", method: "", caveats: [], discoveries: [], failed: true } }),
    ],
    ...overrides,
  };
}
