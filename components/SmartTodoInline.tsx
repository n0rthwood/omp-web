"use client";

import { useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { describeSmartTodoCall, parseSmartTodoText, summarizeSmartTodoText, type SmartTodoTextBlock } from "@/lib/smart-todo-model";
import { openSmartTodoPanel } from "./SmartTodoPanel";
import { SmartTodoCaret } from "./SmartTodoTree";

// #209: Smart TODO in the transcript is a one-line note, never a text dump.
//
// The session's task panel is the home of the tree, the ledger and the judge
// history; a card, a hidden context message or a `smart_todo` tool call only
// has to say what happened at that point. Each renders as one summary line
// that expands into the plugin's own text split into labelled blocks (the
// verdict, what changed, what to do), bounded in height. Bodies are
// plugin-rendered from untrusted node data: text nodes only, never markdown.

const NOTE_KINDS: readonly string[] = ["context", "reminder", "resume", "owner", "second-opinion"];
const OPS: readonly string[] = ["view", "init", "add", "start", "reopen", "focus", "done", "block", "drop", "note", "report", "decide", "req_add", "req_met", "owner", "answer", "goal_start", "goal_ground", "goal_ask_owner", "goal_answer", "goal_plan", "goal_revise", "goal_propose", "goal_status", "goal_cancel", "goal_confirm", "pause", "resume", "disable", "btw", "btw_add", "btw_promote"];

function Mark() {
  return (
    <svg className="stodo-note-mark" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M2 3.2h1.6M2 7h1.6M5.2 10.8h1.6M5.4 3.2H12M5.4 7H12M8.6 10.8H12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function Blocks({ blocks }: { blocks: SmartTodoTextBlock[] }) {
  return (
    <>
      {blocks.map((block, index) => (
        <div key={index} className="stodo-block" data-smart-todo-block={index}>
          {block.headline && <div className="stodo-block-head">{block.headline}</div>}
          {block.fields.length > 0 && (
            <dl className="stodo-dl">
              {block.fields.map((field, fieldIndex) => (
                <div key={fieldIndex} style={{ display: "contents" }}><dt>{field.label}</dt><dd>{field.value}</dd></div>
              ))}
            </dl>
          )}
          {block.lines.length > 0 && <pre className="stodo-block-lines">{block.lines.join("\n")}</pre>}
        </div>
      ))}
    </>
  );
}

function Note({ kind, summary, revision, more, time, tone, hidden, blocks, fallbackText, dataAttrs, controlMode, pendingOwnerDecisions }: {
  kind: string;
  summary: string;
  revision?: number;
  more: number;
  time?: string | null;
  tone?: "warn" | "danger";
  hidden?: boolean;
  blocks: SmartTodoTextBlock[];
  fallbackText?: string;
  dataAttrs: Record<string, string | undefined>;
  controlMode?: "active" | "paused_by_owner" | "scope_uncertain" | "completed";
  pendingOwnerDecisions?: number;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const hasBody = blocks.length > 0 || Boolean(fallbackText);
  return (
    <div className="stodo stodo-note" data-tone={tone} data-hidden={hidden ? "true" : undefined} {...dataAttrs}>
      <button type="button" className="stodo-note-head" aria-expanded={hasBody ? open : undefined} onClick={() => setOpen((value) => !value)}>
        <Mark />
        <span className="stodo-note-name">{t("smartTodo.title")}</span>
        <span className="stodo-note-kind">{kind}</span>
        {controlMode && controlMode !== "active" && (
          <span className="stodo-badge" data-tone={controlMode === "completed" ? "ok" : "warn"} data-smart-todo-inline-control={controlMode}>{t(`smartTodo.control.${controlMode}`)}</span>
        )}
        {!!pendingOwnerDecisions && (
          <span className="stodo-badge" data-tone="warn" data-smart-todo-inline-pending-owner={pendingOwnerDecisions}>{t("smartTodo.panel.needsYou", { count: pendingOwnerDecisions })}</span>
        )}
        {revision !== undefined && <span className="stodo-mono stodo-dim" style={{ flex: "none" }}>{t("smartTodo.revision", { revision })}</span>}
        <span className="stodo-note-summary">{summary}</span>
        {more > 0 && <span className="stodo-note-kind">{t("smartTodo.note.more", { count: more })}</span>}
        {time && <span className="stodo-note-time">{time}</span>}
        {hasBody && <SmartTodoCaret className="stodo-caret" open={open} />}
      </button>
      {open && hasBody && (
        <div className="stodo-note-body">
          {blocks.length > 0 ? <Blocks blocks={blocks} /> : <pre className="stodo-block-lines" style={{ marginTop: 0 }}>{fallbackText}</pre>}
          <div className="stodo-note-foot">
            <button type="button" className="stodo-linkbtn" onClick={() => openSmartTodoPanel()}>{t("smartTodo.openPanel")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** A `smart-todo:*` custom message: reminder / owner card, or the hidden context sent to the model. */
export function SmartTodoNote({ customType, body, hidden, time, controlMode, pendingOwnerDecisions }: { customType: string; body: string; hidden?: boolean; time?: string | null; controlMode?: "active" | "paused_by_owner" | "scope_uncertain" | "completed"; pendingOwnerDecisions?: number }) {
  const { t } = useI18n();
  const blocks = useMemo(() => parseSmartTodoText(body), [body]);
  const { summary, revision, more } = useMemo(() => summarizeSmartTodoText(blocks), [blocks]);
  const suffix = customType.slice("smart-todo:".length);
  const kind = NOTE_KINDS.includes(suffix) ? suffix : "generic";
  return (
    <Note
      kind={hidden ? `${t(`smartTodo.note.${kind}`)} · ${t("smartTodo.note.hidden")}` : t(`smartTodo.note.${kind}`)}
      summary={hidden && kind === "context" ? "" : summary}
      revision={revision}
      more={more}
      time={time}
      tone={kind === "owner" ? "warn" : undefined}
      hidden={hidden}
      blocks={blocks}
      fallbackText={body.trim() ? body.slice(0, 8000) : undefined}
      dataAttrs={{ "data-smart-todo-note": kind }}
      controlMode={controlMode}
      pendingOwnerDecisions={pendingOwnerDecisions}
    />
  );
}

/** A `smart_todo` tool call with its result: the operation and what it changed. */
export function SmartTodoToolNote({ input, resultText, isError, pending, controlMode, pendingOwnerDecisions }: { input: unknown; resultText?: string; isError?: boolean; pending?: boolean; controlMode?: "active" | "paused_by_owner" | "scope_uncertain" | "completed"; pendingOwnerDecisions?: number }) {
  const { t } = useI18n();
  const call = useMemo(() => describeSmartTodoCall(input), [input]);
  const blocks = useMemo(() => (resultText && !isError ? parseSmartTodoText(resultText) : []), [resultText, isError]);
  const parsed = useMemo(() => summarizeSmartTodoText(blocks), [blocks]);
  const op = call.op && OPS.includes(call.op) ? t(`smartTodo.op.${call.op}`) : t("smartTodo.op.unknown");
  const head = [op, call.target, call.items > 0 ? t("smartTodo.op.items", { count: call.items }) : undefined].filter(Boolean).join(" ");
  const error = isError ? (resultText ?? "").replace(/^smart_todo:\s*/, "").slice(0, 400) : "";
  const summary = isError ? `${t("smartTodo.op.failed")}: ${error}` : pending ? t("smartTodo.op.running") : parsed.summary;
  return (
    <Note
      kind={head}
      summary={summary}
      revision={parsed.revision}
      more={0}
      tone={isError ? "danger" : undefined}
      blocks={blocks}
      fallbackText={isError ? error : resultText?.slice(0, 8000)}
      dataAttrs={{ "data-smart-todo-tool": call.op ?? "unknown", "data-smart-todo-tool-error": isError ? "true" : undefined }}
      controlMode={controlMode}
      pendingOwnerDecisions={pendingOwnerDecisions}
    />
  );
}
