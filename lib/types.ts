import type { ContextUsage } from "./omp-types";
import type { WebPlanModeInfo } from "./plan-mode-web";
import type { HistoryPage } from "./session-history";
import type { TranscriptSystemPrompt } from "./system-prompt-transcript";

// Types mirrored from pi-mono coding-agent session-manager

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
  /** Session title (SDK persists it in the header / fixed title slot). */
  title?: string;
}

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  source: {
    type: "base64" | "url";
    media_type?: string;
    data?: string;
    url?: string;
  };
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  /** Historical content omitted from the initial response and loaded on demand. */
  deferred?: boolean;
}

export interface ToolCallContent {
  type: "toolCall";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export type AssistantContentBlock = TextContent | ImageContent | ThinkingContent | ToolCallContent;

export interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp?: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentBlock[];
  model: string;
  provider: string;
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number;
  /** SDK-measured generation duration (ms, performance-clock) on journal records. */
  duration?: number;
  /** SDK-measured time to first token (ms) on journal records. */
  ttft?: number;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
    };
  };
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName?: string;
  content: (TextContent | ImageContent)[];
  isError?: boolean;
  details?: unknown;
  timestamp?: number;
}

export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  details?: unknown;
  timestamp?: number;
}

export interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
  excludeFromContext?: boolean;
  timestamp?: number;
}

export interface FileMentionFile {
  path: string;
  content: string;
  lineCount?: number;
  byteSize?: number;
  skippedReason?: "tooLarge" | "binary";
  image?: ImageContent;
}

export interface FileMentionMessage {
  role: "fileMention";
  files: FileMentionFile[];
  timestamp: number;
}

export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage | CustomMessage | BashExecutionMessage | FileMentionMessage;
export interface ExtensionUiSelectOption {
  label: string;
  description?: string;
}

export type ExtensionUiSelectItem = string | ExtensionUiSelectOption;

export interface ExtensionAskDialogOption {
  label: string;
  description?: string;
  preview?: string;
}

export interface ExtensionAskDialogQuestion {
  id: string;
  question: string;
  header?: string;
  options: ExtensionAskDialogOption[];
  multi?: boolean;
  recommended?: number;
}

export interface ExtensionAskDialogResultItem {
  id: string;
  question: string;
  options: string[];
  multi: boolean;
  selectedOptions: string[];
  customInput?: string;
  note?: string;
}

export type ExtensionAskDialogResult =
  | { kind: "submit"; results: ExtensionAskDialogResultItem[] }
  | { kind: "chat"; discussion?: Array<{ id: string; text: string }> };

export type SubagentStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface SubagentProgress {
  index: number;
  id: string;
  agent: string;
  status: SubagentStatus;
  task: string;
  assignment?: string;
  description?: string;
  lastIntent?: string;
  currentTool?: string;
  currentToolArgs?: string;
  currentToolStartMs?: number;
  recentTools: Array<{ tool: string; args: string; endMs: number }>;
  recentOutput: string[];
  toolCount: number;
  requests: number;
  tokens: number;
  contextTokens?: number;
  contextWindow?: number;
  cost: number;
  durationMs: number;
  resolvedModel?: string;
  resolvedModelIsFallback?: boolean;
  retryState?: {
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    errorMessage: string;
    startedAtMs: number;
  };
  retryFailure?: {
    attempt: number;
    errorMessage: string;
  };
}

export interface SubagentSnapshot {
  id: string;
  index: number;
  agent: string;
  agentSource: "bundled" | "user" | "project";
  description?: string;
  status: SubagentStatus;
  task?: string;
  assignment?: string;
  sessionFile?: string;
  lastUpdate: number;
  progress?: SubagentProgress;
  parentToolCallId?: string;
}


export type ExtensionUiRequest =
  | {
      type: "extension_ui_request";
      id: string;
      method: "select";
      title: string;
      options: ExtensionUiSelectItem[];
      timeout?: number;
      expiresAt?: number;
      initialIndex?: number;
      selectionMarker?: "radio" | "checkbox";
      checkedIndices?: number[];
      markableCount?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "form";
      html: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "ask";
      questions: ExtensionAskDialogQuestion[];
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "plan_review";
      title: string;
      planFilePath: string;
      planContent: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "confirm";
      title: string;
      message: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "input";
      title: string;
      placeholder?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "editor";
      title: string;
      prefill?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "notify";
      message: string;
      notifyType?: "info" | "warning" | "error";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setStatus";
      statusKey: string;
      statusText?: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setWidget";
      widgetKey: string;
      widgetLines?: string[];
      widgetPlacement?: "aboveEditor" | "belowEditor";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setTitle";
      title: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "set_editor_text";
      text: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "custom";
      lines: string[];
      closed?: boolean;
    };

export type BlockingExtensionUiRequest = Extract<
  ExtensionUiRequest,
  { method: "select" | "confirm" | "input" | "editor" | "form" | "custom" }
>;

export type ExtensionUiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; data: Record<string, string | number | boolean | string[]>; timedOut?: boolean }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

export interface ExtensionStatusItem {
  key: string;
  text: string;
}

export interface ExtensionWidgetItem {
  key: string;
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: AgentMessage;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: "thinking_level_change";
  thinkingLevel: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: "model_change";
  /** Selector the session switched to, `"provider/modelId"`. */
  model: string;
  /** Role the change was recorded for; "fallback" marks a retry fallback. */
  role?: string;
  /** SDK flag: the resolved model is a fallback, not the configured primary. */
  resolvedModelIsFallback?: boolean;
}

export interface CompactionEntry extends SessionEntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: unknown;
  fromHook?: boolean;
}

export interface BranchSummaryEntry extends SessionEntryBase {
  type: "branch_summary";
  fromId: string;
  summary: string;
  details?: unknown;
  fromHook?: boolean;
}

export interface CustomEntry extends SessionEntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}

export interface CustomMessageEntry extends SessionEntryBase {
  type: "custom_message";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  details?: unknown;
  display: boolean;
}

export interface LabelEntry extends SessionEntryBase {
  type: "label";
  targetId: string;
  label: string | undefined;
}

export interface SessionInfoEntry extends SessionEntryBase {
  type: "session_info";
  name?: string;
}

export interface ModeChangeEntry extends SessionEntryBase {
  type: "mode_change";
  mode: string;
  data?: Record<string, unknown>;
}

export type SessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | LabelEntry
  | SessionInfoEntry
  | ModeChangeEntry;

export type FileEntry = SessionHeader | SessionEntry;

export interface BranchPreview {
  role?: "user" | "assistant";
  text: string;
}

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
}

export type SessionStatus = "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";

export interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: string;
  modified: string;
  /** Every journal `type:"message"` record, all roles. */
  messageCount: number;
  firstMessage: string;
  /** Messages whose journal `message.role` is "user" — the true turn count. */
  userMessages?: number;
  /** Messages whose journal `message.role` is "assistant". */
  assistantMessages?: number;
  /** Messages whose journal `message.role` is "toolResult". */
  toolResultMessages?: number;
  parentSessionId?: string; // set if this session was forked from another
  /** Main repo root shared by all worktrees of this cwd (cwd itself for non-git dirs).
   *  Always set by the server; optional because the client builds transient
   *  SessionInfo objects before the first refresh. Fall back to cwd. */
  projectRoot?: string;
  /** Branch name when cwd is a linked git worktree (not the main checkout) */
  worktreeBranch?: string;
  /** True while the runtime session exists only in memory and its JSONL file
   *  has not been created yet. Disk-backed actions must wait until this clears. */
  transient?: boolean;
  /** Coarse lifecycle status derived from the session's last message (issue #22).
   *  Unset when the source snapshot did not compute it (e.g. some synthetic
   *  runtime sessions before their first assistant reply). */
  status?: SessionStatus;
  /** File size in bytes on disk (issue #22, sidebar detail drawer). Unset for
   *  transient sessions with no JSONL file yet. */
  size?: number;
}

export interface SessionContext {
  messages: AgentMessage[];
  entryIds: string[]; // parallel to messages — the session entry id for each message
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
  /** Complete rendered system prompt (#185 follow-up): rendered as its own
   *  first transcript block, deliberately OUTSIDE messages/entryIds so the
   *  journal parallel-array invariant (fork/paging) is untouched. Present
   *  only on default/legacy loads; absent on explicit windows. Empty blocks
   *  = not captured (journal fallback). */
  systemPrompt?: TranscriptSystemPrompt;
}

/**
 * Session detail GET payload (#99). `historyPage` is present ONLY on the
 * bounded tail/anchor path (`?tail=N[&anchor=...]`): the context then holds
 * just that window of durable messages, and earlier history pages in through
 * the context route's before/after paging. Legacy full-history responses
 * (export, explicit full loads) omit it.
 */
export interface SessionDetailData {
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  contextUsage?: ContextUsage;
  planMode?: WebPlanModeInfo;
  context: SessionContext;
  historyPage?: HistoryPage;
}
