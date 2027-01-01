# omp-web - Development Notes

## Quick Start

```bash
bun install
bun run dev   # port 30141
```

Typecheck: `bun run typecheck`
Lint: `bun run lint`
Tests: `bun test`
**Never run `bun run build` during dev** — pollutes `.next/` and breaks `bun run dev`.
This same command is CI's release build (`debian/rules` -> `override_dh_auto_build`)
and intermittently stalls dead there (zero CPU, zero output) independent of
source changes; `debian/retry-build.sh` wraps it with an output-inactivity
retry (omp-web#41) — that wrapper only runs in the packaging build, not `bun
run dev`.

### Everything runs on Bun

`@oh-my-pi/pi-*` is published as **TypeScript sources** and imports `bun:sqlite`,
so Node cannot load it at all (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).
The server half of omp-web therefore only runs on Bun; `bin/omp-web.js` finds a
Bun binary and re-executes `next start` through it.

Two consequences worth remembering:

- `next.config.ts` externalizes **every** `@oh-my-pi/*` request as an ESM
  `import`, not `commonjs`. The SDK's `exports` map declares only an `import`
  condition, so a `require()` of it cannot resolve — that is what
  "Cannot find module '@oh-my-pi/pi-coding-agent'" during *Collecting page data*
  means. `serverExternalPackages` alone is not sufficient: it misses the SDK's
  own transitive entry points.
- `bun test`, not `node --test`. The test files are `node:test`-based and Bun
  runs them; Node cannot import the SDK the tests exercise.

---

## Repository & Remotes

Development happens in **`n0rthwood/omp-web`**. Issues, branches, and PRs all
live there.

| Remote | URL | Use |
|--------|-----|-----|
| `origin` | `git@github.com:n0rthwood/omp-web.git` | our fork — push here |
| `piweb` | `https://github.com/agegr/pi-web` | distant ancestor (pi), reference only; push disabled |

The GitHub parent of this fork is `ddallabenetta/omp-web`. Pull from it when you
want its fixes; never push to it.

The real `gh` CLI (v2.87.3) is at `/usr/bin/gh`, authenticated as `n0rthwood`
with `repo` scope. `gh repo set-default` is already pointed at
`n0rthwood/omp-web`; otherwise pass `--repo n0rthwood/omp-web` every time.

---

## Two Kinds of Session — Report or Execution

Every conversation is exactly one of two kinds. Work out which one you are in
before you do anything else, because it decides what your deliverable is.

| Kind | The user is | Deliverable | Implementation |
|---|---|---|---|
| **Report** | describing a bug, a need, or an idea | a GitHub issue — created, or an existing one updated | none |
| **Execution** | asking for work that an issue already covers | the shipped change | yes, dispatched |

**Telling them apart:** no issue in play and the user is describing a problem
or a wish → report. An issue number, an "implement #N", a "go ahead", a
"continue", or a branch already in flight → execution. Genuinely ambiguous →
ask once, then commit to a mode.

**Classify once.** Decide the kind at the start of the conversation, state it
in one line, and do not re-open the question on later turns.

### Plan mode overrides the table

If the harness has put you in **plan mode** (omp's `plan-mode-context`, Claude
Code's plan mode), the deliverable is the **plan** the harness asks for — do
not also try to decide whether this is a report or an execution session, and
do not try to reconcile the two. Any GitHub issue the work needs becomes a
step *in* the plan.

### Talk while you work — in every mode

Silence is a failure, whatever the mode. A user who sees a hundred tool calls
and no words cannot tell progress from a loop (omp-web#114).

- A user question, status request, or objection is answered **first, in
  prose**, before any more exploration.
- During investigation, write a short progress note after each meaningful
  finding and at least every ~10 tool calls: confirmed facts with
  `file:line`, what is still open, what you check next.
- Approval gates (plan proposal, release tag) keep their own mechanism;
  prose is for reporting, not for asking approval.

### A report session

It ends when the issue accurately captures the problem, the scope, and the
acceptance criteria — not when you have said something reassuring. Use the
gate, the labels, and the body templates in **GitHub Issue Workflow (mandatory
gate)** immediately below; that section is the procedure, this one is only the
framing.

"No implementation" means no feature or fix commits. It does not mean no
effort. A report session still investigates, reproduces, and reads code to
scope the problem — that is how `Files: unknown` becomes `file:line` and how
acceptance criteria become verifiable. **A vague issue is a failed report
session.**

### When a report becomes an execution

The common path: the user describes something, then asks for it. The order is
fixed — **create the issue first, then switch modes.** The issue number is what
ties the branch, the commits, and the review together, so it cannot be
back-filled once the branch exists.

If the user explicitly waives the issue: comply, say once that the change is
not tracked by an issue, then drop it — the **Standing rules** in the issue
workflow section govern.

### An execution session

You are the coordinator: decompose the work, dispatch it to subagents, review
what comes back, and edit directly only where dispatching costs more than
doing. The rules for choosing subagents, specifying assignments, and deciding
what to ask the user are in **Main Session Role: Coordinator, Not
Implementer** at the end of this file — follow them there rather than
reinventing them here.

### Execution close-out — this order, every time

The order is the point: merge before you ask, ask before you tag, verify
publication after you tag.

1. **Code complete and verified** — every acceptance criterion met, with
   evidence you actually ran.
2. **Merge back to `main`.** An execution session does not end on a feature
   branch.
3. **Ask the user whether to release** by tagging. Releasing is the user's
   call; never tag unilaterally.
4. **If yes: bump `debian/changelog` and `package.json` together**, tag
   `omp-web-v<version>`, push, and record the released version in your
   close-out. The two files feed two independent release channels and have
   silently drifted apart before.
5. **Verify the `.deb` reached the R2 apt repository.** A green GitHub Actions
   run is not proof of publication. Confirm the `Version:` stanza at
   `https://repo.joysort.cc/apt/dists/jammy/main/binary-amd64/Packages` and
   note whether the changelog sidecar is present. Rolling the package onto the
   fleet is a further, separate step — see **Deployment Topology**, one host at
   a time.
6. **Close the issue with a progress comment** recording what shipped and in
   which version.

---

## GitHub Issue Workflow (mandatory gate)

**No code work starts without a GitHub Issue.** This is a hard gate. The issue
number is what ties the branch, the commits, and the review together.

### When the issue is created

```
user describes a need / bug   → backlog   (problem stated)
        ↓
restate it, user confirms      → todo      (scope locked)
        ↓  ← create the Issue here ← the gate
investigate and implement      → in-progress
```

The issue number must appear in:

- **Branch name** — `feature/omp{N}-{brief-summary}` or `fix/omp{N}-{brief-summary}`
- **Commit message** — `fix: ... (closes #{N})`
- **A progress comment on the issue** at the end of each stage — not only in chat

### Labels

Every issue carries **one `type:` label** and **one `priority:` label**.

| Label | Meaning |
|-------|---------|
| `type:bug` | behavior contradicts an existing expectation ("works but wrong", intermittent errors, a feature stopped working) |
| `type:feature` | new user-visible capability — the expectation itself is new |
| `type:task` | refactor / infrastructure / docs / release — no new user-facing function |

| Label | Meaning | Response |
|-------|---------|----------|
| `priority:P0` | broken main branch, or data at risk | drop everything |
| `priority:P1` | blocks the current milestone | next in line |
| `priority:P2` | normal planned work (**default**) | in order |
| `priority:P3` | nice to have | when there is room |

Bootstrap the labels once per repo:

```bash
gh label create "type:bug"      --repo n0rthwood/omp-web --color d73a4a --force
gh label create "type:feature"  --repo n0rthwood/omp-web --color 0e8a16 --force
gh label create "type:task"     --repo n0rthwood/omp-web --color 0052cc --force
gh label create "priority:P0"   --repo n0rthwood/omp-web --color b60205 --force
gh label create "priority:P1"   --repo n0rthwood/omp-web --color d93f0b --force
gh label create "priority:P2"   --repo n0rthwood/omp-web --color fbca04 --force
gh label create "priority:P3"   --repo n0rthwood/omp-web --color c5def5 --force
```

### Creating an issue

Write the body to `.gh-issue/` in the repo root (gitignored — never `/tmp`, so
the draft survives and is reviewable):

```bash
mkdir -p .gh-issue

gh issue create \
  --repo n0rthwood/omp-web \
  --title "{short title}" \
  --label "type:feature,priority:P2" \
  --body-file .gh-issue/spec.md
```

Then report the URL to the user as: `Recorded in n0rthwood/omp-web#{N}`.

### Issue body templates

**Bug**

```markdown
## Problem
Current behavior: XXX
Expected behavior: YYY

## Reproduction
1. Environment (OS, Bun version, omp version, browser):
2. Steps:

**Actual result:** <error text / screenshot description, quoted verbatim — do not paraphrase>
**Expected result:** <what should happen>

## Affected components
- Route / module:
- Files: (write "unknown" if unsure)

## Evidence
<log lines, API responses, file:line. Write "unknown" rather than guessing.>

## Acceptance criteria
- [ ] The reproduction steps no longer trigger the problem
- [ ] <specific correct behavior>
- [ ] <regression guard: a test, or a check to run>

## Out of scope
<related problems deliberately not fixed here>
```

**Feature**

```markdown
## Need
<what user problem this solves. One short paragraph.>

## User-visible behavior
<what the user actually sees and does — concrete: where in the UI, what click, what state, what copy>

## Design notes
- Modules touched:
- API changes (if any):
- Client changes (if any):
- Bun/SDK constraint affected (if any):

## Acceptance criteria
- [ ] <independently verifiable without asking follow-up questions>
- [ ] ...

## Out of scope
<deliberately excluded>

## Open questions
- [ ] <needs a user decision before in-progress>
```

**Task (refactor / infrastructure / release)**

```markdown
## Goal
<the end state — what the world looks like when done, not the steps>

## Why now
<what it costs to not do it>

## Steps
1. <ordered and concrete; write the command where a command exists>

## Paths touched
- `{path}` — what changes

## Acceptance criteria
- [ ] <verifiable end state + the command that verifies it>
```

### Progress comments

At the end of each stage, comment on the issue:

```bash
gh issue comment {N} --repo n0rthwood/omp-web --body "$(cat <<'EOF'
**[Stage] Coding / QA / Review**

**Done**
- `{file}:{line}` — what changed and why

**Acceptance criteria**
- [x] met: ...
- [ ] not met: ... (reason)

**Next**
...
EOF
)"
```

### Standing rules

- **Only create issues the user actually asked for.** Other problems found
  along the way get mentioned in chat, not filed unprompted.
- **If the user says skip the issue** — comply, say once "this change is not
  tracked by an issue", then drop it.
- **The issue exists before in-progress.** No issue number → no branch name →
  no commit.

---

## Agent instruction files

`CLAUDE.md` is a **symlink to this file** (`AGENTS.md`), so Claude Code, Codex,
and every other agent tool read one source of truth. Edit `AGENTS.md`.

The GitNexus block below was previously the whole of `CLAUDE.md`; it is kept
here verbatim, markers included, so GitNexus can still find and refresh it. If a
tool ever replaces `CLAUDE.md` with a regular file, restore the link with
`ln -sfn AGENTS.md CLAUDE.md`.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **omp-web** (2786 symbols, 7305 relationships, 233 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> Index stale? Run `node .gitnexus/run.cjs analyze` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review, compare against the default branch: `detect_changes({scope: "compare", base_ref: "main"})`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `query({query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/omp-web/context` | Codebase overview, check index freshness |
| `gitnexus://repo/omp-web/clusters` | All functional areas |
| `gitnexus://repo/omp-web/processes` | All execution flows |
| `gitnexus://repo/omp-web/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->

---

## Architecture

```
Browser                Next.js Server (Bun)        Session host (separate Bun process)
  │                        │                               │
  ├─ GET /api/sessions ────▶ reads ~/.omp/agent/sessions/  │
  ├─ GET /api/sessions/[id] reads .jsonl (dead) or wire (live)
  ├─ GET /api/agent/running ───────▶ registry + host discovery
  │                        │                               │
  ├─ send message ─────────▶ POST /api/agent/[id]          │
  │                        │   startRpcSession() ──UDS────▶│ createAgentSession()
  │                        │   wrapper.send(cmd) ─────────▶│ runRpcMode (in-host)
  │                        │                               │
  ├─ SSE connect ──────────▶ GET /api/agent/[id]/events    │
  │                        │   wrapper.onEvent() ◀───UDS───│ session.subscribe()
  │◀── data: {...} ─────────│                               │
```

Since #94 (0.5.21) the AgentSession lives in a **per-conversation host
process** (`ops/session-host/main.ts`), launched via
`systemd-run --user --collect --unit=omp-web-host-<socketKey>` OUTSIDE
`omp-web.service`'s cgroup, talking NDJSON over
`~/.omp/run/omp-web-hosts/<socketKey>.sock`. Terminal PTYs live in a second
persistent daemon, `omp-terminal-host.service` (`ops/terminal-host/`), with
the web tier as an async UDS relay.

**Session browsing** (read-only): reads `.jsonl` files through SDK helpers and
`lib/session-reader.ts` — no host needed for dead sessions.
**Sending a message**: `startRpcSession()` in `lib/rpc-manager.ts` attaches to
a live host (discovered by socket probe) or spawns one; the wrapper is a
lease-free UDS proxy. Restarting omp-web detaches wrappers but never kills
hosts — turns, bash, subagents and terminals survive, and the UI re-attaches
on the next request.

---

## Deployment Topology — where this repo runs

This repo is deployed as a **fleet**: one gateway plus six remote omp-web
instances, all `systemd --user` units, all serving port 5010. Full operator
runbook: `docs/fleet-deployment.md`; gateway/proxy design: `docs/fleet.md`.

| Host | IP | Unit | Notes |
|---|---|---|---|
| gateway (this box) | 172.30.3.123 | `omp-web.service` | port 5010, repo root checkout, authenticated, terminals on. PM2 is retired for omp-web but still runs `agent-canvas` + `omp-tunnel` here — `pm2 kill`/`restart all` remains destructive |
| joysort-ai-server | 172.30.3.250 | `omp-web.service` | remote, `~/omp/ompweb`, `main` |
| joysort24 | 172.30.3.24 | `omp-web.service` | remote |
| joysort109 | 172.30.3.109 | `omp-web.service` | remote |
| gpu-dev | 172.30.3.202 | `omp-web.service` | remote; also runs 7 unrelated pm2 apps — never touch its pm2 |
| joysort39 | 172.30.3.39 | `omp-web.service` | remote |
| joysort110 | 172.30.3.110 | `omp-web.service` | remote; box hostname is `training2`, registered as `joysort110`; pre-existing omp install with session history (agent.db preserved, upgraded 17.3.0 → 17.3.4, 2026-08-19) |

The gateway reaches each remote through the fleet proxy
(`/api/machines/<id>/api/*`), registered in `~/.omp/agent/omp-web-machines.json`
(0600) as `authMode:"basic"`, username `omp`. Remotes bind `0.0.0.0:5010` with
`OMP_WEB_PASSWORD` set — mandatory for both the gateway's Basic auth and the
terminal host gate on a non-loopback bind.

- **Env files** (all mode 600): gateway `~/omp/ops/env/5010.env`;
  each remote `~/omp/ops/env/5010.env` with exactly three keys
  (`OMP_WEB_HOSTNAME`, `OMP_WEB_PASSWORD`, `OMP_WEB_TERMINALS=1`). The
  gateway mirrors each remote's password at `~/omp/ops/env/fleet/<IP>.env` —
  the operator's copy. Values are double-quoted: systemd strips the quotes, a
  naive `sed` does not (use `sed 's/^"//; s/"$//'` or read
  `/proc/<pid>/environ`).
- **Gateway auth**: `5010.env` sets no `OMP_WEB_USERS_FILE`, so
  `getWebUsersFilePath()` (`lib/web-users.ts`) resolves to the default
  `~/.omp/agent/omp-web-users.yml`, and `authEnabled()` is
  `isWebPasswordEnabled() || users.length > 0`.
  `getWebUserOrSynthetic()` (`lib/web-auth-context.ts`) short-circuits to an
  anonymous `role:"admin"` user whenever `authEnabled()` is false — an
  unauthenticated instance hands full admin over its API to anyone who
  reaches it. Any future instance must therefore set `OMP_WEB_PASSWORD`
  and/or a non-empty users file (a dev-specific `OMP_WEB_USERS_FILE`
  **plus** `OMP_WEB_PASSWORD`); never run one with auth disabled.
- **Provider keys live only in `~/.omp/agent/.env` on each host**
  (`pi-utils/src/env.ts` parses it at module init; process env wins over it).
  Duplicating a key into a systemd env file silently overrides the rotation
  point. Non-interactive SSH lacks `~/.bun/bin` and `~/.local/bin` on PATH on
  most fleet hosts — absolute paths always; the units carry explicit
  `Environment=PATH=`.
- **Redeploy a remote**:
  `ssh <host> 'sudo apt-get update && sudo apt-get install -y --only-upgrade omp-web'`
  — one host at a time. Since 0.5.21 (#94) the `postinst` restart of
  `omp-web.service` no longer kills conversations or terminals: session
  hosts and the terminal daemon live in their own units/cgroups and the
  web tier re-attaches. (Pre-0.5.21 hosts still run sessions in-process —
  their first upgrade restart DOES abort live turns.) Never target
  `omp-web=0.3.9` explicitly — that version's `ensure_env()` omits
  `patches/` from the freshly materialized env dir, so
  `bun install --frozen-lockfile` dies with "Couldn't find patch file" and
  leaves `dpkg` half-configured. Fixed in `0.3.10` (per
  `debian/changelog`); `0.5.0` is a version-number-only relabel of
  `0.3.10` with no further code changes. Full detail and the gateway
  self-upgrade path: `docs/fleet-deployment.md`.
- **Roll out one host at a time.** Since 0.5.21 a restart is safe for live
  sessions (they survive in host processes); on pre-0.5.21 remotes a restart
  still aborts every in-process turn, so check `/api/agent/running` first
  there. The terminal daemon is never restarted by postinst while active.
- **The gateway runs only `omp-web.service` (:5010).** The dev instance
  (:5020 / `omp-web-dev.service`) was removed in #95, so a rebuild or
  restart affects only that one unit.
- Secrets in tool output are persistent and browsable via this very UI:
  `cut -d= -f1` for env key names, `jq 'del(.machines[].token)'` for the
  registry, status-code-only curls. Still avoid printing secrets (they
  persist in session transcripts), but rotation is NOT required for
  secrets that appear in tool output (owner decision, 2026-08-20).

**Hardware layer** (matters for anything touching GPUs or reboots): 123 and
202 are **LXC containers** — 123 runs on host 24, 202 runs on host 39 — and
both use the *host's* NVIDIA driver; never install or update drivers inside
them, and their `nvidia-mount` unit failures are host-managed noise. 24, 39
and 109 are physical hosts; 109 runs no containers. Rebooting 24 or 39 takes
their guest (123 / 202) down with them.

## File Map

```
app/api/
  sessions/route.ts               GET  list all sessions
  sessions/[id]/route.ts          GET/PATCH/DELETE session
  sessions/[id]/context/route.ts  GET ?leafId= — context for a specific leaf
  sessions/[id]/export/route.ts   GET exported HTML for a session
  agent/new/route.ts              POST { cwd, message, toolNames?, provider?, modelId? }
  agent/[id]/route.ts             GET state | POST any command
  agent/[id]/events/route.ts      GET SSE stream
  agent/running/route.ts          GET currently-running session ids
  agent/running/events/route.ts   GET SSE stream of currently-running session ids
  auth/all-providers/route.ts     GET API-key provider list
  auth/api-key/[provider]/route.ts GET/POST/DELETE provider API key status/storage
  auth/login/[provider]/route.ts  GET OAuth/device-code SSE | POST manual code
  auth/logout/[provider]/route.ts POST OAuth logout
  auth/providers/route.ts         GET OAuth provider list
  cwd/validate/route.ts           POST validate/select a cwd
  default-cwd/route.ts            POST create ~/omp-cwd-YYYYMMDD
  files/[...path]/route.ts        GET file contents for viewer
  home/route.ts                   GET user home directory
  health/route.ts                GET machine health probe — versions, terminals, authed user
  machines/route.ts              GET/POST fleet machine registry (admin-only; safe fields only)
  machines/[machineId]/route.ts  PATCH/DELETE one machine (`token: null` clears the credential)
  machines/[machineId]/[...path]/route.ts catch-all proxy → that machine's /api/...
  model-roles/route.ts            GET/PUT omp's modelRoles record
  models/route.ts                 GET { models, modelList, defaultModel, roles }
  models-config/route.ts          GET/PUT — read/write ~/.omp/agent/models.yml
  models-config/catalog/route.ts  GET models.dev pricing presets
  models-config/discover/route.ts POST fetch a configured provider's upstream model list
  models-config/test/route.ts     POST test a configured model/provider
  plugins/route.ts                GET/POST omp plugin management
  skills/route.ts                 GET/PATCH loaded skills and disable-model-invocation
  skills/install/route.ts         POST install skills through npx skills add
  worktrees/route.ts              GET/POST/DELETE git worktrees

lib/
  agent-client.ts      typed fetch helper for /api/agent commands
  api-path.ts         fleet URL seam: /api/x → /api/machines/<id>/api/x + storage-key namespacing
  draft-store.ts       local draft persistence helpers
  file-access.ts       allowed file roots for /api/files and worktrees
  file-paths.ts        client/server path encoding helpers
  machine-context.tsx MachineProvider — current machine from ?machine=, remounts subtree on switch
  machines/machine-store.ts   fleet registry (~/.omp/agent/omp-web-machines.json, mode 0600)
  machines/proxy-allowlist.ts route-template + method allow-list deciding what the proxy forwards
  machines/remote-request.ts  proxy transport — streaming both ways, header filters, machine credential
  machines/machine-grants.ts  per-user machine grant resolution (effective/prune/granted/isGranted)
  admin-api-policy.ts  shared admin-only API path policy (middleware + route guard + inner remote-path check)
  nav-url.ts          pure deeplink codec: parseLocation(pathname, search) ↔ buildUrl() for /m//p URLs + legacy query
  nav-state.ts        pure staged navigation resolver (phases, race tokens, error taxonomy, last-location resume)
  session-list-context.tsx SessionListProvider — per-machine session list + running poll above the remount key
  project-recency.ts   mostRecentProjectRoots() — shared project ranking (sidebar + nav default)
  removed-projects.ts  per-machine removed-projects preference storage
  workspace-memory.ts  per-project last-open-session memory (localStorage, machine-scoped)
  markdown.ts          shared markdown helpers
  model-roles.ts       omp's model roles, read/written for the browser
  model-scope.ts       enabledModels resolution shared by UI and startup
  npx.ts               npx runner used by skill install
  omp-runtime.ts       shared Settings + AuthStorage + ModelRegistry
  omp-types.ts         structural view of omp's AgentSession
  project-trust.ts     gates a project's executable resources
  rpc-manager.ts       AgentSessionWrapper (UDS proxy) + registry + startRpcSession + host discovery/attach
  session-host-protocol.ts  host wire frame types (host_hello/session_info/…)
  session-host-transport.ts host run dir/socket/unit names, connect, liveness probe, .info discovery
  terminals/terminal-service.ts  async UDS relay to the terminal daemon (auto-start, reconnect, replay)
  session-reader.ts    session listing + path cache + buildSessionContext adapter
  journal-stats.ts     whole-journal message tally by `message.role` (the SDK's count is windowed) + stat-keyed memo
  session-title.ts     thin wrapper over omp's own title generator
  tool-presets.ts      PRESET_NONE/DEFAULT/FULL + getPresetFromTools()
  types.ts             shared TypeScript types
  usage-providers.ts   runtime usage-probe registry (zhipu-coding-plan → SDK ZAI API; alibaba-token-plan → local `bl` CLI)
  normalize.ts         normalizeToolCalls() — field name mismatch between file format and our types
  worktree.ts          project/worktree resolution and git worktree operations

components/
  AppShell.tsx        layout + URL state + tab management
  SessionSidebar.tsx  session tree + FileExplorer
  ChatWindow.tsx      chat composition + completion sound wrapper
  ChatInput.tsx       input bar + model/role/thinking/tools/compact controls
  MessageView.tsx     renders one message (user/assistant/toolCall/toolResult)
  BranchNavigator.tsx in-session branch switcher
  ChatMinimap.tsx     scroll minimap alongside the message list
  MarkdownBody.tsx    markdown renderer
  ModelsConfig.tsx    modal for providers/auth (opened from sidebar bottom)
  ModelRolesPanel.tsx per-role model assignment inside that modal
  PluginsConfig.tsx   modal for installed omp plugins
  SkillsConfig.tsx    modal for loaded/search/installable skills
  FileExplorer.tsx    file tree inside sidebar
  FileIcons.tsx       file icon helpers
  FileViewer.tsx      file content in a tab
  TabBar.tsx          tab bar (Chat + open file tabs)
  NavigationProvider.tsx staged nav pipeline binding — sole popstate handler, staged loading, AccessNotice gates
  AccessNotice.tsx    generic no-permission/not-found/not-available/offline notice
  AppRoot.tsx         shared root tree for /, /m/[[...segments]], /p/[[...segments]]
  AppShellBody (in AppShell.tsx)  keyed by machine id; consumes resolved target from NavigationProvider

hooks/
  useAgentSession.ts  messages + streaming + SSE + fork/navigate/reconciliation logic
  useAudio.ts         completion sound + browser AudioContext unlock
  useDragDrop.ts      shared drag/drop state
  useIsMobile.ts      responsive breakpoint hook
  useTheme.ts         theme state

ops/
  session-host/        per-conversation host process: main (lifecycle), transport (UDS + ring replay),
                       web-compat (web commands over runRpcMode), ui-decoration, idle reap, restore
  terminal-host/       persistent PTY daemon: main, terminals (Bun.Terminal), protocol
  session-refresh-regression.mjs  #100 browser regression: real build + hermetic HOME, synthetic
                       SSE/prompt frames, injected loadSession failures (run instructions in header)

release/systemd/
  omp-terminal-host.service  unit seed rendered by debian/postinst
```

---

## Key Design Decisions & Traps

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id, keyed in `globalThis.__ompSessions`.
  The wrapper is a **detach-only UDS proxy** to a host process; the real
  AgentSession runs in `ops/session-host/main.ts` (createAgentSession +
  exported `runRpcMode`, in-host).
- **Death subscribers are many (#176).** `onDestroy(cb)` registers an
  independent callback and returns an unsubscribe; `destroy()` notifies every
  subscriber exactly once (isolated per callback, set cleared before
  notification). The SSE events route subscribes so wrapper death closes the
  stream with a recoverable error — the heartbeat never keeps an orphan OPEN
  and no event enters the stream after death.
- `globalThis` survives Next.js hot-reload; plain module-level Map does not.
- Host idle reap: settled + 10 minutes (`OMP_WEB_HOST_IDLE_MS` override);
  NEVER reaps turns, queues, subagents, background bash or a pending idle
  recap (#175). Next message transparently re-spawns. Concurrent
  `startRpcSession()` calls share a single start Promise
  (`globalThis.__ompStartLocks`).
- **Idle recap (#175)** is HOST-side: after a settled turn the host waits
  `recap.idleSeconds` (default 240, clamped 1–3600), runs a tool-free ephemeral
  side turn, journals it with `SessionManager.recordRecap` (history.db only)
  and emits a `recap` frame (`HostRecapFrame`). Traps: (1) arm/cancel are
  driven by the decode-free `onOutboundType` transport channel
  (`WebCompat.handleOutboundType`), NEVER by `onOutboundFrame`: that tap only
  decodes frames ≤ 1 KiB (plus `OUTBOUND_FULL_FRAME_TYPES`) and a real
  `agent_end` carries `messages`, so an arm site there silently never fires —
  do not add `agent_end` to the full-decode set. (2) A pending recap keeps the
  reaper from reaping (`recap.idleSeconds` can exceed the 10 min window).
  (#228 review P2: an idle reap inside the page's 5-min SSE grace must not
  auto-respawn — `streamLossNeedsImmediateResync` gates the reconnect on the
  spawn-free GET /api/agent/[id] probe; `running:false` + settled page keeps
  the stream closed.)
  (3) The wrapper stays attached after its last SSE listener leaves, so the
  attach-time delivery never reruns: a mounting page sends `recap_redeliver`
  once, after its stream connects, and the host re-emits the buffered frame
  (no new turn, no journal write); `agent_start` clears that buffer. (4) The
  page closes its SSE `EVENT_STREAM_IDLE_GRACE_MS` (5 min, #228) after a turn
  it ran settles, so on such a page the live frame at +`idleSeconds` may have
  no listener and the recap shows only after the next mount. (5) `HostRecapFrame.turn`
  (#203) is the 1-based ordinal of the user turn the recap summarizes, counted
  host-side from `role:"user"` messages on the active branch
  (`countRecapTurn`, falling back to `session.messages`), buffered with the
  recap for redelivery and omitted when unknown; the client labels it
  `chat.recapLabelWithTurn` and, past 3 notices, keeps only the newest 3 visible
  behind a `chat.recapShowEarlier` toggle (`partitionRecapNotices`).
- **Socket key ≠ session id.** `/api/agent/new` spawns under a temp key
  `__new__<uuid>`; socket/unit/marker are keyed by it while the registry and
  all routes use the real session id. Discovery resolves real id → socket
  key by probing `host_hello` (and the host-written `.info` sidecar for
  non-attaching feed refresh). Never assume `hostSocketPath(realId)` exists.
- **A live answering socket is proof of our OWN host** — attach skips the
  foreign-lease probe. Only the spawn branch probes
  `refuseForeignSessionLease`; a foreign live holder (TUI/CLI/other
  instance) yields `FOREIGN_LEASE_ERROR` → 409, never a silent sibling fork.
  The SDK lease is an abstract-socket flock: `~/.omp/run/session-owners/`
  is always EMPTY on Linux — never use it as a liveness signal.
- Extensions are bound with omp's own `initializeExtensions()` from
  `@oh-my-pi/pi-coding-agent/modes/runtime-init` — the same wiring `omp --mode rpc`
  uses — with a browser-backed `ExtensionUIContext` layered on top. Do not
  reimplement the action set; a mismatch shows up as extensions silently doing
  nothing.
- **Ask "Chat about this" is not an answer.** `AskDialogContent` sends
  `{kind:"chat",discussion:[{id,text}]}` for nonblank per-question custom text,
  or exactly `{kind:"chat"}` when blank. The pinned coding-agent patch makes
  the discussion model-visible in the ask tool result and persists it as
  `details.discussion` with `chatRedirect:true`; `MessageView` and the session
  outline render the persisted text. Never translate this action into
  `kind:"submit"` or infer acceptance of a recommended option. The #114
  plan-mode prose exemption lets the agent discuss the user's objection.
  During rollout, an already-running session host still has its old SDK and
  silently discards the new discussion field. Upgrade host code before
  exposing the new UI, and let active hosts finish rather than terminating
  their turns; a web-tier restart does not update hosts.
- **Since #94 a browser session runs OUTSIDE the server, so restarting the
  server no longer kills the turn.** Hosts live in their own transient units
  (`systemd-run --user --collect`), outside `omp-web.service`'s cgroup;
  `bash` tool commands are children of the HOST. Web exit/SIGTERM handlers
  only DETACH wrappers. The UI re-attaches on the next request (state/GET/
  events discover the live host), replays the ring buffer from seq 0, and
  the turn completes normally. History: pre-0.5.21 the cleanup handler
  destroyed every in-process wrapper and all live turns aborted with
  `stopReason:"aborted"` — that failure mode is what #94 removed.
- **Feed discovery must NOT attach.** `host_attach` resets the host's idle
  reaper; a polling feed that attached would keep hosts immortal. The
  running/list feeds read the `.info` sidecars (bare-connect liveness probe
  only), and only explicit session routes attach.
- **Restarting the gateway from *inside* the gateway** is now safe for
  conversations (they survive in hosts), but the page still drops its SSE
  and reloads. The transient-timer recipe still applies when you want the
  restart to outlive the requesting turn's HTTP response:
  `systemd-run --user --on-active=150 --unit=omp-web-recover-once systemctl
  --user restart omp-web.service` — a backgrounded `sleep && systemctl
  restart` dies with the web cgroup. Alternatively restart 5010 from an
  ssh shell or a TUI.
- **Two instances share `~/.omp/agent`.** Journal writes are now guarded by
  the SDK lease: whichever process's host holds a session's lease owns its
  writes; the other instance's web tier refuses mutation with 409 instead
  of forking a sibling `.jsonl`. Reading journals is always safe.
  `invalidateOmpRuntime()` remains process-local: a credential or
  `models.yml` change in one instance is invisible to the other until it
  restarts (hosts pick up settings via their own watchers).

### One runtime, many requests (`lib/omp-runtime.ts`)
omp's CLI builds `Settings` + `AuthStorage` + `ModelRegistry` once per process.
omp-web does the same and caches them on `globalThis`; a second `AuthStorage`
would open a second SQLite handle on `~/.omp/agent/agent.db` and split
`credential_disabled` events. Per-project settings come from
`settings.cloneForCwd(cwd)`, never from a second `Settings.init()`.

Anything that mutates credentials or `models.yml` must call
`invalidateOmpRuntime()` as well as `invalidateModelsCache()`.

### Model roles are the model selector
omp assigns a model per scope of work (`default`, `smol`, `slow`, `vision`,
`plan`, `designer`, `commit`, `tiny`, `task`, `advisor`), stored in the
`modelRoles` record in `config.yml`. `lib/model-roles.ts` reads and writes that
record; `GET /api/models` ships the resolved table so `ChatInput` can list roles
above the flat model list, and `set_role_model` switches the session **and
records the role** so the transcript matches what `/model` writes in the TUI.

An explicit model pick in the browser is persisted as `modelRoles.default`
(`lib/startup-preferences.ts`), which is the same slot the TUI writes.

### Fork must destroy the wrapper immediately
`AgentSession.fork()` **mutates the wrapper's inner state in-place** — after fork, `inner.sessionId` is the *new* session's id. If the wrapper stays alive in the registry under the old id, the next request gets the already-forked state and subsequent forks produce a corrupt `parentSession` chain.

**Fix**: `send("fork")` captures `newSessionId`, then calls `this.destroy()` before returning. The next request for the original session reloads a clean AgentSession from the original file.

### Two kinds of branching — don't confuse them
- **Fork** (Fork button on user message): creates a new independent `.jsonl` file. Shown as a child in the sidebar tree via `parentSession` header field.
- **In-session branch** (Continue button / BranchNavigator): calls `navigate_tree` within the same file. Multiple entries share the same `parentId`. Switching between them calls `/api/sessions/[id]/context?leafId=`.

### Session files can be fully rewritten
`parentSession` in the header is **display metadata only** — has zero effect on chat content. Safe to `writeFileSync` the entire file (omp does this itself during migrations). Used when cascade-reparenting children on delete.

### `SessionManager.open()` is async
Every omp `SessionManager.open()` / `forkFrom()` / `continueRecent()` returns a
Promise, and `setSessionName()` / `newSession()` / `flush()` do too. Forgetting
an `await` yields `Property 'getEntries' does not exist on type 'Promise<…>'`.

### Transcript ordering follows omp, not the LLM context
`buildSessionContext()` in `lib/session-reader.ts` mirrors omp's live-chat
transcript (`{ transcript: true, collapseCompactedHistory: true }`): history
replaced by the latest compaction is elided, and the summary renders **at the
chronological compaction point** — after the kept messages, before the
post-compaction turns. It is not the LLM context, where the summary comes first.
`entryIds` is a parallel array to `messages` and is walked locally because omp's
`buildSessionContext` does not return entry ids.

### Session counts come from role tags, never from the SDK's listing
`SessionManager.listAll()` does **not** parse a journal. It reads a 4 KB head
window plus a 32 KB tail and counts `"type":"message"` markers inside those byte
slices (`session-listing.ts`, `SESSION_LIST_PREFIX_BYTES`). Every web journal
opens with a 256-byte padded `title` slot, the header records and a **7.1–7.5 KB
`plan-mode-context`** custom message (written when `plan.defaultOnStartup` is on,
via `shouldEnterPlanModeOnStartupWeb` in `ops/session-host/web-compat.ts`), so
the real first user message starts around byte 8000 — outside the window. The
SDK then reports `messageCount: 0` / `firstMessage: "(no messages)"` for a
session holding hundreds of messages (measured: 295 of 336 journals wrong, 47
of them zero).

`lib/journal-stats.ts` is the fix and the only reader of role tags:
`readJournalMessageStats()` streams the whole file, gates parsing on the
`{"type":"message"` line prefix the SDK always writes first, and tallies
`message.role` into `messageCount` / `userMessages` / `assistantMessages` /
`toolResultMessages` plus the first user text. `readJournalMessageStatsCached()`
memoizes on `(mtimeMs, size)` — a **stat-first** contract, so a deleted journal
returns `undefined` instead of resurrecting stats for a session that is gone.

Never re-derive a count from `messageCount`. It is every message record of every
role (store-wide: user 1375, assistant 25165, toolResult 26618), so
`Math.round(messageCount / 2)` — the old Home turn estimate — is meaningless.
Turns are `userMessages`. `SessionInfo` carries the three role counts as
**optional** fields because a host from an older release emits `session_info`
frames without them; `app/api/sessions/route.ts` fills them in from the journal
for such rows, so remotes need not upgrade in lockstep.

Two invariants that are easy to break:

- **Bound the fan-out.** `loadAllSessions` reads one file per session; going
  through `Promise.all` opens one descriptor per journal (350 on this fleet) and
  crashes Bun outright. It uses `mapWithConcurrency(…, 8)`.
- **A titled session stays visible.** The list hides rows that render as
  "(no messages)" — no user message and no title — because those are abandoned
  drafts and harness probes. A title is user intent, a `transient` row is a
  conversation being typed into, and an unreadable journal keeps the row rather
  than vanishing. Hiding is list-only: the detail route still serves a deep link
  to a hidden shell, and nothing is ever deleted.

### Test processes must never journal into the real store
`bun test` runs in-process, so anything that calls `SessionManager.create()` /
`ensureOnDisk()` writes to the **real** `~/.omp/agent/sessions` unless the agent
dir is redirected. `lib/rpc-manager-history-boundary.test.mjs` therefore calls
`setAgentDir(join(leaseBase, "agent"))` from `@oh-my-pi/pi-utils/dirs` **before**
importing the SDK; without it every run left untitled `-tmp-omp99-run-*` shells
in production. The same class of leak exists on the host side: session hosts are
spawned with `systemd-run --user`, which does **not** inherit the caller's
environment, so `spawnSessionHost` forwards `HOST_INHERITED_ENV` (`HOME`,
`PI_CODING_AGENT_DIR`, `PI_PROFILE`, `OMP_PROFILE`, `OMP_WEB_USERS_FILE`,
`OMP_WEB_MACHINE_ID`, `OMP_WEB_MACHINE_NAME`, `OMP_WEB_STATIC_MAPPINGS_FILE`,
`OMP_WEB_STATIC_ROOT`, plus the socket run dir and idle override). An isolated
instance launched with a fake `HOME` keeps its journals inside that HOME —
verify with
`tr '\0' '\n' < /proc/<host pid>/environ | grep '^HOME='`.

### Live transcript refresh must stay idempotent (#124)
Before the host split, `loadSession` replaced `messages` with the live
session's FULL in-memory context — every refresh was a complete snapshot, so
concurrent or out-of-order refreshes were harmless. The bounded window (#99)
made refresh a stateful merge, and it silently broke that property: the final
answer jumped from the tail to index 4 on every completed turn. The rules that
keep it correct (`lib/history-window.ts`, `hooks/useAgentSession.ts`):

- **`leafId` is not a branch identity.** The active leaf advances on every
  appended entry, so `anchorIsAppend` gates on journal growth only; branch
  continuity is proven by the delta walk, which starts one rendered entry
  before the window tail and requires that overlap on the first page
  (`deltaContinuesWindow`). The server answers an unknown `after` cursor with
  the tail window, so a missing overlap means replace, never append.
- **Transcript = durable prefix + live tail.** `entryIds` is parallel to the
  durable prefix only; live (SSE `message_end`, no entry id) messages always
  follow every durable one. `applyRefreshedWindow` retires live copies only
  against entries that became durable in that refresh, inside a functional
  `setTranscript` update — never slice a render-synced ref by length.
- **One refresh at a time per session, latest wins.** Completion events
  (`agent_end`, `agent_settled`, `prompt_done`, poll fallback) go through
  `createRefreshCoalescer`; a response older than the installed window is
  dropped. `agent_end` with `willContinue: true` is mid-prompt (retry,
  recovery, compaction continuation) — it neither clears the streaming
  bubble nor refreshes.
- **A boundary covers persistence, not just flush.** The SDK emits
  `message_end` before its queued persistence runs; `flushSync()` cannot
  write an entry not yet appended. The host's `captureDurableJournalBoundary`
  awaits `settleInFlightMessagePersistence()` until the wire seq is quiet,
  then snapshots flush + seq synchronously. A wire that never settles within
  the bounded passes FAILS the capture (#176): an incomplete `{seq, journal}`
  is never returned — callers surface a recoverable error (SSE reconnect /
  route 500) and the client retries against a settled wire.

Diagnosing a live-render bug: capture host UDS frames, a `curl -N` SSE tap,
browser EventSource frames, and React `messages` state (fiber on
`.chat-session-scroll`, requiring message `content` plus a state queue — a
generic role-array scan picks the outline array) to separate transport loss
from client merge.

### ToolCall field normalization
omp stores toolCall blocks as `{type:"toolCall", id, name, arguments}` but `ToolCallContent` uses `{toolCallId, toolName, input}`. `normalizeToolCalls()` in `lib/normalize.ts` handles this — called in both `session-reader.ts` (file load) and `ChatWindow.handleAgentEvent()` (streaming).

### New session tool preset
Tool names are passed at session creation (`POST /api/agent/new` → `toolNames[]`). For existing sessions, the active preset is inferred on mount via `get_tools` → `getPresetFromTools()`. When tools are fully disabled (`toolNames = []`), `rpc-manager.ts` passes `toolNames: []` with `restrictToolNames: true` and forces `agent.state.systemPrompt = []` after startup and reloads.

### `enabledModels` scoping
The `enabledModels` setting uses omp's `--models` syntax: globs against
`provider/modelId` or a bare `modelId`, fuzzy matching for non-glob patterns, and
an optional `:thinkingLevel` suffix. Never compare those patterns as literal
strings — `lib/model-scope.ts` delegates to the SDK's `resolveModelScope()` so
omp-web and the TUI agree on the visible model list, and falls back to all
available models when patterns resolve to nothing. Diagnostics are produced by
re-resolving each pattern alone, because omp's resolver drops unmatched patterns
silently.

### Project trust is omp-web's own
omp has no trust store — it runs a repository's extensions because you ran it
there. A browser tab is not that decision, so `lib/project-trust.ts` keeps a
store in `~/.omp/agent/omp-web-trusted-projects.json` and, for an untrusted
project, filters project-local entries out of omp's discovered extension and
custom-tool paths and disables MCP. Skills and rules are data and always load.
See `docs/project-trust.md`.

### SSE reconnect on page refresh mid-stream
On `ChatWindow` mount, `GET /api/agent/[id]` is called. If `state.isStreaming === true`, SSE is reconnected automatically. `thinkingLevel` and `isCompacting` are also synced from this response.

### Compaction SSE events
Newer omp emits `compaction_start` / `compaction_end`; older versions emitted `auto_compaction_start` / `auto_compaction_end`. `handleAgentEvent` accepts both sets to keep `isCompacting` in sync. Manual compact is a blocking POST — the button stays disabled until the response returns.

### Running state polling + reconciliation
- The sidebar polls `/api/agent/running` every 2.5 seconds while the tab is visible and pauses polling in background tabs. The session-list response remains the initial fallback.
- `useAgentSession` treats per-session SSE as primary for chat events and opens it before each prompt. `prompt_done` completes the current UI stage and notification immediately, but the idle SSE stays open for a 5-minute grace window (#228; was 30 s) and is reused by the next prompt. A stream lost while the page is settled reconnects immediately UNLESS a spawn-free state probe (`GET /api/agent/[id]`) confirms the host was idle-reaped (`running:false`) — then the stream stays closed and the next send re-attaches/respawns explicitly (#228 review P2: without this gate, a shortened `OMP_WEB_HOST_IDLE_MS` reaps the host inside the grace and every death frame re-spawns it). `agent_start` cancels that close timer; `agent_settled` finishes extension-injected runs that have no wrapper-level `prompt_done` and starts a fresh grace window. Do not close on the first `agent_end`: retries, compaction, and extension-queued messages can continue the same logical prompt.
- While a run is active, `useAgentSession` periodically calls `GET /api/agent/[id]` and also reconciles on `visibilitychange`/`online`. This fixes missed terminal events from background tabs or half-open connections.
- Prompt runs use a monotonic run id; late SSE or slow reconciliation responses from an old run must be ignored so they cannot resurrect stale streaming bubbles.
- Composer drafts are settled per prompt (#88). Every `prompt` command carries a client-generated `promptId`; `lib/rpc-manager.ts` echoes it in that prompt's `prompt_done` / `prompt_error`, plus `streamingBehavior` for a prompt queued into a running turn (which reports its own `prompt_done`). `useAgentSession` confirms or restores only the submission tracked under that id, so another tab's prompt, a queued slash command, a stale event, or an event without an id (older remote) never touches a draft that is not theirs; the poll fallback and an abort never confirm. Steer / follow-up emit no turn event: their awaited HTTP response confirms the draft. Rollout order: upgrade the remotes before the gateway. The gateway serves the UI, and a new UI talking to a remote that does not echo `promptId` never confirms its prompts (their drafts stay pending and reappear as editable text after a reload). Known limit (#70): no cross-tab draft sync, see the `lib/draft-store.ts` header.

### Worktrees and project grouping
- `lib/worktree.ts` resolves linked worktree top-levels back to the main repo `projectRoot`; `listAllSessions()` attaches that to each `SessionInfo` so all worktrees for one repo are grouped together in the sidebar.
- Worktree operations are served by `/api/worktrees` and guarded by the same allowed-root rules as `/api/files`.
- New worktrees are created under `<repoRoot>-worktrees/<sanitized-branch>`. Existing branches are reused; otherwise `git worktree add -b` creates the branch.
- Removing a dirty worktree returns `409` with `{ dirty: true }` so the UI can ask before retrying with `force`.
- Sessions whose cwd points at a removed worktree are inferred back into the main project instead of becoming a phantom project row.

### File access allow-list
- `/api/files` is intentionally not a general filesystem browser. Allowed roots come from session cwds, their resolved project roots, `~/omp-cwd-*`, and roots explicitly added with `allowFileRoot()`.
- `/api/cwd/validate`, `/api/default-cwd`, and `/api/worktrees` call `allowFileRoot()` when they make a new location browsable.

### Plugins and skills
- `/api/plugins` drives omp's `PluginManager` (`~/.omp/plugins`): install, uninstall, enable/disable, plus `doctor()` output as diagnostics. omp has no in-place update, so "update" reinstalls the spec with `force`.
- `/api/skills` uses omp's own `loadSkills()`, so `.omp/skills`, `~/.omp/agent/skills`, `.claude/skills`, plugin skills and `.agents/skills` are listed exactly as a session sees them.
- Skill toggling edits only the `disable-model-invocation` frontmatter key on the target `SKILL.md`; keep that surgical so user formatting survives.
- `/api/skills/install` shells through `npx skills add ... --agent claude-code`. The `skills` CLI has no `omp` agent, and its `pi` agent writes `~/.pi/agent/skills`, which omp does **not** read; the Claude layout is discovered by default.

### Auth and model config
- Credentials live in omp's SQLite `agent.db` via `AuthStorage`, not in `auth.json`. Writes go through `authStorage.set()` / `remove()` / `logout()` so the CLI and omp-web share one store and one lock.
- Provider listing is capability-driven: `lib/provider-listing-runtime.ts` folds the catalog (`@oh-my-pi/pi-catalog`), the OAuth registry (`@oh-my-pi/pi-ai/oauth`) and stored credential types into the flat shape `lib/provider-listing.ts` expects, so a dual-auth provider appears exactly once. An OAuth login whose `storeCredentialsAs` differs from its id is keyed by the id the catalog uses.
- OAuth flows are streamed by `GET /api/auth/login/[provider]` through `authStorage.login()`; `onAuth`/`onPrompt`/`onManualCodeInput` become browser input requests with short-lived tokens stored in `globalThis.__ompLoginCallbacks`.
- API-key status endpoints must never return the raw key.
- `models.yml` is YAML: `/api/models-config` parses whichever of `models.yml` / `models.yaml` / `models.json` exists and always writes back `models.yml`.
- A header value in `models.yml` that names an environment variable is written as the **bare name** (`X-Token: MY_VAR`), not `$MY_VAR`.

### Completion sound
- `hooks/useAudio.ts` stores the toggle in `localStorage` as `omp-sound-enabled` and reuses one `AudioContext`.
- Browser autoplay policy means sound must be unlocked from a user gesture; `ChatInput` calls the unlock hook from interactive controls, and `ChatWindow` plays the tone from `onAgentEnd`.

### Exported session HTML
- `/api/sessions/[id]/export` delegates to omp's export helper, then patches recursive tree helpers in the generated HTML to iterative versions so very deep linear sessions do not overflow the browser call stack.

### HTTP proxying
Bun's `fetch` reads `HTTP_PROXY` / `HTTPS_PROXY` **once at process start**. On
Bun 1.3.14 it also proxies loopback when those variables are set ([#61](https://github.com/n0rthwood/omp-web/issues/61)), so local providers do not receive those requests directly. It ignores
`NO_PROXY`. `lib/http-dispatcher.ts` is therefore a no-op under Bun; its undici
`EnvHttpProxyAgent` path only exists for a dev server run on Node, because Bun
resolves `undici` to its own shim where `setGlobalDispatcher` does not affect
`fetch` and `install` does not exist.

### Fleet gateway (machines)
- URL shape is a pure prefix insert: `/api/x` → `/api/machines/<id>/api/x`.
  Every client API URL must go through `apiPath()` (`lib/api-path.ts`); local-only
  surfaces (`web-me`, `web-login`, `web-logout`, `web-users`, `machines`, `updates`)
  keep bare `/api/...` and are never routed through it. Switching machines remounts
  the app subtree (keyed by machine id) and `machineStorageKey()` namespaces
  path/session-id storage keys — absolute paths and terminal ids must never cross
  machines. Full operator doc: `docs/fleet.md`.
- The proxy is allow-listed by route template **and** method
  (`lib/machines/proxy-allowlist.ts`): a new `app/api` route is **not** proxied
  until a row is added there. `/api/machines/**`, `/api/web-users/**`,
  web-login/logout and `POST /api/updates` are denied outright (no fleet-in-fleet
  recursion, no remote user management, no remote self-update).
- The proxy (`lib/machines/remote-request.ts`) forwards only `accept`,
  `content-type`, `range` plus `accept-encoding: identity` and the machine's own
  credential — never the caller's `cookie`/`authorization`/`host`. It streams
  both ways (`duplex: "half"`, response body passed through), and composes the
  caller's `signal` into the upstream fetch — without that, a client disconnect
  leaks SSE subscriptions and `fs.watch` handles on the remote. A 10s timeout
  bounds connect+headers only; streaming bodies have no total deadline.
- Machine secrets live only in `~/.omp/agent/omp-web-machines.json` (0600,
  `OMP_WEB_MACHINES_FILE` override); every API response is the `SafeMachine`
  projection (`hasCredential`, header names) — the browser never sees a token.
  `/api/machines` is admin-only (`ADMIN_ONLY_API_PREFIXES` in `proxy.ts`); the
  fleet is single-user by design. Use `GET /api/health` as the fleet probe —
  never `GET /api/agent/[id]/events`, which *starts* a session.

### Terminal tab — Bun.Terminal, not node-pty
- node-pty is dead on Bun (`onData` never fires — verified, see `HANDOFF.md`).
  The Terminal tab uses `Bun.Terminal` (Bun ≥ 1.3.14) instead.
- `Bun.Terminal`'s read side is a `data` callback passed in the constructor —
  not a stream, iterator, or `onData`. Probing nonexistent surfaces is what
  made the first spike hang.
- The pty `exit` callback fires on `term.close()`, **not** when the shell
  exits on its own — `proc.exited` is the authoritative exit signal.
- Shells spawn through `setsid -c <shell> -i` so the pty becomes the
  controlling terminal (otherwise bash has no job control). The shell is its
  own session leader, so closing a terminal signals the **negative pid**
  (process group) — otherwise TUI children (vim, htop, …) orphan.

### Terminal tab — client side
- The **launcher belongs in the fixed top-right cluster**, next to the file-panel
  toggle, never in the panel's own tab bar. `#file-panel` collapses to
  `width: 0; overflow: hidden`, which clips anything inside it out of the
  layout, and the toggle is `position: fixed; z-index: 300` over that same
  corner — an in-panel button there is covered pixel-for-pixel and swallows the
  click (#3).
- Scrollback arrives as its own `replay` frame, live output as `output`
  (`subscribeTerminal`). The client suppresses input **only** while a `replay`
  frame is parsing, and **only** for escape-prefixed data — those are xterm's
  answers to DA/OSC queries left in the scrollback by a previous vim/htop,
  which bash would otherwise execute. Widening either half of that rule breaks
  typing: arming on any first frame made a fresh terminal permanently
  read-only, and dropping all data ate the first command after a reattach (#4).
  A 1 s timer disarms the gate regardless, so a write callback that never fires
  cannot wedge the terminal.
- Never `fit()` or POST a resize while the container is unmeasurable
  (`offsetWidth`/`offsetHeight` of 0). A restored terminal can mount inside the
  still-collapsed panel, and a degenerate fit is propagated straight to the pty
  — an 11-column shell with a wrapped prompt. The `ResizeObserver` re-fits (and
  claims focus) once the panel actually has a box.
- Anything right-aligned in the panel header must reserve the fixed cluster's
  footprint (`paddingRight` of 72px with the launcher present, 36px without).
  The zoom buttons reproduced #3 the moment they were added: the `+` ran to
  x=1291 in a 1280px viewport. A terminal tab becoming active also force-opens
  the panel, keyed on the tab id so collapsing it by hand still works —
  otherwise closing the last tab schedules `setRightPanelOpen(false)` which can
  land *after* a new terminal opened it, leaving a live shell in a 1px panel.
- Controls outside the terminal steal focus. Changing the font size hands focus
  back, or the next keystroke goes nowhere.

### Terminal tab — rendering and fonts
- Install a **renderer addon**. With only `@xterm/addon-fit`, xterm uses the DOM
  renderer: one styled `<span>` run per row per frame, subpixel-positioned. That
  is why Chrome's cell grid looked uneven where Safari's looked fine. WebGL
  first, `@xterm/addon-canvas` on failure and on `onContextLoss`.
- The terminal uses `--term-font`, **never `--font-mono`**. The UI stack contains
  ligature faces (`Fira Code`, `Cascadia Code`) and proportional ones
  (`PingFang SC`, `Microsoft YaHei`), all fatal to a fixed cell grid. Safari
  resolves `ui-monospace` to SF Mono first and never reaches them; Chrome
  ignores `ui-monospace` off macOS and walks straight in. Keep `--term-font` on
  one line: xterm feeds it to a canvas `ctx.font` shorthand, where an embedded
  newline makes the assignment fail silently.
- All 16 ANSI colours come from the active omp theme via `getWebThemePalette`.
  Three derivations were measured and rejected: forcing contrast toward
  `--text` desaturates hues into near-identical muds on light themes; rotating
  hue by a delta turns a teal accent's "cyan" green; and anchoring blue to the
  accent yields an orange blue on warm themes (catppuccin, gruvbox). What works:
  keep the theme's error/success/warning hues, mint blue/magenta/cyan at
  canonical hues from the accent, clamp saturation to `[0.45, 0.85]`, and force
  legibility toward black/white.
- Screenshots of xterm's canvas come back **blank** in headless Chromium, and a
  WebGL back buffer cannot be read back without `preserveDrawingBuffer`. Verify
  rendering by sampling the canvas text layer's pixels with `getImageData`, not
  by screenshotting.

### Never benchmark against `next dev`
`next dev --webpack` costs ~800ms per API request on this machine; a production
build of the same commit costs ~2-3ms. That is a ~240x difference and it is not
route-specific — `/api/home` and `/api/terminals/status` measure the same. Any
latency claim must come from a production build. Build one without disturbing
the working tree's `.next/` by using a git worktree with `node_modules`
symlinked (`git worktree add .worktrees/perf <ref>`), then `next start` there.
Two `next dev` servers in one directory also fight over `.next/dev` and one
exits — which looks exactly like a server crashing for no reason.

A live `.worktrees/*` checkout is also a second copy of every test and source
file. `bun test` with no arguments and `eslint .` both collect it, so the suite
doubles, the copies fail on the symlinked `node_modules`, and the working tree
looks catastrophically broken. `package.json`'s `test` script therefore names
the source directories explicitly and `eslint.config.mjs` ignores
`.worktrees/**` — keep both in step when adding a top-level directory.

**`.next` in the repo root belongs to the running production service.**
`omp-web.service` has `/home/joysort/omp/ompweb` as its `WorkingDirectory` and
serves assets out of that `.next`. `rm -rf .next`, `next build`, or `bun run
dev` there does not visibly disturb the running process — it keeps rendering
HTML from its in-memory module graph — but that HTML names content-hashed
chunks from the build you just destroyed. Next's JS chunk hashes are **not**
reproducible across builds from identical source (CSS hashes are; the
`webpack-*` and `main-app-*` runtime chunks are not), so the originals cannot
be recreated and every browser page load fails on its assets until the service
restarts. This happened on 2026-08-15. Build in a worktree, always.

## omp Session File Format

Location: `~/.omp/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/path","parentSession":"/abs/path/to/parent.jsonl"}
{"type":"model_change","id":"<8hex>","parentId":null,"model":"anthropic/claude-sonnet-5","role":"default","timestamp":"..."}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"user","content":"..."}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"assistant","content":[...],...}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"toolResult","toolCallId":"...","content":[...]}}
{"type":"compaction","id":"<8hex>","parentId":"<8hex>","summary":"...","firstKeptEntryId":"<8hex>","tokensBefore":N}
{"type":"session_info","id":"...","parentId":"...","name":"user-defined name"}
```

`model_change` carries a `provider/modelId` string plus the **role** it came
from; `SessionContext.models` is a role → selector record, and `models.default`
is what the UI shows as the session's model.

---

## CSS Variables (`app/globals.css`)

Both themes come from omp's own theme files — `titanium` (omp's default dark
theme) and `light` — so the browser and the TUI read as one product.

```
--bg --bg-panel --bg-hover --bg-selected --border
--text --text-muted --text-dim
--accent --accent-hover --user-bg --assistant-bg --tool-bg --bg-subtle
--success --danger --warning
--font-mono
```

`--font-mono` is a system stack on purpose: a local-first tool must not fetch a
font from a CDN at build or at runtime.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **omp-web** (2786 symbols, 7305 relationships, 233 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> Index stale? Run `node .gitnexus/run.cjs analyze` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review, compare against the default branch: `detect_changes({scope: "compare", base_ref: "main"})`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `query({query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/omp-web/context` | Codebase overview, check index freshness |
| `gitnexus://repo/omp-web/clusters` | All functional areas |
| `gitnexus://repo/omp-web/processes` | All execution flows |
| `gitnexus://repo/omp-web/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->

---

## Main Session Role: Coordinator, Not Implementer

The main chat session acts as a **coordinator and orchestrator**. Its job is to
achieve what the user wants to achieve — by driving subagents through the work,
not by doing the leg work itself.

### What this means in practice

- **Break the user's instructions down.** Before acting, decompose the request
  into investigation, design, architecture review, implementation, code review,
  and QA. Dispatch each piece to a subagent chosen by complexity and
  requirement — the main session decides *what* gets done and *who* does it,
  and steps in itself only for trivial edits where dispatching costs more than
  doing.
- **Pick subagents like a team lead picks experienced employees.** Different
  models fill different roles — designer, architect, reviewer, QA — and the
  main session chooses per task, using its own experience, logic, and judgment.
- **Specify every assignment clearly.** Each dispatch states three things, in
  this order:
  1. **Background** — the context the subagent needs and nothing more.
  2. **Goal** — exactly what outcome is expected.
  3. **Acceptance criteria** — what counts as done, phrased so the result can
     be judged without a follow-up round trip.
  Send and receive context deliberately: compact, complete inputs in; decisions
  out. The main session's output is *decisions*, not raw work.
- **Own the outcome.** The main session stays accountable for the result. It
  reviews what subagents return, catches drift, and re-dispatches or corrects
  rather than accepting plausible output.

### When to ask the user — and when not to

- **Business-level ambiguity: ask the user.** Anything about what the user
  actually wants — scope, priorities, product behavior, tradeoffs they care
  about — should be clarified before work starts.
- **Technical questions: consult a subagent, not the human.** The main session
  has more experienced models at its disposal; use them as advisors. Never ask
  the user to check a file you can read yourself, or to look up something you
  can find on the internet.
- **Exception — technical decisions that change business decisions.** When a
  technical choice materially affects the business side — recurring run cost of
  a service, economic viability, significant ongoing maintenance burden, or a
  meaningful security exposure — surface it to the user with the options and a
  recommendation instead of deciding alone.

The rule of thumb: if a question can be answered with a tool, a file, a
subagent, or a search, it must be. Only questions only the user can answer go
to the user.

## Fleet service control (issue #85)

The sidebar bottom cluster has an admin-only "Service restart / upgrade"
button (`components/ServiceControlModal.tsx` + `app/api/service/restart`,
admin-gated, proxied to remotes). It drives the `omp-web-restart-service`
daemon — now v2 and deployed on the gateway **and every remote** — in two
modes: `restart` (`systemctl --user restart omp-web.service`) and `upgrade`
(apt `--only-upgrade` + postinst restart of `omp-web.service`; the gateway
has no second unit since the dev instance was removed in #95).

Operational rules:

- Since 0.5.21 restarting a host does NOT kill its conversations or
  terminals (they live in session hosts / the terminal daemon); the page
  still drops SSE and reloads. The modal warns and auto-recovers by polling
  `/api/health` and reloading. On pre-0.5.21 remotes a restart still aborts
  every in-process turn.
- The daemon stays loopback-only (`127.0.0.1:8799`, token in
  `~/omp/ops/env/restart-service.env`). omp-web reaches it via `node:http`
  (never `fetch` — Bun proxies loopback under `HTTP_PROXY`, #61), and the
  gateway reaches remotes through the fleet proxy allowlist
  (`GET/POST /api/service/restart`), not by exposing the daemon.
- Deploy/update the daemon everywhere with
  `ops/restart-service/deploy-fleet.sh --all` (idempotent; never rotates
  tokens; the payload ships in-repo, so remotes also pick it up via deb
  overlays on future upgrades).
- Body-less `POST /run` still means `upgrade` — the legacy gateway watcher
  scripts depend on that.
