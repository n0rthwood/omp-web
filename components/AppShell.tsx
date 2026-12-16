"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { SessionSidebar, ToolbarIconButton } from "./SessionSidebar";
import { ChatWindow } from "./ChatWindow";
import { AskDialogContent, type AskDialogResponse, type SidePanelDialogRequest, type SidePanelDialogResponder } from "./AskDialogContent";
import { AskDrawer } from "./AskDrawer";
import { PlanReviewContent } from "./PlanReviewContent";
import { MarkdownBody } from "./MarkdownBody";
import { FileViewer } from "./FileViewer";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer";
import { TerminalPanel } from "./TerminalPanel";
import { TabBar, type Tab } from "./TabBar";
import { TerminalIcon } from "./FileIcons";
import { SettingsConfig } from "./SettingsConfig";
import { ProjectTrustDialog } from "./ProjectTrustDialog";
import { ServiceControlModal } from "./ServiceControlModal";
import { OmpVersionBadge } from "./OmpVersionBadge";
import { HomePage } from "./HomePage";
import { BranchNavigator } from "./BranchNavigator";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useProviderStatus } from "@/hooks/useProviderStatus";
import { useUsageDisplay } from "@/hooks/useUsageDisplay";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import { useAudio } from "@/hooks/useAudio";
import { useWebUser } from "@/hooks/useWebUser";
import { copyText } from "@/lib/clipboard";
import { setDraftUser } from "@/lib/draft-store";
import { getFileName } from "@/lib/file-paths";
import {
  defaultTerminalFontSize,
  loadTerminalFontSize,
  loadTerminalTabs,
  saveTerminalFontSize,
  saveTerminalTabs,
  TERMINAL_FONT_SIZE_RANGE,
} from "@/lib/terminal-tabs";
import { buildAtMentionText, buildFileAtMentionsText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import {
  claimExtensionAttentionNotification,
  shouldShowBrowserNotification,
  showBrowserNotification,
} from "@/lib/browser-notifications";
import { apiPath } from "@/lib/api-path";
import { MachineProvider, useMachines } from "@/lib/machine-context";
import { SessionListProvider, useSessionList } from "@/lib/session-list-context";
import { NavigationProvider, useNavigation } from "./NavigationProvider";
import { buildUrl, type NavigationTarget } from "@/lib/nav-url";
import { clearLastOpen, getLastOpenSession, setLastOpenSession } from "@/lib/workspace-memory";
import { loadSidebarMode, saveSidebarMode, type SidebarMode } from "@/lib/sidebar-mode";
import {
  clampPanelWidth,
  getDefaultRightPanelWidth,
  getRightPanelMaxWidth,
  getSidebarMaxWidth,
  RIGHT_PANEL_FALLBACK_WIDTH,
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_DRAWER_DEFAULT_WIDTH,
  SIDEBAR_DRAWER_MAX_WIDTH,
  SIDEBAR_DRAWER_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_STRIP_WIDTH,
} from "@/lib/panel-layout";
import type { BlockingExtensionUiRequest, SessionInfo, SessionTreeNode, SubagentSnapshot } from "@/lib/types";
import type { ProjectTrustStatus } from "@/lib/api-types";
import type { ChatInputHandle } from "./ChatInput";
import type { SessionStatsInfo } from "@/lib/omp-types";

type SessionCopyField = "file" | "id";
type AutoNameStatus =
  | { kind: "idle" }
  | { kind: "naming" }
  | { kind: "success" }
  | { kind: "error"; message: string };

// Structurally identical to the backend's TerminalInfo — defined locally so
// this module does not import server-owned API types.
interface TerminalInfoClient {
  id: string;
  cwd: string;
  name: string;
  createdAt: string;
  exited: boolean;
  exitCode?: number;
}

const TOP_BAR_ICON_BUTTON_SIZE = 36;
const LANGUAGE_MENU_WIDTH = 176;

interface AppShellBodyProps {
  initialTarget: NavigationTarget;
  initialSession: SessionInfo | null;
  resolutionRevision: number;
}

function AppShellBody({ initialTarget, initialSession, resolutionRevision }: AppShellBodyProps) {
  const nav = useNavigation();
  const machines = useMachines();
  const sessionList = useSessionList();
  const { user: webUser } = useWebUser();
  // Fail closed: the service-control trigger (issue #85) is admin-only.
  const isAdminUser = webUser?.role === "admin";
  // Persisted drafts are stored per web user: scope them as soon as the
  // identity resolves (a no-op while it is still loading or auth is off, #88).
  const webUsername = webUser?.username ?? null;
  useEffect(() => {
    setDraftUser(webUsername);
  }, [webUsername]);
  const { preference, toggleTheme } = useTheme();
  const themeLabelKey =
    preference === "light" ? "theme.light" : preference === "dark" ? "theme.dark" : "theme.auto";
  const { locale, setLocale, t: translate, supportedLocales } = useI18n();
  const isMobile = useIsMobile();
  useViewportHeight();
  // Audio ownership lives here (not in ChatWindow) so the completion tone can
  // also fire for tasks finishing in a non-active workspace whose ChatWindow
  // is not mounted. ChatWindow receives the audio callbacks as props.
  const { soundEnabled, onSoundToggle, playDoneSound, unlockAudio, soundEnabledRef } = useAudio();
  const notifiedAttentionRequestIdsRef = useRef(new Set<string>());
  const handleBackgroundTaskDone = useCallback(() => {
    if (soundEnabledRef.current) playDoneSound();
  }, [playDoneSound, soundEnabledRef]);
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(() => initialSession);
  // When user clicks +, we only store the cwd — no fake session id. Seeded
  // from the resolved navigation target for the "project with no default
  // session" case (e.g. a zero-session project deeplink).
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(
    () => (!initialSession && initialTarget.project) ? initialTarget.project : null,
  );
  const [sessionKey, setSessionKey] = useState(0);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [changesCount, setChangesCount] = useState(0);
  const [changesCollapsed, setChangesCollapsed] = useState(true);
  const [explorerRefreshDone, setExplorerRefreshDone] = useState(false);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [settingsConfigOpen, setSettingsConfigOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<"models" | "machines" | "prompts">("models");
  const [settingsPromptView, setSettingsPromptView] = useState<"defaults" | "current">("defaults");
  // Which Models tab the dialog opens on (#147). Each opener names its tab, so
  // opening Models settings the ordinary way later still starts on `roles`.
  const [settingsModelsTab, setSettingsModelsTab] = useState<"roles" | "allowList">("roles");
  // The provider-status poll is owned here, not by the strip: ChatWindow is
  // re-keyed per session, and the strip above its composer must not reset.
  const { snapshot: providerStatus, refresh: refreshProviderStatus, refreshing: providerStatusRefreshing } = useProviderStatus();
  const usageDisplay = useUsageDisplay();
  const openModelsSettings = useCallback(() => { setSettingsInitialSection("models"); setSettingsModelsTab("roles"); setSettingsConfigOpen(true); }, []);
  const [projectTrust, setProjectTrust] = useState<ProjectTrustStatus | null>(null);
  const [projectTrustDialogOpen, setProjectTrustDialogOpen] = useState(false);
  const [projectTrustBusy, setProjectTrustBusy] = useState(false);
  const [projectTrustError, setProjectTrustError] = useState<string | null>(null);
  const [serviceControlOpen, setServiceControlOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  // Tri-state sidebar width mode (issue #22): "table" (default), "strip"
  // (auto-collapse, desktop-only), "drawer" (expanded detail view,
  // desktop-only). Read from storage after mount so the server render stays
  // deterministic, matching the terminalFontSize pattern above.
  const [sidebarMode, setSidebarModeState] = useState<SidebarMode>("table");
  useEffect(() => {
    setSidebarModeState(loadSidebarMode());
  }, []);
  const handleSidebarModeChange = useCallback((mode: SidebarMode) => {
    setSidebarModeState(mode);
    saveSidebarMode(mode);
  }, []);
  const sidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const rightPanelWidthRef = useRef(RIGHT_PANEL_FALLBACK_WIDTH);
  const getResponsiveRightPanelWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_FALLBACK_WIDTH
      : getDefaultRightPanelWidth(window.innerWidth),
    [],
  );
  const getResponsiveSidebarMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? SIDEBAR_MAX_WIDTH
      : getSidebarMaxWidth({
        viewportWidth: window.innerWidth,
        rightPanelOpen,
        rightPanelWidth: rightPanelWidthRef.current,
      }),
    [rightPanelOpen],
  );
  const getResponsiveRightPanelMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_MAX_WIDTH
      : getRightPanelMaxWidth({
        viewportWidth: window.innerWidth,
        sidebarOpen,
        sidebarWidth: sidebarWidthRef.current,
      }),
    [sidebarOpen],
  );
  const sidebarResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeSidebar"),
    cssVariable: "--sidebar-width",
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    getMaxWidth: getResponsiveSidebarMaxWidth,
    growthDirection: "right",
    maxWidth: SIDEBAR_MAX_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    storageKey: "omp-sidebar-width",
    widthRef: sidebarWidthRef,
  });
  const rightPanelResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeFilePanel"),
    cssVariable: "--right-panel-width",
    defaultWidth: RIGHT_PANEL_FALLBACK_WIDTH,
    getDefaultWidth: getResponsiveRightPanelWidth,
    getMaxWidth: getResponsiveRightPanelMaxWidth,
    growthDirection: "left",
    maxWidth: RIGHT_PANEL_MAX_WIDTH,
    minWidth: RIGHT_PANEL_MIN_WIDTH,
    storageKey: "omp-right-panel-width",
    widthRef: rightPanelWidthRef,
  });
  const reclampSidebarWidth = sidebarResizer.reclampWidth;
  const reclampRightPanelWidth = rightPanelResizer.reclampWidth;
  // Mobile always renders the sidebar as today's overlay drawer — strip and
  // drawer modes are desktop-only (owner steering on issue #22) — so force
  // "table" regardless of the persisted preference while isMobile is true.
  const effectiveSidebarMode: SidebarMode = isMobile ? "table" : sidebarMode;
  // Tracks the viewport width for the drawer-width formula below (a fixed
  // width, not wired through useResizablePanel's own resize handling) so a
  // bare window resize while in drawer mode doesn't leave it stale.
  const [viewportWidth, setViewportWidth] = useState<number | null>(null);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // Drawer width is fixed (not user-resizable), but still respects the
  // "leave room for chat + file panel" formula via a taller cap.
  const drawerWidth = viewportWidth === null
    ? SIDEBAR_DRAWER_DEFAULT_WIDTH
    : clampPanelWidth(
      SIDEBAR_DRAWER_DEFAULT_WIDTH,
      SIDEBAR_DRAWER_MIN_WIDTH,
      getSidebarMaxWidth({
        viewportWidth,
        rightPanelOpen,
        rightPanelWidth: rightPanelWidthRef.current,
        cap: SIDEBAR_DRAWER_MAX_WIDTH,
      }),
    );
  const effectiveSidebarWidth = effectiveSidebarMode === "strip"
    ? SIDEBAR_STRIP_WIDTH
    : effectiveSidebarMode === "drawer"
      ? drawerWidth
      : sidebarResizer.width;
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  useEffect(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  useEffect(() => {
    if (!rightPanelOpen) return;
    reclampSidebarWidth();
    reclampRightPanelWidth();
  }, [reclampRightPanelWidth, reclampSidebarWidth, rightPanelOpen]);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const languageBtnRef = useRef<HTMLButtonElement>(null);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);
  const explorerRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Branch navigator state — populated by ChatWindow via onBranchDataChange
  const [branchTree, setBranchTree] = useState<SessionTreeNode[]>([]);
  const [branchActiveLeafId, setBranchActiveLeafId] = useState<string | null>(null);
  const branchLeafChangeFnRef = useRef<((leafId: string | null) => void) | null>(null);

  const handleBranchDataChange = useCallback((tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => {
    setBranchTree(tree);
    setBranchActiveLeafId(activeLeafId);
    branchLeafChangeFnRef.current = onLeafChange;
  }, []);

  const handleBranchLeafChange = useCallback((leafId: string | null) => {
    branchLeafChangeFnRef.current?.(leafId);
  }, []);

  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const systemBtnRef = useRef<HTMLButtonElement>(null);

  const handleSystemPromptChange = useCallback((prompt: string | null) => {
    setSystemPrompt(prompt);
  }, []);

  // Session stats (tokens + cost) — populated by ChatWindow, displayed in top bar
  const [sessionStats, setSessionStats] = useState<SessionStatsInfo | null>(null);
  // #137: the standalone subagent column is gone — the session outline inside
  // ChatWindow is the only subagent surface now. The live list itself is owned
  // by useAgentSession; this write-through stays so the shell-level state (and
  // its clear-on-unmount) keeps working for any future surface.
  const [, setSubagents] = useState<SubagentSnapshot[]>([]);
  const [autoNameStatus, setAutoNameStatus] = useState<AutoNameStatus>({ kind: "idle" });
  const autoNameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  activeSessionIdRef.current = selectedSession?.id ?? null;
  const handleSessionStatsChange = useCallback((stats: SessionStatsInfo | null) => {
    setSessionStats(stats);
  }, []);
  const [copiedSessionField, setCopiedSessionField] = useState<SessionCopyField | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopySessionField = useCallback((field: SessionCopyField, value: string) => {
    void copyText(value).then(() => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setCopiedSessionField(field);
      sessionCopyTimerRef.current = setTimeout(() => setCopiedSessionField(null), 1400);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    };
  }, []);

  // Context usage — populated by ChatWindow, displayed in top bar
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const handleContextUsageChange = useCallback((usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => {
    setContextUsage(usage);
  }, []);

  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"branches" | "system" | "session" | "language" | "files" | null>(null);
  const [topPanelPos, setTopPanelPos] = useState<{ top: number; left: number; width: number } | null>(null);

  const toggleTopPanel = useCallback((panel: "branches" | "system" | "session" | "language" | "files") => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel((cur) => cur === panel ? null : panel);
  }, [isMobile]);

  const openSessionStatsPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel("session");
  }, [isMobile]);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) setActiveTopPanel(null);
    setSidebarOpen((open) => !open);
  }, [isMobile]);

  useEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const update = () => {
      const topBarRect = topBarRef.current!.getBoundingClientRect();
      if (activeTopPanel === "language" && !isMobile && languageBtnRef.current) {
        const buttonRect = languageBtnRef.current.getBoundingClientRect();
        const width = Math.min(LANGUAGE_MENU_WIDTH, topBarRect.width);
        const left = Math.min(
          buttonRect.left - 1,
          Math.max(topBarRect.left, topBarRect.right - width),
        );
        setTopPanelPos({ top: topBarRect.bottom, left, width });
        return;
      }
      setTopPanelPos({ top: topBarRect.bottom, left: topBarRect.left, width: topBarRect.width });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(topBarRef.current);
    if (languageBtnRef.current) ro.observe(languageBtnRef.current);
    return () => ro.disconnect();
  }, [activeTopPanel, isMobile]);

  // Close the open top-bar dropdown on click-outside or Escape — every
  // panel (including its trigger button) lives inside topBarRef's subtree,
  // even though the dropdown itself renders position: fixed.
  useEffect(() => {
    if (!activeTopPanel) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (topBarRef.current?.contains(e.target as Node)) return;
      setActiveTopPanel(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveTopPanel(null);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [activeTopPanel]);

  // Right panel — file tabs and terminal tabs share one TabBar/Tab[] array.
  // A terminal tab carries kind:"terminal" + terminalId (server-side id).
  const [fileTabs, setFileTabs] = useState<Tab[]>([]);
  const [activeFileTabId, setActiveFileTabId] = useState<string | null>(null);
  const [surfaceRequest, setSurfaceRequest] = useState<SidePanelDialogRequest | null>(null);
  const [surfaceDrawerOpen, setSurfaceDrawerOpen] = useState(false);
  const surfaceRequestRef = useRef<SidePanelDialogRequest | null>(null);
  const surfaceResponderRef = useRef<SidePanelDialogResponder | null>(null);
  // Keep a snapshot for every retained side-dialog tab (ask or plan review),
  // not just the newest request.
  const lastSurfaceRef = useRef(new Map<string, {
    request: SidePanelDialogRequest;
    status: "pending" | "answered" | "cancelled";
  }>());
  const handleSideDialogChange = useCallback((request: SidePanelDialogRequest | null) => {
    const previous = surfaceRequestRef.current;
    if (previous && previous.id !== request?.id) {
      const receipt = lastSurfaceRef.current.get(previous.id);
      if (receipt?.status === "pending") receipt.status = "cancelled";
    }
    if (request) {
      lastSurfaceRef.current.set(request.id, { request, status: "pending" });
    }
    surfaceRequestRef.current = request;
    setSurfaceRequest(request);
  }, []);
  const handleRespondSideDialog = useCallback((respond: SidePanelDialogResponder | null) => {
    surfaceResponderRef.current = respond;
  }, []);
  const respondToSurface = useCallback((request: SidePanelDialogRequest, response: AskDialogResponse) => {
    // A retained tab must never send an answer through a new session's hook.
    const respond = surfaceResponderRef.current;
    if (surfaceRequestRef.current !== request || !respond) return;
    const receipt = lastSurfaceRef.current.get(request.id);
    if (receipt) receipt.status = "cancelled" in response ? "cancelled" : "answered";
    respond(request, response);
    surfaceRequestRef.current = null;
    setSurfaceRequest(null);
    setSurfaceDrawerOpen(false);
  }, []);
  const revealSurfaceTab = useCallback((request: SidePanelDialogRequest) => {
    const isPlan = request.method === "plan_review";
    const tabId = `${isPlan ? "plan" : "ask"}:${request.id}`;
    const label = translate(isPlan ? "chat.planApproval" : "chat.agentQuestion");
    setFileTabs((current) => {
      const existing = current.find((tab) => tab.id === tabId);
      if (!existing) return [...current, { id: tabId, kind: isPlan ? "plan" : "ask", label, askRequestId: request.id }];
      return existing.label === label ? current : current.map((tab) => tab.id === tabId ? { ...tab, label } : tab);
    });
    setActiveFileTabId(tabId);
    setRightPanelOpen(true);
  }, [translate]);
  useEffect(() => {
    if (!surfaceRequest) {
      setSurfaceDrawerOpen(false);
      return;
    }
    if (isMobile) {
      setSurfaceDrawerOpen(true);
      setSidebarOpen(false);
      setRightPanelOpen(false);
    } else {
      revealSurfaceTab(surfaceRequest);
    }
  }, [surfaceRequest, isMobile, revealSurfaceTab]);
  const handleRevealSideDialog = useCallback(() => {
    const request = surfaceRequestRef.current;
    if (!request) return;
    if (isMobile) {
      setSurfaceDrawerOpen(true);
      setSidebarOpen(false);
      setRightPanelOpen(false);
    } else {
      revealSurfaceTab(request);
    }
  }, [isMobile, revealSurfaceTab]);
  // Server-wide flag — fetched once; gates the "New Terminal" affordance.
  const [terminalsEnabled, setTerminalsEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch(apiPath("/api/terminals/status"))
      .then(async (response) => {
        if (!response.ok) return;
        const body = await response.json().catch(() => ({})) as { enabled?: unknown };
        if (!cancelled && body.enabled === true) setTerminalsEnabled(true);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Terminal font size lives here, not in TerminalPanel: the zoom control sits
  // in the panel's tab bar, and every terminal tab shares one size. Read from
  // storage after mount so the server render stays deterministic.
  const [terminalFontSize, setTerminalFontSize] = useState(() => defaultTerminalFontSize(false));
  useEffect(() => {
    setTerminalFontSize(loadTerminalFontSize(isMobile));
  }, [isMobile]);

  const adjustTerminalFontSize = useCallback((step: number) => {
    setTerminalFontSize((current) => {
      const next = Math.min(
        TERMINAL_FONT_SIZE_RANGE.max,
        Math.max(TERMINAL_FONT_SIZE_RANGE.min, current + step),
      );
      if (next !== current) saveTerminalFontSize(next);
      return next;
    });
  }, []);


  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [isMobile]);

  const handleAtMentions = useCallback((relativePaths: string[]) => {
    const mentions = buildFileAtMentionsText(relativePaths);
    if (mentions) chatInputRef.current?.insertText(mentions);
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [isMobile]);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [isMobile]);

  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  // Reattach BEFORE the save effect below: on mount/cwd-change fileTabs is
  // empty, so an unguarded save would wipe the persisted ids before the
  // reattach effect ever reads them. The ref gate keeps the two in order.
  const terminalReattachCwdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!terminalsEnabled || !activeCwd) return;
    terminalReattachCwdRef.current = activeCwd;
    let cancelled = false;
    const persisted = loadTerminalTabs(activeCwd);
    if (persisted.ids.length === 0) return;

    void fetch(apiPath(`/api/terminals?cwd=${encodeURIComponent(activeCwd)}`))
      .then(async (response) => {
        if (!response.ok) return [];
        return await response.json().catch(() => []) as TerminalInfoClient[];
      })
      .then((live) => {
        if (cancelled) return;
        const liveById = new Map(live.filter((info) => !info.exited).map((info) => [info.id, info]));
        // Keep only ids the server still lists as live — never POST here,
        // that would spawn a duplicate shell.
        const reattached = persisted.ids
          .map((id) => liveById.get(id))
          .filter((info): info is TerminalInfoClient => Boolean(info));
        // Prune dead ids from storage right away (also happens via the save
        // effect once the restored tabs land in state).
        const activeId = persisted.activeId && liveById.has(persisted.activeId) ? persisted.activeId : null;
        saveTerminalTabs(activeCwd, { ids: reattached.map((info) => info.id), activeId });
        if (reattached.length === 0) return;
        setFileTabs((prev) => {
          const existing = new Set(prev.filter((t) => t.kind === "terminal").map((t) => t.terminalId));
          const additions = reattached
            .filter((info) => !existing.has(info.id))
            .map((info): Tab => ({
              id: `terminal-${info.id}`,
              label: info.name,
              filePath: info.name,
              kind: "terminal",
              terminalId: info.id,
            }));
          return additions.length > 0 ? [...prev, ...additions] : prev;
        });
        // A terminal that was the active tab before the reload is restored as
        // the active tab — and the panel is reopened with it. Leaving the panel
        // collapsed hid a live shell behind a zero-width container, where
        // xterm cannot measure itself.
        if (activeId) {
          setActiveFileTabId((cur) => (cur ? cur : `terminal-${activeId}`));
          setRightPanelOpen(true);
        }
      })
      .catch(() => {});

    return () => { cancelled = true; };
  }, [terminalsEnabled, activeCwd]);

  // Persist the open terminal-tab set per cwd so a reload can reattach to the
  // still-live server-side shells instead of spawning duplicates.
  const terminalTabs = fileTabs.filter((t): t is Tab & { kind: "terminal"; terminalId: string } =>
    t.kind === "terminal" && typeof t.terminalId === "string");
  useEffect(() => {
    if (!activeCwd) return;
    // Skip while the reattach effect for this cwd hasn't run yet — otherwise
    // the empty pre-reattach tab set would erase the persisted ids.
    if (terminalReattachCwdRef.current !== activeCwd) return;
    const ids = terminalTabs.map((t) => t.terminalId);
    const activeTab = fileTabs.find((t) => t.id === activeFileTabId);
    const activeId = activeTab?.kind === "terminal" && activeTab.terminalId ? activeTab.terminalId : null;
    saveTerminalTabs(activeCwd, { ids, activeId });
  }, [activeCwd, terminalTabs, fileTabs, activeFileTabId]);
  useTheme({
    cwd: selectedSession?.cwd ?? newSessionCwd ?? activeCwd,
    syncWithOmp: true,
  });
  const activeProjectRootRef = useRef<string | null>(null);
  // Guards the async workspace-memory self-heal below so a slow response
  // from an earlier cwd change cannot act on behalf of (or clobber memory
  // for) a project the user has already switched away from.
  const cwdSelfHealTokenRef = useRef(0);
  // Suppresses the redundant sessionKey bump that handleCwdChange would
  // otherwise apply when SessionSidebar echoes back the cwd this component
  // mounted with — relevant only for the "resolved project, no default
  // session" case (a zero-session project deeplink): `selectedSession` is
  // already set for every other case, and handleCwdChange's own
  // already-in-this-project check covers those without help.
  const suppressCwdBumpRef = useRef(Boolean(initialTarget.project) && !initialSession);

  // Persist every active-session transition, including new and forked sessions
  // that bypass the sidebar selection handler. Transient sessions do not yet
  // carry projectRoot, so use the active project identity until hydration.
  useEffect(() => {
    if (!selectedSession) return;
    const projectKey = selectedSession.projectRoot
      ?? activeProjectRootRef.current
      ?? selectedSession.cwd;
    setLastOpenSession(projectKey, selectedSession.id);
  }, [selectedSession]);

  // Thread the selected session into SessionListProvider (minor #6) so its
  // own completion never double-reloads/flashes the list via the polling
  // transition — bumpRefreshKey() calls above (handleAgentEnd et al.)
  // already cover it.
  useEffect(() => {
    sessionList.setActiveSessionId(selectedSession?.id ?? null);
  }, [sessionList, selectedSession]);

  // Same-machine popstate (or any other resolver-delivered resolution while
  // this component stays mounted) updates NavigationProvider's target and
  // session without remounting this component — the remount key above is
  // machineId only, and a same-machine interactive navigate() settles
  // synchronously without ever visiting the resolver. resolutionRevision is
  // the seam: it bumps only on a resolver-delivered result, so an
  // interactive selection (already applied by its own handler) never
  // re-fires this — only a genuinely new resolved location does
  // (final-review fix, issue #10). Reads the latest initialTarget/
  // initialSession/selectedSession at fire time rather than depending on
  // them directly, so the boot re-fire (selectedSession already seeded from
  // initialSession) is a guaranteed no-op.
  useEffect(() => {
    if (initialSession) {
      if (selectedSession?.id === initialSession.id) return;
      activeProjectRootRef.current = initialSession.projectRoot ?? initialSession.cwd;
      setSelectedSession(initialSession);
      setSessionKey((k) => k + 1);
      setNewSessionCwd(null);
      return;
    }
    if (selectedSession) {
      setSelectedSession(null);
      setSessionKey((k) => k + 1);
      setNewSessionCwd(initialTarget.project ?? null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on resolutionRevision alone: reads the latest initialTarget/initialSession/selectedSession props at fire time rather than re-firing on every prop change.
  }, [resolutionRevision]);

  const handleCwdChange = useCallback((cwd: string | null, projectRoot?: string | null) => {
    setActiveCwd(cwd);
    // Skip if cwd is null (initial mount).
    if (!cwd) return;
    const newProject = projectRoot ?? cwd;
    const currentProject = activeProjectRootRef.current
      ?? (selectedSession ? (selectedSession.projectRoot ?? selectedSession.cwd) : null);
    activeProjectRootRef.current = newProject;

    // Keep the project identity in sync during the initial mount's cwd echo
    // without remounting the just-resolved chat.
    if (suppressCwdBumpRef.current) {
      suppressCwdBumpRef.current = false;
      return;
    }
    // Worktrees of one repo share a project root. Moving the effective cwd
    // within the same project (e.g. switching worktree, or clicking a session
    // that lives in another worktree) must not close the open session.
    if (currentProject === newProject) {
      return;
    }
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    setSelectedSession(null);
    setNewSessionCwd((prev) => {
      if (prev && prev !== cwd) return null;
      return prev;
    });
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setActiveTopPanel(null);
    // File tabs are keyed by absolute path, so tabs opened in the previous
    // project would otherwise linger after switching to a different project.
    // Reached only past the same-project early return above, so worktrees of
    // one repo keep their open tabs. Mirror handleCloseFileTab and close the
    // now-empty right panel.
    setFileTabs([]);
    lastSurfaceRef.current.clear();
    surfaceRequestRef.current = null;
    surfaceResponderRef.current = null;
    setSurfaceRequest(null);
    setSurfaceDrawerOpen(false);
    setActiveFileTabId(null);
    setRightPanelOpen(false);
    // Restore the workspace we switched to: its last open session, matched
    // synchronously against the currently loaded list — that list is
    // already known-fresh enough to select the right session immediately
    // (the async, race-guarded version of this same lookup lives in
    // lib/nav-state.ts's session stage, for deeplink/resume resolution
    // ahead of this component ever mounting).
    const lastOpenId = getLastOpenSession(newProject);
    const restored = lastOpenId
      ? sessionList.sessions.find((s) => s.id === lastOpenId && (s.projectRoot ?? s.cwd) === newProject)
      : undefined;
    if (lastOpenId && !restored) {
      // Self-heal: the remembered session might not actually be gone —
      // `sessionList.sessions` can be stale (e.g. created moments ago on
      // another tab). Confirm against a fresh, uncached fetch before
      // forgetting it; a network failure keeps the memory for a later
      // retry rather than risk erasing a session that is still there.
      // Token-guarded: a second cwd change before this resolves must not
      // let a stale response act on the wrong project.
      const myToken = ++cwdSelfHealTokenRef.current;
      void fetch(apiPath("/api/sessions"), { cache: "no-store" })
        .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : null))
        .then((d) => {
          if (!d || cwdSelfHealTokenRef.current !== myToken) return;
          const stillThere = d.sessions.some((s) => s.id === lastOpenId && (s.projectRoot ?? s.cwd) === newProject);
          if (!stillThere) clearLastOpen(newProject);
        })
        .catch(() => {
          // Network hiccup — keep the remembered session for a later retry.
        });
    }
    if (restored) {
      setSelectedSession(restored);
      setSessionKey((k) => k + 1);
    }
    nav.navigate({ machineId: machines.machineId, project: newProject, session: restored?.id ?? null }, { history: "push" });
  }, [nav, machines.machineId, sessionList.sessions, selectedSession]);

  const handleSelectSession = useCallback((session: SessionInfo) => {
    // Mark the target project before the cwd synchronization effect runs.
    // Otherwise selecting a session in another project looks like a manual
    // project switch and the just-selected session is cleared.
    activeProjectRootRef.current = session.projectRoot ?? session.cwd;
    // Re-clicking the already-open session must not remount the chat and
    // re-run the full load/positioning cycle. Only skip when the effective
    // cwd context already matches — otherwise a pending cwd move still needs
    // the full re-select flow.
    if (selectedSession) {
      const sameProject =
        (selectedSession.projectRoot ?? selectedSession.cwd) ===
        (session.projectRoot ?? session.cwd);
      if (selectedSession.id === session.id && sameProject) {
        if (isMobile) setSidebarOpen(false);
        return;
      }
    }
    setNewSessionCwd(null);
    setSelectedSession(session);
    setSessionKey((k) => k + 1);
    setSystemPrompt(null);
    // On mobile, collapse the overlay drawer so the chat is revealed after pick.
    if (isMobile) setSidebarOpen(false);
    // Opening a conversation auto-collapses the sidebar to the strip
    // (issue #22); desktop-only per owner steering.
    if (!isMobile) handleSidebarModeChange("strip");
    nav.navigate({ machineId: machines.machineId, project: session.projectRoot ?? session.cwd, session: session.id }, { history: "push" });
  }, [nav, machines.machineId, isMobile, selectedSession, handleSidebarModeChange]);

  const handleNewSession = useCallback((_sessionId: string, cwd: string) => {
    setSelectedSession(null);
    setNewSessionCwd(cwd);
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setActiveTopPanel(null);
    if (isMobile) setSidebarOpen(false);
    // A brand-new session is a conversation opening too — auto-collapse to
    // the strip, matching handleSelectSession (issue #22 review finding).
    if (!isMobile) handleSidebarModeChange("strip");
    nav.navigate({ machineId: machines.machineId, project: cwd, session: null }, { history: "push" });
  }, [nav, machines.machineId, isMobile, handleSidebarModeChange]);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  useGlobalKeyboardShortcuts({
    onNewSession: (cwd: string) => handleNewSession(`kb-${Date.now()}`, cwd),
    activeCwd,
  });

  // Client-built transient SessionInfo (new session / fork) lacks the
  // server-computed projectRoot, which the same-project check in
  // handleCwdChange relies on. Hydrate it from the session list so switching
  // worktrees right after creating a session doesn't close the chat.
  const hydrateSelectedSession = useCallback((sessionId: string) => {
    void fetch(apiPath("/api/sessions"), { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : null))
      .then((d) => {
        const full = d?.sessions.find((s) => s.id === sessionId);
        if (!full) return;
        setSelectedSession((prev) => (
          prev?.id === sessionId
            ? { ...prev, ...full, transient: full.transient ?? false }
            : prev
        ));
      })
      .catch(() => {});
  }, []);

  // Called by ChatWindow when a new session gets its real id from omp
  const handleSessionCreated = useCallback((session: SessionInfo) => {
    setNewSessionCwd(null);
    setSelectedSession(session);
    sessionList.bumpRefreshKey();
    hydrateSelectedSession(session.id);
    nav.navigate({ machineId: machines.machineId, project: session.projectRoot ?? session.cwd, session: session.id }, { history: "push" });
  }, [nav, machines.machineId, sessionList, hydrateSelectedSession]);

  const deliverSessionNotification = useCallback(({
    targetSession,
    title,
    body,
    tag,
  }: {
    targetSession: SessionInfo | null;
    title: string;
    body: string;
    tag?: string;
  }) => {
    if (!("Notification" in window)) return;

    const fire = () => {
      const sessionUrl = targetSession
        ? buildUrl({ machineId: machines.machineId, project: targetSession.projectRoot ?? targetSession.cwd, session: targetSession.id })
        : "/";
      void showBrowserNotification({
        title,
        body,
        sessionUrl,
        tag,
        onClick: () => {
          window.focus();
          if (targetSession) handleSelectSession(targetSession);
        },
      });
    };

    if (Notification.permission === "granted") {
      fire();
    } else if (Notification.permission === "default") {
      void Notification.requestPermission().then((p) => { if (p === "granted") fire(); });
    }
  }, [handleSelectSession, machines.machineId]);

  const handleAgentEnd = useCallback(() => {
    sessionList.bumpRefreshKey();
    setExplorerRefreshKey((k) => k + 1);
    if (selectedSession) hydrateSelectedSession(selectedSession.id);

    if (!shouldShowBrowserNotification()) return;
    const targetSession = selectedSession;
    deliverSessionNotification({
      targetSession,
      title: targetSession?.name ?? translate("i18n.sessionComplete"),
      body: translate("i18n.taskFinished"),
    });
  }, [deliverSessionNotification, hydrateSelectedSession, selectedSession, translate]);

  const handleAttentionNeeded = useCallback((request: BlockingExtensionUiRequest) => {
    if (!shouldShowBrowserNotification()) return;
    if (!claimExtensionAttentionNotification(request, notifiedAttentionRequestIdsRef.current)) return;

    deliverSessionNotification({
      targetSession: selectedSession,
      title: translate("i18n.attentionNeeded"),
      body: request.method === "custom" || request.method === "form"
        ? translate("i18n.extensionInputNeeded")
        : request.title,
      tag: `pi-extension-ui:${request.id}`,
    });
  }, [deliverSessionNotification, selectedSession, translate]);

  // Relayed from the server's "session_renamed" event (issue #20 auto-title):
  // mirrors handleAutoName's success path so the header/stats panel of the
  // currently-viewed session and the sidebar row both pick up the generated
  // title without a manual refresh.
  const handleSessionRenamed = useCallback((title: string) => {
    sessionList.bumpRefreshKey();
    setSelectedSession((current) => current ? { ...current, name: title } : current);
    setSessionStats((current) => current ? { ...current, sessionName: title } : current);
  }, [sessionList]);

  const handleAutoName = useCallback(async () => {
    const sessionId = selectedSession?.id;
    if (!sessionId || autoNameStatus.kind === "naming") return;
    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setActiveTopPanel(null);
    setAutoNameStatus({ kind: "naming" });

    try {
      const response = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sessionId)}/auto-name`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locale }),
      });
      const body = (await response.json().catch(() => ({}))) as { title?: string; error?: string };
      if (!response.ok || !body.title) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      const title = body.title.trim();
      sessionList.bumpRefreshKey();
      if (activeSessionIdRef.current !== sessionId) return;
      setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
      setSessionStats((current) => current?.sessionId === sessionId ? { ...current, sessionName: title } : current);
      setAutoNameStatus({ kind: "success" });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 1800);
    } catch (error) {
      if (activeSessionIdRef.current !== sessionId) return;
      const message = error instanceof Error ? error.message : String(error);
      setAutoNameStatus({ kind: "error", message });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 5000);
    }
  }, [autoNameStatus.kind, selectedSession?.id, locale]);

  useEffect(() => {
    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setAutoNameStatus({ kind: "idle" });
  }, [selectedSession?.id]);

  const handleExplorerRefresh = useCallback(() => {
    setExplorerRefreshKey((k) => k + 1);
  }, []);

  const handleSessionForked = useCallback((newSessionId: string) => {
    sessionList.bumpRefreshKey();
    setSessionKey((k) => k + 1);
    setNewSessionCwd(null);
    setSelectedSession((prev) => ({
      ...(prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, userMessages: 0, assistantMessages: 0, toolResultMessages: 0, firstMessage: "" }),
      id: newSessionId,
      transient: false,
    }));
    hydrateSelectedSession(newSessionId);
    nav.navigate({ machineId: machines.machineId, project: activeProjectRootRef.current, session: newSessionId }, { history: "push" });
  }, [nav, machines.machineId, sessionList, hydrateSelectedSession]);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    sessionList.bumpRefreshKey();
    if (selectedSession?.id === sessionId) {
      const cwd = selectedSession.cwd;
      setSelectedSession(null);
      setNewSessionCwd(cwd ?? null);
      setSessionKey((k) => k + 1);
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setActiveTopPanel(null);
      nav.navigate({ machineId: machines.machineId, project: selectedSession.projectRoot ?? selectedSession.cwd, session: null }, { history: "replace" });
    }
  }, [nav, machines.machineId, sessionList, selectedSession]);

  const handleOpenFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff" },
  ) => {
    const sourceSessionId = options?.sourceSessionId;
    const modeHint = options?.modeHint;
    const tabId = `file:${filePath}`;
    setFileTabs((prev) => {
      const existing = prev.find((t) => t.id === tabId);
      if (!existing) {
        return [...prev, {
          id: tabId,
          label: fileName,
          filePath,
          sourceSessionId,
          initialDisplayMode: modeHint,
        }];
      }
      const sourceUnchanged = !sourceSessionId || existing.sourceSessionId === sourceSessionId;
      const modeUnchanged = !modeHint || existing.initialDisplayMode === modeHint;
      if (sourceUnchanged && modeUnchanged) return prev;
      return prev.map((t) => {
        if (t.id !== tabId) return t;
        const next: Tab = { ...t };
        if (sourceSessionId) next.sourceSessionId = sourceSessionId;
        if (modeHint) next.initialDisplayMode = modeHint;
        return next;
      });
    });
    setActiveFileTabId(tabId);
    setRightPanelOpen(true);
    // On mobile the file panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const handleOpenLinkedFile = useCallback((filePath: string) => {
    handleOpenFile(filePath, getFileName(filePath), { sourceSessionId: selectedSession?.id ?? null });
  }, [handleOpenFile, selectedSession?.id]);

  const handleCloseFileTab = useCallback((tabId: string) => {
    // Terminal tabs: the X button is the one and only place a shell is killed.
    // Unmounting TerminalPanel (navigation/reload) never deletes — that is
    // what lets a reload reattach to the live process.
    const closing = fileTabs.find((t) => t.id === tabId);
    if ((closing?.kind === "ask" || closing?.kind === "plan") && surfaceRequest && closing.askRequestId === surfaceRequest.id) {
      respondToSurface(surfaceRequest, { cancelled: true });
    }
    if ((closing?.kind === "ask" || closing?.kind === "plan") && closing.askRequestId) {
      lastSurfaceRef.current.delete(closing.askRequestId);
    }
    if (closing?.kind === "terminal" && closing.terminalId) {
      void fetch(apiPath(`/api/terminals/${encodeURIComponent(closing.terminalId)}`), { method: "DELETE" })
        .catch(() => {});
    }
    setFileTabs((prev) => {
      const next = prev.filter((t) => t.id !== tabId);
      if (next.length === 0) setRightPanelOpen(false);
      return next;
    });
    setActiveFileTabId((cur) => {
      if (cur !== tabId) return cur;
      const remaining = fileTabs.filter((t) => t.id !== tabId);
      return remaining.length > 0 ? remaining[remaining.length - 1].id : null;
    });
  }, [fileTabs, surfaceRequest, respondToSurface]);

  const handleNewTerminal = useCallback(() => {
    if (!activeCwd) return;
    void fetch(apiPath("/api/terminals"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: activeCwd }),
    })
      .then(async (response) => {
        if (!response.ok) return null;
        return await response.json().catch(() => null) as TerminalInfoClient | null;
      })
      .then((info) => {
        if (!info) return;
        const tabId = `terminal-${info.id}`;
        setFileTabs((prev) => {
          if (prev.some((t) => t.id === tabId)) return prev;
          return [...prev, {
            id: tabId,
            label: info.name,
            filePath: info.name,
            kind: "terminal" as const,
            terminalId: info.id,
          }];
        });
        setActiveFileTabId(tabId);
        setRightPanelOpen(true);
      })
      .catch(() => {});
  }, [activeCwd]);

  // Shell process exited on its own (e.g. `exit`): keep the tab so the final
  // output stays readable, but mark it so the user can see it is no longer
  // live. Closing it later DELETEs a dead id — harmless (idempotent close).
  const handleTerminalExit = useCallback((terminalId: string) => {
    setFileTabs((prev) => prev.map((t) =>
      t.kind === "terminal" && t.terminalId === terminalId && !t.label.endsWith(" (exited)")
        ? { ...t, label: `${t.label} (exited)` }
        : t,
    ));
  }, []);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    window.open(
      apiPath(`/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`),
      "_blank",
      "noopener,noreferrer",
    );
  }, [selectedSession]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  const projectTrustCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;
  const showPlaceholder = !showChat;

  useEffect(() => {
    setProjectTrust(null);
    setProjectTrustDialogOpen(false);
    setProjectTrustError(null);
    if (!projectTrustCwd) return;

    const controller = new AbortController();
    fetch(apiPath(`/api/project-trust?cwd=${encodeURIComponent(projectTrustCwd)}`), {
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json() as ProjectTrustStatus & { error?: string };
        if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
        setProjectTrust(data);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        console.error("Failed to load project trust:", error);
      });
    return () => controller.abort();
  }, [projectTrustCwd]);

  const handleTrustProject = useCallback(async () => {
    if (!projectTrustCwd || projectTrustBusy) return;
    setProjectTrustBusy(true);
    setProjectTrustError(null);
    try {
      const response = await fetch(apiPath("/api/project-trust"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: projectTrustCwd }),
      });
      const data = await response.json() as ProjectTrustStatus & { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setProjectTrust(data);
      setProjectTrustDialogOpen(false);
      setModelsRefreshKey((key) => key + 1);
      setSessionKey((key) => key + 1);
    } catch (error) {
      setProjectTrustError(error instanceof Error ? error.message : String(error));
    } finally {
      setProjectTrustBusy(false);
    }
  }, [projectTrustBusy, projectTrustCwd]);

  const activeFileTab = fileTabs.find((t) => t.id === activeFileTabId) ?? null;
  const activeSurfaceReceipt = activeFileTab?.askRequestId ? lastSurfaceRef.current.get(activeFileTab.askRequestId) : null;
  const activeCwdName = activeCwd ? getFileName(activeCwd) || activeCwd : null;

  // The floating Files panel follows the active browsing cwd (worktree
  // switches update `activeCwd` unconditionally, even within the same
  // project — see handleCwdChange), falling back to the session/new-session
  // cwd only before the first cwd echo lands.
  const explorerCwd = activeCwd ?? selectedSession?.cwd ?? newSessionCwd ?? null;

  // A terminal that has just become the active tab must not sit behind a
  // collapsed panel: xterm cannot measure itself there, and the panel header's
  // own controls end up outside the viewport. Closing the last tab schedules
  // `setRightPanelOpen(false)`, which could land *after* a new terminal opened
  // the panel — observed as a live terminal inside a 1px-wide panel with its
  // zoom buttons at x=1692 in a 1280px viewport.
  //
  // Keyed on the tab id, not on `rightPanelOpen`, so collapsing the panel by
  // hand afterwards still works: this only fires when a *different* terminal
  // becomes active.
  const lastActiveTerminalTabRef = useRef<string | null>(null);
  useEffect(() => {
    const terminalTabId = activeFileTab?.kind === "terminal" ? activeFileTab.id : null;
    if (terminalTabId && terminalTabId !== lastActiveTerminalTabRef.current) {
      setRightPanelOpen(true);
    }
    lastActiveTerminalTabRef.current = terminalTabId;
  }, [activeFileTab]);
  const windowTitle = activeCwdName ? `${activeCwdName} - omp-web` : "omp-web";

  useEffect(() => {
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [windowTitle]);

  const sidebarContent = (
    <>
      <SessionSidebar
        selectedSessionId={selectedSession?.id ?? null}
        optimisticSession={selectedSession}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        refreshKey={sessionList.refreshKey}
        onSessionDeleted={handleSessionDeleted}
        selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
        onCwdChange={handleCwdChange}
        onBackgroundTaskDone={handleBackgroundTaskDone}
        onOpenMachinesSettings={() => { setSettingsInitialSection("machines"); setSettingsConfigOpen(true); }}
        sidebarMode={effectiveSidebarMode}
        onSidebarModeChange={handleSidebarModeChange}
        isMobile={isMobile}
      />
      <div style={{ padding: "0 8px", flexShrink: 0 }}>
        <OmpVersionBadge />
      </div>
      <div style={{ padding: "8px", flexShrink: 0, display: "flex", gap: 8 }}>
        <button
          onClick={openModelsSettings}
          title={translate("common.settings")}
          style={{
            flex: 1, height: 34, display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
            background: "none", border: "1px solid var(--border)", borderRadius: 9,
            color: "var(--text-muted)", cursor: "pointer", fontSize: 12,
            fontFamily: "var(--font-mono)", transition: "background 0.12s, color 0.12s, border-color 0.12s",
          }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; e.currentTarget.style.borderColor = "var(--text-dim)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; e.currentTarget.style.borderColor = "var(--border)"; }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21h-4v-.09A1.7 1.7 0 0 0 8.5 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1 1.7 1.7 0 0 0-1.1-.4H3v-4h.09A1.7 1.7 0 0 0 4.6 8.5a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6 1.7 1.7 0 0 0 .4-1.1V3h4v.09A1.7 1.7 0 0 0 15.5 4.6a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9c.12.39.33.74.6 1 .3.28.69.42 1.1.4h.09v4h-.09A1.7 1.7 0 0 0 19.4 15Z" />
          </svg>
          {translate("common.settings")}
        </button>
        {isAdminUser && (
          <button
            onClick={() => setServiceControlOpen(true)}
            title="Service restart / upgrade"
            aria-label="Service restart / upgrade"
            style={{
              width: 44, height: 34, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
              background: "none", border: "1px solid var(--border)", borderRadius: 9,
              color: "var(--text-muted)", cursor: "pointer", fontSize: 12,
              fontFamily: "var(--font-mono)", transition: "background 0.12s, color 0.12s, border-color 0.12s",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; e.currentTarget.style.borderColor = "var(--text-dim)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; e.currentTarget.style.borderColor = "var(--border)"; }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
              <path d="M21 3v5h-5" />
            </svg>
          </button>
        )}
      </div>
    </>
  );

  return (
    <>
    <style>{`
      @keyframes session-info-pop {
        0% {
          opacity: 0;
          transform: translateY(-24px);
          filter: blur(6px);
          box-shadow: 0 2px 8px rgba(0,0,0,0);
        }
        55% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: color-mix(in srgb, var(--accent) 8%, var(--bg-panel));
          box-shadow: 0 18px 44px rgba(37,99,235,0.16);
        }
        100% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: var(--bg-panel);
          box-shadow: 0 10px 28px rgba(0,0,0,0.10);
        }
      }
      @keyframes session-info-light-wash {
        0% {
          opacity: 0;
          transform: translateX(-110%) skewX(-16deg);
        }
        24% {
          opacity: 0.42;
        }
        100% {
          opacity: 0;
          transform: translateX(115%) skewX(-16deg);
        }
      }
      .session-info-popover {
        position: relative;
        overflow: hidden;
        transform-origin: top right;
        animation: session-info-pop 360ms ease-out both;
        will-change: transform, opacity, filter, background, box-shadow;
      }
      .session-info-popover::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 44%;
        pointer-events: none;
        background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 24%, transparent), transparent);
        animation: session-info-light-wash 620ms ease-out both;
      }
      @media (prefers-reduced-motion: reduce) {
        .session-info-popover,
        .session-info-popover::after {
          animation: none;
        }
      }
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(calc(-100% - env(safe-area-inset-left)));
          box-shadow: none;
        }
      }
    `}</style>
    <div style={{
      display: "flex",
      width: "100%",
      height: "var(--app-viewport-height, 100dvh)",
      paddingLeft: "env(safe-area-inset-left)",
      paddingRight: "env(safe-area-inset-right)",
      overflow: "hidden",
      background: "var(--bg)",
    }}>
      {/* Mobile overlay backdrop */}
      <div
        className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        onClick={() => setSidebarOpen(false)}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "rgba(0,0,0,0.4)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity 0.25s ease",
        }}
      />

      {/* Left sidebar */}
      <div
        ref={effectiveSidebarMode === "table" ? sidebarResizer.panelRef : undefined}
        id="session-sidebar"
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarResizer.isResizing ? " sidebar-resizing" : ""}`}
        style={{
          "--sidebar-width": `${effectiveSidebarWidth}px`,
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
          zIndex: 200,
        } as React.CSSProperties}
      >
        {sidebarContent}
      </div>
      {sidebarOpen && effectiveSidebarMode === "table" && (
        <div
          {...sidebarResizer.separatorProps}
          aria-controls="session-sidebar"
          className={`panel-resize-handle sidebar-resize-handle${sidebarResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="sidebar"
          title={`${translate("layout.resizeSidebar")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Center: chat */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        {/* Top bar with sidebar toggle */}
        <div ref={topBarRef} style={{ display: "flex", alignItems: "center", flexShrink: 0, borderBottom: "1px solid var(--border)", height: "calc(36px + env(safe-area-inset-top))", paddingTop: "env(safe-area-inset-top)", background: "var(--bg-panel)" }}>
          <button
            onClick={handleSidebarToggle}
             title={sidebarOpen ? translate("sidebar.hide") : translate("sidebar.show")}
             aria-label={sidebarOpen ? translate("sidebar.hide") : translate("sidebar.show")}
            style={{
              display: "flex", alignItems: "center", justifyContent: "center",
              width: TOP_BAR_ICON_BUTTON_SIZE, height: TOP_BAR_ICON_BUTTON_SIZE, padding: 0,
              background: "none", border: "none", borderRight: "1px solid var(--border)",
              color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, transition: "color 0.12s",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
          >
            {sidebarOpen ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" />
              </svg>
            )}
          </button>
          <button
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              toggleTheme({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
            }}
            title={translate(themeLabelKey)}
            aria-label={translate(themeLabelKey)}
            style={{
              display: "flex", alignItems: "center", justifyContent: "center",
              width: TOP_BAR_ICON_BUTTON_SIZE, height: TOP_BAR_ICON_BUTTON_SIZE, padding: 0,
              background: "none", border: "none", borderRight: "1px solid var(--border)",
              color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, transition: "color 0.12s",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
          >
            {preference === "light" ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="5" />
                <line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" />
                <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
                <line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" />
                <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" /><line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
              </svg>
            ) : preference === "dark" ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <line x1="8" y1="21" x2="16" y2="21" />
                <line x1="12" y1="17" x2="12" y2="21" />
              </svg>
            )}
           </button>
           <button
             ref={languageBtnRef}
             type="button"
             onClick={() => toggleTopPanel("language")}
             title={translate("common.language")}
             aria-label={translate("common.language")}
             aria-haspopup="menu"
             aria-expanded={activeTopPanel === "language"}
             aria-pressed={activeTopPanel === "language"}
             style={{
               display: "flex", alignItems: "center", justifyContent: "center",
               width: TOP_BAR_ICON_BUTTON_SIZE, height: TOP_BAR_ICON_BUTTON_SIZE, padding: 0,
               background: activeTopPanel === "language" ? "var(--bg-selected)" : "none",
               border: "none", borderRight: "1px solid var(--border)",
               color: activeTopPanel === "language" ? "var(--text)" : "var(--text-muted)",
               cursor: "pointer", flexShrink: 0, transition: "color 0.12s",
             }}
             onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
             onMouseLeave={(e) => {
               e.currentTarget.style.color = activeTopPanel === "language" ? "var(--text)" : "var(--text-muted)";
             }}
           >
             <svg
               width="16"
               height="16"
               viewBox="0 0 24 24"
               fill="none"
               stroke="currentColor"
               strokeWidth="1.8"
               strokeLinecap="round"
               strokeLinejoin="round"
               aria-hidden="true"
             >
               <path d="m5 8 6 6" />
               <path d="m4 14 6-6 2-3" />
               <path d="M2 5h12" />
               <path d="M7 2h1" />
               <path d="m22 22-5-10-5 10" />
               <path d="M14 18h6" />
             </svg>
           </button>
          {showChat && projectTrust?.requiresTrust && !projectTrust.trusted && (
            <button
              type="button"
              onClick={() => {
                setProjectTrustError(null);
                setProjectTrustDialogOpen(true);
              }}
              title={translate("trust.resourcesNotLoaded")}
              aria-label={translate("trust.resourcesNotLoaded")}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                height: "100%",
                padding: isMobile ? "0 10px" : "0 12px",
                background: "none",
                border: "none",
                borderRight: "1px solid var(--border)",
                color: "#d97706",
                cursor: "pointer",
                flexShrink: 0,
                fontSize: 11,
                whiteSpace: "nowrap",
              }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
                <path d="M12 8v4" />
                <path d="M12 16h.01" />
              </svg>
              {!isMobile && <span>{translate("trust.resourcesNotLoaded")}</span>}
            </button>
          )}
          {showChat && (
            <div style={{ display: "flex", alignItems: "stretch", height: "100%" }}>
              <button
                onClick={handleViewFullHistory}
                disabled={!selectedSession}
                 title={selectedSession ? translate("history.full") : translate("history.unsaved")}
                 aria-label={translate("history.full")}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  height: "100%",
                  padding: "0 12px",
                  background: "none",
                  border: "none",
                  borderTop: "2px solid transparent",
                  borderRight: "1px solid var(--border)",
                  color: selectedSession ? "var(--text-muted)" : "var(--text-dim)",
                  cursor: selectedSession ? "pointer" : "not-allowed",
                  opacity: selectedSession ? 1 : 0.45,
                  flexShrink: 0,
                  fontSize: 11,
                  whiteSpace: "nowrap",
                  transition: "color 0.1s, background 0.1s, opacity 0.1s",
                }}
                onMouseEnter={(e) => {
                  if (!selectedSession) return;
                  e.currentTarget.style.color = "var(--text)";
                  e.currentTarget.style.background = "var(--bg-hover)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = selectedSession ? "var(--text-muted)" : "var(--text-dim)";
                  e.currentTarget.style.background = "none";
                }}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{
                    color: selectedSession ? "var(--text-muted)" : "var(--text-dim)",
                    flexShrink: 0,
                  }}
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                  <path d="M3 3v5h5" />
                  <path d="M12 7v5l3 2" />
                </svg>
                 {!isMobile && <span>{translate("history.label")}</span>}
              </button>
              {(() => {
                const hasMessages = Boolean(selectedSession && (sessionStats?.userMessages ?? 0) > 0);
                const disabled = !selectedSession || selectedSession.transient || !hasMessages || autoNameStatus.kind === "naming";
                const isSuccess = autoNameStatus.kind === "success";
                const isError = autoNameStatus.kind === "error";
                const label = autoNameStatus.kind === "naming"
                   ? translate("title.generating")
                    : isSuccess
                    ? translate("title.updated")
                    : isError
                      ? translate("title.failed")
                      : translate("title.generate");
                const title = !selectedSession || selectedSession.transient
                   ? translate("title.unsaved")
                   : !hasMessages
                     ? translate("title.noMessages")
                     : isError
                       ? autoNameStatus.message
                       : translate("title.generateSession");

                return (
                  <button
                    type="button"
                    onClick={() => void handleAutoName()}
                    disabled={disabled}
                    title={title}
                    aria-label={label}
                    style={{
                      display: "flex", alignItems: "center", gap: 6,
                      height: "100%", padding: "0 12px",
                      background: "none", border: "none",
                      borderTop: "2px solid transparent",
                      borderRight: "1px solid var(--border)",
                      color: isError ? "#dc2626" : isSuccess ? "var(--accent)" : disabled ? "var(--text-dim)" : "var(--text-muted)",
                      cursor: disabled ? "not-allowed" : "pointer",
                      opacity: disabled && autoNameStatus.kind !== "naming" ? 0.45 : 1,
                      flexShrink: 0, fontSize: 11, whiteSpace: "nowrap",
                      transition: "color 0.1s, background 0.1s, opacity 0.1s",
                    }}
                    onMouseEnter={(e) => {
                      if (disabled) return;
                      e.currentTarget.style.color = isError ? "#dc2626" : "var(--text)";
                      e.currentTarget.style.background = "var(--bg-hover)";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color = isError ? "#dc2626" : isSuccess ? "var(--accent)" : disabled ? "var(--text-dim)" : "var(--text-muted)";
                      e.currentTarget.style.background = "none";
                    }}
                  >
                    {autoNameStatus.kind === "naming" ? (
                      <svg className="animate-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                        <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      </svg>
                    ) : isSuccess ? (
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    ) : (
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m15 4 5 5L7 22l-5-5Z" />
                        <path d="m14 5 5 5" />
                        <path d="M6 4V2M5 3H3M19 19v3M17.5 20.5h3" />
                      </svg>
                    )}
                    {!isMobile && <span>{label}</span>}
                  </button>
                );
              })()}
              <BranchNavigator
                tree={branchTree}
                activeLeafId={branchActiveLeafId}
                onLeafChange={handleBranchLeafChange}
                inline
                compact={isMobile}
                containerRef={topBarRef}
                open={activeTopPanel === "branches"}
                onToggle={() => toggleTopPanel("branches")}
                hasSession
              />
              <button
                onClick={() => toggleTopPanel("files")}
                title={translate("files.toggle")}
                aria-label={translate("files.toggle")}
                aria-haspopup="true"
                aria-expanded={activeTopPanel === "files"}
                aria-pressed={activeTopPanel === "files"}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  height: "100%", padding: "0 12px",
                  background: activeTopPanel === "files" ? "var(--bg-selected)" : "none",
                  border: "none",
                  borderTop: activeTopPanel === "files" ? "2px solid var(--accent)" : "2px solid transparent",
                  borderRight: "1px solid var(--border)",
                  cursor: "pointer",
                  color: activeTopPanel === "files" ? "var(--text)" : "var(--text-muted)",
                  fontSize: 11, whiteSpace: "nowrap", transition: "color 0.1s, background 0.1s",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = activeTopPanel === "files" ? "var(--text)" : "var(--text-muted)"; }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: activeTopPanel === "files" ? "var(--accent)" : "var(--text-dim)", flexShrink: 0 }}>
                  <path d="M4 4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8L12 4Z" />
                </svg>
                 {!isMobile && <span>{translate("files.toggle")}</span>}
              </button>
              <button
                ref={systemBtnRef}
                onClick={() => {
                  if (isAdminUser) { setActiveTopPanel(null); setSettingsInitialSection("prompts"); setSettingsPromptView("current"); setSettingsConfigOpen(true); }
                  else toggleTopPanel("system");
                }}
                 title={translate("system.prompt")}
                 aria-label={translate("system.prompt")}
                aria-pressed={activeTopPanel === "system"}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  height: "100%", padding: "0 12px",
                  background: activeTopPanel === "system" ? "var(--bg-selected)" : "none",
                  border: "none",
                  borderTop: activeTopPanel === "system" ? "2px solid var(--accent)" : "2px solid transparent",
                  borderRight: "1px solid var(--border)",
                  cursor: "pointer",
                  color: activeTopPanel === "system" ? "var(--text)" : "var(--text-muted)",
                  fontSize: 11, whiteSpace: "nowrap", transition: "color 0.1s, background 0.1s",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = activeTopPanel === "system" ? "var(--text)" : "var(--text-muted)"; }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: systemPrompt ? "var(--accent)" : "var(--text-dim)", flexShrink: 0 }}>
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="8" y1="13" x2="16" y2="13" />
                  <line x1="8" y1="17" x2="13" y2="17" />
                </svg>
                 {!isMobile && <span>{translate("system.label")}</span>}
              </button>
            </div>
          )}
          {/* Session stats — right-aligned in top bar */}
          {showChat && (sessionStats || contextUsage) && (() => {
             const tokens = sessionStats?.tokens;
            const c = sessionStats?.cost ?? 0;
            const fmt = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
            const costStr = c > 0 ? (c >= 0.01 ? `$${c.toFixed(2)}` : `<$0.01`) : null;

            let ctxColor = "var(--text-muted)";
            let ctxStr: string | null = null;
            if (contextUsage?.contextWindow) {
              const pct = contextUsage.percent;
              if (pct !== null && pct > 90) ctxColor = "#ef4444";
              else if (pct !== null && pct > 70) ctxColor = "rgba(234,179,8,0.95)";
              const used = contextUsage.tokens !== null ? fmt(contextUsage.tokens) : "?";
              ctxStr = pct !== null
                ? `${pct.toFixed(0)}% · ${used}/${fmt(contextUsage.contextWindow)}`
                : `? · ${used}/${fmt(contextUsage.contextWindow)}`;
            }

            const tooltipParts: string[] = [];
             if (tokens) {
               tooltipParts.push(`in: ${tokens.input.toLocaleString(locale)}`);
               tooltipParts.push(`out: ${tokens.output.toLocaleString(locale)}`);
               tooltipParts.push(`cache read: ${tokens.cacheRead.toLocaleString(locale)}`);
               tooltipParts.push(`cache write: ${tokens.cacheWrite.toLocaleString(locale)}`);
              if (c > 0) tooltipParts.push(`cost: $${c.toFixed(4)}`);
            }
            if (contextUsage?.contextWindow) {
              const pct = contextUsage.percent;
              tooltipParts.push(`context: ${contextUsage.tokens !== null ? contextUsage.tokens.toLocaleString(locale) : "?"} / ${contextUsage.contextWindow.toLocaleString(locale)} tokens (${pct !== null ? pct.toFixed(1) + "%" : "unknown"})`);
            }
            const tooltip = tooltipParts.join("  |  ");

            return (
              <button
                type="button"
                onClick={() => toggleTopPanel("session")}
               title={tooltip || translate("session.title")}
                 aria-label={translate("session.title")}
                aria-pressed={activeTopPanel === "session"}
                style={{
                  marginLeft: "auto",
                  display: "flex", alignItems: "center", gap: 10,
                  paddingLeft: 12,
                  paddingRight: rightPanelOpen ? 12 : 48,
                  height: "100%",
                  background: activeTopPanel === "session" ? "var(--bg-selected)" : "none",
                  border: "none",
                  borderTop: activeTopPanel === "session" ? "2px solid var(--accent)" : "2px solid transparent",
                  fontSize: 11, color: "var(--text-muted)",
                  whiteSpace: "nowrap", cursor: "pointer",
                  fontVariantNumeric: "tabular-nums",
                  transition: "color 0.1s, background 0.1s",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = activeTopPanel === "session" ? "var(--text)" : "var(--text-muted)"; }}
              >
                {isMobile && (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" />
                  </svg>
                )}
                 {!isMobile && tokens && tokens.input > 0 && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="5" y1="8.5" x2="5" y2="1.5" /><polyline points="2 4 5 1.5 8 4" />
                    </svg>
                     {fmt(tokens.input)}
                  </span>
                )}
                 {!isMobile && tokens && tokens.output > 0 && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" />
                    </svg>
                     {fmt(tokens.output)}
                  </span>
                )}
                 {!isMobile && tokens && tokens.cacheRead > 0 && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M8.5 5a3.5 3.5 0 1 1-1-2.45" /><polyline points="6.5 1.5 8.5 2.5 7.5 4.5" />
                    </svg>
                     {fmt(tokens.cacheRead)}
                  </span>
                )}
                {!isMobile && costStr && (
                  <span style={{ display: "flex", alignItems: "center", color: "var(--text)", fontWeight: 500 }}>
                    {costStr}
                  </span>
                )}
                {ctxStr && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4, color: ctxColor }}>
                    <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M1 9 L1 5 Q1 1 5 1 Q9 1 9 5 L9 9" /><line x1="1" y1="9" x2="9" y2="9" />
                    </svg>
                    {ctxStr}
                  </span>
                )}
              </button>
            );
          })()}
          {/* Top panel dropdown — shared, only one active at a time */}
          {activeTopPanel && activeTopPanel !== "files" && topPanelPos && (
            <div style={{
              position: "fixed",
              top: topPanelPos.top,
              left: topPanelPos.left,
              width: topPanelPos.width,
              maxHeight: `calc(100dvh - ${topPanelPos.top}px)`,
              overflowY: "auto",
              zIndex: 500,
            }}>
              {activeTopPanel === "language" && (
                <div
                  role="menu"
                  aria-label={translate("common.language")}
                  style={{
                    background: "var(--bg-panel)",
                    borderLeft: "1px solid var(--border)",
                    borderRight: "1px solid var(--border)",
                    borderBottom: "1px solid var(--border)",
                    overflow: "hidden",
                    padding: 4,
                  }}
                >
                  {supportedLocales.map((plugin) => (
                    <button
                      key={plugin.id}
                      type="button"
                      onClick={() => {
                        setLocale(plugin.id as typeof locale);
                        setActiveTopPanel(null);
                      }}
                      role="menuitemradio"
                      aria-checked={locale === plugin.id}
                      style={{
                        display: "flex", alignItems: "center",
                        width: "100%", height: 34, padding: "0 10px",
                        border: "none", borderRadius: 4,
                        background: locale === plugin.id ? "var(--bg-selected)" : "transparent",
                        color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 12,
                        transition: "background 0.1s",
                      }}
                      onMouseEnter={(e) => {
                        if (locale !== plugin.id) e.currentTarget.style.background = "var(--bg-hover)";
                      }}
                      onMouseLeave={(e) => {
                        if (locale !== plugin.id) e.currentTarget.style.background = "transparent";
                      }}
                    >
                      <span>{plugin.label}</span>
                    </button>
                  ))}
                </div>
              )}
              {activeTopPanel === "system" && (
                <div style={{
                  background: "var(--bg-panel)",
                  borderBottom: "1px solid var(--border)",
                }}>
                  {systemPrompt ? (
                    <div style={{
                      maxHeight: "min(600px, 75vh)",
                      overflowY: "auto",
                      padding: "12px 16px",
                      color: "var(--text-muted)",
                      fontSize: 12,
                      lineHeight: 1.6,
                      whiteSpace: "pre-wrap",
                      fontFamily: "var(--font-mono)",
                    }}>
                      {systemPrompt}
                    </div>
                  ) : systemPrompt === "" ? (
                    <div style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                       {translate("system.empty")}
                    </div>
                  ) : (
                    <div style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                       {translate("system.load")}
                    </div>
                  )}
                </div>
              )}
              {activeTopPanel === "session" && (
                <div className="session-info-popover" style={{
                  background: "var(--bg-panel)",
                  borderBottom: "1px solid var(--border)",
                  boxShadow: "0 10px 28px rgba(0,0,0,0.10)",
                  padding: "12px 16px",
                }}>
                  {sessionStats ? (() => {
                    const formatDuration = (ms: number) => {
                      if (ms <= 0) return "0s";
                      const totalSec = Math.floor(ms / 1000);
                      const h = Math.floor(totalSec / 3600);
                      const m = Math.floor((totalSec % 3600) / 60);
                      const s = totalSec % 60;
                      if (h > 0) return `${h}h ${m}m`;
                      if (m > 0) return `${m}m ${s}s`;
                      return `${s}s`;
                    };
                    const totalActiveMs = sessionStats.totalActiveMs ?? 0;
                    const sessionRows = [
                       ...(sessionStats.sessionName ? [{ label: translate("session.name"), value: sessionStats.sessionName, copyField: null }] : []),
                       { label: translate("session.file"), value: sessionStats.sessionFile ?? translate("session.inMemory"), copyField: "file" as const },
                       { label: translate("session.id"), value: sessionStats.sessionId, copyField: "id" as const },
                       ...(totalActiveMs > 0 ? [{ label: translate("session.totalActive"), value: formatDuration(totalActiveMs), copyField: null }] : []),
                    ];
                    const messageRows = [
                       [translate("session.user"), sessionStats.userMessages.toLocaleString(locale)],
                       [translate("session.assistant"), sessionStats.assistantMessages.toLocaleString(locale)],
                       [translate("session.toolCalls"), sessionStats.toolCalls.toLocaleString(locale)],
                       [translate("session.toolResults"), sessionStats.toolResults.toLocaleString(locale)],
                       [translate("session.total"), sessionStats.totalMessages.toLocaleString(locale)],
                    ];
                    const tokenRows = [
                       [translate("session.input"), sessionStats.tokens.input.toLocaleString(locale)],
                       [translate("session.output"), sessionStats.tokens.output.toLocaleString(locale)],
                       ...(sessionStats.tokens.cacheRead > 0 ? [[translate("session.cacheRead"), sessionStats.tokens.cacheRead.toLocaleString(locale)]] : []),
                       ...(sessionStats.tokens.cacheWrite > 0 ? [[translate("session.cacheWrite"), sessionStats.tokens.cacheWrite.toLocaleString(locale)]] : []),
                       [translate("session.total"), sessionStats.tokens.total.toLocaleString(locale)],
                    ];
                    const ctx = contextUsage ?? sessionStats.contextUsage;
                    const formatCompact = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
                    const extraTokenRows = [
                       ...(sessionStats.cost > 0 ? [[translate("session.cost"), `$${sessionStats.cost.toFixed(4)}`]] : []),
                       ...(ctx?.contextWindow ? [[translate("session.context"), `${ctx.tokens !== null ? formatCompact(ctx.tokens) : "?"} / ${formatCompact(ctx.contextWindow)}${ctx.percent !== null ? ` · ${ctx.percent.toFixed(1)}%` : ""}`]] : []),
                       // Cache hit rate = cache reads / (input + cache writes + cache reads) — the denominator covers all input-class tokens.
                       ...(sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite > 0 && sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite + sessionStats.tokens.input > 0
                         ? [[translate("session.cacheHitRate"), `${(sessionStats.tokens.cacheRead / (sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite + sessionStats.tokens.input) * 100).toFixed(1)}%`]]
                         : []),
                    ];
                    const section = (
                      title: string,
                      sectionRows: string[][],
                      valueAlign: "left" | "right" = "left",
                      compact = false,
                    ) => (
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{title}</div>
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: compact ? "max-content max-content" : "auto minmax(0, 1fr)",
                            columnGap: compact ? 14 : 12,
                            rowGap: 4,
                            justifyContent: compact ? "start" : undefined,
                          }}>
                            {sectionRows.map(([label, value]) => (
                              <div key={`${title}:${label}`} style={{ display: "contents" }}>
                                <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{label}</div>
                                <div style={{
                                  color: "var(--text-muted)",
                                  minWidth: 0,
                                  overflowWrap: compact ? "normal" : "anywhere",
                                  textAlign: valueAlign,
                                  whiteSpace: valueAlign === "right" ? "nowrap" : "normal",
                                }}>{value}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    const copyButton = (field: SessionCopyField, value: string) => {
                      const copied = copiedSessionField === field;
                      return (
                        <button
                          type="button"
                           title={copied ? translate("session.copied") : translate(field === "file" ? "session.copyFile" : "session.copyId")}
                          onClick={() => handleCopySessionField(field, value)}
                          style={{
                            alignSelf: "start",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            width: 22,
                            height: 22,
                            marginTop: -2,
                            color: copied ? "var(--accent)" : "var(--text-dim)",
                            background: "transparent",
                            border: "1px solid var(--border)",
                            borderRadius: 4,
                            cursor: "pointer",
                            flex: "0 0 auto",
                            transition: "color 0.12s, border-color 0.12s, background 0.12s",
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.color = "var(--accent)";
                            e.currentTarget.style.borderColor = "var(--accent)";
                            e.currentTarget.style.background = "var(--bg-hover)";
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.color = copied ? "var(--accent)" : "var(--text-dim)";
                            e.currentTarget.style.borderColor = "var(--border)";
                            e.currentTarget.style.background = "transparent";
                          }}
                        >
                          {copied ? (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                        </button>
                      );
                    };
                    const sessionInfoSection = (
                      <div style={{ minWidth: 0 }}>
                         <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{translate("session.infoSection")}</div>
                        <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", columnGap: 12, rowGap: 8, alignItems: "start" }}>
                          {sessionRows.map((row) => (
                            <div key={`session-info:${row.label}`} style={{ display: "contents" }}>
                              <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{row.label}</div>
                              <div style={{
                                color: "var(--text-muted)",
                                minWidth: 0,
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                whiteSpace: "normal",
                              }}>{row.value}</div>
                              <div>{row.copyField ? copyButton(row.copyField, row.value) : null}</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    );

                    return (
                      <div style={{
                        display: "grid",
                        gridTemplateColumns: isMobile
                          ? "1fr"
                          : "minmax(360px, 1.7fr) minmax(140px, 0.55fr) minmax(190px, 0.75fr)",
                        gap: isMobile ? 16 : 24,
                        fontSize: 12,
                        lineHeight: 1.5,
                        fontFamily: "var(--font-mono)",
                      }}>
                        {sessionInfoSection}
                         {section(translate("session.messages"), messageRows)}
                         {section(translate("session.tokens"), [...tokenRows, ...extraTokenRows], "right", true)}
                      </div>
                    );
                  })() : (
                    <div style={{ fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                       {translate("session.load")}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {/* Files panel — reuses the same anchor-rect/ResizeObserver
              positioning, but at a lower z-index than the fixed top-right
              terminal/panel-toggle cluster (300) it can visually overlap. */}
          {activeTopPanel === "files" && topPanelPos && (
            <div style={{
              position: "fixed",
              top: topPanelPos.top,
              left: topPanelPos.left,
              width: topPanelPos.width,
              maxHeight: `calc(100dvh - ${topPanelPos.top}px)`,
              overflow: "hidden",
              zIndex: 250,
              background: "var(--bg-panel)",
              borderBottom: "1px solid var(--border)",
              display: "flex",
              flexDirection: "column",
            }}>
              <div style={{ display: "flex", alignItems: "center", flexShrink: 0, borderBottom: "1px solid var(--border)" }}>
                <div style={{
                  flex: 1, padding: "6px 10px",
                  color: "var(--text-muted)", fontSize: 11, fontWeight: 600,
                  letterSpacing: "0.05em", textTransform: "uppercase",
                }}>
                  {translate("files.explorer")}
                </div>
                {changesCount > 0 && (
                  <ToolbarIconButton
                    onClick={() => setChangesCollapsed((v) => !v)}
                    title={translate("sidebar.changedFiles", { count: changesCount })}
                    ariaPressed={!changesCollapsed}
                    color={changesCollapsed ? "var(--text-dim)" : "var(--accent)"}
                    background={changesCollapsed ? "none" : "var(--bg-selected)"}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M3 12h6" />
                      <path d="M15 12h6" />
                    </svg>
                  </ToolbarIconButton>
                )}
                <ToolbarIconButton
                  onClick={() => fileExplorerRef.current?.openUploadPicker()}
                  disabled={explorerUploadBusy}
                  title={translate("sidebar.uploadFilesTitle")}
                  color="var(--text-dim)"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <path d="m17 8-5-5-5 5" />
                    <path d="M12 3v12" />
                  </svg>
                </ToolbarIconButton>
                <ToolbarIconButton
                  onClick={() => {
                    handleExplorerRefresh();
                    setExplorerRefreshDone(true);
                    if (explorerRefreshTimerRef.current) clearTimeout(explorerRefreshTimerRef.current);
                    explorerRefreshTimerRef.current = setTimeout(() => setExplorerRefreshDone(false), 2000);
                  }}
                  title={translate("sidebar.refreshExplorer")}
                  skipHover={explorerRefreshDone}
                  color={explorerRefreshDone ? "#4ade80" : "var(--text-dim)"}
                  background={explorerRefreshDone ? "rgba(74,222,128,0.18)" : "none"}
                  marginRight={6}
                >
                  {explorerRefreshDone ? (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                      <path d="M3 3v5h5" />
                    </svg>
                  )}
                </ToolbarIconButton>
              </div>
              <div style={{ overflowY: "auto", overflowX: "hidden" }}>
                {explorerCwd ? (
                  <FileExplorer
                    ref={fileExplorerRef}
                    cwd={explorerCwd}
                    onOpenFile={handleOpenFile}
                    refreshKey={explorerRefreshKey}
                    onAtMention={handleAtMention}
                    onAtMentions={handleAtMentions}
                    onUploadBusyChange={setExplorerUploadBusy}
                    changesCollapsed={changesCollapsed}
                    onChangesCountChange={setChangesCount}
                  />
                ) : (
                  <div style={{ padding: "10px 16px", fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                    {translate("files.selectSession")}
                  </div>
                )}
              </div>
            </div>
          )}

        </div>

        {/* Chat content */}
        <div className="chat-content-layout">
          <div className="chat-session-column">
          {showChat ? (
            <ChatWindow
              key={sessionKey}
              session={selectedSession}
              newSessionCwd={effectiveNewSessionCwd}
              onAgentEnd={handleAgentEnd}
              onAttentionNeeded={handleAttentionNeeded}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              onSessionRenamed={handleSessionRenamed}
              modelsRefreshKey={modelsRefreshKey}
              chatInputRef={chatInputRef}
              onBranchDataChange={handleBranchDataChange}
              onSystemPromptChange={handleSystemPromptChange}
              onSessionStatsChange={handleSessionStatsChange}
              onSessionStatsPanelOpen={openSessionStatsPanel}
              onContextUsageChange={handleContextUsageChange}
              onSubagentsChange={setSubagents}
              providerStatus={providerStatus}
              onRefreshProviderStatus={refreshProviderStatus}
              providerStatusRefreshing={providerStatusRefreshing}
              usageDisplay={usageDisplay}
              onOpenModels={openModelsSettings}
              onOpenFile={handleOpenLinkedFile}
              onSideDialogChange={handleSideDialogChange}
              onRespondSideDialog={handleRespondSideDialog}
              onRevealSideDialog={handleRevealSideDialog}
              soundEnabled={soundEnabled}
              onSoundToggle={onSoundToggle}
              playDoneSound={playDoneSound}
              unlockAudio={unlockAudio}
            />
          ) : showPlaceholder ? (
            activeCwd ? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 15 }}>
                 {translate("workspace.selectSession")}
              </div>
            ) : (
              <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
                  <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
                </svg>
                <div>
                   <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>{translate("workspace.getStarted")}</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>{translate("workspace.selectProject")}<br />
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>{translate("workspace.addModels")}
                  </div>
                </div>
              </div>
            )
          ) : null}
          </div>
        </div>
      </div>

      <div
        aria-hidden="true"
        className={`right-panel-overlay-backdrop${rightPanelOpen ? " is-open" : ""}`}
        onClick={() => setRightPanelOpen(false)}
      />
      {rightPanelOpen && (
        <div
          {...rightPanelResizer.separatorProps}
          aria-controls="file-panel"
          className={`panel-resize-handle right-panel-resize-handle${rightPanelResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="right-panel"
          title={`${translate("layout.resizeFilePanel")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Right panel: file viewer — always mounted, width animated via CSS */}
      <div
        ref={rightPanelResizer.panelRef}
        id="file-panel"
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${rightPanelResizer.isResizing ? " right-panel-resizing" : ""}`}
        style={{
          "--right-panel-width": `${rightPanelResizer.width}px`,
          display: "flex",
          flexDirection: "column",
          borderLeft: "1px solid var(--border)",
          background: "var(--bg)",
        } as React.CSSProperties}
      >
        {/* Right panel tab bar */}
        {/* paddingRight reserves the fixed top-right cluster's footprint. That
            cluster is `position: fixed; z-index: 300` over this exact corner, so
            anything right-aligned in this row is otherwise covered
            pixel-for-pixel and swallows the click — the #3 defect, which the
            terminal zoom buttons reproduced immediately (measured: the `+`
            button ran to x=1291 in a 1280px viewport, 11px of it under the
            cluster and the rest off-screen).

            The literal comment above is asserted by
            components/MobilePwaLayout.test.mjs, which pins the safe-area
            contract for this row — keep it verbatim. */}
        <div style={{
          display: "flex",
          alignItems: "center",
          flexShrink: 0,
          height: "calc(36px + env(safe-area-inset-top))",
          paddingTop: "env(safe-area-inset-top)",
          paddingRight: `calc(env(safe-area-inset-right) + ${terminalsEnabled && activeCwd ? 72 : 36}px)`,
          background: "var(--bg-panel)",
          borderBottom: "1px solid var(--border)",
        }}>
          <div style={{ flex: 1, overflow: "hidden" }}>
            <TabBar
              tabs={fileTabs}
              activeTabId={activeFileTabId ?? ""}
              onSelectTab={setActiveFileTabId}
              onCloseTab={handleCloseFileTab}
            />
          </div>

          {activeFileTab?.kind === "terminal" && (
            <div style={{ display: "flex", alignItems: "center", gap: 2, marginRight: 8, flexShrink: 0 }}>
              {([["−", -1, "terminal.fontSmaller"], ["+", 1, "terminal.fontLarger"]] as const).map(
                ([glyph, step, labelKey]) => (
                  <button
                    key={labelKey}
                    onClick={() => adjustTerminalFontSize(step)}
                    title={`${translate(labelKey)} (${terminalFontSize}px)`}
                    aria-label={translate(labelKey)}
                    style={{
                      display: "flex", alignItems: "center", justifyContent: "center",
                      width: 22, height: 22, padding: 0,
                      background: "transparent", border: "none", borderRadius: 4,
                      color: "var(--text-dim)", cursor: "pointer",
                      fontSize: 13, lineHeight: 1, fontFamily: "var(--font-mono)",
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; }}
                  >
                    {glyph}
                  </button>
                ),
              )}
            </div>
          )}
        </div>

        {/* File content */}
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden", paddingBottom: "env(safe-area-inset-bottom)" }}>
          {(activeFileTab?.kind === "ask" || activeFileTab?.kind === "plan") ? (
            surfaceRequest && activeFileTab.askRequestId === surfaceRequest.id ? (
              isMobile ? (
                <button type="button" onClick={handleRevealSideDialog} style={{ margin: 16, padding: "8px 12px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", color: "var(--accent)", cursor: "pointer" }}>
                  {translate("chat.openQuestion")}
                </button>
              ) : surfaceRequest.method === "plan_review" ? (
                <PlanReviewContent key={surfaceRequest.id} variant="panel" request={surfaceRequest} onRespond={(response) => respondToSurface(surfaceRequest, response)} />
              ) : (
                <AskDialogContent key={surfaceRequest.id} variant="panel" request={surfaceRequest} onRespond={(response) => respondToSurface(surfaceRequest, response)} />
              )
            ) : activeSurfaceReceipt ? (
              <div data-testid={activeSurfaceReceipt.request.method === "plan_review" ? "plan-receipt" : "ask-receipt"} style={{ height: "100%", overflowY: "auto", padding: 16 }}>
                <div role="status" style={{ marginBottom: 16, color: "var(--accent)", fontSize: 13, fontWeight: 600 }}>
                  {translate(activeSurfaceReceipt.status === "answered" ? "chat.answered" : "chat.questionCancelled")}
                </div>
                {activeSurfaceReceipt.request.method === "plan_review" ? (
                  <section>
                    <div style={{ marginBottom: 6, color: "var(--text)", fontSize: 14, fontWeight: 650 }}>{activeSurfaceReceipt.request.title}</div>
                    <div style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11, overflowWrap: "anywhere" }}>{activeSurfaceReceipt.request.planFilePath}</div>
                  </section>
                ) : (
                  activeSurfaceReceipt.request.questions.map((question) => (
                    <section key={question.id} style={{ marginBottom: 16 }}>
                      <MarkdownBody>{question.question}</MarkdownBody>
                    </section>
                  ))
                )}
              </div>
            ) : (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 12 }}>
                {translate("files.noneOpen")}
              </div>
            )
          ) : activeFileTab?.kind === "terminal" && activeFileTab.terminalId ? (
            <TerminalPanel
              terminalId={activeFileTab.terminalId}
              onExit={() => handleTerminalExit(activeFileTab.terminalId!)}
              fontSize={terminalFontSize}
            />
          ) : activeFileTab?.filePath ? (
            <FileViewer
              filePath={activeFileTab.filePath}
              cwd={activeCwd ?? undefined}
              sourceSessionId={activeFileTab.sourceSessionId}
              gitRefreshKey={explorerRefreshKey}
              initialDisplayMode={activeFileTab.initialDisplayMode}
              onMentionLines={rightPanelOpen ? handleFileLineMention : undefined}
              onAtMention={handleAtMention}
              onOpenFile={(filePath) => handleOpenFile(
                filePath,
                getFileName(filePath),
                { sourceSessionId: activeFileTab.sourceSessionId },
              )}
            />
          ) : (
            <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 12 }}>
               {translate("files.noneOpen")}
            </div>
          )}
        </div>
      </div>
    </div>
    {/*
      Fixed top-right cluster — the terminal launcher lives here, not in the
      panel header. Inside the panel it was unreachable (issue #3): the panel
      is `width: 0; overflow: hidden` when closed, which clipped the button
      away, and the toggle below is `position: fixed; z-index: 300` over the
      same corner, so even with the panel open a click hit the toggle instead.
    */}
    <div style={{
      position: "fixed", top: "env(safe-area-inset-top)", right: "env(safe-area-inset-right)", zIndex: 300,
      display: "flex", alignItems: "stretch",
      background: "var(--bg-panel)",
      borderLeft: "1px solid var(--border)", borderBottom: "1px solid var(--border)",
    }}>
      {terminalsEnabled && activeCwd && (
        <button
          onClick={handleNewTerminal}
          title={translate("files.newTerminal")}
          aria-label={translate("files.newTerminal")}
          style={{
            display: "flex", alignItems: "center", justifyContent: "center",
            width: 36, height: 36, padding: 0,
            background: "transparent", border: "none", borderRight: "1px solid var(--border)",
            color: "var(--text-muted)",
            cursor: "pointer", transition: "color 0.12s",
          }}
          onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
        >
          <TerminalIcon size={16} />
        </button>
      )}
      <button
        onClick={() => setRightPanelOpen((v) => !v)}
        aria-controls="file-panel"
        aria-expanded={rightPanelOpen}
        title={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
        aria-label={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
        style={{
          display: "flex", alignItems: "center", justifyContent: "center",
          width: 36, height: 36, padding: 0,
          background: "transparent", border: "none",
          color: rightPanelOpen ? "var(--text)" : "var(--text-muted)",
          cursor: "pointer", transition: "color 0.12s",
        }}
        onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
        onMouseLeave={(e) => { e.currentTarget.style.color = rightPanelOpen ? "var(--text)" : "var(--text-muted)"; }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
        </svg>
      </button>
    </div>
    {isMobile && surfaceRequest && (
      <>
        <AskDrawer
          key={surfaceRequest.id}
          request={surfaceRequest}
          open={surfaceDrawerOpen}
          onClose={() => setSurfaceDrawerOpen(false)}
          onRespond={(response) => respondToSurface(surfaceRequest, response)}
        />
        {!surfaceDrawerOpen && (
          <button
            type="button"
            data-testid={surfaceRequest.method === "plan_review" ? "plan-reopen-pill" : "ask-reopen-pill"}
            onClick={handleRevealSideDialog}
            style={{ position: "fixed", bottom: "calc(env(safe-area-inset-bottom) + 12px)", left: "50%", transform: "translateX(-50%)", zIndex: 400, display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", border: "1px solid var(--border)", borderRadius: 999, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 4px 18px rgba(0,0,0,0.2)", cursor: "pointer", fontSize: 12, whiteSpace: "nowrap" }}
          >
            {surfaceRequest.method === "plan_review" ? (
              <span aria-hidden="true" style={{ display: "grid", placeItems: "center", width: 20, height: 20, borderRadius: 5, background: "color-mix(in srgb, var(--accent) 12%, var(--bg-panel))", color: "var(--accent)" }}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                </svg>
              </span>
            ) : (
              <span aria-hidden="true" style={{ display: "grid", placeItems: "center", width: 20, height: 20, borderRadius: 5, background: "color-mix(in srgb, var(--accent) 12%, var(--bg-panel))", color: "var(--accent)", fontWeight: 750 }}>?</span>
            )}
            {translate(surfaceRequest.method === "plan_review" ? "chat.planApproval" : "chat.agentQuestion")}
          </button>
        )}
      </>
    )}
    {settingsConfigOpen && (
      <SettingsConfig
        cwd={projectTrustCwd}
        sessionId={selectedSession?.id ?? null}
        initialSection={settingsInitialSection}
        initialPromptView={settingsPromptView}
        initialModelsTab={settingsModelsTab}
        onClose={() => setSettingsConfigOpen(false)}
        onModelsChanged={() => setModelsRefreshKey((key) => key + 1)}
        onReloaded={() => setSessionKey((key) => key + 1)}
      />
    )}
    {projectTrustDialogOpen && projectTrustCwd && (
      <ProjectTrustDialog
        cwd={projectTrustCwd}
        busy={projectTrustBusy}
        error={projectTrustError}
        onCancel={() => {
          if (!projectTrustBusy) setProjectTrustDialogOpen(false);
        }}
        onConfirm={() => void handleTrustProject()}
      />
    )}
    {serviceControlOpen && (
      <ServiceControlModal
        machines={machines.machines}
        onClose={() => setServiceControlOpen(false)}
      />
    )}
    </>
  );
}

/**
 * Fleet + navigation wrapper (issue #10, stage 3). MachineProvider and
 * SessionListProvider stay OUTSIDE the remount key — they own the raw
 * machine/session-list data and must survive a machine switch.
 * NavigationProvider sits above the key too: it resolves the location
 * (deeplink/resume/popstate) *before* anything below it mounts, gating the
 * whole subtree on a staged loading surface / AccessNotice instead of
 * mounting immediately with a possibly-invalid target. AppShellBody itself
 * carries `key={machineId}` so the app subtree — sessions, files, terminals —
 * remounts on switch and no state leaks across machines; it receives the
 * pipeline's already-resolved target as props instead of parsing the URL
 * itself.
 */
export function AppShell() {
  return (
    <MachineProvider>
      <SessionListProvider>
        <NavigationProvider>
          <AppShellMachineKey />
        </NavigationProvider>
      </SessionListProvider>
    </MachineProvider>
  );
}

function AppShellMachineKey() {
  const { machineId } = useMachines();
  const { target, session, resolutionRevision, home } = useNavigation();
  if (home) return <HomePage />;
  return (
    <AppShellBody
      key={machineId}
      initialTarget={target}
      initialSession={session}
      resolutionRevision={resolutionRevision}
    />
  );
}
