/**
 * Web-owned frames on the session-host wire (issue #94, frozen contract §3/§4).
 *
 * The host↔web channel is NDJSON over a Unix socket carrying the SDK rpc
 * protocol v2 verbatim. These are the only frames the web tier adds on top;
 * everything else (commands, responses, session events, extension UI,
 * subagents) is SDK wire shape passed through untouched. Shared by
 * `lib/rpc-manager.ts` (web proxy) and `ops/session-host/*` (host shell).
 */
import type { Locale } from "./i18n/types";

/** First frame a host emits on every attach, before the SDK `ready` frame. */
export interface HostHelloFrame {
	type: "host_hello";
	protocol: "omp-web-host/1";
	sessionId: string;
	/** Empty string while the session has no on-disk journal yet. */
	sessionFile: string;
	cwd: string;
}

/**
 * Host-pushed live-session snapshot backing the SYNC `getRpcSessionInfos()`
 * export. Fields are the precomputed pieces of the SessionInfo computation the
 * old in-process wrapper did from its live SessionManager; `isRunning` is the
 * host's activity view at emit time. Emitted on prompt admission, agent_end,
 * prompt_result, session_renamed, session_settled, and attach (contract §4).
 */
export interface HostSessionInfoFrame {
	type: "session_info";
	sessionId: string;
	sessionFile: string;
	cwd: string;
	name?: string;
	/** Journal header timestamp when present, else the first entry's. */
	created: string;
	/** Newest user/assistant message activity, ISO string. */
	modified: string;
	messageCount: number;
	/** Messages with `message.role === "user"`; absent on pre-role-count hosts. */
	userMessages?: number;
	/** Messages with `message.role === "assistant"`; absent on pre-role-count hosts. */
	assistantMessages?: number;
	/** Messages with `message.role === "toolResult"`; absent on pre-role-count hosts. */
	toolResultMessages?: number;
	firstMessage: string;
	/** False until the journal exists on disk (transient session). */
	persisted: boolean;
	/** Journal tail status; the web overrides it to "pending" while running. */
	status: "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";
	/** True when the host observed an active run/queue/background work at emit time. */
	isRunning: boolean;
	/** Startup persisted an explicit model default; web invalidates its models cache. */
	modelDefaultChanged?: boolean;
}

/**
 * Durable journal position at one instant (#99). Produced host-side ONLY (the
 * `get_history_anchor` control and the fresh journal-mode attach boundary):
 * file paths are resolved server-side, never accepted from a client. An anchor
 * bounds journal reads to entries durably present at capture — later appends
 * are live-stream territory (`hostSeq > boundary.seq`), never history.
 */
export interface HostJournalAnchor {
	lastEntryId: string | null;
	leafId: string | null;
	entryCount: number;
	sizeBytes: number;
	mtimeMs: number;
}

/**
 * Atomic journal/live splice point (#99): captured in ONE synchronous host
 * callback after a durable flush, so every journal entry ≤ journal was
 * already emitted at wire seq ≤ seq, and every frame with END seq > seq is
 * post-boundary live traffic. No gap and no duplication across the splice.
 */
export interface HostHistoryBoundary {
	seq: number;
	journal: HostJournalAnchor;
}

/**
 * Fresh journal-mode attach (#99): `{type:"host_attach", lastSeenSeq:-1,
 * historyMode:"journal"}` NEVER replays historical frames. The ack is
 * host_attach carrying the boundary captured synchronously at attach time.
 */
export interface HostAttachAckFrame {
	type: "host_attach";
	seq: number;
	/** Present only for a journal-mode attach ack. */
	boundary?: HostHistoryBoundary;
}

/**
 * One static-content report produced by this session, attached to a recap
 * (#189). Metadata only; the bytes stay behind the static-content mapping.
 */
export interface HostRecapReport {
	id: string;
	label: string;
	/** Origin-relative authenticated path of the entry file,
	 *  `/static/<machineId>/<mappingId>/<entryFile>` (host-local identity). */
	publicPath: string;
	createdAt: string;
}

/**
 * Idle recap delivered to the web tier (#175). The session host ran an
 * ephemeral side-channel turn (`recap.*`, same pipeline as `/btw`) after the
 * session sat idle past `recap.idleSeconds`, and journaled the full text via
 * `SessionManager.recordRecap` (history.db only). The client treats it as an
 * ephemeral transcript notice — it is never written into the session file.
 * Emitted live when the recap lands, on every attach, and again whenever a
 * client sends the `recap_redeliver` command (answered `{ delivered }`; the
 * buffered text is replayed, nothing is re-run or re-journaled). The host
 * drops the buffer when the next turn starts.
 */
export interface HostRecapFrame {
	type: "recap";
	text: string;
	sessionId: string;
	/**
	 * Static-content reports published in this session (#189), oldest first.
	 * Computed by the host from the mapping store plus the session's own
	 * transcript — never by the model — and carried with the buffered text on
	 * every (re)delivery. Omitted by older hosts and when the session
	 * produced none.
	 */
	reports?: HostRecapReport[];
	/**
	 * 1-based ordinal of the user turn this recap summarizes (#203), counted
	 * from user messages on the session's active branch. Omitted when the
	 * host cannot determine it (older hosts, or no user messages yet), so
	 * older hosts and clients stay compatible.
	 */
	turn?: number;
}

/**
 * Server-owned wait timing (#186 feature B): pushed by the session host on
 * every admission/segment change, BEFORE the SDK frame that caused it, so a
 * client handling that frame already holds the segment start. `get_state`
 * carries the same values for reload/new-tab/reconnect snapshots. Nulls mean
 * "no prompt admitted / no model-wait segment active".
 */
export interface HostWaitTimingFrame {
	type: "host_wait_timing";
	admittedAt: number | null;
	waitStartedAt: number | null;
}

/**
 * Long `wait` tool visibility (§10): pushed when a `wait` tool starts and
 * when its tool_execution_end lands. `runId` is the host's run generation
 * (incremented per agent_start) owning the call, so a late `ended` frame
 * from an old run cannot clear a new run's wait. `get_state` carries the
 * same set as `activeWaits` for reload/re-attach recovery.
 */
export interface HostWaitToolFrame {
	type: "host_wait_tool";
	status: "waiting" | "ended";
	toolCallId: string;
	/** Host-stamped start (Unix ms) for `waiting`; echoed on `ended` when known. */
	startedAt?: number;
	/** Elapsed ms at `ended`, when the start was seen. */
	elapsedMs?: number;
	/** Run generation owning the call; absent on hosts predating §10. */
	runId?: number;
}

export function isHostJournalAnchor(value: unknown): value is HostJournalAnchor {
	if (typeof value !== "object" || value === null) return false;
	const anchor = value as Record<string, unknown>;
	return (anchor.lastEntryId === null || typeof anchor.lastEntryId === "string")
		&& (anchor.leafId === null || typeof anchor.leafId === "string")
		&& typeof anchor.entryCount === "number" && Number.isFinite(anchor.entryCount)
		&& typeof anchor.sizeBytes === "number" && Number.isFinite(anchor.sizeBytes)
		&& typeof anchor.mtimeMs === "number" && Number.isFinite(anchor.mtimeMs);
}

export function isHostHistoryBoundary(value: unknown): value is HostHistoryBoundary {
	if (typeof value !== "object" || value === null) return false;
	const boundary = value as Record<string, unknown>;
	return typeof boundary.seq === "number" && Number.isFinite(boundary.seq)
		&& isHostJournalAnchor(boundary.journal);
}

/** Bound for the active-partial text snapshot (#99): tail only, never history. */
export const ACTIVE_PARTIAL_TEXT_TAIL_CHARS = 64 * 1024;
/** Bound for non-text partial content blocks kept in the snapshot. */
export const ACTIVE_PARTIAL_CONTENT_BLOCKS = 64;

/**
 * Bounded snapshot of the in-flight assistant message (#99), shared by the
 * host get_state fallback and the wrapper overlay so BOTH paths emit the same
 * shape: `{message, messageId?, truncated?}`. Long text is tailed and flagged;
 * non-text blocks are capped. Never a historical dump.
 */
export function boundActivePartial(message: unknown, messageId?: string): Record<string, unknown> {
	const source = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>;
	const out: Record<string, unknown> = { ...source };
	let truncated = false;
	if (typeof out.content === "string") {
		if (out.content.length > ACTIVE_PARTIAL_TEXT_TAIL_CHARS) {
			out.content = out.content.slice(-ACTIVE_PARTIAL_TEXT_TAIL_CHARS);
			truncated = true;
		}
	} else if (Array.isArray(out.content)) {
		if (out.content.length > ACTIVE_PARTIAL_CONTENT_BLOCKS) {
			out.content = out.content.slice(-ACTIVE_PARTIAL_CONTENT_BLOCKS);
			truncated = true;
		}
		out.content = (out.content as unknown[]).map((block) => {
			if (typeof block !== "object" || block === null) return block;
			const b = block as Record<string, unknown>;
			if (typeof b.text === "string" && b.text.length > ACTIVE_PARTIAL_TEXT_TAIL_CHARS) {
				truncated = true;
				return { ...b, text: b.text.slice(-ACTIVE_PARTIAL_TEXT_TAIL_CHARS) };
			}
			return block;
		});
	}
	return {
		message: out,
		...(messageId ? { messageId } : {}),
		...(truncated ? { truncated: true } : {}),
	};
}

/**
 * Creation options a freshly spawned host applies while replicating the old
 * startRpcSession preamble (rotation, initial model scope, tool allow-list).
 * Passed on the host command line; an ATTACH to an already-live host ignores
 * them — the session keeps the identity it was created with.
 */
export interface HostStartOptions {
	/** Session id the browser knows; used as the transient unit/socket name. */
	sessionId: string;
	/** Absolute journal path, or "" to create a new session in `cwd`. */
	sessionFile: string;
	/** Required when sessionFile is "". */
	cwd?: string;
	/** Requested active tools; [] means "all off" (forced empty system prompt). */
	toolNames?: string[];
	initialModel?: { provider: string; modelId: string };
	thinkingLevel?: string;
	/** UI locale at spawn (#189): the idle recap answers in this language.
	 *  Attached-to-live-host restarts ignore it like the other start options. */
	locale?: Locale;
}

/** Per-session socket directory shared by session hosts and the terminal daemon. */
export const OMP_WEB_HOST_RUN_SUBDIR = ["run", "omp-web-hosts"] as const;

export function isHostHelloFrame(value: unknown): value is HostHelloFrame {
	if (!value || typeof value !== "object") return false;
	if (!("type" in value) || value.type !== "host_hello") return false;
	if (!("protocol" in value) || value.protocol !== "omp-web-host/1") return false;
	return "sessionId" in value && typeof value.sessionId === "string" &&
		"cwd" in value && typeof value.cwd === "string" &&
		"sessionFile" in value && typeof value.sessionFile === "string";
}

export function isHostSessionInfoFrame(value: unknown): value is HostSessionInfoFrame {
	if (!value || typeof value !== "object") return false;
	if (!("type" in value) || value.type !== "session_info") return false;
	return "sessionId" in value && typeof value.sessionId === "string" &&
		"sessionFile" in value && typeof value.sessionFile === "string" &&
		"cwd" in value && typeof value.cwd === "string" &&
		"messageCount" in value && typeof value.messageCount === "number" &&
		"persisted" in value && typeof value.persisted === "boolean";
}

/**
 * Host-written `<socketKey>.info` sidecar beside the socket (issue #94 defect
 * 2). Lets a restarted web process discover surviving hosts by REAL session
 * id even when the socket is keyed by a temporary `__new__` id. Written
 * atomically only while the host would emit session_info; removed when the
 * frame is suppressed again and at host exit. `pid` is checked with kill(0)
 * before an entry is trusted — the SDK journal lease is an abstract-socket
 * flock that leaves no usable filesystem liveness signal on Linux.
 */
export interface HostDiscoverySidecar {
	pid: number;
	socketKey: string;
	info: HostSessionInfoFrame;
}

export function isHostDiscoverySidecar(value: unknown): value is HostDiscoverySidecar {
	if (!value || typeof value !== "object") return false;
	return "pid" in value && typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0 &&
		"socketKey" in value && typeof value.socketKey === "string" && value.socketKey.length > 0 &&
		"info" in value && isHostSessionInfoFrame(value.info);
}
