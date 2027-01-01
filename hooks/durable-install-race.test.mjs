import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// #176 durable install/branch race slice: source-slice guards over
// useAgentSession.ts (same pattern as model-switching.test.mjs). These lock
// the latest-wins install choke points, the branch transition order, the
// bootstrap resync routing and the compaction invalidation.

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");

const slice = (from, to) => {
  const start = source.indexOf(from);
  assert.ok(start >= 0, `anchor not found: ${from}`);
  const end = to ? source.indexOf(to, start) : source.length;
  assert.ok(end > start, `end anchor not found after ${from}: ${to}`);
  return source.slice(start, end);
};

const loadSessionSource = slice("const loadSession = useCallback", "const loadContext = useCallback");
const loadContextSource = slice("const loadContext = useCallback", "const capturePrependAnchor = useCallback");
const navigateSource = slice("const handleNavigate = useCallback", "const handleLeafChange = useCallback");
const bootstrapSource = slice("const bootstrap = async () =>", "void bootstrap();");
const compactionEventSource = slice('case "auto_compaction_start":', 'case "extension_ui_request":');
const manualCompactSource = slice("const handleCompact = useCallback", "const loadModels = useCallback");
const slashCompactSource = slice('case "compact": {', 'case "reload": {');
const resyncSource = slice("const runEventResync = useCallback", "// Single-flight + trailing coalescing");
const connectSource = slice("const connectEvents = useCallback", "// Apply the frames buffered between subscribe");
const failoverSource = slice("const failAndResync = () => {", "es.onmessage");
const ensureSource = slice("const ensureEventsConnected = useCallback", "const respondToExtensionUi = useCallback");

const countMatches = (text, re) => (text.match(re) ?? []).length;

test("loadSession re-checks scope, generation and latest-wins before every final install", () => {
  // Two final install gates (delta walk + replace), each re-verifying all
  // three guards immediately before historyInstalledSeqRef/applyWindowRefresh.
  const gates = countMatches(
    loadSessionSource,
    /sessionIdRef\.current !== sid\s*\|\|\s*historyLoadGenRef\.current !== generation\s*\|\|\s*!refreshMayInstall\(/g,
  );
  assert.ok(gates >= 2, `expected >=2 final install gates, found ${gates}`);
  for (const match of loadSessionSource.matchAll(/Final install gate[\s\S]{0,400}?historyInstalledSeqRef\.current = requestSeq;/g)) {
    assert.match(match[0], /refreshMayInstall\(/);
  }
  // The mid-walk per-page guard also rejects superseded walks.
  assert.match(loadSessionSource, /Superseded mid-walk/);
});

test("loadSession metadata setters run only after the final install gate", () => {
  // #176: metadata (session data, plan mode, leaf, model override, errors,
  // thinking level) must not be applied by a response later discarded as
  // stale. The setters live in exactly one helper, invoked only at the
  // post-gate points: the "reuse" arm (anchor confirmed identical, no window
  // install) and immediately after each delta/replace final install gate.
  assert.match(loadSessionSource, /const applyLoadedMeta = \(\) => \{/);
  // No direct metadata setters between the initial staleness guard and the
  // helper definition (the helper must be the ONLY application site).
  const preHelper = slice(
    "const page = d.historyPage;",
    "const applyLoadedMeta = () => {",
  );
  assert.doesNotMatch(preHelper, /\b(setData|setContextUsage|setPlanMode|setActiveLeafId|setThinkingLevel)\(/);
  // Exactly three call sites: reuse, delta, replace.
  assert.equal(countMatches(loadSessionSource, /applyLoadedMeta\(\);/g), 3);
  for (const match of loadSessionSource.matchAll(/applyLoadedMeta\(\);/g)) {
    const preceding = loadSessionSource.slice(Math.max(0, match.index - 1200), match.index);
    // "reuse" arm: no window install, but the anchor is confirmed identical.
    if (/decision === "reuse"/.test(preceding)) continue;
    assert.match(
      preceding,
      /Final install gate[\s\S]*refreshMayInstall\(/,
      "metadata applied outside a post-final-gate position",
    );
  }
  // The helper body stays the full metadata set.
  const helperStart = loadSessionSource.indexOf("const applyLoadedMeta = () => {");
  const helperBody = loadSessionSource.slice(helperStart, loadSessionSource.indexOf("\n      };", helperStart));
  for (const setter of ["setData(d);", "setContextUsage(", "setPlanMode(", "setActiveLeafId(", "setCurrentModelOverride(", "setError(null);", "setRefreshError(null);", "setThinkingLevel("]) {
    assert.ok(helperBody.includes(setter), `metadata helper missing ${setter}`);
  }
});

test("staleness is decided by request sequence, never by journal size", () => {
  assert.match(loadSessionSource, /never by journal size/);
  assert.match(loadSessionSource, /decideWindowRefresh routes such shrink\/rewrite\s*\n?\s*\/\/ responses to "replace"/);
});

test("loadContext joins the latest-wins seam, pins the requested leaf on the URL and fails closed on malformed payloads", () => {
  assert.match(loadContextSource, /const requestSeq = \+\+historyRefreshSeqRef\.current/);
  assert.match(
    loadContextSource,
    /refreshMayInstall\(windowRef\.current\?\.anchor \?\? null, d\.historyPage\.anchor, requestSeq, historyInstalledSeqRef\.current\)/,
  );
  // The requested leaf rides on the request URL so the server's
  // readSessionHistory selects the branch; a stale anchor or missing target
  // arrives as HTTP 409/404 and never installs.
  assert.match(loadContextSource, /if \(leafId\) params\.set\("leafId", leafId\);/);
  // anchor.leafId is the durable journal anchor's default active leaf, not an
  // echo of the requested leaf: comparing it against the request would
  // reject legal non-current-branch reads, so no such comparison exists.
  assert.doesNotMatch(loadContextSource, /anchor\.leafId !== leafId/);
  // Malformed responses fail closed: missing historyPage, or messages and
  // entryIds of unequal length.
  assert.match(loadContextSource, /missing historyPage/);
  assert.match(loadContextSource, /d\.context\.messages\.length !== entryIds\.length/);
  // historyInstalledSeqRef is stamped only immediately before the install.
  const seqIndex = loadContextSource.indexOf("historyInstalledSeqRef.current = requestSeq");
  const installIndex = loadContextSource.indexOf("installDurableWindow(sid, {");
  assert.ok(seqIndex >= 0 && installIndex > seqIndex);
  assert.match(loadContextSource, /return true;\n\s*\} catch/);
});

test("same-anchor resync skips an unrelated journal fetch", () => {
  assert.match(resyncSource, /sameAnchor\(connection\.historyBoundary\.journal, windowRef\.current\.anchor\)/);
  assert.match(resyncSource, /if \(!sameCommittedWindow\) \{/);
  assert.match(resyncSource, /const loaded = await loadSession\(/);
});

test("branch navigation awaits the server transition before touching the view", () => {
  for (const handler of [navigateSource]) {
    const bump = handler.indexOf("historyLoadGenRef.current += 1");
    const command = handler.indexOf('await sendAgentCommand(sid, { type: "navigate_tree"');
    const clear = handler.indexOf("windowRef.current = null");
    const load = handler.indexOf("await loadContext(sid,");
    const outline = handler.indexOf("void loadOutline()");
    assert.ok(bump >= 0, "generation bump missing");
    assert.ok(command > bump, "navigate_tree must be awaited after the generation bump");
    assert.ok(clear > command, "window must only clear after the server transition");
    assert.ok(load > clear, "bounded context read must follow the window drop");
    assert.ok(outline > load, "outline must reload only after the context read");
    // Leaf/outline advance only on a successful install.
    assert.match(handler, /if \(!installed \|\| sessionIdRef\.current !== sid\) return;/);
    const installed = handler.indexOf("if (!installed");
    assert.ok(handler.indexOf("setActiveLeafId") > installed);
    // The failure path returns before any view mutation: the window drop and
    // the context read sit textually after the try/catch.
    assert.ok(handler.indexOf("} catch (e) {") < clear);
    assert.match(handler, /Failed to navigate branch/);
  }
});

test("leaf change follows the same transition order as navigate", () => {
  const leaf = slice("const handleLeafChange = useCallback", "const handleModelChange = useCallback");
  const bump = leaf.indexOf("historyLoadGenRef.current += 1");
  const command = leaf.indexOf('await sendAgentCommand(sid, { type: "navigate_tree"');
  const clear = leaf.indexOf("windowRef.current = null");
  const load = leaf.indexOf("await loadContext(sid, leafId)");
  assert.ok(bump >= 0 && command > bump && clear > command && load > clear);
  // The old load-first order is gone: navigate must not be fire-and-forget.
  assert.doesNotMatch(leaf, /sendAgentCommand\(sid, \{ type: "navigate_tree", targetId: leafId \}\)\.catch/);
});

test("bootstrap running branches route through the resync coordinator, never a bare commit+release", () => {
  assert.doesNotMatch(bootstrapSource, /connectEvents\(/);
  assert.doesNotMatch(bootstrapSource, /releaseLiveBuffer\(\)/);
  assert.match(bootstrapSource, /applyAgentState\(agentState\);\s*\n\s*const installed = await resyncOnce\(sid\);/);
  assert.equal(countMatches(bootstrapSource, /await resyncOnce\(sid\)/g), 2);
  // Recap redelivery only after a successful install+release.
  assert.equal(countMatches(bootstrapSource, /if \(installed\) void requestRecapRedelivery\(sid\)/g), 2);
});

test("compaction invalidates in-flight loads before the window is dropped", () => {
  const startCase = compactionEventSource.slice(
    compactionEventSource.indexOf('case "auto_compaction_start":'),
    compactionEventSource.indexOf('case "auto_compaction_end":'),
  );
  assert.match(startCase, /historyLoadGenRef\.current \+= 1;/);
  const endCase = compactionEventSource.slice(compactionEventSource.indexOf('case "auto_compaction_end":'));
  const bump = endCase.indexOf("historyLoadGenRef.current += 1");
  const clear = endCase.indexOf("windowRef.current = null");
  assert.ok(bump >= 0 && clear > bump, "compaction_end must bump the generation before dropping the window");
  assert.match(manualCompactSource, /historyLoadGenRef\.current \+= 1;\s*\n\s*windowRef\.current = null;/);
  assert.match(slashCompactSource, /historyLoadGenRef\.current \+= 1;\s*\n\s*windowRef\.current = null;/);
});

test("connect timeout takes the same fail/retry handoff as transport errors", () => {
  // The timer fires failAndResync itself — a bare settle("timeout") used to
  // strand the session with no future resync (#176 blocker).
  assert.match(connectSource, /setTimeout\(failAndResync, EVENT_STREAM_CONNECT_TIMEOUT_MS\)/);
  assert.doesNotMatch(connectSource, /settle\("timeout"\)/);
  // All three runtime failure paths (error frame, overflow, transport) share
  // the one handoff.
  assert.equal(countMatches(connectSource, /failAndResync\(\)/g), 3);
  // Handoff ordering: resolve closed → discard → latch → guarded schedule.
  const resolve = failoverSource.indexOf('resolve({ status: "closed"');
  const discard = failoverSource.indexOf("discardEventSource(es)");
  const latch = failoverSource.indexOf("if (handedOff) return;");
  const schedule = failoverSource.indexOf("scheduleEventResyncRef.current(sid)");
  assert.ok(resolve >= 0 && discard > resolve, "handoff must resolve closed before discarding");
  assert.ok(latch >= 0 && schedule > latch, "the handoff latch must guard the schedule (idempotent)");
  assert.match(failoverSource, /if \(isCurrent\(\) && sessionIdRef\.current === sid\) scheduleEventResyncRef\.current\(sid\);/);
});

test("connected captures only a fully valid boundary as the attempt splice point", () => {
  assert.match(connectSource, /isEventStreamHistoryBoundary\(candidate\)/);
  assert.doesNotMatch(connectSource, /candidate as HistoryBoundary/);
});

test("prompt admission requires a settled, released attempt — never bare readyState", () => {
  // The healthy gate checks the attempt state machine, not the socket state.
  assert.match(ensureSource, /attempt\.source === eventSourceRef\.current/);
  assert.match(ensureSource, /eventSourceSessionIdRef\.current === sid/);
  assert.match(ensureSource, /attempt\.pending === false/);
  assert.match(ensureSource, /attempt\.boundary !== null/);
  assert.match(ensureSource, /attempt\.released === true/);
  assert.doesNotMatch(ensureSource, /readyState/);
  // Ordering: pending await → coordinator → throw. A connected-but-unreleased
  // attempt falls through to the coordinator, never straight to a send.
  const awaitPending = ensureSource.indexOf("await attempt.promise");
  const resync = ensureSource.indexOf("await resyncOnce(sid)");
  const throwErr = ensureSource.indexOf("throw new EventStreamConnectionError");
  assert.ok(awaitPending >= 0 && resync > awaitPending && throwErr > resync);
});

test("runEventResync fails closed on a connected frame without a valid boundary", () => {
  const gate = resyncSource.indexOf("if (!isEventStreamHistoryBoundary(connection.historyBoundary)) {");
  assert.ok(gate >= 0, "boundary validation gate missing");
  const load = resyncSource.indexOf("await loadSession(");
  const commit = resyncSource.indexOf("historyBoundaryRef.current = connection.historyBoundary;");
  const latchSet = resyncSource.indexOf("attempt.released = true;");
  const release = resyncSource.indexOf("releaseLiveBuffer()");
  assert.ok(gate < load && gate < commit && gate < release,
    "the missing-boundary gate must precede load, commit and release");
  assert.ok(latchSet >= 0 && latchSet < release, "release must sit behind the released latch");
  // The fail-closed branch discards the attempt and schedules a guarded retry.
  const branch = resyncSource.slice(gate, resyncSource.indexOf("const sameCommittedWindow", gate));
  assert.match(branch, /discardEventSource\(connection\.source\);/);
  assert.match(branch, /if \(sessionIdRef\.current === sid\) scheduleEventResyncRef\.current\(sid\);/);
  assert.match(branch, /return false;/);
  assert.doesNotMatch(branch, /loadSession|releaseLiveBuffer/);
  // No null-anchor fallback into loadSession, and the commit is unconditional
  // (the gate guarantees a valid boundary).
  assert.doesNotMatch(resyncSource, /journal \?\? null/);
  assert.doesNotMatch(resyncSource, /if \(connection\.historyBoundary\) historyBoundaryRef/);
});
test("a successful resync clears the mount's page-loading latch (0.5.71 regression)", () => {
  // The `running` bootstrap branch hands the whole attach to the coordinator,
  // and every loadSession() it runs passes showLoading=false — so the initial
  // `loading` state (useState(!isNew && !cachedTail)) is never cleared there.
  // Without this clear, an already-installed transcript stays behind the
  // opaque "Loading session..." screen forever.
  const commit = resyncSource.indexOf("historyBoundaryRef.current = connection.historyBoundary;");
  assert.ok(commit >= 0, "boundary commit missing");
  const afterCommit = resyncSource.slice(commit);
  const clear = afterCommit.indexOf("setLoading(false)");
  const ret = afterCommit.indexOf("return true;");
  assert.ok(clear >= 0, "runEventResync must release the page-loading latch on success");
  assert.ok(clear < ret, "the latch must clear before the success return");

  // The running branch must also release the latch when the coordinator could
  // not install, so a broken live stream never blocks history browsing.
  const runningBranch = bootstrapSource.slice(bootstrapSource.indexOf("if (agentState?.running) {"));
  const installedCheck = runningBranch.indexOf("if (!installed) {");
  assert.ok(installedCheck >= 0, "the running branch must release the latch on a failed resync");
  assert.ok(
    runningBranch.indexOf("const installed = await resyncOnce(sid);") < installedCheck,
    "the failed-resync release must follow the coordinator await",
  );
  assert.ok(runningBranch.slice(installedCheck, installedCheck + 120).includes("setLoading(false);"),
    "the failed-resync release must still clear the latch");
});

test("a failed initial attach on a cache-only window recovers history via one bounded load (#228 round 4)", () => {
  // The round-3 established gate suppresses the resync retry when the page
  // already has a durable window — correct for a network window, but on a
  // mount whose window came ONLY from the localStorage cache the suppression
  // would strand the view on a potentially stale slice with no metadata or
  // outline. The failed-resync running branch must fall back to one bounded
  // detail load, gated on the window being cache-derived (cacheBootedUserRef
  // still set) and never restart the SSE loop (no resyncOnce/connectEvents).
  const runningBranch = bootstrapSource.slice(bootstrapSource.indexOf("if (agentState?.running) {"));
  const installedCheck = runningBranch.indexOf("if (!installed) {");
  assert.ok(installedCheck >= 0);
  const failureBlock = runningBranch.slice(installedCheck, runningBranch.indexOf("#175", installedCheck));
  assert.match(failureBlock, /windowRef\.current !== null && cacheOnlyWindowRef\.current/,
    "the fallback must fire only when a window is on screen AND it came only from the cache");
  assert.match(failureBlock, /void loadSession\(sid, false, false\)/,
    "the fallback must be one bounded, non-blocking detail read");
  assert.doesNotMatch(failureBlock, /resyncOnce|connectEvents/,
    "the fallback must not restart the suppressed SSE retry loop");
});

test("cache provenance is tracked independently of the nullable web username (#228 round 5)", () => {
  // An anonymous cache hit (web-me pending/failed → webUsername null)
  // installs the cached tail with cacheBootedUserRef === null, so keying
  // the round-4 fallback on that ref's nullness would skip recovery for
  // exactly the scope readHistoryCache supports. Provenance must live in a
  // dedicated boolean flag:
  const provenanceDecl = slice("const cacheOnlyWindowRef = useRef", "const historyBoundaryRef");
  assert.match(provenanceDecl, /useRef<boolean>\(cachedTail !== null\)/,
    "mount must mark cache provenance from cache presence alone, never from webUsername");
  // every cache adoption sets it true — the late-user-swap effect can adopt
  // a cache under ANY scope, including an anonymous→anonymous re-read —
  const swapEffect = slice("const hydratedUserRef = useRef", "--- #104 historic view invalidation");
  assert.match(swapEffect, /cacheOnlyWindowRef\.current = true;/,
    "the late cache-swap adoption must re-arm cache provenance");
  // and it is cleared at exactly the two network-install choke points (and
  // nowhere else), so a server-backed window never triggers the fallback.
  const installDecl = slice("const installDurableWindow = useCallback", "const applyWindowRefresh = useCallback");
  const refreshDecl = slice("const applyWindowRefresh = useCallback", "const hydratedUserRef = useRef");
  assert.match(installDecl, /cacheOnlyWindowRef\.current = false;/,
    "installDurableWindow must clear cache provenance");
  assert.match(refreshDecl, /cacheOnlyWindowRef\.current = false;/,
    "applyWindowRefresh must clear cache provenance");
  assert.equal(countMatches(source, /cacheOnlyWindowRef\.current = false;/g), 2,
    "only the network-install choke points may clear provenance");
  // the fallback reads the flag, not the nullable username ref
  const runningBranch = bootstrapSource.slice(bootstrapSource.indexOf("if (agentState?.running) {"));
  const installedCheck = runningBranch.indexOf("if (!installed) {");
  const failureBlock = runningBranch.slice(installedCheck, runningBranch.indexOf("#175", installedCheck));
  assert.doesNotMatch(failureBlock.replace(/\/\/[^\n]*\n/g, ""), /cacheBootedUserRef/,
    "the fallback condition must not key on the nullable username provenance ref");
});

test("a same-anchor resync still restores session metadata and the outline", () => {
  // The fast path installs no journal window, and the bootstrap `running`
  // branch skipped loadSession, so nothing would write `data`/contextUsage/
  // planMode/leaf or load the outline — leaving a rendered transcript beside
  // an empty outline and a "?" context meter (#177).
  const commit = resyncSource.indexOf("historyBoundaryRef.current = connection.historyBoundary;");
  assert.ok(commit >= 0, "boundary commit missing");
  const afterCommit = resyncSource.slice(commit);
  assert.match(
    afterCommit,
    /if \(sameCommittedWindow\) void loadSession\(sid, false, false, connection\.historyBoundary\.journal\);/,
    "a same-anchor resync must still issue one bounded detail read for metadata + outline",
  );
  // It must not gate or await the resync result.
  assert.doesNotMatch(afterCommit, /await loadSession\(sid, false, false, connection\.historyBoundary\.journal\)/);
});
