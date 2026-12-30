<p align="center">
  <img src="./docs/hero.png" alt="omp-web — Browser workspace for omp" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/omp-web"><img src="https://img.shields.io/npm/v/omp-web?style=flat&colorA=222222&colorB=CB3837" alt="npm version"></a>
  <a href="https://github.com/ddallabenetta/omp-web/blob/main/LICENSE"><img src="https://img.shields.io/github/license/ddallabenetta/omp-web?style=flat&colorA=222222&colorB=58A6FF" alt="License"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&colorA=222222&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-f472b6?style=flat&colorA=222222" alt="Bun"></a>
</p>

<p align="center">
  Fork of <a href="https://github.com/agegr/pi-web">pi-web</a> by <a href="https://github.com/agegr">@agegr</a> 
</p>


The web view for [omp (oh-my-pi)](https://github.com/can1357/oh-my-pi). omp-web reads the sessions the `omp` CLI already writes and gives you a browser workspace for session browsing, real-time chat, model roles, provider configuration, skill management, and project file preview.

It is not a separate agent: omp-web runs omp's own SDK in-process, against the same `~/.omp/agent` directory, so a session started in the terminal continues in the browser and back again.


## Quick Start

omp-web serves its API on **Bun**, because that is what the omp SDK requires (it is published as TypeScript sources and imports `bun:` builtins). Install Bun 1.3.14 or newer:

```bash
curl -fsSL https://bun.sh/install | bash        # macOS / Linux
powershell -c "irm bun.sh/install.ps1 | iex"    # Windows
```

**Run without installing:**

```bash
bunx omp-web@latest
```

On Windows, if `bunx` fails before startup with `EPERM: Operation not permitted (NtSetInformationFile())` while moving a package to the Bun cache, the failure is in Bun's Windows cache rename, not in omp-web. Update Bun and retry with a fresh cache:

```powershell
bun upgrade
bun pm cache rm
$env:BUN_INSTALL_CACHE_DIR = "$env:LOCALAPPDATA\omp-web-bun-cache"
New-Item -ItemType Directory -Force $env:BUN_INSTALL_CACHE_DIR | Out-Null
bunx omp-web@latest
```

If an antivirus or endpoint-security process still holds the extracted directory open, use npm for dependency installation; the `omp-web` launcher still starts the server through Bun:

```powershell
npm install -g omp-web@latest
omp-web
```

**Or install globally:**

```bash
bun add -g omp-web    # or: npm install -g omp-web
omp-web
```

Then open [http://127.0.0.1:30141](http://127.0.0.1:30141). The CLI opens the browser automatically once the server is ready, and listens on `127.0.0.1` by default.

The `omp-web` entrypoint itself runs under Node or Bun; it locates Bun and re-executes the server there. Point it at a specific build with `OMP_WEB_BUN=/path/to/bun`.

**Options:**

```bash
omp-web --port 8080              # custom port
omp-web --hostname 0.0.0.0       # expose on a trusted network
omp-web -p 8080 -H 0.0.0.0       # combine options
omp-web --no-open                # do not open the browser automatically

PORT=8080 omp-web                 # environment variable is also supported
OMP_WEB_HOSTNAME=0.0.0.0 omp-web  # explicit network exposure
OMP_WEB_ALLOWED_HOSTS=omp.internal omp-web  # allow an exact proxy/custom hostname
OMP_WEB_PASSWORD='a-long-random-password' omp-web  # require Basic Auth (username: omp)
OMP_WEB_NO_OPEN=1 omp-web         # useful when running as a background service
```

Set `OMP_WEB_PASSWORD` to protect the web interface and every API endpoint with HTTP Basic Auth (username: `omp`). Leaving the variable unset or empty disables authentication.

omp-web also supports named web users with a browser login page (session cookies) and per-user CLI tokens, plus admin/user roles and per-user project visibility. `OMP_WEB_PASSWORD` keeps working as a migration bridge while you set up real users — see [Web authentication and users](./docs/web-users.md) for the login flow, the `omp-web-users.yml` format, tokens, roles, and the first-admin setup path.

omp-web can invoke a high-privilege agent, so when authentication is enabled every request — including `curl` from the same machine — needs a credential; there is no loopback exception. Do not expose plain HTTP to the internet. Use HTTPS through a trusted reverse proxy or a trusted VPN for remote access.
API requests accept loopback names, IP literals, the selected bind hostname, and exact comma-separated names in `OMP_WEB_ALLOWED_HOSTS`. Configure that variable when a trusted reverse proxy uses a different external hostname.

## Model roles

omp does not have "the" model — it has a model per **scope of work**, and omp-web exposes the same roles the TUI's `/model` selector and `Ctrl+P` cycle use:

| Role | What it runs |
| --- | --- |
| `default` | ordinary turns |
| `smol` | cheap, fast subagent and background work |
| `slow` | deep reasoning on hard problems |
| `plan` | plan mode |
| `commit` | commit messages and changelogs |
| `task` | the model subagents spawn with |
| `advisor` | the second model that reviews every turn |
| `vision`, `designer`, `tiny` | image turns, design work, classification |

Two places surface them:

- **The model picker in the chat bar** lists the configured roles above the flat model list. Picking one switches the session onto that role's model *and records the role*, exactly like `/model` does, so the transcript and omp's retry fallbacks agree on which role is driving.
- **Models → Model roles** assigns a model to each role. Writes go to `modelRoles` in `~/.omp/agent/config.yml` (or `.omp/config.yml` when you pick **This project**), which is the same record the CLI reads — an assignment made in the browser is what your next terminal session starts with.

Session titles follow the same routing: omp-web asks omp to name a session, and omp resolves that through the `tiny` → `commit` → `smol` chain rather than the session's primary model.

## Smart TODO (built in, off by default)

Smart TODO keeps a long task honest about its goal. The main conversation holds
the goal and a **requirements ledger** (what the owner asked for, each with a
verbatim quote); subagents do the detail work, one tree node each, and return a
structured report; a **judge** (a focused model call that gets the full material
for one question and must give its reasoning) decides which reported caveats
must become tracked work, whether a node's purpose is really achieved, and
whether stopping is right. When the agent tries to stop with unmet requirements
that do not need you, the session continues by itself with the judge's
reasoning; when a decision is genuinely yours, it stops and asks.

It ships with omp-web and loads in every session host, but does nothing until
it is enabled:

- one conversation: type `/smart-todo on` (or `/smart-todo goal <objective>`);
- every conversation on a host: create `~/.omp/agent/omp-web-smart-todo.json`
  (another path: env `OMP_WEB_SMART_TODO_FILE`) with `{ "enabled": true }`.

Commands: `/smart-todo show | on | off | goal <objective> | focus <id> |
waive <R#> <reason> | answer <d#> <text>`. Only you can waive a requirement or
answer an owner decision; the agent cannot.

Settings (same file; a project's `.omp/plugin-overrides.json` may only lower
budgets or disable):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | on for every session of this host |
| `judgeModel` | `"@task,@default"` | **deep judge (the evaluator)** — triage and the method audits of every stop and acceptance judgement; a comma-separated fallback chain of omp role aliases (`@task`, the subtask role) or explicit `provider/model` specs, tried in order — first entry that resolves and has credentials (role aliases reuse omp's `modelRoles` config) |
| `judgeModelFast` | `"@smol,@default"` | **fast judge** — the ledger, and the scope, requirement and owner-need questions of a judgement; same fallback-chain shape, defaulting to `@smol` (omp's fast role) then `@default`; falls back to `judgeModel` when nothing in the list resolves |
| `judgeParallelFast` / `judgeParallel` | `12` / `2` | questions in flight at once on the fast / deep list |
| `judgeTokenBudget` | `20000000` | judge input + output tokens per session (every question re-reads the documents, mostly from the provider's cache); `0` = no judge, deterministic tracking only |
| `judgeMaxOutputTokens` | `4096` | per judge answer |
| `judgeThinking` | `"auto"` | reasoning level of the deep judge: `"off"`, `"low"`, `"medium"`, `"high"`, or `"auto"` (the model's configured default) |
| `judgeThinkingFast` | `"low"` | reasoning level of the fast judge, same values |
| `judgeTimeoutMs` | `120000` | one judge question (the stop check waits 25 s at most for the whole set) |
| `maxStopContinues` | `6` | how often one prompt may be continued automatically |
| `maxNodes` / `maxDepth` | `96` / `5` | size of the task tree |
| `reminders` | `true` | deliver judge verdict cards to the running agent |

**Focused questions, two tiers.** A stop or acceptance judgement is not one
model call. It is a set of narrow questions, each its own call over the same
documents, run in parallel:

- on a long ledger, one *scope* question: which open requirements does this
  delivery have to fulfil (fast list);
- one *requirement check* per requirement that is due: satisfied, not
  satisfied, cannot tell, needs the owner, or not due here (fast list);
- seven *method audits*, one call each (deep list): was the real object
  measured, is every cost line accounted for, are comparisons two-sided and
  checked for equal results, was a negative conclusion earned, is the scope
  covered, are self-declared leftovers really the owner's, is there a usable
  deliverable;
- one *owner-need* question over the requirement gaps found: the agent's work,
  or only the owner's (fast list).

No model words the overall verdict; code computes it: any gap → continue (the
gaps become proposed nodes); no gap and only owner items → the questions are
filed and shown; otherwise done. A requirement nobody could tell becomes a
"show evidence" gap. A question that fails or times out removes only itself
and is recorded in the verdict's findings (`/smart-todo show`).

The stop check has 25 seconds. What is answered by then decides; questions
still running finish in the background, and if they then find work while the
session is still idle and you have not written anything new, the session
resumes once. A session that settled to wait for you is never resumed that
way: the late findings are shown and kept as proposed nodes. The first call of
a list runs alone so the provider can cache the shared documents; the rest
fans out up to `judgeParallelFast` / `judgeParallel`. `stopSecondOpinion` is
gone (the key is ignored). A thinking level a model does not support is mapped
by omp to the nearest one it does (some models cannot switch reasoning off at
all).

**Judge response time.** Every judge call's duration, queue wait and whether
the main agent waited for it are recorded (`SMART_TODO_TRACE_DIR`, one file
per question under the judgement's id). The session keeps a bounded account:
total model time, the time the main agent was actually held up (the awaited
ledger call and the stop check), percentiles per question type and per model,
and the lag between a child's report and its verdict. The footer shows one
line ("judge 42 calls · model 180s · blocked main 31s total · async lag p95
12s"), `/smart-todo show` the table.
`bun plugins/smart-todo/lab/timing.ts --trace <dir> --session <export>`
writes the same as a report for a finished session.

The stop judge reads the ledger as *claims* (`[agent-claimed met]`,
`[not yet claimed]`, `[waived by owner]`) and decides itself which requirements
the delivered work satisfies. It never marks a requirement met: what it
considers satisfied is listed for the agent ("Judge considers satisfied: R…"),
which claims them with `req_met`.

Judge usage is provider-reported and shown in the Smart TODO status line; it is
not a provider-side billing cap. Set `SMART_TODO_TRACE_DIR=<dir>` in the
service environment to append one JSON line per judge call (redacted request,
raw answer, usage, timing) to `<dir>/<sessionId>.jsonl`.

The package in `plugins/smart-todo` can also be linked into a plain omp install
(`omp plugin link "$PWD/plugins/smart-todo"`), where it is enabled by default;
inside omp-web the built-in copy is the one that runs. Changes apply to **new
session hosts**, not a page reload. The no-tools preset loads no extension.

## HTTP Proxy

omp-web reads the standard `HTTP_PROXY` and `HTTPS_PROXY` environment variables for server-side model and API requests. Bun reads them once at process start, so set them before launching:

On macOS or Linux:

```bash
HTTP_PROXY=http://127.0.0.1:7890 \
HTTPS_PROXY=http://127.0.0.1:7890 \
bunx omp-web@latest
```

On Windows PowerShell:

```powershell
$env:HTTP_PROXY = "http://127.0.0.1:7890"
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
bunx omp-web@latest
```

Requests to loopback addresses are never proxied, so a local provider (Ollama, LM Studio, llama.cpp) keeps working with a proxy configured. Note that Bun does **not** currently honour `NO_PROXY` for other hosts.

## Features

- **Pick work back up**: browse previous omp conversations by project without digging through terminal history or session paths.
- **Route by role**: assign and switch models per scope of work — the roles omp already uses for subagents, plan mode, and commits.
- **Try different directions safely**: continue from an earlier message or fork a session into a separate route.
- **Work across branches**: switch Git worktrees from the sidebar so new sessions and the Explorer follow the checkout you choose.
- **Chat beside the project**: browse files on the left and preview source, docs, images, audio, and PDFs on the right while the agent works.
- **See session state clearly**: context usage, cost, compaction state, and system prompt details are visible from the top bar.
- **Read without fighting the stream**: automatic following yields when you scroll up. The always-visible Following/Paused control resumes on demand; returning to the bottom uses the standard follow behavior. Following uses the MIT-licensed [`use-stick-to-bottom`](https://github.com/stackblitz-labs/use-stick-to-bottom), with reduced-motion support and no custom acceleration gestures.
- **Jump through the conversation**: the session outline gives user and assistant messages independent anchors, including folded tool activity. Older targets load a bounded window rather than the full transcript; a separate historical view stays put while the agent continues, and Return to latest restores the live tail. Wide chat regions use an outline rail; narrow regions use a keyboard-accessible drawer.
- **Keep history loading explicit**: sessions open with the latest five durable messages; Load earlier adds twenty. Ordinary scrolling never fetches older pages. Outline navigation requires the updated session API on the selected machine, so upgrade fleet remotes before the gateway when rolling out this feature.
- **Configure less from the terminal**: manage providers, logins/API keys, model tests, plugins, and skill switches from the web UI.
- **Use the interface in your language**: switch between the supported UI languages from the top bar.
- **Run a shell beside the agent**: open a Terminal tab in the workspace (Bun/Linux/macOS only, off by default):

```bash
OMP_WEB_TERMINALS=1 omp-web   # enable the Terminal tab (off by default)
```
Enabling this turns the web UI into a **full shell** for whoever can reach it —
the same trust boundary as the agent itself. On a non-loopback bind it refuses
to activate unless authentication is enabled — `OMP_WEB_PASSWORD` or at least
one configured web user.

If a non-loopback bind is genuinely trusted — a LAN, a ZeroTier or VPN-only
interface — and you want terminals there without authentication, say so explicitly:

```bash
OMP_WEB_TERMINALS=1 OMP_WEB_TERMINALS_ALLOW_UNAUTHENTICATED=1 \
  OMP_WEB_HOSTNAME=0.0.0.0 omp-web
```

That serves an interactive shell, as your user, to anyone who can reach the
port, and the server prints a warning at startup while it is active. Never
combine it with a public hostname or a port forward.

## Screenshots

**Session browsing + file explorer** — projects and past sessions on the left, the project's real file tree underneath, ready to preview or attach to a message.

![Sidebar with session browsing and the file explorer](./docs/screenshots/01-sidebar-and-explorer.png)

**Real-time chat with model roles** — the agent's tool calls, cost, context usage, and the active model role are all visible while it works.

![Chat view showing an agent run with tool calls, cost, and context usage](./docs/screenshots/02-chat-session.png)

**Chat beside the project** — browse and preview a file next to the conversation without losing your place.

![Chat pane next to a rendered Markdown file preview](./docs/screenshots/03-file-preview.png)

**Model roles, configured once, used everywhere** — assign a model per role (`default`, `smol`, `plan`, `commit`, …); both omp-web and the omp CLI read the same `models.yml`.

![Settings panel showing model role assignments](./docs/screenshots/04-settings.png)

**Full omp theme support** — omp-web reads omp's own dark/light palette mappings from `~/.omp/agent/config.yml` and applies them live, so the web view matches the terminal.

![Theme settings showing omp's dark and light palette mapping](./docs/screenshots/05-themes.png)

## Notes

- **Data directory**: omp-web reads `~/.omp/agent/sessions` by default. Set `PI_CODING_AGENT_DIR` to point at another omp agent directory (omp kept the variable name).
- **Session files**: files are stored as `~/.omp/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`.
- **Provider config**: the Models panel reads and writes `models.yml` in the omp agent directory. Credentials live in omp's `agent.db`, shared with the CLI. A header value that names an environment variable (bare name, no `$`) is substituted at request time.
- **Project trust**: opening a repository in a browser tab must not run its code, so omp-web gates a project's `.omp/extensions`, `.omp/hooks`, `.omp/tools` and `.mcp.json` behind an explicit trust decision. Skills and rules are data and load either way. See [Project trust](./docs/project-trust.md).
- **File access**: file browsing and preview are scoped to the selected project directory and working directories that appear in sessions.
- **Git worktrees**: see [Worktrees in omp-web](./docs/worktrees.md) for when the switcher appears, how new worktrees are created, and what removal does.
- **Forks vs in-session branches**: Fork creates a new `.jsonl` file. "Edit from here" creates another branch inside the same session file.
- **Skills**: the skill installer shells out to `npx skills add --agent claude-code`, which writes the `.claude/skills` layout omp discovers by default.
- **Internationalization**: see [Internationalization](./docs/i18n.md) for using translations and adding languages or UI text.

### Downstream Session Context Menu

Electron wrappers and other downstream integrations can provide a session-row
context menu without patching `SessionSidebar`. Listen for the cancelable
`pi-web:session-row-contextmenu` browser event and call `preventDefault()`
synchronously when the integration will handle it:

```js
window.addEventListener("pi-web:session-row-contextmenu", (event) => {
  event.preventDefault();
  const { id, path, cwd, name, clientX, clientY, refresh } = event.detail;

  void openSessionMenu({ id, path, cwd, name, clientX, clientY }).then((changed) => {
    if (changed) refresh();
  });
});
```

The detail object contains `id`, `path`, `cwd`, optional `name`, pointer
coordinates, and a `refresh()` callback for actions that change the session
list. If no listener cancels the extension event, Pi Web preserves the
browser's native context menu. This hook is browser-side and independent of
Pi agent extensions.

## Development

```bash
bun install
bun run dev
```

The local dev server runs at [http://127.0.0.1:30141](http://127.0.0.1:30141).

Common checks:

```bash
bun run typecheck
bun run lint
bun test
```

Avoid running `bun run build` during local development. It writes to `.next/` and can interfere with the dev server; leave builds for release work.

## Project Structure

```text
app/
  api/
    agent/          # creates/drives AgentSession and exposes SSE events
    auth/           # OAuth and API key management through omp's AuthStorage
    cwd/browse/     # browsable server directory listing
    cwd/validate/   # custom working directory validation
    default-cwd/    # omp default working directory lookup
    files/          # file listing, reading, preview, and watching
    home/           # current user home directory
    model-roles/    # read/write omp's modelRoles (default/smol/slow/plan/…)
    models/         # available models, default model, thinking levels, roles
    models-config/  # read/write models.yml and test models
    plugins/        # omp plugin install/remove/enable/disable
    sessions/       # session reads, rename, delete, context, HTML export
    skills/         # skill listing, search, install, enable/disable
components/
  AppShell.tsx        # main layout, URL state, top panels, file tabs
  SessionSidebar.tsx  # project selector, session tree, Explorer
  DirectoryPicker.tsx # browsable and editable working-directory picker
  ChatWindow.tsx      # grouped messages, scroll controls, stable entry targets
  SessionOutline.tsx  # conversation outline rail and narrow-screen drawer
  ChatInput.tsx       # input bar, model/role/tools/thinking/compact/slash controls
  MessageView.tsx     # message, thinking, tool call/result rendering
  ModelsConfig.tsx    # provider and auth configuration panel
  ModelRolesPanel.tsx # per-role model assignment
  SkillsConfig.tsx    # skill management panel
  FileExplorer.tsx    # file tree
  FileViewer.tsx      # source, diff, image, audio, PDF, DOCX preview
lib/
  directory-browser.ts # directory normalization and safe listing helpers
  http-dispatcher.ts  # HTTP(S) proxy setup for server-side fetch
  model-roles.ts      # omp's model roles, read and written for the browser
  model-scope.ts      # enabledModels resolution shared by UI and startup
  omp-runtime.ts      # shared Settings + AuthStorage + ModelRegistry
  omp-types.ts        # structural view of omp's AgentSession
  project-trust.ts    # gates a project's executable resources
  rpc-manager.ts      # AgentSessionWrapper lifecycle and global registry
  session-reader.ts   # parses .jsonl session files and branch contexts
  normalize.ts        # normalizes toolCall field names
  file-access.ts      # file read safety boundary
  file-paths.ts       # path encoding and relative path helpers
  markdown.ts         # Markdown/Mermaid/KaTeX plugin configuration
hooks/
  useAgentSession.ts  # session loading, command sending, SSE state machine
  useAudio.ts         # completion sound
  useDragDrop.ts      # image drag/drop
  useTheme.ts         # theme switching
bin/
  omp-web.js          # CLI entrypoint; re-executes the server under Bun
  runtime.js          # Node/Bun version checks and Bun discovery
instrumentation.ts    # initializes the server HTTP dispatcher
```
