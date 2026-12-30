"use client";

import { memo, useState, useRef, useEffect, useMemo } from "react";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { vs, vscDarkPlus } from "react-syntax-highlighter/dist/cjs/styles/prism";
import { MarkdownBody } from "./MarkdownBody";
import { getFileIcon } from "./FileIcons";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/hooks/useI18n";
import { useTheme } from "@/hooks/useTheme";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { getAssistantErrorMessage, isEmptyThinkingBlock } from "@/lib/message-display";
import { parseUnifiedPatch, type SplitDiffCell } from "@/lib/patch";
import { normalizeCustomPanelLines, parseAnsiLine, stripAnsi } from "@/lib/ansi";
import { FALLBACK_MODEL_ROLE } from "@/lib/fallback-events";
import { computeMessageRate } from "@/lib/message-rate";
import { resolveLocalFilePath } from "@/lib/file-links";
import { getFileName } from "@/lib/file-paths";
import { apiPath } from "@/lib/api-path";
import { localizedToolName } from "@/lib/tool-name-i18n";
import { parseIrcEnvelope } from "@/lib/irc-message";
import { classifyCustomType } from "@/lib/injection-sources";
import { SYSTEM_PROMPT_MESSAGE_TYPE, buildSystemPromptMessage, parseSystemPromptDetails, type TranscriptSystemPrompt } from "@/lib/system-prompt-transcript";
import { TurnWrittenFiles } from "./TurnWrittenFiles";
import { isSmartTodoCustomType, isSmartTodoToolName } from "@/lib/smart-todo-model";
import { SmartTodoNote, SmartTodoToolNote } from "./SmartTodoInline";
import { PromptBlockEditor } from "./PromptBlockEditor";
import type { WrittenFile } from "@/lib/turn-written-files";
import type {
  AgentMessage,
  UserMessage,
  AssistantMessage,
  CustomMessage,
  ToolResultMessage,
  BashExecutionMessage,
  FileMentionMessage,
  FileMentionFile,
  AssistantContentBlock,
  TextContent,
  ImageContent,
  ToolCallContent,
  ThinkingContent,
} from "@/lib/types";

// CJK chars ~1 token each (GLM/DeepSeek/GPT-o200k); other chars ~4 chars/token.
const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u;
function estimateTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++;
    else rest++;
  }
  return cjk + rest / 4;
}

interface TokenEstimateCacheEntry {
  text: string;
  tokens: number;
}

function getTokenEstimateText(block: AssistantContentBlock): string | null {
  // Estimate counts model-generated text + thinking only — tool-call
  // arguments are not generation text, and tool results live on separate
  // toolResult messages, never in assistant blocks.
  if (block.type === "text") return block.text;
  if (block.type === "thinking") return block.thinking;
  return null;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function estimateUpdatedTokens(previous: TokenEstimateCacheEntry | undefined, text: string): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text);

  let baseTokens = previous.tokens;
  let suffixStart = previous.text.length;
  // A streamed delta can complete a surrogate pair that was counted as two
  // non-CJK code points in the previous update.
  if (
    suffixStart > 0
    && suffixStart < text.length
    && isHighSurrogate(previous.text.charCodeAt(suffixStart - 1))
    && isLowSurrogate(text.charCodeAt(suffixStart))
  ) {
    baseTokens -= 1 / 4;
    suffixStart--;
  }
  return baseTokens + estimateTokens(text.slice(suffixStart));
}

const MAX_THINKING_CACHE_ENTRIES = 100;
const thinkingContentCache = new Map<string, Promise<string>>();

// Messages larger than this skip markdown rendering entirely. react-markdown +
// KaTeX + syntax highlighting on multi-hundred-KB payloads (e.g. pasted HAR or
// log dumps) freezes the browser main thread.
const MAX_MARKDOWN_CHARS = 100_000;

function formatMessageBytes(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} KB`;
  return `${n} B`;
}

/**
 * MarkdownBody with an oversized-content guard: huge messages render as a
 * click-to-reveal plain-text <pre> instead of running the markdown pipeline.
 */
function SafeMarkdownBody({ children, className, ...props }: React.ComponentProps<typeof MarkdownBody>) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);

  if (children.length <= MAX_MARKDOWN_CHARS) {
    return <MarkdownBody className={className} {...props}>{children}</MarkdownBody>;
  }
  if (!showRaw) {
    return (
      <button
        onClick={() => setShowRaw(true)}
        style={{
          display: "block",
          width: "100%",
          margin: "4px 0",
          padding: "7px 10px",
          border: "1px solid var(--border)",
          borderRadius: 6,
          background: "var(--bg-panel)",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        }}
      >
        ⚠ {t("i18n.largeMessageReveal", { size: formatMessageBytes(children.length) })}
      </button>
    );
  }
  return (
    <div className={className} style={{ maxHeight: 420, overflow: "auto", fontSize: 12, lineHeight: 1.5 }}>
      <pre
        style={{
          margin: 0,
          padding: "8px 10px",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          fontFamily: "var(--font-mono)",
          color: "var(--text-muted)",
        }}
      >
        {children}
      </pre>
    </div>
  );
}

// Cap the user "sent" bubble's height so an abnormally long message does not
// push the conversation off screen; overflow scrolls inside the bubble.
const USER_BUBBLE_MAX_HEIGHT = 300;

function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
  const key = `${sessionId}:${entryId}:${blockIndex}`;
  const cached = thinkingContentCache.get(key);
  if (cached) {
    thinkingContentCache.delete(key);
    thinkingContentCache.set(key, cached);
    return cached;
  }

  const request = fetch(
    apiPath(`/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`),
  ).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { thinking?: unknown };
    if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
    return data.thinking;
  }).catch((error) => {
    thinkingContentCache.delete(key);
    throw error;
  });

  thinkingContentCache.set(key, request);
  if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
    const oldestKey = thinkingContentCache.keys().next().value;
    if (oldestKey) thinkingContentCache.delete(oldestKey);
  }
  return request;
}

interface Props {
  message: AgentMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  entryId?: string;
  onFork?: (entryId: string) => void;
  forking?: boolean;
  onNavigate?: (entryId: string) => void;
  prevAssistantEntryId?: string;
  onEditContent?: (message: UserMessage) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  /** Authoritative Smart TODO control mode (ChatWindow-derived); absent on non-smart views. */
  smartTodoControlMode?: "active" | "paused_by_owner" | "scope_uncertain" | "completed";
  /** Count of waiting_owner Smart TODO decisions (ChatWindow-derived). */
  smartTodoPendingOwnerDecisions?: number;
  /** Host-meter generation rate (same source as the composer badge); streaming messages only. */
  tokensPerSecond?: number | null;
  /**
   * Files this turn wrote, derived by the caller from the whole turn's
   * successful write/edit tool calls. ChatWindow computes this because the
   * saved-message path splits tool calls into their own entries, leaving the
   * final answer text-only.
   */
  writtenFiles?: WrittenFile[];
}

function formatTime(ts?: number): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (isToday) return time;
  const date = d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
  return `${date} ${time}`;
}

function haveSameRelevantToolResults(
  message: AgentMessage,
  previous: Map<string, ToolResultMessage> | undefined,
  next: Map<string, ToolResultMessage> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export const MessageView = memo(function MessageView({ message, isStreaming, toolResults, modelNames, cwd, onOpenFile, entryId, onFork, forking, onNavigate, prevAssistantEntryId, onEditContent, showTimestamp, prevTimestamp, sessionId, smartTodoControlMode, smartTodoPendingOwnerDecisions, tokensPerSecond, writtenFiles }: Props) {
  if (message.role === "user") {
    return <UserMessageView message={message as UserMessage} cwd={cwd} onOpenFile={onOpenFile} entryId={entryId} onFork={onFork} forking={forking} onNavigate={onNavigate} prevAssistantEntryId={prevAssistantEntryId} onEditContent={onEditContent} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} isStreaming={isStreaming} toolResults={toolResults} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} showTimestamp={showTimestamp} prevTimestamp={prevTimestamp} sessionId={sessionId} smartTodoControlMode={smartTodoControlMode} smartTodoPendingOwnerDecisions={smartTodoPendingOwnerDecisions} tokensPerSecond={tokensPerSecond} entryId={entryId} writtenFiles={writtenFiles} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    if ((message as CustomMessage).customType === "compaction") {
      return <CompactionMessageView message={message as CustomMessage} />;
    }
    if ((message as CustomMessage).customType === "model_change") {
      return <ModelChangeMessageView message={message as CustomMessage} />;
    }
    if ((message as CustomMessage).customType === SYSTEM_PROMPT_MESSAGE_TYPE) {
      const prompt = parseSystemPromptDetails((message as CustomMessage).details);
      if (prompt) return (
        <SystemPromptMessageView prompt={prompt} cwd={cwd} />
      );
    }
    // #209: Smart TODO cards and its hidden context are compact notes.
    if (isSmartTodoCustomType((message as CustomMessage).customType)) {
      const custom = message as CustomMessage;
      return <SmartTodoNote customType={custom.customType} body={getMessageText(custom.content)} hidden={custom.display === false} time={formatTime(custom.timestamp)} controlMode={smartTodoControlMode} pendingOwnerDecisions={smartTodoPendingOwnerDecisions} />;
    }
    return <CustomMessageView message={message as CustomMessage} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} />;
  }
  if (message.role === "fileMention") {
    return <FileMentionView message={message as FileMentionMessage} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.isStreaming === next.isStreaming
    && haveSameRelevantToolResults(prev.message, prev.toolResults, next.toolResults)
    && prev.modelNames === next.modelNames
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.entryId === next.entryId
    && prev.onFork === next.onFork
    && prev.forking === next.forking
    && prev.onNavigate === next.onNavigate
    && prev.prevAssistantEntryId === next.prevAssistantEntryId
    && prev.onEditContent === next.onEditContent
    && prev.showTimestamp === next.showTimestamp
    && prev.prevTimestamp === next.prevTimestamp
    && prev.sessionId === next.sessionId
    && prev.smartTodoControlMode === next.smartTodoControlMode
    && prev.smartTodoPendingOwnerDecisions === next.smartTodoPendingOwnerDecisions
    && prev.tokensPerSecond === next.tokensPerSecond;
});

function UserMessageView({ message, cwd, onOpenFile, entryId, onFork, forking, onNavigate, prevAssistantEntryId, onEditContent }: {
  message: UserMessage;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  entryId?: string;
  onFork?: (entryId: string) => void;
  forking?: boolean;
  onNavigate?: (entryId: string) => void;
  prevAssistantEntryId?: string;
  onEditContent?: (message: UserMessage) => void;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);

  const content =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n");

  const imageBlocks: ImageContent[] =
    typeof message.content === "string"
      ? []
      : message.content.filter((b): b is ImageContent => b.type === "image");

  const time = formatTime(message.timestamp);
  const canFork = !!entryId && !!onFork;
  const canNavigate = !!prevAssistantEntryId && !!onNavigate;

  const copyContent = () => {
    copyText(content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      style={{ marginBottom: 16, display: "flex", flexDirection: "column", alignItems: "flex-end" }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div style={{ display: "flex", alignItems: "flex-end", gap: 6, maxWidth: "85%" }}>
        <div
          style={{
            flex: 1,
            minWidth: 0,
            background: "var(--user-bg)",
            border: "1px solid rgba(59,130,246,0.2)",
            borderRadius: 12,
            padding: "8px 12px",
            fontSize: 14,
            lineHeight: 1.6,
            color: "var(--text)",
            wordBreak: "break-word",
            maxHeight: USER_BUBBLE_MAX_HEIGHT,
            overflowY: "auto",
          }}
        >
          {imageBlocks.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: content ? 8 : 0 }}>
              {imageBlocks.map((img, i) => {
                const src = imageSource(img);
                return (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    key={i}
                    src={src}
                    alt=""
                    style={{ maxWidth: 240, maxHeight: 240, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid rgba(59,130,246,0.15)" }}
                  />
                );
              })}
            </div>
          )}
          {content && <SafeMarkdownBody className="markdown-user-message" cwd={cwd} onOpenFile={onOpenFile}>{content}</SafeMarkdownBody>}
        </div>

      </div>

      {/* Bottom row: action buttons + timestamp */}
      {(time || canFork || canNavigate || true) && (
        <div style={{
          display: "flex", alignItems: "center", justifyContent: "flex-end",
          gap: 6, marginTop: 3,
        }}>
          <div style={{
            display: "flex", gap: 3,
            opacity: hovered ? 1 : 0,
            pointerEvents: hovered ? "auto" : "none",
            transition: "opacity 0.12s",
          }}>
            <button
              onClick={copyContent}
               title={t("i18n.copyMessage")}
              style={{
                display: "flex", alignItems: "center", gap: 4,
                padding: "3px 8px", height: 22,
                background: "none", border: "none",
                borderRadius: 5,
                color: copied ? "var(--accent)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11, fontWeight: 400,
                whiteSpace: "nowrap",
                transition: "color 0.12s",
              }}
              onMouseEnter={(e) => { if (!copied) e.currentTarget.style.color = "var(--accent)"; }}
              onMouseLeave={(e) => { if (!copied) e.currentTarget.style.color = "var(--text-dim)"; }}
            >
              {copied ? (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
              )}
               {copied ? t("i18n.copied") : t("i18n.copy")}
            </button>
          </div>
          {(canFork || canNavigate) && (
            <div style={{
              display: "flex", gap: 3,
              opacity: (hovered || forking) ? 1 : 0,
              pointerEvents: (hovered || forking) ? "auto" : "none",
              transition: "opacity 0.12s",
            }}>
              {canNavigate && (
                <button
                  onClick={() => { onNavigate!(prevAssistantEntryId!); onEditContent?.(message); }}
                   title={t("i18n.editFromHereTitle")}
                  style={{
                    display: "flex", alignItems: "center", gap: 4,
                    padding: "3px 8px", height: 22,
                    background: "none", border: "none",
                    borderRadius: 5,
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    fontSize: 11, fontWeight: 400,
                    whiteSpace: "nowrap",
                    transition: "color 0.12s",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="15 10 20 15 15 20" />
                    <path d="M4 4v7a4 4 0 0 0 4 4h12" />
                  </svg>
                   {t("i18n.editFromHere")}
                </button>
              )}
              {canFork && (
                <button
                  onClick={() => { onFork!(entryId!); }}
                  disabled={forking}
                   title={forking ? t("i18n.creatingSession") : t("i18n.newSessionTitle")}
                  style={{
                    display: "flex", alignItems: "center", gap: 4,
                    padding: "3px 8px", height: 22,
                    background: "none", border: "none",
                    borderRadius: 5,
                    color: forking ? "var(--accent)" : "var(--text-dim)",
                    cursor: forking ? "not-allowed" : "pointer",
                    fontSize: 11, fontWeight: 400,
                    whiteSpace: "nowrap",
                    transition: "color 0.12s",
                  }}
                  onMouseEnter={(e) => { if (!forking) e.currentTarget.style.color = "var(--accent)"; }}
                  onMouseLeave={(e) => { if (!forking) e.currentTarget.style.color = "var(--text-dim)"; }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="6" y1="3" x2="6" y2="15" />
                    <circle cx="18" cy="6" r="3" />
                    <circle cx="6" cy="18" r="3" />
                    <path d="M18 9a9 9 0 0 1-9 9" />
                  </svg>
                   {forking ? t("i18n.creating") : t("i18n.newSession")}
                </button>
              )}
            </div>
          )}
          {time && <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{time}</span>}
        </div>
      )}
    </div>
  );
}

function AssistantMessageView({
  message,
  isStreaming,
  toolResults,
  modelNames,
  cwd,
  onOpenFile,
  showTimestamp,
  prevTimestamp,
  sessionId,
  smartTodoControlMode,
  smartTodoPendingOwnerDecisions,
  tokensPerSecond,
  entryId,
  writtenFiles,
}: {
  message: AssistantMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  smartTodoControlMode?: "active" | "paused_by_owner" | "scope_uncertain" | "completed";
  smartTodoPendingOwnerDecisions?: number;
  tokensPerSecond?: number | null;
  entryId?: string;
  writtenFiles?: WrittenFile[];
}) {
  const { t } = useI18n();
  const time = showTimestamp ? formatTime(message.timestamp) : null;
  const blockItems = useMemo(() => (message.content ?? [])
    .map((block, originalIndex) => ({ block, originalIndex }))
    .filter(({ block }) => !isEmptyThinkingBlock(block, { isStreaming })), [message.content, isStreaming]);
  const blocks = useMemo(() => blockItems.map(({ block }) => block), [blockItems]);
  const providerError = getAssistantErrorMessage(message, { isStreaming });
  const completedRate = isStreaming ? null : computeMessageRate(message);
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);
  const blockItemsRef = useRef(blockItems);
  blockItemsRef.current = blockItems;
  const tokenEstimateCacheRef = useRef<Map<number, TokenEstimateCacheEntry>>(new Map());
  const estimatedTokens = useMemo(() => {
    if (!isStreaming) {
      tokenEstimateCacheRef.current = new Map();
      return 0;
    }
    const nextCache = new Map<number, TokenEstimateCacheEntry>();
    let total = 0;
    for (const { block, originalIndex } of blockItems) {
      const text = getTokenEstimateText(block);
      if (text === null) continue;
      const tokens = estimateUpdatedTokens(tokenEstimateCacheRef.current.get(originalIndex), text);
      nextCache.set(originalIndex, { text, tokens });
      total += tokens;
    }
    tokenEstimateCacheRef.current = nextCache;
    return total;
  }, [blockItems, isStreaming]);

  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Thinking duration derived from file timestamps: time from prev message end to this message end
  // This is the total generation time (thinking + any text before first tool call)
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    if (!message.timestamp || !prevTimestamp) return undefined;
    const secs = Math.round((message.timestamp - prevTimestamp) / 1000);
    return secs > 0 ? secs : undefined;
  }, [message.timestamp, prevTimestamp]);

  // Tool call durations derived from session file timestamps (accurate for completed messages)
  // assistant message timestamp = when generation ended = when tools started running
  // toolResult timestamp = when tool execution finished
  const toolCallDurations = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    if (!toolResults || !message.timestamp) return map;
    for (const [callId, result] of toolResults) {
      if (result.timestamp && message.timestamp) {
        const secs = Math.round((result.timestamp - message.timestamp) / 1000);
        if (secs > 0) map.set(callId, secs);
      }
    }
    return map;
  }, [toolResults, message.timestamp]);

  const textContent = blocks
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  const copyContent = () => {
    copyText(textContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of blockStartTimesRef.current) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });

    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [isStreaming]);

  if (blocks.length === 0 && !isStreaming && !providerError) return null;

  return (
    <div
      style={{ marginBottom: 16 }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Model label */}
      <div
        style={{
          fontSize: 11,
          color: "var(--text-dim)",
          marginBottom: 4,
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        {message.provider && (
          <span>{modelNames?.[`${message.provider}:${message.model}`] ?? modelNames?.[message.model] ?? message.model}</span>
        )}
        {isStreaming && (
          <>
            {estimatedTokens > 0 && (
              <span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text)" }} title={t("i18n.estimatedTokens")}>
                <span style={{ display: "flex", alignItems: "center", gap: 2, fontSize: 11, fontWeight: 400 }}>
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" /></svg>
                  {Math.round(estimatedTokens)}
                </span>
              </span>
            )}
            {typeof tokensPerSecond === "number" && Number.isFinite(tokensPerSecond) && tokensPerSecond > 0 && (() => {
              const bg = tokensPerSecond >= 50 ? "#53b3cb" : tokensPerSecond >= 30 ? "#9bc53d" : tokensPerSecond >= 15 ? "#f9c22e" : "#e01a4f";
              return (
                <span data-token-rate={tokensPerSecond.toFixed(1)} title={t("chat.tokenRateTitle")} style={{ marginLeft: 6, padding: "1px 6px", borderRadius: 4, background: bg, color: "#fff", fontSize: 11, fontWeight: 400 }}>
                  {tokensPerSecond.toFixed(1)} t/s
                </span>
              );
            })()}
          </>
        )}
        {!isStreaming && completedRate !== null && (
          <span style={{ fontSize: 11, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>{completedRate.toFixed(1)} tok/s</span>
        )}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {blockItems.map(({ block, originalIndex }) => (
          <BlockView key={`${entryId ?? "stream"}-${originalIndex}`} block={block} toolResults={toolResults} isStreaming={isStreaming} streamingDuration={streamingDurations.get(originalIndex) ?? (block.type === "thinking" ? thinkingDurationFromFile : undefined)} toolCallDurations={toolCallDurations} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} smartTodoControlMode={smartTodoControlMode} smartTodoPendingOwnerDecisions={smartTodoPendingOwnerDecisions} entryId={entryId} blockIndex={originalIndex} />
        ))}
      </div>

      {providerError && (
        <div
          role="alert"
          style={{
            marginTop: blocks.length > 0 ? 8 : 0,
            padding: "7px 10px",
            border: "1px solid rgba(239,68,68,0.3)",
            borderRadius: 6,
            background: "rgba(239,68,68,0.07)",
            color: "#ef4444",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          Error: {providerError}
        </div>
      )}

      {writtenFiles && writtenFiles.length > 0 && (
        <TurnWrittenFiles files={writtenFiles} onOpenFile={onOpenFile} />
      )}

      <div style={{
        display: "flex", alignItems: "center", gap: 8, marginTop: 4,
      }}>
        {message.usage && !isStreaming && (
          <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
            {formatUsage(message.usage)}
          </div>
        )}
        {textContent && !isStreaming && (
          <button
            onClick={copyContent}
             title={t("i18n.copyMessage")}
            style={{
              display: "flex", alignItems: "center", gap: 4,
              padding: "3px 8px", height: 22,
              background: "none", border: "none",
              borderRadius: 5,
              color: copied ? "var(--accent)" : "var(--text-dim)",
              cursor: "pointer",
              fontSize: 11, fontWeight: 400,
              whiteSpace: "nowrap",
              opacity: hovered ? 1 : 0,
              pointerEvents: hovered ? "auto" : "none",
              transition: "opacity 0.12s, color 0.12s",
            }}
            onMouseEnter={(e) => { if (!copied) e.currentTarget.style.color = "var(--accent)"; }}
            onMouseLeave={(e) => { if (!copied) e.currentTarget.style.color = "var(--text-dim)"; }}
          >
            {copied ? (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
             {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
        )}
        {time && !isStreaming && (
          <span style={{ fontSize: 10, color: "var(--text-dim)", marginLeft: "auto" }}>{time}</span>
        )}
      </div>
    </div>
  );
}

function BlockView({ block, toolResults, isStreaming, streamingDuration, toolCallDurations, cwd, onOpenFile, sessionId, smartTodoControlMode, smartTodoPendingOwnerDecisions, entryId, blockIndex }: { block: AssistantContentBlock; toolResults?: Map<string, ToolResultMessage>; isStreaming?: boolean; streamingDuration?: number; toolCallDurations?: Map<string, number>; cwd?: string; onOpenFile?: (filePath: string) => void; sessionId?: string; smartTodoControlMode?: "active" | "paused_by_owner" | "scope_uncertain" | "completed"; smartTodoPendingOwnerDecisions?: number; entryId?: string; blockIndex: number }) {
  if (block.type === "text") {
    return <TextBlock block={block as TextContent} isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    const result = toolResults?.get(tc.toolCallId);
    const duration = toolCallDurations?.get(tc.toolCallId);
    return <ToolCallBlock block={tc} result={result} duration={duration} smartTodoControlMode={smartTodoControlMode} smartTodoPendingOwnerDecisions={smartTodoPendingOwnerDecisions} />;
  }
  return null;
}

function TextBlock({ block, isStreaming, cwd, onOpenFile }: { block: TextContent; isStreaming?: boolean; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  return <SafeMarkdownBody isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile}>{block.text}</SafeMarkdownBody>;
}

function ThinkingBlock({ block, duration, sessionId, entryId, blockIndex }: {
  block: ThinkingContent;
  duration?: number;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(block.deferred === true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!block.deferred) {
      setContent(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    if (!sessionId || !entryId) {
      setLoading(false);
      setError(t("i18n.thinkingUnavailable"));
      return () => {
        cancelled = true;
      };
    }

    setLoading(true);
    setError(null);
    void loadThinkingContent(sessionId, entryId, blockIndex)
      .then((value) => {
        if (!cancelled) setContent(value);
      })
      .catch((reason) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [block.deferred, block.thinking, blockIndex, entryId, sessionId, t]);

  const text = block.deferred ? content : block.thinking;
  const hasText = typeof text === "string" && text.trim().length > 0;

  return (
    <div className="markdown-thinking" aria-label={t("i18n.thinking")}>
      <div className="markdown-thinking-content">
        {loading ? (
          <span className="markdown-thinking-status">{t("i18n.loadingThinking")}</span>
        ) : error ? (
          <span className="markdown-thinking-error">{error}</span>
        ) : hasText ? (
          <MarkdownBody className="markdown-thinking-body">{text}</MarkdownBody>
        ) : (
          <span className="markdown-thinking-status">{t("chat.thinking")}</span>
        )}
      </div>
      {duration !== undefined && hasText && (
        <span className="markdown-thinking-duration">{duration}s</span>
      )}
    </div>
  );
}


function askPreviewText(input: unknown): string {
  if (!isRecord(input) || !Array.isArray(input.questions)) return "";
  const first = input.questions[0];
  return isRecord(first) && typeof first.question === "string" ? first.question.slice(0, 120) : "";
}

function askAnswers(details: unknown): Record<string, unknown>[] | null {
  if (!isRecord(details)) return null;
  const answers = Array.isArray(details.results) ? details.results : [details];
  if (answers.length === 0 || !answers.every((answer) =>
    isRecord(answer)
    && Array.isArray(answer.selectedOptions)
    && answer.selectedOptions.every((label) => typeof label === "string")
    && (answer.customInput === undefined || typeof answer.customInput === "string")
  )) return null;
  return answers as Record<string, unknown>[];
}

function AskToolCallView({ block, result }: { block: ToolCallContent; result?: ToolResultMessage }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const questions = isRecord(block.input) && Array.isArray(block.input.questions)
    ? block.input.questions.filter(isRecord)
    : [];
  const answers = askAnswers(result?.details);
  const chatRedirect = isRecord(result?.details) && result.details.chatRedirect === true;
  const resultText = result?.content.filter((item): item is TextContent => item.type === "text").map((item) => item.text).join("\n") ?? "";
  const images = result?.content.filter((item): item is ImageContent => item.type === "image") ?? [];
  const isError = result?.isError ?? false;
  const discussion = !isError && chatRedirect && isRecord(result?.details) && Array.isArray(result.details.discussion)
    ? result.details.discussion.filter((item): item is { id: string; text: string } =>
      isRecord(item) && typeof item.id === "string" && typeof item.text === "string" && item.text.trim().length > 0)
    : [];

  return (
    <div style={{ border: `1px solid ${isError ? "rgba(248,113,113,0.45)" : "var(--border)"}`, borderRadius: 7, overflow: "hidden", fontSize: 12 }}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "6px 10px", background: "var(--bg-subtle)", border: "none", color: "var(--text-muted)", textAlign: "left", cursor: "pointer", minWidth: 0 }}
      >
        <span aria-hidden="true" style={{ color: "var(--accent)", fontWeight: 700 }}>?</span>
        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 600 }}>ask</span>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{askPreviewText(block.input)}</span>
        <span aria-hidden="true">{expanded ? "⌃" : "⌄"}</span>
      </button>
      {expanded && (
        <div style={{ padding: "8px 10px", display: "flex", flexDirection: "column", gap: 12 }}>
          {questions.map((question, index) => {
            const answer = answers?.find((candidate) =>
              typeof question.id === "string" && candidate.id === question.id
            ) ?? answers?.find((candidate) =>
              candidate.id === undefined && typeof question.question === "string" && candidate.question === question.question
            ) ?? (questions.length === 1 && answers?.length === 1 && answers[0].id === undefined ? answers[0] : undefined);
            const selected = !isError && !chatRedirect && Array.isArray(answer?.selectedOptions) ? answer.selectedOptions as string[] : [];
            const options = Array.isArray(question.options) ? question.options.filter(isRecord) : [];
            const discussionText = typeof question.id === "string"
              ? discussion.find((item) => item.id === question.id)?.text
              : undefined;
            return (
              <section key={typeof question.id === "string" ? question.id : index}>
                {typeof question.header === "string" && <div style={{ color: "var(--text-dim)", fontSize: 11 }}>{question.header}</div>}
                {typeof question.question === "string" && <SafeMarkdownBody>{question.question}</SafeMarkdownBody>}
                {options.map((option, optionIndex) => (
                  <div key={optionIndex} style={{ marginTop: 6, paddingLeft: 10, borderLeft: "2px solid var(--border)" }}>
                    <span style={{ color: selected.includes(String(option.label)) ? "var(--accent)" : "var(--text)" }}>
                      {selected.includes(String(option.label)) && <span aria-label="Selected">✓ </span>}
                      {typeof option.label === "string" ? option.label : ""}
                    </span>
                    {question.recommended === optionIndex && <span style={{ marginLeft: 6, fontSize: 10, color: "var(--accent)" }}>{t("chat.recommended")}</span>}
                    {typeof option.description === "string" && <div style={{ color: "var(--text-muted)" }}><SafeMarkdownBody>{option.description}</SafeMarkdownBody></div>}
                  </div>
                ))}
                {selected.filter((label) => !options.some((option) => option.label === label)).map((label) => (
                  <div key={label} style={{ marginTop: 6, color: "var(--accent)" }}>✓ {label}</div>
                ))}
                {!isError && !chatRedirect && typeof answer?.customInput === "string" && (
                  <blockquote style={{ margin: "8px 0 0", paddingLeft: 10, borderLeft: "3px solid var(--accent)", whiteSpace: "pre-wrap" }}>{answer.customInput}</blockquote>
                )}
                {discussionText !== undefined && (
                  <blockquote style={{ margin: "8px 0 0", paddingLeft: 10, borderLeft: "3px solid var(--accent)", whiteSpace: "pre-wrap" }}>{discussionText}</blockquote>
                )}
              </section>
            );
          })}
          {!result && <div style={{ color: "var(--text-muted)" }}>{t("chat.agentQuestionHint")}</div>}
          {result && !isError && (chatRedirect
            ? <div style={{ color: "var(--accent)" }}>{t("chat.chatAboutThis")}</div>
            : !answers && <SafeMarkdownBody>{resultText}</SafeMarkdownBody>)}
        </div>
      )}
      {result && isError && <PairedResult text={resultText} isEmpty={!resultText.trim()} isError />}
      <PairedResultImages images={images} isError={isError} />
    </div>
  );
}

function ToolCallBlock({ block, result, duration, smartTodoControlMode, smartTodoPendingOwnerDecisions }: { block: ToolCallContent; result?: ToolResultMessage; duration?: number; smartTodoControlMode?: "active" | "paused_by_owner" | "scope_uncertain" | "completed"; smartTodoPendingOwnerDecisions?: number }) {
  const { t } = useI18n();
  const normalizedToolName = block.toolName.toLowerCase();
  const isEditTool = normalizedToolName === "edit" ||
    normalizedToolName.startsWith("edit_") ||
    normalizedToolName.endsWith(".edit") ||
    normalizedToolName.endsWith("_edit") ||
    normalizedToolName.includes("str_replace") ||
    normalizedToolName.includes("replace_editor");
  const [expanded, setExpanded] = useState(isEditTool);
  if (normalizedToolName === "ask") return <AskToolCallView block={block} result={result} />;

  // #209: a `smart_todo` call is one line — the operation and what it changed —
  // not the generic tool card and not a copy of the whole task map (the
  // session's Smart TODO panel shows that). Explicit branch before the
  // `_todo` suffix check below, which would otherwise swallow `smart_todo`
  // into the native checklist preview.
  if (isSmartTodoToolName(normalizedToolName)) {
    return <SmartTodoToolNote input={block.input} resultText={result ? getMessageText(result.content) : undefined} isError={result?.isError} pending={!result} controlMode={smartTodoControlMode} pendingOwnerDecisions={smartTodoPendingOwnerDecisions} />;
  }

  const inputStr = JSON.stringify(block.input, null, 2);
  const isTodoTool = normalizedToolName === "todo" || normalizedToolName.endsWith(".todo") || normalizedToolName.endsWith("_todo");
  const isBashTool = normalizedToolName === "bash" || normalizedToolName.startsWith("bash ") || normalizedToolName.endsWith(".bash") || normalizedToolName.endsWith("_bash");
  const resultDiff = result && !result.isError ? getResultDiff(result) : null;
  const todoPhases = isTodoTool ? getTodoPreviewPhases(block, result) : null;
  const diffStats = resultDiff
    ? resultDiff.text.split(/\r?\n/).reduce(
        (stats, line) => {
          if (line.startsWith("+") && !line.startsWith("+++")) stats.added += 1;
          if (line.startsWith("-") && !line.startsWith("---")) stats.removed += 1;
          return stats;
        },
        { added: 0, removed: 0 },
      )
    : null;

  const resultText = result
    ? result.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n")
    : null;
  const resultImages = result ? result.content.filter((b): b is ImageContent => b.type === "image") : [];
  const resultIsEmpty = resultText === null ? false : (resultText.trim() === "(no output)" || resultText.trim() === "");
  const isError = result?.isError ?? false;

  if (isBashTool) {
    const consoleView = (
      <ConsoleOutputPreview
        command={isRecord(block.input) && typeof block.input.command === "string" ? block.input.command : ""}
        output={resultText ?? ""}
        pending={!result}
        isError={isError}
        duration={duration}
        local={normalizedToolName.includes("(local)")}
      />
    );
    if (resultImages.length === 0) return consoleView;
    return (
      <>
        {consoleView}
        <PairedResultImages images={resultImages} isError={isError} />
      </>
    );
  }

  if (isTodoTool && todoPhases) {
    return <TodoChecklistPreview phases={todoPhases} />;
  }

  const hasStructuredPreview = Boolean(todoPhases || resultDiff);
  const headerPreview = getStructuredToolPreview(block, todoPhases);


  return (
    <div
      style={{
        borderRadius: 7,
        overflow: "hidden",
        fontSize: 12,
        border: isError ? "1px solid rgba(248,113,113,0.45)" : "1px solid rgba(34,197,94,0.25)",
        background: isError ? "rgba(248,113,113,0.05)" : "rgba(34,197,94,0.04)",
      }}
    >

      <button
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          width: "100%",
          padding: "6px 10px",
          background: "none",
          border: "none",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
          minWidth: 0,
        }}
      >
        <ToolBlockIcon toolName={block.toolName} isError={isError} />


        <span style={{ color: isError ? "#f87171" : "#16a34a", fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 11, flexShrink: 0 }}>
          {localizedToolName(block.toolName, t)}
        </span>
        <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
          {headerPreview}
        </span>
        {diffStats && (
          <span
            title={`${diffStats.added} lines added, ${diffStats.removed} lines removed`}
            aria-label={`${diffStats.added} lines added, ${diffStats.removed} lines removed`}
            style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 11, fontVariantNumeric: "tabular-nums" }}
          >
            <span style={{ color: "var(--success)" }}>+{diffStats.added}</span>
            <span style={{ color: "var(--danger)" }}>−{diffStats.removed}</span>
          </span>
        )}
        {duration !== undefined && (
          <span style={{ fontSize: 11, color: "var(--text-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{duration}s</span>
        )}
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
          <polyline points="2 3.5 5 6.5 8 3.5" />
        </svg>
      </button>

      {resultDiff && (
        <div style={{ maxHeight: expanded ? 560 : 260, overflowY: "auto", overflowX: "hidden", borderTop: "1px solid rgba(34,197,94,0.15)" }}>
          <PairedDiffResult diff={resultDiff} />
        </div>
      )}

      {result && isError && (
        <PairedResult text={resultText ?? ""} isEmpty={resultIsEmpty} isError />
      )}

      {expanded && !hasStructuredPreview && (
        <pre
          style={{
            margin: 0,
            padding: "8px 10px",
            color: "var(--text-muted)",
            fontSize: 12,
            lineHeight: 1.5,
            overflow: "auto",
            background: "var(--bg-subtle)",
            borderTop: isError ? "1px solid rgba(248,113,113,0.25)" : "1px solid rgba(34,197,94,0.2)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
          }}
        >
          {inputStr}
        </pre>
      )}

      {expanded && result && !hasStructuredPreview && !isError && (
        <PairedResult
          text={resultText ?? ""}
          isEmpty={resultIsEmpty}
          isError={false}
        />
      )}

      {/* Image blocks in a tool result render regardless of `expanded`/`resultIsEmpty`:
          an image-returning tool often has no text output at all. */}
      <PairedResultImages images={resultImages} isError={isError} />
    </div>
  );
}
type ToolIconKind = "read" | "write" | "glob" | "grep" | "edit" | "bash" | "todo" | "eval" | "task" | "browser" | "image" | "generic";

const TOOL_ICON_COLORS: Record<ToolIconKind, string> = {
  read: "var(--accent)",
  write: "var(--warning)",
  glob: "var(--accent-hover)",
  grep: "var(--accent)",
  edit: "var(--warning)",
  bash: "var(--success)",
  todo: "var(--warning)",
  eval: "var(--accent-hover)",
  task: "var(--accent)",
  browser: "var(--accent-hover)",
  image: "var(--success)",
  generic: "var(--text-dim)",
};

function toolNameHasPart(toolName: string, part: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return normalized === part ||
    normalized.endsWith(`.${part}`) ||
    normalized.endsWith(`_${part}`) ||
    normalized.split(/[.\s:_-]+/).includes(part);
}

function getToolIconKind(toolName: string): ToolIconKind {
  const normalized = toolName.trim().toLowerCase();
  if (normalized.includes("str_replace") || normalized.includes("replace_editor") || toolNameHasPart(normalized, "edit")) return "edit";
  if (toolNameHasPart(normalized, "read") || toolNameHasPart(normalized, "cat")) return "read";
  if (toolNameHasPart(normalized, "write") || toolNameHasPart(normalized, "save")) return "write";
  if (toolNameHasPart(normalized, "glob") || toolNameHasPart(normalized, "find")) return "glob";
  if (toolNameHasPart(normalized, "grep") || toolNameHasPart(normalized, "search")) return "grep";
  if (toolNameHasPart(normalized, "bash") || toolNameHasPart(normalized, "shell") || toolNameHasPart(normalized, "exec")) return "bash";
  if (toolNameHasPart(normalized, "todo")) return "todo";
  if (toolNameHasPart(normalized, "eval")) return "eval";
  if (toolNameHasPart(normalized, "task") || toolNameHasPart(normalized, "agent")) return "task";
  if (toolNameHasPart(normalized, "browser") || toolNameHasPart(normalized, "web_search") || toolNameHasPart(normalized, "fetch")) return "browser";
  if (toolNameHasPart(normalized, "image") || toolNameHasPart(normalized, "inspect_image")) return "image";
  return "generic";
}

function ToolBlockIcon({ toolName, isError }: { toolName: string; isError: boolean }) {
  const kind = getToolIconKind(toolName);
  const color = isError ? "var(--danger)" : TOOL_ICON_COLORS[kind];

  return (
    <span
      aria-hidden="true"
      data-tool-icon={kind}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 14,
        height: 14,
        flexShrink: 0,
        color,
      }}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
        <ToolIconGlyph kind={kind} />
      </svg>
    </span>
  );
}

function ToolIconGlyph({ kind }: { kind: ToolIconKind }) {
  switch (kind) {
    case "read":
      return (
        <>
          <path d="M2.75 1.75h5.5l3 3v7.5h-8.5V1.75Z" />
          <path d="M8.25 1.75v3h3" />
          <path d="M4.2 9.1c1.1-1.4 3.6-1.4 4.7 0-1.1 1.4-3.6 1.4-4.7 0Z" />
          <circle cx="6.55" cy="9.1" r="0.7" fill="currentColor" stroke="none" />
        </>
      );
    case "write":
      return (
        <>
          <path d="M2.75 1.75h5.5l3 3v7.5h-8.5V1.75Z" />
          <path d="M8.25 1.75v3h3" />
          <path d="M6.55 6.25v4.15m-1.7-1.55 1.7 1.7 1.7-1.7" />
        </>
      );
    case "glob":
      return (
        <>
          <path d="M1.75 4.5A1.25 1.25 0 0 1 3 3.25h2.25l1.35 1.35h4.4A1.25 1.25 0 0 1 12.25 5.85v5.1A1.25 1.25 0 0 1 11 12.2H3a1.25 1.25 0 0 1-1.25-1.25V4.5Z" />
          <path d="M9 7.1v3.8M7.1 9h3.8M7.65 7.65l2.7 2.7m0-2.7-2.7 2.7" />
        </>
      );
    case "grep":
      return (
        <>
          <circle cx="5.9" cy="5.9" r="3.25" />
          <path d="m8.35 8.35 3.25 3.25" />
          <path d="M4.6 5.2h2.5M4.6 6.8h1.7" />
        </>
      );
    case "edit":
      return (
        <>
          <path d="M2.75 1.75h5.5l3 3v7.5h-8.5V1.75Z" />
          <path d="M8.25 1.75v3h3" />
          <path d="m4.45 10.55 4.75-4.75 1.45 1.45-4.75 4.75-1.95.5.5-1.95Z" />
          <path d="m8.45 6.55 1.45 1.45" />
        </>
      );
    case "bash":
      return (
        <>
          <rect x="1.5" y="2.1" width="11" height="9.8" rx="1.3" />
          <path d="m4 5.2 1.8 1.8L4 8.8M7.2 8.8h2.3" />
        </>
      );
    case "todo":
      return (
        <>
          <path d="M5.5 3.25h7M5.5 7h7M5.5 10.75h7" />
          <path d="m1.5 3.1 1 1 1.7-1.9M1.5 6.85l1 1 1.7-1.9M1.5 10.6l1 1 1.7-1.9" />
        </>
      );
    case "eval":
      return (
        <>
          <path d="m5 2.5-3 4.5 3 4.5M9 2.5l3 4.5-3 4.5M7.8 2 6.2 12" />
        </>
      );
    case "task":
      return (
        <>
          <circle cx="3.1" cy="3.2" r="1.25" />
          <circle cx="10.9" cy="3.2" r="1.25" />
          <circle cx="10.9" cy="10.8" r="1.25" />
          <path d="M4.35 3.2h2.1a2.9 2.9 0 0 1 2.9 2.9v3.45" />
          <path d="M9.35 3.2h-1.1" />
        </>
      );
    case "browser":
      return (
        <>
          <circle cx="7" cy="7" r="5.2" />
          <path d="M1.9 7h10.2M7 1.8c1.45 1.4 2.2 3.15 2.2 5.2S8.45 10.8 7 12.2C5.55 10.8 4.8 9.05 4.8 7S5.55 3.2 7 1.8Z" />
        </>
      );
    case "image":
      return (
        <>
          <rect x="1.75" y="2.25" width="10.5" height="9.5" rx="1.15" />
          <circle cx="4.8" cy="5.1" r="1" />
          <path d="m2.6 10 2.6-2.7 1.8 1.8 1.45-1.45 2.95 2.95" />
        </>
      );
    case "generic":
      return (
        <>
          <rect x="1.75" y="2" width="10.5" height="10" rx="1.3" />
          <path d="M4.35 5h5.3M4.35 7.35h3.8M4.35 9.7h4.6" />
        </>
      );
  }
}

type TodoPreviewStatus = "pending" | "in_progress" | "completed" | "abandoned" | "blocked";

interface TodoPreviewTask {
  content: string;
  status: TodoPreviewStatus;
  blocker?: string;
}

interface TodoPreviewPhase {
  name: string;
  tasks: TodoPreviewTask[];
}

function getTodoPreviewPhases(block: ToolCallContent, result?: ToolResultMessage): TodoPreviewPhase[] | null {
  const details = result?.details;
  if (isRecord(details) && Array.isArray(details.phases)) {
    const phases = details.phases.flatMap((phase): TodoPreviewPhase[] => {
      if (!isRecord(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) return [];
      const tasks = phase.tasks.flatMap((task): TodoPreviewTask[] => {
        if (!isRecord(task) || typeof task.content !== "string" || !isTodoPreviewStatus(task.status)) return [];
        return [{ content: task.content, status: task.status, blocker: typeof task.blocker === "string" ? task.blocker : undefined }];
      });
      return tasks.length > 0 ? [{ name: phase.name, tasks }] : [];
    });
    if (phases.length > 0) return phases;
  }

  const input = block.input;
  if (!isRecord(input) || !Array.isArray(input.list)) return null;
  const phases = input.list.flatMap((phase): TodoPreviewPhase[] => {
    if (!isRecord(phase) || typeof phase.phase !== "string" || !Array.isArray(phase.items)) return [];
    const tasks = phase.items
      .filter((item): item is string => typeof item === "string")
      .map((content) => ({ content, status: "pending" as const }));
    return tasks.length > 0 ? [{ name: phase.phase, tasks }] : [];
  });
  return phases.length > 0 ? phases : null;
}

function isTodoPreviewStatus(value: unknown): value is TodoPreviewStatus {
  return value === "pending" || value === "in_progress" || value === "completed" || value === "abandoned" || value === "blocked";
}

function TodoChecklistPreview({ phases }: { phases: TodoPreviewPhase[] }) {
  const totalTasks = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
  const completedTasks = phases.reduce(
    (sum, phase) => sum + phase.tasks.filter((task) => task.status === "completed").length,
    0,
  );

  return (
    <div className="todo-checklist-preview" role="list" aria-label={`Todo ${totalTasks} tasks`}>
      <div className="todo-checklist-header">
        <svg className="todo-checklist-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M5.5 3.25h7M5.5 7h7M5.5 10.75h7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          <path d="m1.5 3.1 1 1 1.7-1.9M1.5 6.85l1 1 1.7-1.9M1.5 10.6l1 1 1.7-1.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="todo-checklist-title">Todo</span>
        <span className="todo-checklist-count">{totalTasks} {totalTasks === 1 ? "task" : "tasks"}</span>
        {completedTasks > 0 && completedTasks < totalTasks && (
          <span className="todo-checklist-progress">{completedTasks}/{totalTasks}</span>
        )}
      </div>
      <div className="todo-checklist-body">
        {phases.map((phase, phaseIndex) => (
          <div key={`${phase.name}-${phaseIndex}`} className="todo-checklist-phase">
            {phases.length > 1 && <div className="todo-checklist-phase-name">{phase.name}</div>}
            {phase.tasks.map((task, taskIndex) => (
              <TodoChecklistRow key={`${task.content}-${taskIndex}`} task={task} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function TodoChecklistRow({ task }: { task: TodoPreviewTask }) {
  const completed = task.status === "completed";
  const abandoned = task.status === "abandoned";
  const active = task.status === "in_progress";
  const blocked = task.status === "blocked";
  const marker = completed ? "✓" : abandoned ? "×" : blocked ? "!" : active ? "›" : "";
  const statusClass = completed
    ? "is-completed"
    : abandoned
    ? "is-abandoned"
    : blocked
    ? "is-blocked"
    : active
    ? "is-active"
    : "is-pending";

  return (
    <div
      role="listitem"
      aria-label={`${task.status}: ${task.content}`}
      className={`todo-checklist-row ${statusClass}`}
    >
      <span aria-hidden="true" className="todo-checklist-marker">
        {marker}
      </span>
      <span className="todo-checklist-content">
        {task.content}
        {blocked && task.blocker ? <span className="todo-checklist-blocker"> ({task.blocker})</span> : null}
      </span>
    </div>
  );
}

function ConsoleOutputPreview({
  command,
  output,
  pending,
  isError,
  duration,
  local,
}: {
  command: string;
  output: string;
  pending: boolean;
  isError: boolean;
  duration?: number;
  local?: boolean;
}) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const normalizedLines = normalizeCustomPanelLines(output.split(/\r?\n/));
  const outputLines = normalizedLines.length === 1 && normalizedLines[0] === "" ? [] : normalizedLines;
  const statusLabel = pending ? t("chat.runningCommand") : isError ? "failed" : "";

  return (
    <div className={`shell-output-preview${isError ? " is-error" : ""}`}>
      <div className="shell-command-line">
        <span className="shell-command-prompt" aria-hidden="true">$</span>
        <SyntaxHighlighter
          className="shell-command-code"
          language="bash"
          style={isDark ? vscDarkPlus : vs}
          PreTag="span"
          CodeTag="span"
          wrapLongLines
          customStyle={{
            flex: 1,
            minWidth: 0,
            margin: 0,
            padding: 0,
            border: "none",
            overflow: "visible",
            background: "transparent",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 13,
            lineHeight: 1.55,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
          codeTagProps={{ style: { fontFamily: "var(--font-mono)" } }}
        >
          {command || " "}
        </SyntaxHighlighter>
        {local && <span className="shell-local-label">local</span>}
      </div>

      <div className="shell-output-panel">
        <div className="shell-output-divider">
          <span className="shell-output-label">Output</span>
          {statusLabel && <span className={`shell-output-status${isError ? " is-error" : pending ? " is-pending" : ""}`}>{statusLabel}</span>}
        </div>
        <div className="shell-output-body" aria-live={pending ? "polite" : undefined}>
          {outputLines.length === 0 && !pending && (
            <span className="shell-output-empty">{t("i18n.noOutput")}</span>
          )}
          {outputLines.map((line, lineIndex) => {
            const plainLine = stripAnsi(line).trimStart();
            const lineClass = isError || /^(?:error|fatal|failed|failure|✖|x\b)/i.test(plainLine)
              ? "is-error"
              : /^(?:warning|warn|!)/i.test(plainLine)
              ? "is-warning"
              : /^(?:success|passed|ok\b|✓|\+)/i.test(plainLine)
              ? "is-success"
              : "";
            return (
              <div key={lineIndex} className={`shell-output-line ${lineClass}`.trim()}>
                {parseAnsiLine(line).map((segment, segmentIndex) => (
                  Object.keys(segment.style).length > 0
                    ? <span key={segmentIndex} style={segment.style}>{segment.text}</span>
                    : <span key={segmentIndex}>{segment.text}</span>
                ))}
                {line === "" ? "\u00a0" : null}
              </div>
            );
          })}
          {pending && (
            <span className="shell-output-pending" aria-label={t("chat.runningCommand")}>▋</span>
          )}
        </div>
      </div>

      {duration !== undefined && (
        <div className="shell-output-footer">{duration}s</div>
      )}
    </div>
  );
}


function getStructuredToolPreview(block: ToolCallContent, phases: TodoPreviewPhase[] | null): string {
  if (phases) {
    const tasks = phases.flatMap((phase) => phase.tasks);
    const completed = tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length;
    return `${completed}/${tasks.length} tasks`;
  }
  return getToolPreview(block);
}

interface ResultDiff {
  text: string;
}

function PairedDiffResult({ diff }: {
  diff: ResultDiff;
}) {
  return (
    <div
      style={{
        borderTop: "1px solid rgba(34,197,94,0.15)",
        background: "var(--bg)",
      }}
    >
      <SplitPatchView text={diff.text} />
    </div>
  );
}

function SplitPatchView({ text }: { text: string }) {
  const { t } = useI18n();
  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  if (!files) return <PatchTextView text={text} />;
  const showFileHeaders = files.length > 1;

  return (
    <div style={{ background: "var(--bg)" }}>
      {files.map((file, fileIndex) => (
        <div
          key={fileIndex}
          style={{
            minWidth: 0,
            borderTop: fileIndex === 0 ? "none" : "1px solid var(--border)",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.55,
          }}
        >
          {showFileHeaders && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                position: "sticky",
                top: 0,
                zIndex: 1,
                background: "var(--bg-panel)",
                borderBottom: "1px solid var(--border)",
              }}
            >
               <SplitDiffHeader title={file.oldPath || t("i18n.before")} side="left" />
               <SplitDiffHeader title={file.newPath || t("i18n.after")} side="right" />
            </div>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" }}>
            {file.rows.map((row, rowIndex) => {
              if (row.type === "hunk") {
                return null;
              }

              return (
                <div key={rowIndex} style={{ display: "contents" }}>
                  <SplitDiffCellView cell={row.left} side="left" />
                  <SplitDiffCellView cell={row.right} side="right" />
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function SplitDiffHeader({ title, side }: { title: string; side: "left" | "right" }) {
  return (
    <div
      title={title}
      style={{
        padding: "5px 10px",
        color: "var(--text-dim)",
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {title}
    </div>
  );
}

function SplitDiffCellView({ cell, side }: { cell: SplitDiffCell; side: "left" | "right" }) {
  const bg =
    cell.type === "added"
      ? "rgba(34,197,94,0.12)"
      : cell.type === "removed"
      ? "rgba(248,113,113,0.13)"
      : cell.type === "empty"
      ? "var(--bg-subtle)"
      : "transparent";
  const marker =
    cell.type === "added" ? "+" : cell.type === "removed" ? "-" : " ";
  const markerColor =
    cell.type === "added" ? "#22c55e" : cell.type === "removed" ? "#f87171" : "var(--text-dim)";

  return (
    <div
      style={{
        display: "flex",
        minWidth: 0,
        background: bg,
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
      }}
    >
      <span
        style={{
          width: 42,
          padding: "0 6px",
          textAlign: "right",
          color: "var(--text-dim)",
          userSelect: "none",
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          flexShrink: 0,
        }}
      >
        {cell.lineNo ?? ""}
      </span>
      <span
        style={{
          width: 18,
          padding: "0 5px",
          color: markerColor,
          userSelect: "none",
          fontWeight: cell.type === "context" || cell.type === "empty" ? 400 : 700,
          flexShrink: 0,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          padding: "0 10px 0 0",
          color: cell.type === "empty" ? "var(--text-dim)" : "var(--text)",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {cell.text || "\u00a0"}
      </span>
    </div>
  );
}

function PatchTextView({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);

  return (
    <div style={{ fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.55, minWidth: 0 }}>
      {lines.map((line, i) => {
        const kind =
          line.startsWith("@@") ? "hunk" :
          line.startsWith("+") && !line.startsWith("+++") ? "added" :
          line.startsWith("-") && !line.startsWith("---") ? "removed" :
          "context";
        const bg =
          kind === "added" ? "rgba(34,197,94,0.12)" :
          kind === "removed" ? "rgba(248,113,113,0.13)" :
          kind === "hunk" ? "rgba(96,165,250,0.12)" :
          "transparent";
        const color =
          kind === "added" ? "#22c55e" :
          kind === "removed" ? "#f87171" :
          kind === "hunk" ? "var(--accent)" :
          "var(--text)";

        return (
          <div
            key={i}
            style={{
              display: "flex",
              background: bg,
              borderLeft: kind === "added"
                ? "3px solid #22c55e"
                : kind === "removed"
                ? "3px solid #f87171"
                : kind === "hunk"
                ? "3px solid var(--accent)"
                : "3px solid transparent",
            }}
          >
            <span
              style={{
                width: 48,
                padding: "0 8px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                borderRight: "1px solid var(--border)",
                textAlign: "right",
                userSelect: "none",
                flexShrink: 0,
              }}
            >
              {i + 1}
            </span>
            <span style={{ padding: "0 10px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color }}>
              {line || "\u00a0"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function getResultDiff(result: ToolResultMessage): ResultDiff | null {
  const details = (result as ToolResultMessage & { details?: unknown }).details;
  if (!isRecord(details)) return null;

  const patch = typeof details.patch === "string" ? details.patch : null;
  if (patch) return { text: patch };

  const diff = typeof details.diff === "string" ? details.diff : null;
  if (diff) return { text: diff };

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function PairedResult({ text, isEmpty, isError }: {
  text: string;
  isEmpty: boolean;
  isError: boolean;
}) {
  const { t } = useI18n();
  return (
    <div
      style={{
        borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "rgba(34,197,94,0.15)"}`,
        background: isError ? "rgba(248,113,113,0.04)" : "var(--bg-subtle)",
      }}
    >
      <pre
        style={{
          margin: 0,
          padding: "8px 10px",
          color: isError ? "#f87171" : (isEmpty ? "var(--text-dim)" : "var(--text-muted)"),
          fontSize: 12,
          lineHeight: 1.5,
          overflow: "auto",
          maxHeight: 400,
          background: "var(--bg)",
          whiteSpace: "pre-wrap",
          wordBreak: "break-all",
          fontStyle: isEmpty ? "italic" : "normal",
          opacity: isEmpty ? 0.6 : 1,
        }}
      >
         {isEmpty ? t("i18n.noOutput") : text}
      </pre>
    </div>
  );
}

/** Renders the `ImageContent` blocks of a tool result. Shares `imageSource` with UserMessageView. */
function PairedResultImages({ images, isError }: { images: ImageContent[]; isError: boolean }) {
  if (images.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        gap: 6,
        flexWrap: "wrap",
        padding: "8px 10px",
        borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "rgba(34,197,94,0.15)"}`,
        background: isError ? "rgba(248,113,113,0.04)" : "var(--bg-subtle)",
      }}
    >
      {images.map((img, i) => {
        const src = imageSource(img);
        if (!src) return null;
        return (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={i}
            src={src}
            alt=""
            style={{ maxWidth: "100%", maxHeight: 360, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid rgba(34,197,94,0.2)" }}
          />
        );
      })}
    </div>
  );
}

function FileMentionView({ message, cwd, onOpenFile }: { message: FileMentionMessage; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  const { t } = useI18n();
  const files = message.files ?? [];
  const time = formatTime(message.timestamp);
  if (files.length === 0) return null;

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
          background: "var(--bg)",
          maxWidth: "85%",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
          }}
        >
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
             {t("chat.fileMentionHeader")}
          </span>
          {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        <div style={{ padding: "9px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
          {files.map((file, i) => (
            <FileMentionRow key={`${file.path}-${i}`} file={file} cwd={cwd} onOpenFile={onOpenFile} />
          ))}
        </div>
      </div>
    </div>
  );
}

function FileMentionRow({ file, cwd, onOpenFile }: { file: FileMentionFile; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const name = getFileName(file.path);
  const hasContent = !!file.content;
  const metaText = file.lineCount !== undefined
    ? t("chat.fileMentionLines", { count: file.lineCount })
    : file.byteSize !== undefined
      ? formatMessageBytes(file.byteSize)
      : null;
  const skippedText = file.skippedReason === "tooLarge"
    ? t("chat.fileMentionSkippedTooLarge")
    : file.skippedReason === "binary"
      ? t("chat.fileMentionSkippedBinary")
      : null;
  const imageSrc = file.image ? imageSource(file.image) : "";

  const handleOpen = () => {
    if (!onOpenFile) return;
    onOpenFile(resolveLocalFilePath(file.path, cwd) ?? file.path);
  };

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {imageSrc && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={imageSrc}
            alt=""
            style={{ maxWidth: 64, maxHeight: 64, borderRadius: 4, objectFit: "cover", border: "1px solid var(--border)", flexShrink: 0 }}
          />
        )}
        <button
          type="button"
          title={file.path}
          aria-label={t("chat.openWrittenFile", { name })}
          onClick={handleOpen}
          disabled={!onOpenFile}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "2px 8px",
            fontSize: 12,
            fontFamily: "var(--font-mono)",
            color: "var(--text)",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border)",
            borderRadius: 6,
            cursor: onOpenFile ? "pointer" : "default",
          }}
        >
          {getFileIcon(name, 12)}
          <span>{name}</span>
        </button>
        {skippedText && (
          <span style={{ fontSize: 11, color: "var(--text-dim)", fontStyle: "italic" }}>{skippedText}</span>
        )}
        {metaText && (
          <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{metaText}</span>
        )}
        {hasContent && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? t("i18n.collapse") : t("i18n.expand")}
            title={expanded ? t("i18n.collapse") : t("i18n.expand")}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 18,
              height: 18,
              padding: 0,
              background: "none",
              border: "none",
              color: "var(--text-dim)",
              cursor: "pointer",
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
              <polyline points="2 3.5 5 6.5 8 3.5" />
            </svg>
          </button>
        )}
      </div>
      {expanded && hasContent && (
        <pre
          style={{
            margin: "4px 0 0",
            padding: "8px 10px",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            color: "var(--text-muted)",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border)",
            borderRadius: 6,
            maxHeight: 240,
            overflow: "auto",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {file.content}
        </pre>
      )}
    </div>
  );
}

/**
 * #138: a journal `model_change` rendered as a transcript system row.
 *
 * The composer's model chip follows the configured default (a retry fallback
 * is ephemeral in the journal), so without this row a degrade that happened
 * before a reload leaves no trace in the chat. `role: "fallback"` (or the
 * SDK's resolvedModelIsFallback flag) marks the degrade and tints it amber,
 * the same palette as the live fallback banner.
 */
function ModelChangeMessageView({ message }: { message: CustomMessage }) {
  const { t } = useI18n();
  const model = getMessageText(message.content);
  const details = (message.details ?? {}) as { role?: unknown; resolvedModelIsFallback?: unknown };
  const role = typeof details.role === "string" && details.role ? details.role : "default";
  const isFallback = role === FALLBACK_MODEL_ROLE || details.resolvedModelIsFallback === true;
  const time = formatTime(message.timestamp);
  const label = isFallback
    ? t("chat.modelFallback", { model, role })
    : t("chat.modelChanged", { model });

  return (
    <div
      data-testid="model-change-row"
      data-fallback={isFallback ? "true" : "false"}
      style={{
        marginBottom: 12,
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontSize: 12,
        color: isFallback ? "rgba(180,130,0,0.95)" : "var(--text-muted)",
      }}
    >
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
        <path d="M16 3h5v5" />
        <path d="M8 21H3v-5" />
        <path d="M21 3l-7 7" />
        <path d="M3 21l7-7" />
      </svg>
      <span style={{ minWidth: 0, overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 11 }}>{label}</span>
      {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
    </div>
  );
}

function CompactionMessageView({ message }: { message: CustomMessage }) {
  const { t } = useI18n();
  const summary = getMessageText(message.content);
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]);
  const time = formatTime(message.timestamp);

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
          background: "var(--bg)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
          }}
        >
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
            compaction
          </span>
          {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        <div style={{ padding: "11px 13px 12px" }}>
          <div style={{ color: "var(--text)", fontSize: 15, fontWeight: 700, lineHeight: 1.35 }}>
             {t("i18n.conversationCompacted")}
          </div>
          <div style={{ marginTop: 3, marginBottom: 10, color: "var(--text)", fontSize: 14, lineHeight: 1.5 }}>
             {t("i18n.compactionDescription")}
          </div>
          {parsedSummary.body ? (
            <MarkdownBody className="markdown-compaction-message">{parsedSummary.body}</MarkdownBody>
          ) : (
             <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("i18n.noSummary")}</span>
          )}
          <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
        </div>
      </div>
    </div>
  );
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(`${readFiles.length} read`);
  if (modifiedFiles.length > 0) parts.push(`${modifiedFiles.length} modified`);

  return (
    <details className="compaction-file-details">
       <summary>{t("i18n.fileContext", { details: parts.join(", ") })}</summary>
       {modifiedFiles.length > 0 && <CompactionFileList title={t("i18n.modifiedFiles")} files={modifiedFiles} />}
       {readFiles.length > 0 && <CompactionFileList title={t("i18n.readFiles")} files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}


/** #185 follow-up: complete rendered system prompt at the transcript top.
 *  Collapsed by default, but the header always carries the block count and
 *  capture source/time so collapsed never reads as "missing" (the #185
 *  inspector lesson). The first (base-template) block starts open. */
export function SystemPromptMessageView({ prompt, cwd }: { prompt: TranscriptSystemPrompt; cwd?: string | null }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [editingBlock, setEditingBlock] = useState<number | null>(null);
  const hasBlocks = prompt.blocks.length > 0;
  const captured = prompt.capturedAt ? formatTime(Date.parse(prompt.capturedAt)) : "";
  const sourceLabel = t(prompt.source === "live" ? "systemPrompt.sourceLive" : prompt.source === "persisted" ? "systemPrompt.sourcePersisted" : "systemPrompt.sourceJournal");
  const copyAll = () => {
    copyText(prompt.blocks.join("\n\n")).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ border: "1px solid color-mix(in srgb, #0d9488 35%, var(--border))", borderRadius: 8, overflow: "hidden", background: "var(--bg)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text-muted)", fontSize: 12 }}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="#0d9488" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
            <path d="M5.1 1.2h1.8l.3 1.4a3.5 3.5 0 0 1 1.2.7l1.4-.5.9 1.6-1.1 1a3.5 3.5 0 0 1 0 1.4l1.1 1-.9 1.6-1.4-.5a3.5 3.5 0 0 1-1.2.7l-.3 1.4H5.1l-.3-1.4a3.5 3.5 0 0 1-1.2-.7l-1.4.5-.9-1.6 1.1-1a3.5 3.5 0 0 1 0-1.4l-1.1-1 .9-1.6 1.4.5a3.5 3.5 0 0 1 1.2-.7l.3-1.4Z" />
            <circle cx="6" cy="6" r="1.6" />
          </svg>
          <span style={{ color: "#0d9488", fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
            {hasBlocks ? t("systemPrompt.title") : t("systemPrompt.notCapturedTitle")}
          </span>
          {hasBlocks && <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("systemPrompt.meta", { count: prompt.blocks.length, source: sourceLabel })}{captured ? ` · ${captured}` : ""}{prompt.truncated ? ` · ${t("systemPrompt.truncated")}` : ""}</span>}
        </div>
        {hasBlocks ? (
          <details>
            <summary style={{ padding: "8px 10px", cursor: "pointer", color: "var(--text-muted)", fontSize: 12 }}>
              {t("systemPrompt.showComplete", { count: prompt.blocks.length })}
            </summary>
            <div style={{ padding: "0 10px 10px" }}>
              {prompt.blocks.map((block, index) => (
                <details key={index} open={index === 0} style={{ marginBottom: 8, border: "1px solid var(--border)", borderRadius: 6, overflow: "hidden" }}>
                  <summary style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 9px", cursor: "pointer", background: "var(--bg-subtle)", color: "var(--text-muted)", fontSize: 12, fontFamily: "var(--font-mono)" }}>
                    <span>{t("systemPrompt.block", { index: index + 1 })} · {block.length} {t("systemPrompt.chars")}</span>
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      onClick={(event) => { event.preventDefault(); event.stopPropagation(); setEditingBlock(index); }}
                      style={{ marginLeft: "auto", padding: "2px 8px", border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg-panel)", color: "var(--text-muted)", cursor: "pointer", fontSize: 11, fontFamily: "inherit" }}
                    >
                      {t("prompts.edit")}
                    </button>
                  </summary>
                  <pre style={{ margin: 0, padding: "9px 10px", background: "var(--bg)", color: "var(--text)", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 520, overflow: "auto", fontFamily: "var(--font-mono)" }}>{block}</pre>
                </details>
              ))}
            </div>
          </details>
        ) : (
          <div style={{ padding: "8px 10px", color: "var(--text-dim)", fontSize: 12 }}>{t("systemPrompt.notCapturedHint")}</div>
        )}
        {hasBlocks && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 9px", borderTop: "1px solid var(--border)", background: "var(--bg-subtle)" }}>
            <button onClick={copyAll} style={{ padding: "3px 7px", border: "none", background: "none", color: copied ? "var(--accent)" : "var(--text-dim)", cursor: "pointer", fontSize: 11 }}>
              {copied ? t("i18n.copied") : t("i18n.copy")}
            </button>
          </div>
        )}
      {editingBlock !== null && (
        <PromptBlockEditor blockIndex={editingBlock} cwd={cwd ?? null} onClose={() => setEditingBlock(null)} />
      )}
      </div>
    </div>
  );
}

function CustomMessageView({ message, cwd, onOpenFile }: { message: CustomMessage; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  const { t } = useI18n();
  const isHiddenDisplay = message.display === false;
  const [contentExpanded, setContentExpanded] = useState(!isHiddenDisplay);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = getMessageText(message.content);
  // #143: `irc:incoming` bodies carry a literal `<irc>` envelope from the SDK
  // template; render the sender in the header and the bare body as markdown.
  const irc = message.customType === "irc:incoming" ? parseIrcEnvelope(text) : null;
  const ircFrom = irc ? irc.from || (isRecord(message.details) && typeof message.details.from === "string" ? message.details.from : "") : "";
  const body = irc ? irc.body : text;
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const title = irc ? t("injection.source.irc-incoming") : formatCustomType(message.customType, t);
  const time = formatTime(message.timestamp);
  const isSystemPrelude = message.customType === "eager-task-prelude";

  const copyContent = () => {
    copyText(body || detailsText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: `1px solid ${isSystemPrelude ? "color-mix(in srgb, #0d9488 35%, var(--border))" : "var(--border)"}`,
          borderRadius: 8,
          overflow: "hidden",
          background: isHiddenDisplay ? "var(--bg-subtle)" : "var(--bg)",
          opacity: isHiddenDisplay && !contentExpanded ? 0.82 : 1,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
            fontSize: 12,
          }}
        >
          {isSystemPrelude && (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="#0d9488" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
              <path d="M5.1 1.2h1.8l.3 1.4a3.5 3.5 0 0 1 1.2.7l1.4-.5.9 1.6-1.1 1a3.5 3.5 0 0 1 0 1.4l1.1 1-.9 1.6-1.4-.5a3.5 3.5 0 0 1-1.2.7l-.3 1.4H5.1l-.3-1.4a3.5 3.5 0 0 1-1.2-.7l-1.4.5-.9-1.6 1.1-1a3.5 3.5 0 0 1 0-1.4l-1.1-1 .9-1.6 1.4.5a3.5 3.5 0 0 1 1.2-.7l.3-1.4Z" />
              <circle cx="6" cy="6" r="1.6" />
            </svg>
          )}
          <span style={{ color: isSystemPrelude ? "#0d9488" : "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
            {title}
          </span>
          {irc && ircFrom && <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("i18n.ircFromAgent", { name: ircFrom })}</span>}
          {irc?.replyTo && <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("i18n.ircReplyTo", { name: irc.replyTo })}</span>}
           {isHiddenDisplay && <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("i18n.hiddenExtensionMessage")}</span>}
          {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        {contentExpanded ? (
          <div style={{ padding: "6px 9px" }}>
            {images.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: body ? 8 : 0 }}>
                {images.map((img, i) => {
                  const src = imageSource(img);
                  if (!src) return null;
                  return (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={i}
                      src={src}
                      alt=""
                      style={{ maxWidth: 240, maxHeight: 240, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid var(--border)" }}
                    />
                  );
                })}
              </div>
            )}
            {body ? <MarkdownBody className="markdown-custom-message" cwd={cwd} onOpenFile={onOpenFile}>{body}</MarkdownBody> : <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("i18n.noMessage")}</span>}
          </div>
        ) : (
          <button
            onClick={() => setContentExpanded(true)}
            style={{
              display: "block",
              width: "100%",
              padding: "8px 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-dim)",
              cursor: "pointer",
              fontSize: 12,
              textAlign: "left",
            }}
          >
             {body ? previewText(body) : t("i18n.showExtensionMessage")}
          </button>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 9px",
            borderTop: "1px solid var(--border)",
            background: "var(--bg-subtle)",
          }}
        >
          {text || detailsText ? (
            <button
              onClick={copyContent}
              style={{
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: copied ? "var(--accent)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
               {copied ? t("i18n.copied") : t("i18n.copy")}
            </button>
          ) : null}
          {(hasDetails || isHiddenDisplay) && (
            <button
              onClick={() => {
                if (isHiddenDisplay) setContentExpanded((v) => !v);
                else setDetailsExpanded((v) => !v);
              }}
              style={{
                marginLeft: "auto",
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              {isHiddenDisplay
                 ? (contentExpanded ? t("i18n.collapse") : t("i18n.expand"))
                 : (detailsExpanded ? t("i18n.hideDetails") : t("i18n.showDetails"))}
            </button>
          )}
        </div>

        {hasDetails && ((isHiddenDisplay && contentExpanded) || (!isHiddenDisplay && detailsExpanded)) && (
          <pre
            style={{
              margin: 0,
              padding: "9px 10px",
              borderTop: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 360,
              overflow: "auto",
              fontFamily: "var(--font-mono)",
            }}
          >
            {detailsText}
          </pre>
        )}
      </div>
    </div>
  );
}

function getMessageText(content: CustomMessage["content"] | UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function getMessageImages(content: CustomMessage["content"] | UserMessage["content"]): ImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((b): b is ImageContent => b.type === "image");
}

/**
 * Resolves an image block to an `<img src>`.
 * lib/types.ts `ImageContent` uses `{source:{type,data,media_type,url}}`;
 * the pi-ai on-disk format uses flat `{data, mimeType}` — both are handled.
 */
function imageSource(img: ImageContent): string {
  const flat = img as unknown as { data?: string; mimeType?: string };
  if (img.source) {
    return img.source.type === "base64"
      ? `data:${img.source.media_type};base64,${img.source.data}`
      : img.source.url ?? "";
  }
  return flat.data ? `data:${flat.mimeType};base64,${flat.data}` : "";
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** #143: custom_message header label — injection-sources label when known. */
function formatCustomType(type: string, t: (key: string) => string): string {
  const normalized = type.trim();
  if (!normalized) return t("injection.source.extension");
  const source = classifyCustomType(normalized, "");
  return source.sourceId === "unknown" ? normalized : t(`injection.source.${source.sourceId}`);
}

function previewText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
}


function getToolPreview(block: ToolCallContent): string {
  const input = block.input;
  if (!input || typeof input !== "object") return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";

  const normalizedToolName = block.toolName.toLowerCase();
  if (isIntentToolName(normalizedToolName) && typeof input.i === "string") {
    const intent = input.i.trim();
    if (intent) return intent.slice(0, 120);
  }
  if (
    (normalizedToolName === "eval" || normalizedToolName.endsWith(".eval") || normalizedToolName.endsWith("_eval")) &&
    typeof input.title === "string"
  ) {
    const title = input.title.trim();
    if (title) return title.slice(0, 120);
  }

  // Common tool input patterns
  if ("command" in input) return String(input.command).slice(0, 120);
  if ("path" in input) return String(input.path).slice(0, 120);
  if ("file_path" in input) return String(input.file_path).slice(0, 120);
  if ("pattern" in input) return String(input.pattern).slice(0, 120);
  if ("query" in input) return String(input.query).slice(0, 120);

  const first = input[keys[0]];
  return String(first).slice(0, 120);
}



function isIntentToolName(toolName: string): boolean {
  return ["grep", "read", "write", "glob"].some((name) =>
    toolName === name || toolName.endsWith(`.${name}`) || toolName.endsWith(`_${name}`),
  );
}


function formatUsage(usage: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
}): string {
  const parts = [];
  if (usage.input) parts.push(`${usage.input.toLocaleString()} in`);
  if (usage.output) parts.push(`${usage.output.toLocaleString()} out`);
  if (usage.cacheRead) parts.push(`${usage.cacheRead.toLocaleString()} cache R`);
  if (usage.cacheWrite) parts.push(`${usage.cacheWrite.toLocaleString()} cache W`);
  if (usage.cost?.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
  return parts.join(" · ");
}

function BashExecutionView({ message, sessionId }: { message: BashExecutionMessage; sessionId?: string }) {
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);

  const isPending = !message.output && message.exitCode === undefined && !message.cancelled;
  const isError = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
  const fullOutputUrl = sessionId && message.fullOutputPath
    ? apiPath(`/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`)
    : null;
  const showFullButton = message.truncated && fullOutputUrl && fullOutput === null;
  const displayOutput = fullOutput ?? message.output;

  async function loadFullOutput() {
    if (!fullOutputUrl) return;
    setLoadingFull(true);
    setFullError(null);
    try {
      const res = await fetch(fullOutputUrl);
      const d = await res.json() as { success?: boolean; data?: { output?: string }; error?: string };
      if (d.success) {
        setFullOutput(d.data?.output ?? "");
      } else {
        setFullError(d.error ?? "failed");
      }
    } catch (e) {
      setFullError(String(e));
    } finally {
      setLoadingFull(false);
    }
  }

  // Reuse the terminal renderer so user-run bash matches agent-run shell output.
  // Synthesize an equivalent ToolCallContent + ToolResultMessage pair.
  const toolName = message.excludeFromContext ? "bash (local)" : "bash";
  const block: ToolCallContent = {
    type: "toolCall",
    toolCallId: `bash-${message.timestamp ?? ""}`,
    toolName,
    input: { command: message.command },
  };
  const result: ToolResultMessage | undefined = isPending
    ? undefined
    : {
        role: "toolResult",
        toolCallId: block.toolCallId,
        toolName,
        content: displayOutput ? [{ type: "text", text: displayOutput }] : [],
        isError,
        timestamp: message.timestamp,
      };

  return (
    <div style={{ margin: "6px 0" }}>
      <ToolCallBlock block={block} result={result} />
      {message.truncated && fullOutputUrl && (
        <div style={{ padding: "4px 10px", fontSize: 11, marginTop: -1 }}>
          {showFullButton && (
            <button
              onClick={loadFullOutput}
              disabled={loadingFull}
              style={{ background: "none", border: "none", color: "var(--accent)", cursor: loadingFull ? "default" : "pointer", fontSize: 11, padding: 0, textDecoration: "underline" }}
            >
              {loadingFull ? "loading…" : "view full output"}
            </button>
          )}
          <a
            href={`${fullOutputUrl}&download=1`}
            style={{ marginLeft: showFullButton ? 10 : 0, color: "var(--accent)", fontSize: 11, textDecoration: "underline" }}
          >
            download full output
          </a>
          {fullError && <span style={{ marginLeft: 6, color: "var(--text-dim)", fontSize: 11 }}>({fullError})</span>}
        </div>
      )}
    </div>
  );
}
