// #175 client half of the idle recap:
//   - appendRecapNotice shows a recap exactly once per tab: a `recap_redeliver`
//     handshake from ANOTHER tab re-emits the host's buffered recap to every
//     subscribed stream, so a tab that already rendered it live must not stack
//     a duplicate;
//   - recap redelivery is requested only after the #176 resync coordinator has
//     installed the durable window and released the live buffer: once per mount
//     for an existing live session, and again after foreground/online recovery.
// The wiring tests pin the production callsites: the helper-only tests cannot
// catch a handshake sent before the stream subscribes or for a not-yet-created
// (isNew) session. Individually runnable: bun test hooks/recap-notice.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { appendRecapNotice, sanitizeRecapReports, sanitizeRecapTurn, partitionRecapNotices, recapReportMappingPath } from "./useAgentSession.ts";
import { aggregatePublicHref } from "../components/static-content-helpers.ts";
import { interpolateMessage } from "../lib/i18n/format.ts";
import { enLocale } from "../lib/i18n/messages/en.ts";
import { zhCNLocale } from "../lib/i18n/messages/zh-CN.ts";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");

test("a recap text is shown once; a redelivered duplicate returns the same state", () => {
  const first = appendRecapNotice([], "Fixing the login redirect.", "n1");
  assert.deepEqual(first, [{ id: "n1", text: "Fixing the login redirect." }]);
  const again = appendRecapNotice(first, "Fixing the login redirect.", "n2");
  assert.equal(again, first, "identical text must not change React state (no re-render, no second notice)");
});

test("distinct recaps stack in arrival order; dedupe looks at every notice on screen", () => {
  let notices = appendRecapNotice([], "first", "n1");
  notices = appendRecapNotice(notices, "second", "n2");
  assert.deepEqual(notices.map((notice) => notice.text), ["first", "second"]);
  // The host only ever redelivers its LATEST recap; an older one on screen is
  // not a reason to show it twice, and neither is the newest.
  assert.equal(appendRecapNotice(notices, "first", "n3"), notices);
  assert.equal(appendRecapNotice(notices, "second", "n3"), notices);
  assert.equal(appendRecapNotice(notices, "third", "n3").length, 3);
});

test('case "recap" keeps the session-id guard and appends through the dedupe helper', () => {
  const start = source.indexOf('case "recap": {');
  assert.ok(start >= 0, "recap case present");
  const body = source.slice(start, source.indexOf('case "extension_ui_cancelled":', start));
  assert.match(body, /eventSessionId !== sessionIdRef\.current\) break/);
  assert.match(body, /setRecapNotices\(\(prev\) => appendRecapNotice\(prev, text, createClientId\(\), reports, turn\)\)/);
  assert.match(body, /const reports = sanitizeRecapReports\(event\.reports\)/);
  assert.match(body, /const turn = sanitizeRecapTurn\(event\.turn\)/);
  assert.ok(!/\[\.\.\.prev, \{ id:/.test(body), "no second, un-deduped rendering path");
});

test("recap redelivery waits for a successful durable resync, never for a new session", () => {
  const bootstrapStart = source.indexOf("const bootstrap = async () => {");
  const bootstrapEnd = source.indexOf("void bootstrap();", bootstrapStart);
  assert.ok(bootstrapStart >= 0 && bootstrapEnd > bootstrapStart, "bootstrap slice found");
  const bootstrap = source.slice(bootstrapStart, bootstrapEnd);

  const bootstrapCalls = [...bootstrap.matchAll(/requestRecapRedelivery\(sid\)/g)].map((match) => match.index);
  assert.equal(bootstrapCalls.length, 2, "one per live-stream bootstrap branch");
  for (const index of bootstrapCalls) {
    const before = bootstrap.slice(0, index);
    const lineStart = bootstrap.lastIndexOf("\n", index);
    assert.match(bootstrap.slice(lineStart, index), /if \(installed\)/, "only after resync installed and released");
    assert.ok(before.lastIndexOf("await resyncOnce(sid)") >= 0, "bootstrap uses the durable resync coordinator");
  }

  const foregroundStart = source.indexOf("const resyncOnReturn = () => {");
  const foregroundEnd = source.indexOf("const onVisible = () => {", foregroundStart);
  assert.ok(foregroundStart >= 0 && foregroundEnd > foregroundStart, "foreground recovery slice found");
  const foreground = source.slice(foregroundStart, foregroundEnd);
  const resync = foreground.indexOf("const installed = await resyncOnce(sid);");
  const guard = foreground.indexOf("if (cancelled || !installed || sessionIdRef.current !== sid) return;");
  const redelivery = foreground.indexOf("await requestRecapRedelivery(sid)");
  assert.ok(resync >= 0 && guard > resync && redelivery > guard, "foreground redelivery waits for successful resync");
  assert.equal([...source.matchAll(/requestRecapRedelivery\(/g)].length, 3, "requested only by bootstrap and foreground recovery");

  // The effect only reaches bootstrap for an existing session: a not-yet-
  // created (isNew) conversation has `session === null` and returns early.
  const effectStart = source.lastIndexOf("useEffect(() => {", bootstrapStart);
  assert.match(source.slice(effectStart, bootstrapStart), /if \(!session\) \{\s*return \(\) => \{/);
});

test("the recap notice label and tooltip are localized, not hardcoded English (#189)", async () => {
  const chatWindow = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(chatWindow, /title=\{t\("chat\.recapTooltip"\)\}/);
  assert.match(chatWindow, /notice\.turn !== undefined \? t\("chat\.recapLabelWithTurn", \{ turn: notice\.turn \}\) : t\("chat\.recapLabel"\)/);
  assert.doesNotMatch(chatWindow, /Recap while you were away/, "no hardcoded English tooltip");
  assert.doesNotMatch(chatWindow, /※ recap:/, "no hardcoded English label");

  assert.equal(enLocale.messages["chat.recapTooltip"], "Recap while you were away");
  assert.equal(enLocale.messages["chat.recapLabel"], "※ recap: ");
  assert.match(zhCNLocale.messages["chat.recapTooltip"], /回顾/);
  assert.match(zhCNLocale.messages["chat.recapLabel"], /回顾/);
  assert.doesNotMatch(zhCNLocale.messages["chat.recapLabel"], /recap/);
});

test("sanitizeRecapTurn accepts positive safe integers only (#203)", () => {
  assert.equal(sanitizeRecapTurn(1), 1);
  assert.equal(sanitizeRecapTurn(3), 3);
  for (const invalid of [0, -1, 1.5, NaN, Infinity, -Infinity, "3", undefined, null, Number.MAX_SAFE_INTEGER + 1, {}, []]) {
    assert.equal(sanitizeRecapTurn(invalid), undefined, `rejects ${String(invalid)}`);
  }
});

test("appendRecapNotice attaches a valid turn and omits the key when absent or invalid (#203)", () => {
  const withTurn = appendRecapNotice([], "Turn three recap.", "n1", undefined, 3);
  assert.deepEqual(withTurn, [{ id: "n1", text: "Turn three recap.", turn: 3 }]);
  // Existing call shape keeps producing exactly { id, text }.
  const plain = appendRecapNotice([], "Plain recap.", "n2");
  assert.deepEqual(plain, [{ id: "n2", text: "Plain recap." }]);
  assert.equal("turn" in plain[0], false);
  for (const invalid of [0, -1, 1.5, NaN, Infinity, "3", undefined, null]) {
    const notice = appendRecapNotice([], `Invalid turn ${String(invalid)}.`, "n3", undefined, invalid)[0];
    assert.equal("turn" in notice, false, `omits turn for ${String(invalid)}`);
  }
  // Turn rides along with reports, and dedupe still returns the same state.
  const reports = [{ id: "r1", label: "Report", publicPath: "/static/h/r1/index.html", createdAt: "" }];
  const both = appendRecapNotice([], "Both.", "n4", reports, 2);
  assert.deepEqual(both, [{ id: "n4", text: "Both.", reports, turn: 2 }]);
  assert.equal(appendRecapNotice(both, "Both.", "n5", undefined, 9), both, "redelivery with same text returns same state");
});

test("partitionRecapNotices collapses to the newest 3 and expands in arrival order (#203)", () => {
  const make = (ids) => ids.map((id) => ({ id, text: `recap ${id}` }));
  const three = make(["n1", "n2", "n3"]);
  assert.deepEqual(partitionRecapNotices(three, false), { visible: three, overflowCount: 0 });
  assert.deepEqual(partitionRecapNotices(three, true), { visible: three, overflowCount: 0 });
  assert.deepEqual(partitionRecapNotices([], false), { visible: [], overflowCount: 0 });

  const five = make(["n1", "n2", "n3", "n4", "n5"]);
  const original = [...five];
  const collapsed = partitionRecapNotices(five, false);
  assert.equal(collapsed.overflowCount, 2);
  assert.deepEqual(collapsed.visible.map((notice) => notice.id), ["n3", "n4", "n5"]);
  const expanded = partitionRecapNotices(five, true);
  assert.equal(expanded.overflowCount, 2);
  assert.deepEqual(expanded.visible.map((notice) => notice.id), ["n1", "n2", "n3", "n4", "n5"]);
  assert.deepEqual(five, original, "input array is not mutated");
  // Explicit limit honoured.
  assert.deepEqual(partitionRecapNotices(five, false, 2).visible.map((notice) => notice.id), ["n4", "n5"]);
  assert.equal(partitionRecapNotices(five, false, 2).overflowCount, 3);
});

test("recap turn/show-earlier i18n keys exist and interpolate in both locales (#203)", () => {
  assert.equal(enLocale.messages["chat.recapLabelWithTurn"], "※ Turn {turn} recap: ");
  assert.equal(enLocale.messages["chat.recapShowEarlier"], "Show {count} earlier recap{countSuffix}");
  assert.equal(enLocale.messages["chat.recapHideEarlier"], "Hide earlier recaps");
  assert.equal(zhCNLocale.messages["chat.recapLabelWithTurn"], "※ 第 {turn} 轮回顾：");
  assert.equal(zhCNLocale.messages["chat.recapShowEarlier"], "展开更早的 {count} 条回顾");
  assert.equal(zhCNLocale.messages["chat.recapHideEarlier"], "收起回顾");

  assert.equal(interpolateMessage(enLocale.messages["chat.recapLabelWithTurn"], { turn: 3 }), "※ Turn 3 recap: ");
  assert.equal(interpolateMessage(zhCNLocale.messages["chat.recapLabelWithTurn"], { turn: 3 }), "※ 第 3 轮回顾：");
  assert.equal(interpolateMessage(enLocale.messages["chat.recapShowEarlier"], { count: 1, countSuffix: "" }), "Show 1 earlier recap");
  assert.equal(interpolateMessage(enLocale.messages["chat.recapShowEarlier"], { count: 2, countSuffix: "s" }), "Show 2 earlier recaps");
  assert.equal(interpolateMessage(zhCNLocale.messages["chat.recapShowEarlier"], { count: 2 }), "展开更早的 2 条回顾");
});

test("ChatWindow collapses recaps behind a gated toggle above the visible list (#203)", async () => {
  const chatWindow = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(chatWindow, /partitionRecapNotices\(recapNotices, recapExpanded\)/);
  assert.match(chatWindow, /\{overflowCount > 0 && \(/);
  assert.match(chatWindow, /data-testid="recap-collapse-toggle"/);
  assert.match(chatWindow, /aria-expanded=\{recapExpanded\}/);
  assert.match(chatWindow, /type="button"/);
  assert.match(chatWindow, /t\("chat\.recapShowEarlier", \{ count: overflowCount, countSuffix: overflowCount === 1 \? "" : "s" \}\)/);
  assert.match(chatWindow, /t\("chat\.recapHideEarlier"\)/);
  assert.match(chatWindow, /t\("chat\.recapLabelWithTurn", \{ turn: notice\.turn \}\)/);
  assert.match(chatWindow, /const \[recapExpanded, setRecapExpanded\] = useState\(false\)/);
  assert.ok(!/recapNotices\.map\(/.test(chatWindow), "no direct recapNotices.map rendering path remains");
  // Toggle renders before the visible list.
  assert.ok(chatWindow.indexOf('data-testid="recap-collapse-toggle"') < chatWindow.indexOf("visibleRecapNotices.map"));
});

test("reports ride along on append, are absent when none, and survive a deduped redelivery (#189)", () => {
  const reports = [
    { id: "r1", label: "First report", publicPath: "/static/host-a/r1/index.html", createdAt: "2026-12-15T00:00:00.000Z" },
    { id: "r2", label: "Second report", publicPath: "/static/host-a/r2/report.html", createdAt: "2026-12-15T01:00:00.000Z" },
  ];
  const withReports = appendRecapNotice([], "All caught up.", "n1", reports);
  assert.deepEqual(withReports, [{ id: "n1", text: "All caught up.", reports }]);
  // A redelivery with the same text must return the same state — the first
  // delivery's reports stay put, nothing stacks, nothing is replaced.
  const redelivered = appendRecapNotice(withReports, "All caught up.", "n2", [
    { id: "other", label: "Other", publicPath: "/static/host-a/other/index.html", createdAt: "" },
  ]);
  assert.equal(redelivered, withReports);
  assert.deepEqual(redelivered[0].reports, reports);
  // No reports (older host / none published): the notice shape is unchanged.
  const plain = appendRecapNotice([], "Plain recap.", "n3");
  assert.deepEqual(plain, [{ id: "n3", text: "Plain recap." }]);
  assert.equal("reports" in plain[0], false);
  assert.equal("reports" in appendRecapNotice([], "Empty recap.", "n4", [])[0], false);
});

test("sanitizeRecapReports drops malformed entries and never throws (#189)", () => {
  assert.equal(sanitizeRecapReports(undefined), undefined);
  assert.equal(sanitizeRecapReports(null), undefined);
  assert.equal(sanitizeRecapReports("reports"), undefined);
  assert.equal(sanitizeRecapReports({}), undefined);
  assert.equal(sanitizeRecapReports([]), undefined);
  const cleaned = sanitizeRecapReports([
    null,
    "nope",
    42,
    {},
    { id: "", label: "X", publicPath: "/static/h/x/index.html" },
    { id: "x", label: "", publicPath: "/static/h/x/index.html" },
    { id: "x", label: "X", publicPath: "" },
    { id: 7, label: "X", publicPath: "/static/h/x/index.html" },
    { id: "x", label: "X", publicPath: null },
    { id: "r1", label: "Kept", publicPath: "/static/host-a/r1/index.html", createdAt: "2026-12-15T00:00:00.000Z" },
    // Whitespace-only label survives (non-empty string) so the renderer can
    // fall back to the id; a non-string createdAt degrades to "".
    { id: "r2", label: "  ", publicPath: "/static/host-a/r2/index.html", createdAt: 123 },
  ]);
  assert.deepEqual(cleaned, [
    { id: "r1", label: "Kept", publicPath: "/static/host-a/r1/index.html", createdAt: "2026-12-15T00:00:00.000Z" },
    { id: "r2", label: "  ", publicPath: "/static/host-a/r2/index.html", createdAt: "" },
  ]);
});

test("recap report hrefs resolve locally verbatim and remotely via the gateway registry id (#189)", () => {
  // Same composition ChatWindow performs: parse the host-local publicPath,
  // then hand mapping id + entry file to aggregatePublicHref.
  const hrefFor = (publicPath, machineId) => {
    const parsed = recapReportMappingPath(publicPath);
    assert.ok(parsed, `parseable: ${publicPath}`);
    return aggregatePublicHref({ machineId, mapping: { id: parsed.mappingId, entryFile: parsed.entryFile, publicPath } });
  };
  const hostLocal = "/static/joysort187/r1/reports/index.html";
  assert.deepEqual(recapReportMappingPath(hostLocal), { mappingId: "r1", entryFile: "reports/index.html" });
  // Local view: the host's own path is trusted verbatim.
  assert.equal(hrefFor(hostLocal, "local"), "/static/joysort187/r1/reports/index.html");
  // Fleet view: the gateway resolves the first segment by registry id, so
  // the host-local segment is rebuilt, not echoed.
  assert.equal(hrefFor(hostLocal, "gpu-1"), "/static/gpu-1/r1/reports/index.html");
  assert.equal(hrefFor(hostLocal, "remote #1"), "/static/remote%20%231/r1/reports/index.html");
  // Percent-encoded entry segments round-trip through decode + re-encode.
  assert.equal(hrefFor("/static/h/r1/my%20report.html", "gpu-1"), "/static/gpu-1/r1/my%20report.html");
  // Malformed paths are rejected for the caller to link verbatim.
  assert.equal(recapReportMappingPath(""), null);
  assert.equal(recapReportMappingPath("/static/only-host"), null);
  assert.equal(recapReportMappingPath("/other/host-a/r1/index.html"), null);
  assert.equal(recapReportMappingPath("/static/h/r1/%E0%A4%A"), null);
});

test("ChatWindow renders the localized reports heading and one new-tab link per report (#189)", async () => {
  const chatWindow = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(chatWindow, /data-testid="recap-reports"/);
  assert.match(chatWindow, /data-testid="recap-report-link"/);
  assert.match(chatWindow, /\{t\("chat\.recapReports"\)\}/);
  assert.match(chatWindow, /aggregatePublicHref\(\{/);
  assert.match(chatWindow, /target="_blank"/);
  assert.match(chatWindow, /report\.label\.trim\(\) \? report\.label : report\.id/);
  assert.equal(enLocale.messages["chat.recapReports"], "Reports published in this session");
  assert.equal(zhCNLocale.messages["chat.recapReports"], "本会话发布的报告");
});
