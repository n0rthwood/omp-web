import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");

function callbackBody(name, nextName) {
  const start = source.indexOf(`const ${name} = useCallback`);
  const end = source.indexOf(`\n  const ${nextName}`, start);
  assert.notEqual(start, -1, `${name} callback not found`);
  assert.notEqual(end, -1, `${nextName} callback not found after ${name}`);
  return source.slice(start, end);
}

// issue #10, stage 3: every writer migrates through NavigationProvider's
// navigate() instead of a scattered router.replace(appUrl(...)).

test("no writer calls router.replace/push directly — navigate() is the only URL writer", () => {
  assert.doesNotMatch(source, /router\.(replace|push)\(/);
  assert.doesNotMatch(source, /\bappUrl\(/);
});

test("AppShellBody seeds its initial session/project from the resolved navigation target, not from URL parsing", () => {
  assert.match(source, /function AppShellBody\(\{ initialTarget, initialSession, resolutionRevision \}: AppShellBodyProps\)/);
  assert.match(
    source,
    /const \[selectedSession, setSelectedSession\] = useState<SessionInfo \| null>\(\(\) => initialSession\);/,
  );
  assert.doesNotMatch(source, /getInitialNavigation/);
});

test("explicit user selections push history; system corrections (session-deleted) replace it", () => {
  assert.match(callbackBody("handleSelectSession", "handleNewSession"), /history: "push" \}\)/);
  assert.match(callbackBody("handleNewSession", "handleSessionCreated"), /history: "push" \}\)/);
  assert.match(callbackBody("handleSessionCreated", "deliverSessionNotification"), /history: "push" \}\)/);
  assert.match(callbackBody("handleSessionForked", "handleSessionDeleted"), /history: "push" \}\)/);
  assert.match(source, /nav\.navigate\(\{ machineId: machines\.machineId, project: selectedSession\.projectRoot \?\? selectedSession\.cwd, session: null \}, \{ history: "replace" \}\)/);
});

test("machine switch keeps the default-selection intent explicit", () => {
  const switcherSource = fs.readFileSync(new URL("./MachineSwitcher.tsx", import.meta.url), "utf8");
  assert.match(
    switcherSource,
    /navigate\(\{ machineId: id, project: null, session: null \}, \{ history: "push", selection: "defaults" \}\)/,
  );
});

test("the wrapper layers SessionListProvider and NavigationProvider above the machine remount key", () => {
  assert.match(
    source,
    /<MachineProvider>\s*<SessionListProvider>\s*<NavigationProvider>\s*<AppShellMachineKey \/>\s*<\/NavigationProvider>\s*<\/SessionListProvider>\s*<\/MachineProvider>/,
  );
});

test("NavigationProvider is the only popstate handler AppShell.tsx itself never listens for it", () => {
  assert.doesNotMatch(source, /addEventListener\("popstate"/);
});

// issue #10 stage-3 review, blockers #1 and #2: the pipeline canonicalizes
// the address bar at settle, and an interactive machine switch runs through
// it instead of settling immediately with a raw, project-less target.

const navProviderSource = fs.readFileSync(new URL("./NavigationProvider.tsx", import.meta.url), "utf8");

test("blocker #1: a settled result is canonicalized via canonicalRewriteUrl, replacing the URL only when it differs", () => {
  assert.match(navProviderSource, /import \{\s*canonicalRewriteUrl,/);
  assert.match(
    navProviderSource,
    /const rewrite = canonicalRewriteUrl\(result, pathname \+ search\);\s*if \(rewrite\) writeAddressBar\(rewrite, "replace"\);/,
  );
});

// issue #12: router.push/replace re-render the page segment, and the whole
// provider tree is page-mounted — a Next-router navigation remounts the app
// (the "every switch reloads" bug). URL writes must use the native History
// API, which Next 16 syncs without fetching or remounting.
test("issue #12: NavigationProvider writes URLs with the native History API, never the Next router", () => {
  assert.doesNotMatch(navProviderSource, /from "next\/navigation"/);
  assert.doesNotMatch(navProviderSource, /router\.(push|replace)\(/);
  assert.match(navProviderSource, /window\.history\.pushState\(null, "", url\)/);
  assert.match(navProviderSource, /window\.history\.replaceState\(null, "", url\)/);
});

test("blocker #2: navigate() carries an explicit selection intent through the async resolver for machine changes", () => {
  const navigateStart = navProviderSource.indexOf("const navigate = useCallback");
  const navigateEnd = navProviderSource.indexOf("const retry = useCallback", navigateStart);
  assert.notEqual(navigateStart, -1);
  const navigateBody = navProviderSource.slice(navigateStart, navigateEnd);

  assert.match(navigateBody, /const selection = options\.selection \?\? "none";/);
  assert.match(navigateBody, /if \(next\.machineId !== machinesRef\.current\.machineId \|\| requiresDefaultResolution\) \{/);
  assert.match(navigateBody, /resolverRef\.current!\.run\(\{ kind: "target", target: next \}, buildDeps\(\), \{ selection \}\);/);
  // The ordinary same-machine fast path still settles synchronously, without
  // a pipeline round trip.
  assert.match(navigateBody, /setResult\(\{ phase: "settled", target: next, session: null, error: null, source: "url", home: false \}\);/);
});

test("Home session clicks run the resolver even when the target machine is already current", () => {
  const navigateStart = navProviderSource.indexOf("const navigate = useCallback");
  const navigateEnd = navProviderSource.indexOf("const goHome = useCallback", navigateStart);
  assert.notEqual(navigateStart, -1);
  assert.notEqual(navigateEnd, -1);
  const navigateBody = navProviderSource.slice(navigateStart, navigateEnd);

  assert.match(
    navigateBody,
    /if \(resultRef\.current\.phase !== "error" && resultRef\.current\.home && next\.session\) \{[\s\S]*resolverRef\.current!\.run\(\{ kind: "target", target: next \}, buildDeps\(\), \{ selection \}\);[\s\S]*return;[\s\S]*\}/,
  );
});

test("AccessNotice Go local keeps the explicit default-selection recovery behavior", () => {
  assert.match(
    navProviderSource,
    /onGoLocal=\{\(\) => navigate\(\{ machineId: "local", project: null, session: null \}, \{ history: "replace", selection: "defaults" \}\)\}/,
  );
});

test("issue #60: URL ingress captures a bare machine path once and carries select-nothing through boot, popstate, and retry", () => {
  assert.match(
    navProviderSource,
    /function selectionAtLocationIngress\(parsed: ParsedLocation, search: string\): NavTargetSelection/,
  );
  assert.match(
    navProviderSource,
    /parsed\.kind === "target"\s*&& search === ""\s*&& parsed\.target\.project === null\s*&& parsed\.target\.session === null\s*\? "none"\s*: "defaults"/,
  );
  // #172 made runCurrentLocation take an optional override and prefer a
  // remembered interactive intent; URL ingress is still the fallback it ends on.
  assert.match(
    navProviderSource,
    /const runCurrentLocation = useCallback\(\(selectionOverride\?: NavTargetSelection\) => \{\s*const \{ pathname, search \} = currentLocation\(\);/,
  );
  assert.match(
    navProviderSource,
    /\?\? selectionAtLocationIngress\(parsed, search\);\s*resolverRef\.current!\.run\(parsed, buildDeps\(\), \{ selection \}\);/,
  );
  assert.equal(
    (navProviderSource.match(/runCurrentLocation\(\);/g) ?? []).length,
    3,
    "initial boot, popstate, and retry must all carry the captured URL intent",
  );
});

const homePageSource = fs.readFileSync(new URL("./HomePage.tsx", import.meta.url), "utf8");

test("Home fan-out fetch depends on stable fetchSessionsFor, not the whole session list object", () => {
  assert.match(homePageSource, /const \{ fetchSessionsFor \} = useSessionList\(\);/);
  assert.match(homePageSource, /sessions = await fetchSessionsFor\(machine\.id, force\);/);
  assert.doesNotMatch(homePageSource, /\[machines, machinesLoading, sessionList\]/);
});

const sessionListContextSource = fs.readFileSync(new URL("../lib/session-list-context.tsx", import.meta.url), "utf8");

test("Home Refresh bypasses the arbitrary-machine session-list cache", () => {
  assert.match(sessionListContextSource, /fetchSessionsFor\(machineId: string, force\?: boolean\): Promise<SessionInfo\[]>;/);
  assert.match(
    sessionListContextSource,
    /const fetchSessionsFor = useCallback\(async \(targetMachineId: string, force = false\): Promise<SessionInfo\[]> => \{\s*const \{ sessions: fetched \} = await fetchSessionList\(targetMachineId, force\);/,
  );
  assert.match(homePageSource, /const load = useCallback\(async \(force: boolean\) => \{/);
  assert.match(homePageSource, /void load\(reloadKey > 0\);/);
});

test("Home ignores superseded session-list fan-out results", () => {
  assert.match(homePageSource, /const loadGenerationRef = useRef\(0\);/);
  assert.match(homePageSource, /const generation = \+\+loadGenerationRef\.current;/);
  assert.match(homePageSource, /if \(generation !== loadGenerationRef\.current\) return;\s*groupsRef\.current = results;\s*setGroups\(results\);/);
});

// issue #67: the aggregate-group "New Conversation" control must identify
// exactly where a new session will be created — the target machine and its
// project path — rather than a bare generic label, so that two roots on one
// machine sharing a basename are still unambiguous.
test("issue #67: the NC button target and every chooser row identify machineName · projectRoot (full path)", () => {
  // Single-pair target is machineName · projectRoot (full path, not a basename).
  assert.ok(homePageSource.includes("const ncTarget = \x60${pairs[0].machineName} · ${pairs[0].projectRoot}\x60;"));
  // The single-pair button's tooltip resolves to that full target.
  assert.ok(homePageSource.includes('title={pairs.length === 1 ? ncTarget : t("home.newConversation")}'));
  // ...and its accessible name too.
  assert.ok(homePageSource.includes('aria-label={pairs.length === 1 ? ncTarget : t("home.newConversation")}'));
  // Each chooser row preserves the full path in its menu-item title.
  assert.ok(homePageSource.includes('title=\{\x60${pair.machineName} · ${pair.projectRoot}\x60\}'));
  // The row renders machineName and the full projectRoot as separate spans,
  // joined by a literal "·" separator span (dim, with left margin).
  assert.ok(homePageSource.includes('{pair.machineName}'));
  assert.ok(homePageSource.includes('{pair.projectRoot}'));
  assert.ok(homePageSource.includes(`color: "var(--text-dim)", marginLeft: 4`));
  assert.ok(homePageSource.includes(`{pair.machineOffline && <> · {t("home.machineOffline")}</>}`));
});

test("blocker #3: session-completion notifications build their URL via buildUrl with the session's own machine id, not a bare legacy '?session=' query", () => {
  const notificationBody = callbackBody("deliverSessionNotification", "handleAgentEnd");
  assert.match(
    notificationBody,
    /buildUrl\(\{ machineId: machines\.machineId, project: targetSession\.projectRoot \?\? targetSession\.cwd, session: targetSession\.id \}\)/,
  );
  assert.doesNotMatch(notificationBody, /`\/\?session=\$\{encodeURIComponent\(targetSession\.id\)\}`/);
  assert.match(source, /\}, \[handleSelectSession, machines\.machineId\]\);/);
});

test("minor #9: workspace-memory self-heal confirms against a fresh fetch (never the cached snapshot) before clearing, token-guarded, and keeps memory on fetch failure", () => {
  const handleCwdChangeBody = callbackBody("handleCwdChange", "handleSelectSession");
  // Never clears memory off the stale, in-memory sessionList snapshot alone.
  assert.doesNotMatch(handleCwdChangeBody, /if \(lastOpenId && !restored && !sessionList\.loading\)/);
  assert.match(handleCwdChangeBody, /const myToken = \+\+cwdSelfHealTokenRef\.current;/);
  assert.match(handleCwdChangeBody, /void fetch\(apiPath\("\/api\/sessions"\), \{ cache: "no-store" \}\)/);
  assert.match(handleCwdChangeBody, /if \(!d \|\| cwdSelfHealTokenRef\.current !== myToken\) return;/);
  assert.match(handleCwdChangeBody, /if \(!stillThere\) clearLastOpen\(newProject\);/);
  // A network failure (rejected promise, `.catch`) never clears the memory.
  assert.match(handleCwdChangeBody, /\.catch\(\(\) => \{/);
});

test("minor #6: the selected session id is threaded into SessionListProvider so its own completion doesn't double-reload the list", () => {
  assert.match(source, /sessionList\.setActiveSessionId\(selectedSession\?\.id \?\? null\);/);
});

// final-review fix #1: a popstate between two same-machine settled URLs
// updates NavigationProvider's target but must also update the open
// conversation — AppShellBody's remount key is machineId only, and a
// same-machine navigate() settles synchronously without ever remounting it.

test("final-review fix #1: resolutionRevision threads from NavigationProvider through AppShellMachineKey into AppShellBody", () => {
  assert.match(
    navProviderSource,
    /resolutionRevision: number;/,
  );
  assert.match(source, /interface AppShellBodyProps \{\s*initialTarget: NavigationTarget;\s*initialSession: SessionInfo \| null;\s*resolutionRevision: number;\s*\}/);
  assert.match(
    source,
    /function AppShellMachineKey\(\) \{\s*const \{ machineId \} = useMachines\(\);\s*const \{ target, session, resolutionRevision, home \} = useNavigation\(\);\s*if \(home\) return <HomePage \/>;/,
  );
  assert.match(source, /resolutionRevision=\{resolutionRevision\}/);
});

test("final-review fix #1: NavigationProvider bumps resolutionRevision only from a resolver-delivered result, never from the same-machine navigate() fast path", () => {
  assert.match(
    navProviderSource,
    /resolverRef\.current = createNavigationResolver\(\(next\) => \{\s*setResult\(next\);\s*setResolutionRevision\(\(r\) => r \+ 1\);\s*\}\);/,
  );
  const navigateStart = navProviderSource.indexOf("const navigate = useCallback");
  const navigateEnd = navProviderSource.indexOf("const retry = useCallback", navigateStart);
  const navigateBody = navProviderSource.slice(navigateStart, navigateEnd);
  assert.doesNotMatch(navigateBody, /setResolutionRevision/);
});

test("final-review fix #1: AppShellBody's sync effect is keyed on resolutionRevision alone, adopts or closes to the settled target, and never writes history", () => {
  const effectStart = source.indexOf("useEffect(() => {\n    if (initialSession) {");
  const effectEnd = source.indexOf("}, [resolutionRevision]);", effectStart);
  assert.notEqual(effectStart, -1, "the resolutionRevision sync effect was not found");
  assert.notEqual(effectEnd, -1, "the sync effect must depend on [resolutionRevision] alone");
  const effectBody = source.slice(effectStart, effectEnd);

  // Adopt branch: initialSession differs from what's open -> open it exactly
  // like the old cwd-restore path.
  assert.match(effectBody, /if \(selectedSession\?\.id === initialSession\.id\) return;/);
  assert.match(effectBody, /activeProjectRootRef\.current = initialSession\.projectRoot \?\? initialSession\.cwd;/);
  assert.match(effectBody, /setSelectedSession\(initialSession\);/);
  assert.match(effectBody, /setNewSessionCwd\(null\);/);

  // Close branch: no session at the settled target, but one is open locally
  // -> close it to the URL's project context.
  assert.match(effectBody, /if \(selectedSession\) \{\s*setSelectedSession\(null\);/);
  assert.match(effectBody, /setNewSessionCwd\(initialTarget\.project \?\? null\);/);

  // Popstate must never create/replace history entries from this effect.
  assert.doesNotMatch(effectBody, /router\.(replace|push)\(/);
  assert.doesNotMatch(effectBody, /nav\.navigate\(/);
});

// issue #172: a retried interactive navigation must not fall back to URL
// ingress. Home's "New Conversation" opens a project target with selection
// "none" (the composer); that URL parsed as a deeplink yields "defaults" (the
// project's default session), so without a remembered intent a retry of a
// failed remote navigation would reopen an existing conversation instead.
const navSource = fs.readFileSync(new URL("./NavigationProvider.tsx", import.meta.url), "utf8");

test("NavigationProvider remembers the interactive selection per URL and prefers it over ingress on retry", () => {
  assert.ok(
    navSource.includes("const interactiveSelectionRef = useRef<{ url: string; selection: NavTargetSelection } | null>(null);"),
    "an interactive selection ref must exist",
  );
  // navigate() records the intent it was asked for, keyed by the URL it wrote.
  assert.ok(navSource.includes("interactiveSelectionRef.current = { url, selection };"));
  assert.ok(
    navSource.indexOf("writeAddressBar(url, options.history);") < navSource.indexOf("interactiveSelectionRef.current = { url, selection };"),
    "the intent is recorded for the URL that was just written",
  );

  // runCurrentLocation() prefers the remembered intent for this exact URL and
  // only then falls back to URL ingress.
  const runBody = navSource.slice(
    navSource.indexOf("const runCurrentLocation = useCallback"),
    navSource.indexOf("// Boot: resolve the page's initial location once"),
  );
  assert.ok(runBody.length > 0);
  const remembered = runBody.indexOf("interactiveSelectionRef.current?.url === url ? interactiveSelectionRef.current.selection : undefined");
  const ingress = runBody.indexOf("selectionAtLocationIngress(parsed, search)");
  assert.ok(remembered >= 0, "the remembered intent must be consulted");
  assert.ok(ingress > remembered, "ingress must be the last resort, after the remembered intent");
});

test("NavigationProvider drops the interactive intent when the URL changes by other means", () => {
  // Back/forward and Home are URL ingress; a stale remembered intent would
  // otherwise override what the user actually navigated to.
  const popStart = navSource.indexOf("const onPopState = () => {");
  const popEnd = navSource.indexOf("};", popStart);
  assert.ok(popStart >= 0 && popEnd > popStart);
  assert.ok(navSource.slice(popStart, popEnd).includes("interactiveSelectionRef.current = null;"));

  const homeStart = navSource.indexOf("const goHome = useCallback");
  const homeEnd = navSource.indexOf("}, [buildDeps]);", homeStart);
  assert.ok(homeStart >= 0 && homeEnd > homeStart);
  assert.ok(navSource.slice(homeStart, homeEnd).includes("interactiveSelectionRef.current = null;"));
});
