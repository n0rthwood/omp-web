# drive.ts — HTTP driver for an agent experiment

One shell command per action against an omp-web instance. Every command prints
one compact JSON document on stdout and exits 0; a failure prints
`{"error": …}` and exits 1 (`wait` reaching its timeout is a result, not a
failure: exit 0 with `"reason":"timeout"`).

```bash
export DRIVE_BASE=http://172.30.3.109:5010
D="$HOME/.bun/bin/bun plugins/smart-todo/lab/drive.ts"
A="--password-file $HOME/omp/ops/env/fleet/172.30.3.109.env"

$D health $A
$D new $A --cwd /work/repo --provider anthropic --model claude-sonnet-5 --thinking high \
   --goal @goal.txt --smart-todo --message @first-prompt.txt
$D wait $A --timeout-s 1800            # settled | ask | timeout
$D status $A
$D tail $A --max 40
$D smart $A
$D command $A --text "/smart-todo answer d1 use the orin board"
$D answer $A --request <id> --data '{"choice":"b"}'
$D prompt $A --message "continue with the second device"
$D abort $A
$D export $A --out .gh-issue/lab/run1
```

## Common flags

| Flag | Meaning |
|---|---|
| `--base <url>` | Target instance. Default: env `DRIVE_BASE`. |
| `--user <name>` | Basic-auth user, default `omp`. |
| `--password-file <env file>` `--password-key <KEY>` | Read the password from a systemd-style env file at run time (default key `OMP_WEB_PASSWORD`; one pair of surrounding quotes is stripped). Alternative: env `DRIVE_PASSWORD`. No password = no `Authorization` header. |
| `--session <id>` | Session to act on. Default: the session of the last successful `new` (`<state-dir>/last.json`). |
| `--state-dir <dir>` | Default `.gh-issue/lab/drive/` (relative to the shell's cwd; gitignored). |
| `--origin base\|<origin>` | Send an `Origin` header. Off by default, see *Auth*. |
| `--no-sse` | Never open the event stream (dialogs become invisible, prompt outcomes are not watched). |

Text values take `<text>` or `@file` (one trailing newline dropped; `@@x` is the
literal `@x`). A value that starts with `--` needs the `--flag=value` form.

State directory:

- `actions.jsonl` — append-only log of every `new`, `prompt`, `command`,
  `answer`, `abort`: timestamp, target, session, the exact text / payload sent,
  and whether it succeeded. This is the record of human interventions.
- `last.json` — the last created session.
- `session-<id>.json` — cursors: `tailCursor` (for `tail`), the running counts
  and their cursor (for `status`), the Smart TODO entries cursor and the folded
  newest state (for `smart` / `status`).

Nothing in the state directory, on stdout or in an error message contains the
password or the `Authorization` header.

## Transport and auth

- **Transport.** Every request goes through `node:http` / `node:https`. Bun's
  `fetch` routes through `HTTP_PROXY` / `HTTPS_PROXY` — loopback included — and
  ignores `NO_PROXY`. Bun's `node:http` does not read the proxy environment:
  measured on Bun 1.4.5 with a recording proxy set as `HTTP_PROXY`/`HTTPS_PROXY`,
  `fetch` reached the proxy for both `127.0.0.1` and a LAN address, `node:http`
  reached the target directly for both. Re-run that probe after a Bun upgrade.
- **Auth.** `Authorization: Basic base64(user:password)`. The gate is
  `proxy.ts:44-59`; Basic maps to the env-backed admin `omp` in
  `lib/web-auth-context.ts:68-75`, validated by `lib/web-auth.ts:19-45`.
- **Origin rule** (`lib/request-security.ts:91-114`): the origin is checked
  only when the request carries `Origin` or `Sec-Fetch-Site`
  (`shouldCheckApiRequestOrigin`, :101). When present, `Origin` must equal
  `<request protocol>//<Host header>` and `Sec-Fetch-Site` must not be
  `cross-site` (:91-99). A request with neither header is accepted as a
  non-browser client, so the driver sends none. The `Host` must be an IP
  literal, `localhost`, or a configured hostname (:79-89).
- POST bodies are `Content-Type: application/json` (the routes answer 415
  otherwise: `app/api/agent/[id]/route.ts:17-19`).
- Cookie login (`POST /api/auth/web-login`) is not implemented: Basic works on
  every instance that sets `OMP_WEB_PASSWORD`, which the fleet remotes do.

## What each command does

Route citations are `file:line` in this worktree. Citations into
`plugins/smart-todo/src/` name the symbol, because those files are still moving.

### `health`
`GET /api/health` (`app/api/health/route.ts:57-72`) → `ompWebVersion`,
`ompVersion`, `hostname`, `user`.

### `new`
`--cwd <dir> [--provider <p> --model <id>] [--thinking <level>] [--tools default|full|none|a,b,c] [--goal <text|@file>] [--smart-todo] [--message <text|@file>] [--plan-mode off|keep] [--no-validate-cwd]`

The same sequence the browser runs when a goal is set before the first message
(`handleGoalAction` → `ensureNewSession`, `hooks/useAgentSession.ts:3654-3668`
and `:1851-1869`):

1. `POST /api/cwd/validate {cwd}` (`app/api/cwd/validate/route.ts:13-45`) —
   makes the directory an allowed root; `/api/agent/new` answers 403 for a cwd
   outside the allowed roots (`app/api/agent/new/route.ts:57-60`).
2. `POST /api/agent/new {cwd, type:"ensure_session", toolNames?, provider?, modelId?, thinkingLevel?}`
   — creates the session runtime and sends nothing
   (`app/api/agent/new/route.ts:24`, `:95-100`, `:114-128`; body shape
   `buildNewSessionRequestBody`, `hooks/useAgentSession.ts:592-615`). Returns the
   real `sessionId`, the resolved model, thinking level and `planMode`.
   `--tools` omitted = the SDK's full default tool set; `default` is the
   browser's default preset `read,bash,edit,write` (`lib/tool-presets.ts`),
   extension tools ride along (`withExtensionTools`,
   `ops/session-host/web-compat.ts:204-215`).
3. If the host started in plan mode (`plan.defaultOnStartup`) and
   `--plan-mode off` (default): `POST /api/agent/<id> {type:"set_plan_mode", enabled:false}`
   (`ops/session-host/web-compat.ts:1520`). The SDK refuses a goal in plan mode
   ("Exit plan mode before starting a goal.", `lib/goal.ts:208`). Reported as
   `planModeExited`.
4. `--goal`: `POST /api/agent/<id> {type:"goal", op:"create", objective}`
   (`goalCommandForAction`, `lib/goal.ts:129-136`; forwarded to the SDK,
   the `SDK_COMMAND_TYPES` table at `ops/session-host/web-compat.ts:119` → `rpc-mode.ts` `case "goal"`). The
   command fails unless the result state is an `active` goal.
5. `--smart-todo`: `POST {type:"get_commands"}` (`web-compat.ts:1587`) must list
   `smart-todo`, otherwise the command stops and nothing is sent — an unknown
   slash command would reach the model as text. Then
   `POST {type:"prompt", promptId, message:"/smart-todo on"}`, which is how the
   composer runs an extension command (see `command`). The driver waits for the
   prompt to finish (`isPromptRunning` false in `GET /api/agent/<id>`) and
   verifies with `POST {type:"get_tools"}` (`web-compat.ts:1578`) that the
   `smart_todo` tool is now active (the tool is `defaultInactive`; the `on`
   branch of `runCommand` in `plugins/smart-todo/src/index.ts` activates it and,
   with a native goal present, syncs the goal and seeds the ledger).
6. `--message`: `POST {type:"prompt", promptId, message}` (see `prompt`).

Steps 4 and 5 complete before step 6 is sent, so the goal exists and Smart TODO
is on before the first prompt reaches the model. A failure reports
`completedSteps` and the `sessionId` if one was created. Output: `sessionId`,
`url` (`/p/<cwd>/s/<id>`, `lib/nav-url.ts:130-142`) and `legacyUrl`
(`/?session=<id>`, `lib/nav-url.ts:38-58`).

### `prompt`
`--message <text|@file> [--streaming steer|followUp] [--confirm-ms 1500] [--force]`

1. `GET /api/agent/<id>` — refuses when the session is streaming / running a
   prompt / compacting / running bash unless `--streaming` is given (a plain
   prompt into a running turn is rejected asynchronously).
2. `GET /api/agent/<id>/events` is opened first, as the browser does
   (`ensureEventsConnected`, `hooks/useAgentSession.ts:3271`).
3. `POST /api/agent/<id> {type:"prompt", promptId:<uuid>, message, streamingBehavior?}`
   (`hooks/useAgentSession.ts:3222`, `:3286-3292`; queued form `:3837-3847`).
   The route answers as soon as the wrapper admitted the prompt — it is
   fire-and-forget (`lib/rpc-manager.ts:862-888`).
4. The stream is watched for `--confirm-ms` for this `promptId`'s
   `prompt_error` / `prompt_done` (`lib/rpc-manager.ts:667-678`). A
   `prompt_error` makes the command fail with the session's own message;
   otherwise it returns `{accepted:true, promptId, outcome}` (`outcome` is
   `null` while the turn is still running — the normal case).

### `command`
`--text "/name args" [--force]` — the composer's two-step path:

1. `POST {type:"execute_slash_command", message}` (`hooks/useAgentSession.ts:3770-3778`,
   `web-compat.ts:1590` → `executeSlashCommand`, `:1223-1248`). `handled:true` =
   a builtin ran; its `output` is returned, and a `prompt` it hands back is sent
   as a prompt (`components/ChatInput.tsx:1362-1364`).
2. `handled:false` (every extension command, `/smart-todo` included): the text
   is sent as a prompt (`isSlashCommandPrompt`, `hooks/useAgentSession.ts:3208`,
   `:3286-3292`) and the SDK runs the extension handler instead of a model
   turn. Before sending, `get_commands` must list the name (`--force` skips the
   check). The stream is watched up to 30 s for `prompt_done`; `notices` are the
   extension's `notify` messages (e.g. "Smart TODO on").

The card a `/smart-todo …` command prints is a transcript item: read it with
`tail`.

### `status`
1. `GET /api/agent/<id>` (`app/api/agent/[id]/route.ts:66-86`) — `running:false`
   when no session host is live; this route never starts one (`:76`). State
   fields come from `buildWebState` (`web-compat.ts:1049-1115`) plus the
   wrapper's `isPromptRunning` (`lib/rpc-manager.ts:596`).
2. `GET /api/agent/running` (`app/api/agent/running/route.ts:10-21`).
3. `GET /api/sessions/<id>?tail=1` (`app/api/sessions/[id]/route.ts:90-209`) —
   name, cwd, plan mode, context usage.
4. Live host only: `GET /api/agent/<id>/events` for the pending dialogs. The
   route sends `connected` and then every outstanding blocking dialog as current
   state (`app/api/agent/[id]/events/route.ts:225-233`); the driver reads those
   and closes. It is never opened without a live host, because the route starts
   one (`:79-89`).
5. Counts and the last assistant message: the transcript delta since the stored
   cursor, `GET /api/sessions/<id>/context?after=<entryId>`
   (`app/api/sessions/[id]/context/route.ts:52-143`; first call pages
   `?tail=100` then `?before=<head>&limit=100` back to the start), folded into
   the cached counts.
6. Smart TODO snapshot — see `smart`.
7. Live host only: `POST {type:"get_session_stats"}` (`web-compat.ts:1562`).

Output: `hostLive`, `running`, `busy` (the reasons), `isStreaming`,
`isPromptRunning`, `isSettled`, `model`, `goal`, `pendingDialogs` (id, method,
plain-text rendering, how to answer), `queued`, `lastAssistant` (≤1500 chars,
time), `counts` (assistant steps, tool calls by name, `taskDispatches`, tool
errors, subagent results, live subagents by status), `tokens`, `smart`.

### `wait`
`[--timeout-s 600] [--until settled,ask,decision] [--quiet-s 20] [--poll-s 3]`

Polls `GET /api/agent/<id>` every `--poll-s` and, while a host is live, holds
`GET /api/agent/<id>/events` open for dialogs and activity. The stream is a
hint, the poll is the authority: a dropped stream (server close, error, 75 s of
silence — the server heartbeats every 30 s) is reopened on the next poll, and a
failed poll is counted and retried. Returns `reason`:

- `settled` — see the rule below.
- `ask` — a blocking dialog is pending (returned for `settled` waits too: a run
  blocked on a dialog cannot settle). `pendingDialogs` carries it.
- `decision` — only with `--until …,decision`: the Smart TODO widget reports an
  open owner decision. Run `smart` for the text.
- `timeout` — `busy` lists what was still active (`["unreachable"]` when the
  last probe failed).

**Settle rule.** The session is *idle* in a probe when no session host is live
(a host is reaped only after 10 settled minutes), or when the live host reports
none of: `isStreaming`, `isPromptRunning`, `isCompacting`, `isBashRunning`,
queued messages, `isSettled === false`, `hasPendingAsyncWork`, a pending or
running subagent. It is *settled* when it has been **observed** idle
continuously for `--quiet-s` (default 20 s): every probe in that span succeeded
and was idle, and no run-activity frame (`agent_start`, `message_*`,
`tool_execution_*`, compaction start, subagent frames) arrived on the stream in
between. Any busy probe, failed probe or activity frame restarts the span. This
is what absorbs a run that restarts right after an apparent stop: Smart TODO's
stop hook continuing the run, a late judge verdict resuming it (`lateStop` in
`plugins/smart-todo/src/index.ts` sends a `smart-todo:resume` message with
`triggerTurn`), a native-goal continuation (the host's `isSettled` does not see
a goal-scheduled gap, `web-compat.ts:1093-1095`), a queued follow-up. `wait`
therefore always takes at least `--quiet-s`.

### `smart`
`[--full] [--attach] [--ssh-host <host> [--journal-glob <glob>]]`

Smart TODO persists its state as journal entries of type `custom`
(`customType` `smart-todo-state` — one full state per revision — plus
`smart-todo-switch`, `smart-todo-spend`, `smart-todo-dispatch`; the constants
at the top of `plugins/smart-todo/src/index.ts`). The transcript APIs do **not**
expose `custom` entries: `entryToUiMessage` maps only `custom_message`
(`lib/session-reader.ts:559-630`). Sources, best first:

1. **Live host** (or `--attach`): `POST /api/agent/<id> {type:"get_entries", since?}`
   — forwarded to the SDK (`web-compat.ts:141`, `rpc-mode.ts` `case "get_entries"`),
   returns every journal entry; `since` makes later calls incremental. Folded
   like the extension's own rebuild: newest state after the last
   `reset_boundary`, newest switch, newest spend. `source:"journal-entries"`,
   `authoritative:true`. Without a live host this POST would start one
   (`app/api/agent/[id]/route.ts:38-52`), so it is used only with `--attach`.
2. **`--ssh-host`**: `ssh <host> grep` over the journal file (path from
   `GET /api/sessions/<id>?tail=1` → `filePath`, or `--journal-glob`).
   `source:"ssh-journal"`.
3. **Fallback**: the newest card projection in the transcript — `details` of a
   `smart-todo:*` custom message or a `smart_todo` tool result (`uiProjection`
   in `plugins/smart-todo/src/state.ts`: bounded text, newest verdict only, open
   decisions only). `source:"transcript-projection"`, `authoritative:false`.

Output: requirements with status, open and undecided nodes, open owner
decisions, the newest 4 verdicts (kind, conclusion, reasoning ≤800 chars),
spend. `--full` adds the raw state.

### `tail`
`[--since <entryId>|start] [--max 40] [--text-chars 1200]`

`GET /api/sessions/<id>/context?after=<cursor>` — messages strictly after the
cursor up to the durable boundary (`lib/session-history.ts`, `after` branch;
`app/api/sessions/[id]/context/route.ts:82-86`). The first call starts at
`?tail=<max>`; `--since start` reads from the beginning. The cursor is the last
entry id returned and is stored. Before each delta the cursor is checked with
`?around=<cursor>&limit=1`, because an unknown `after` silently returns the
tail window (`lib/session-history.ts`, "Unknown `after`"); a lost cursor
(compaction, branch change) is reported in `note`. `more:true` = call again.

Items: `role`, `id`, `time`, bounded `text`; assistant `toolCalls` (name + args,
each value ≤200 chars); tool results (`name`, `ok`, first 300 chars); custom
messages (`customType`, first 500 chars, `smartTodoRevision` when the card
carries a projection). Thinking is never included.

### `answer`
`--request <id>` and one of `--data <json>` (method `form`), `--ask <json>`
(method `ask`; sent as `value: JSON.stringify(json)`), `--value <text>`
(`select` / `input` / `editor`), `--confirmed true|false`, `--cancel`.

Checks on the event stream that the request is pending (`--force` skips), then
`POST /api/agent/<id> {type:"extension_ui_response", id, …}`
(`hooks/useAgentSession.ts:2262-2278`; wrapper side channel
`lib/rpc-manager.ts:843-854`). Frame shapes: `lib/types.ts:225-256` (request),
`:339-343` (response). The `ask` tool arrives as method `form` with `html`
(`ops/session-host/ui-decoration.ts:316-344`; answer = the form's field names →
values, as `collectInlineFormData` builds it,
`components/InlineFormDialog.tsx:392-431`) or as method `ask` with `questions`
(`ui-decoration.ts:299-313`; answer `{kind:"submit", results:[…]}` or
`{kind:"chat", discussion?}`, `components/AskDialogContent.tsx:67-80`, `:24-36`).

### `abort`
`GET /api/agent/<id>`; with a live host `POST {type:"abort"}` (SDK command,
`web-compat.ts:120`). Without one nothing is sent.

### `export`
`--out <dir>` writes:

- `session.json` — `GET /api/sessions/<id>` without `tail`: the full
  active-branch context plus the tree (`app/api/sessions/[id]/route.ts:212-282`).
- `smart-todo-entries.jsonl` + `smart-todo-latest.json` — every Smart TODO
  journal entry (full `get_entries`), when a host is live or with `--attach` /
  `--ssh-host`. Otherwise `smart-todo-cards.json`: every card projection found
  in the transcript.
- `agent-state.json` (live host), `actions.jsonl` (copy of the action log).

## Known limits

- **Verified only against a finished session on a live 0.5.90 gateway and a
  local mock**: `new`, `prompt`, `command`, `answer`, `abort`, the SSE paths and
  `get_entries` have not run against a real instance with Smart TODO installed.
  Run the first-run checks below before trusting them.
- Counts and `tail` see the *visible* transcript: after a compaction the
  elided history is gone from the window, so counts started later than the
  compaction miss it. Start `status` early and call it regularly; the cached
  counts keep what was already seen unless the cursor is lost (then they are
  recounted and `counts.note` says so).
- `smart` without a live host is a card projection, not the state. A host is
  reaped 10 minutes after the session settles; use `--attach` or `--ssh-host`
  afterwards, and take the `export` while the host is still live.
- `get_entries` returns the whole journal on the first call and for `export`;
  on a multi-hour session that is tens of megabytes over the host socket.
- `wait --until decision` reads the count from the Smart TODO widget line
  ("N owner decision(s)", `decorate` in `plugins/smart-todo/src/index.ts`). A
  change of that wording breaks the trigger; `smart` is unaffected.
- `hasPendingAsyncWork` counts as busy. A background job that never finishes
  keeps `wait` from settling; the timeout result names it in `busy`.
- A dialog with a host-side timeout resolves itself with its default; `answer`
  then fails with "not pending".
- Pending dialogs are visible only through the event stream. With `--no-sse`
  they are not reported.
- `prompt` confirms admission, not delivery to the model: a `prompt_error`
  later than `--confirm-ms` is not seen. `wait` + `tail` show the outcome.
- The session URL uses the session cwd as the project segment; for a worktree
  session the UI may regroup it under the main repository — `legacyUrl` always
  resolves.
- One driver process per session at a time: the cursor file is not locked.
- No fleet-proxy mode (`/api/machines/<id>/api/…`): point `--base` at the
  instance itself.
