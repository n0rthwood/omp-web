# Fleet deployment runbook

Operator runbook for the concrete six-host omp-web fleet behind the gateway
at 172.30.3.123. This is a deployment/ops document — for the fleet gateway's
API and proxy design, see [fleet.md](./fleet.md).

## Topology

| IP | Hostname | Role | Branch | Port | Bind |
| --- | --- | --- | --- | --- | --- |
| 172.30.3.123 | (gateway) | `omp-web.service`, existing install | — | 5010 | — |
| 172.30.3.250 | joysort-ai-server | remote | `main` | 5010 | `0.0.0.0` |
| 172.30.3.24 | joysort24 | remote | `main` | 5010 | `0.0.0.0` |
| 172.30.3.109 | joysort109 | remote | `main` | 5010 | `0.0.0.0` |
| 172.30.3.202 | joysort202 | remote | `main` | 5010 | `0.0.0.0` |
| 172.30.3.39 | joysort39 | remote | `main` | 5010 | `0.0.0.0` |
| 172.30.3.110 | joysort110 | remote | `main` | 5010 | `0.0.0.0` |

`joysort110`'s box hostname is `training2` (it had a pre-existing omp install
with session history; `agent.db`/`sessions/` were preserved when it joined the
fleet on 2026-08-19 — only the binary and configs were refreshed).

`172.30.3.110` is **not on the local LAN segment** despite its `172.30.3.x`
address — it is reached over a tunnel, at roughly **255 ms** RTT
(`ping -c 12` on 2026-09-09: min/avg/max 251.7/254.9/260.7 ms) against
11–33 ms for genuinely LAN-local hosts like `.24` and `.39`. Consequence for
operators: a single transient `ssh` or `curl` failure against `.110` is a
**retry**, not a rollback trigger. Give it a second attempt (and a longer
`ConnectTimeout`) before concluding anything is actually wrong with the host.

Every remote runs as a `systemd --user omp-web.service` unit, with the app
tree at `~/omp/ompweb` on that host kept current by the `omp-web` apt
package (see [Apt upgrade](#day-2-operations) below) rather than a manual
git build. The fleet feature was developed on `feature/omp2-fleet-gateway`,
which merged into `main` and was then deleted; hosts provisioned during
that window were repointed to `main` before the apt package existed.

**Never restart, stop, or reconfigure `omp-web.service` on 172.30.3.123** from
a session running on it — it hosts the session itself.

## Per-host layout

On every remote:

- Checkout: `~/omp/ompweb`
- Env file: `~/omp/ops/env/5010.env`, mode `600`, exactly three keys:
  ```
  OMP_WEB_HOSTNAME=<LAN IP>
  OMP_WEB_PASSWORD=<unique per host>
  OMP_WEB_TERMINALS=1
  ```
- Unit: `~/.config/systemd/user/omp-web.service`

**Static-content machine id:** every remote must set `OMP_WEB_MACHINE_ID` to
its gateway machine-registry id in `~/omp/ops/env/5010.env` (for example,
172.30.3.250 → `joysort-ai-server`) so `/static/<machine-id>/...` links
resolve through the gateway. Without it, the static-content CLI falls back to
the sanitized hostname — or, on a build predating the explicit-id fix, to
`/static/local/...`, which the gateway resolves to its own machine and 404s.

On the gateway (172.30.3.123):

- Each remote's password is mirrored at `~/omp/ops/env/fleet/<IP>.env`, mode
  `600` — the operator's copy, and the source used to register that machine
  with the gateway. This file is never printed and never committed.
- **`<IP>` here is the host's physical `10.10.170.x` LAN address, not the
  `172.30.3.x` address the topology table above uses** — the latter is
  ZeroTier. Both address families reach every host, but the credential files
  are keyed by the physical address, so `fleet/172.30.3.24.env` does not
  exist and a recipe using it fails with "No such file or directory".
  Verified mapping (2026-09-09, by `ssh <addr> hostname` on both addresses):

  | Physical (`fleet/` key) | ZeroTier | Hostname |
  | --- | --- | --- |
  | 10.10.170.206 | 172.30.3.24 | joysort24 |
  | 10.10.170.223 | 172.30.3.39 | joysort39 |
  | 10.10.170.187 | 172.30.3.109 | joysort109 |
  | 10.10.170.202 | 172.30.3.202 | joysort202 |
  | 10.10.170.237 | 172.30.3.250 | joysort-ai-server |
  | — (tunnelled) | 172.30.3.110 | training2 / joysort110 |

  `joysort110` is the sole exception: it is keyed `fleet/172.30.3.110.env`,
  consistent with it being reached over the tunnel rather than the physical
  segment. The gateway itself holds both (`eth0` 10.10.170.185, ZeroTier
  172.30.3.123).
- **These values are stored double-quoted**, as are the `OMP_WEB_PASSWORD`
  lines in every host's own `5010.env`: the password originates from the
  sealed secrets store (`tools/xor-secrets.py get`), which returns it with
  the quotes as part of the value. `systemd` strips them when it loads an
  `EnvironmentFile`, so the service works — but any hand extraction that
  forgets to strip them sends a quoted password and gets a `401` that looks
  exactly like a wrong or rotated credential. Always pipe such an extraction
  through `sed 's/^"//; s/"$//'` (see
  [Verification commands](#verification-commands)).

## The systemd unit

Full unit, `~/.config/systemd/user/omp-web.service` on each remote (`<IP>` is
that host's own LAN address):

```ini
[Unit]
Description=omp-web

[Service]
Type=simple
WorkingDirectory=/home/joysort/omp/ompweb
EnvironmentFile=/home/joysort/omp/ops/env/5010.env
Environment=PATH=/home/joysort/.bun/bin:/home/joysort/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/home/joysort/.bun/bin/bun --bun /home/joysort/omp/ompweb/node_modules/next/dist/bin/next start -H 0.0.0.0 -p 5010
Restart=always
KillSignal=SIGTERM
KillMode=control-group

[Install]
WantedBy=default.target
```

**Why `KillSignal=SIGTERM` and not the systemd default:** omp-web's shutdown
handling distinguishes the two. `SIGINT` tears down every live `AgentSession`
on that host — every running agent turn, terminal, and unsaved session state
dies with it. `SIGTERM` is the safe signal for `systemctl --user restart` /
`stop`. Do not change this without checking the shutdown handler.

## Three traps that cost real time today

1. **Non-interactive SSH PATH excludes `~/.local/bin` and `~/.bun/bin` on most
   of these hosts**, because `.bashrc` guards them behind an interactive-shell
   check. Any `ssh host '...'` one-liner must use absolute paths
   (`/home/joysort/.bun/bin/bun`, not `bun`). This is exactly why the unit
   above has an explicit `Environment=PATH=...` line — a unit copied without
   it starts under systemd (which doesn't source `.bashrc` either) and then
   fails to find Bun.
2. **Check linger before you trust a reboot.** Run
   `loginctl show-user joysort -p Linger` on the host; if it says `Linger=no`,
   run `loginctl enable-linger joysort`. Without linger, the user service dies
   the moment the SSH session that started it ends, and never comes back after
   a reboot. This was off on `.24` and `.39` today.
3. **Never run `bun run dev`, `next build`, or `rm -rf .next` inside a
   directory that a live unit has as its `WorkingDirectory`.** On the gateway
   that directory is `/home/joysort/omp/ompweb`, and `omp-web.service` serves
   from the `.next` inside it. Deleting or rebuilding it does not disturb the
   running process immediately — it keeps serving HTML from its in-memory
   module graph — but that HTML references content-hashed chunk filenames from
   the build that is now gone. Next's JS chunk hashes are **not** reproducible
   across builds even from identical source, so the old chunks cannot be
   recreated: every browser page load then fails on its `main-app-*` and
   `webpack-*` assets until the service is restarted. Build in a git worktree
   instead (`git worktree add .worktrees/<name> <ref>` with `node_modules`
   symlinked), and if it has already happened, the only repair is a restart
   onto a complete `.next`. The apt package's own build happens in CI, not on
   any remote, so this trap now only bites a developer building locally in
   `~/omp/ompweb-feat` or a worktree — never during a routine fleet upgrade.

## Fleet-wide upgrade

This is the end-to-end procedure for putting a new omp-web release on every
host in the fleet — not one remote, all seven. The method is always **apt
install from the R2 index**, never `git pull` or a `bun run build` inside
`~/omp/ompweb` on any host: the package is built once in CI and shipped as a
`.deb` (see [Apt upgrade](#day-2-operations)), and building by hand on a
served checkout risks the `.next`-corruption trap under
[Three traps](#three-traps-that-cost-real-time-today).

### Order: six remotes, then the gateway, one host at a time

**Canary one host first.** Before running the full order below, put the new
release on a *single* low-traffic, easily-verified host, and confirm it
end-to-end there — service restarted clean, `/api/health` reports the target
version, login works, and any UI change in the release is actually visible in
a browser. Only then roll the rest. `0.5.4` was canaried on `172.30.3.110`
for exactly this reason: it carries little traffic and is quick to verify, so
a packaging or migration defect surfaces on the host it costs least to break.
A canary that fails stops the rollout at one host instead of six.

Once the canary is confirmed, continue in this order (the canaried host can
be skipped, since it is already on the target version):

1. `172.30.3.24` (joysort24)
2. `172.30.3.39` (joysort39)
3. `172.30.3.109` (joysort109)
4. `172.30.3.202` (joysort202)
5. `172.30.3.250` (joysort-ai-server)
6. `172.30.3.110` (training2 / joysort110)
7. `172.30.3.123` (gateway) — **last, always**

Never skip ahead and never batch hosts. The package's `postinst` restarts
`omp-web.service` — the same `KillMode=control-group` cgroup-wide `SIGTERM`
as a manual restart — which kills every live `AgentSession` on that host:
running agent turns, terminals, and unsaved session state all die with it
(see [Day-2 operations](#day-2-operations)). Confirm each host lands on the
target version before touching the next one, so a stuck host doesn't leave
you guessing which of several simultaneous failures you're looking at. The
gateway goes last because it also hosts the operator's own session — see
[Gateway self-upgrade](#gateway-self-upgrade-omp-web-restart-service) for
why it can't just run `apt-get install` directly either.

### Pre-flight (before touching any host)

Confirm the release actually reached the R2 apt repo by checking the
**index**, not a direct `.deb` URL — `.../pool/.../omp-web_<ver>_amd64.deb`
404s by design even once the version is live; only the `Packages` index
resolves it. Run this from any fleet host (they share the same apt source:
`https://repo.joysort.cc/apt`, suite `jammy`, component `main`, keyring
`/etc/apt/keyrings/joysort-archive-keyring.gpg`):

```
TARGET=0.5.2   # the version you're rolling out

sudo apt-get update -qq
apt-cache policy omp-web | grep Candidate
# Candidate: 0.5.2   <- must equal $TARGET before you touch any host
```

Then, on **each** host in turn, right before upgrading it, repeat
`apt-get update -qq && apt-cache policy omp-web`. A host's local index is
only as fresh as its last `apt-get update`, so one that hasn't checked in
recently can still show a stale (older) Candidate even after the release is
live on R2.

### Roll the six remotes

Run this against each remote, one at a time, in the order above:

```
TARGET=0.5.2

ssh 172.30.3.24 bash <<EOF
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install --only-upgrade -y omp-web 2>&1 | sudo tee /tmp/upgrade.log
dpkg -s omp-web | grep ^Version
EOF
```

Confirm the printed `Version:` line equals `$TARGET` before moving to the
next host — `.24` → `.39` → `.109` → `.202` → `.250` → `.110`. If it doesn't
match, read the tail of that host's `/tmp/upgrade.log` before retrying;
don't just re-run blind.

Every remote — `.110` included — authenticates by key for user `joysort`
under `BatchMode`, so a plain `ssh <IP>` is all you need: neither
`-i ~/.ssh/id_rsa` nor a `joysort@` prefix is required. Both are harmless
belt-and-braces if you prefer to be explicit, but the short form is what the
recipes here use. Verified 2026-09-09: `ssh -o BatchMode=yes <IP> true`
returned exit `0` on all six remotes. Remember `.110` is the tunnelled host
(see [Topology](#topology)) — retry a timeout there before escalating.

Do **not** touch `172.30.3.123` in this loop — it is handled separately,
below, and always last.

### Gateway — via `omp-web-restart-service`, never a direct `apt-get install`

The gateway hosts the operator's own session, so running
`sudo apt-get install --only-upgrade omp-web` directly from a session it is
itself serving self-destructs mid-upgrade (see
[Gateway self-upgrade](#gateway-self-upgrade-omp-web-restart-service) for
the full mechanism). Use the loopback restart service instead:

```
curl -s 127.0.0.1:8799/health
# must print exactly: ok — if it doesn't respond "ok", stop here.
# Do NOT fall back to a manual `systemctl --user restart omp-web`.

sudo apt-get update -qq
apt-cache policy omp-web | grep Candidate   # confirm == $TARGET, per pre-flight above

# restart-service.env stores its token UNQUOTED, unlike the OMP_WEB_PASSWORD
# files: this token is generated locally by `secrets.token_urlsafe(32)` and
# echoed straight into the file, never round-tripped through the sealed
# secrets store that adds the quotes. So no `sed` stripping here — and that
# inconsistency between the two files is precisely what makes the quoting
# trap invisible.
TOKEN=$(grep -oP '(?<=^RESTART_SERVICE_TOKEN=).*' ~/omp/ops/env/restart-service.env)
curl -s -X POST -H "X-Restart-Token: $TOKEN" http://127.0.0.1:8799/run
unset TOKEN

# poll until the upgrade+restart script has finished:
curl -s http://127.0.0.1:8799/status
```

Wait for `running: false`, then confirm `exit_code: 0`. Then verify:

```
dpkg -s omp-web | grep ^Version                              # == $TARGET
curl -s http://127.0.0.1:5010/api/health | jq .ompWebVersion  # == "$TARGET"
```

See [Gateway self-upgrade](#gateway-self-upgrade-omp-web-restart-service)
for the full endpoint contract (`/health`, `/run`, `/status`) and why the
service exists at all — this section only sequences it into the fleet-wide
rollout.

### Verify the whole fleet

Once all seven hosts report done:

```
TARGET=0.5.2
for HOST in 172.30.3.24 172.30.3.39 172.30.3.109 172.30.3.202 172.30.3.250 172.30.3.110 172.30.3.123; do
  echo -n "$HOST: "
  ssh $HOST "dpkg -s omp-web | grep ^Version"
done
```

All seven must print `Version: $TARGET` (`.123` is the box you're already
on, and needs no `ssh` at all if you prefer to run the `dpkg -s` locally).

### Post-upgrade notes

- `~/omp/ompweb`'s dirty `git status` after every host's install is the
  `sync_app` tar-overlay, not uncommitted work — never `git add`/`git commit`
  it (see [Day-2 operations](#day-2-operations)).
- **`status=143` on stop is expected, fleet-wide, and not a failed upgrade.**
  A clean restart logs:
  ```
  omp-web.service: Main process exited, code=exited, status=143/n/a
  omp-web.service: Failed with result 'exit-code'.
  ```
  143 is `128 + 15`, i.e. a normal `SIGTERM` exit — the unit sets
  `KillSignal=SIGTERM` with an empty `SuccessExitStatus=`, so systemd has no
  reason to treat 143 as success and labels the stop a failure. It is purely
  cosmetic: judge the upgrade by the *start* that follows (a `Ready in …ms`
  line and no error lines) plus `dpkg -s` and `/api/health`, never by this
  pair of lines. Adding `SuccessExitStatus=143` to the unit would silence it
  — an unmade cosmetic change, deliberately not applied, since it would mean
  editing the unit on all seven hosts for a log-cosmetics-only benefit.
- If a host's `/_next/*` assets start 404ing after the upgrade, its `.next`
  build was corrupted; the only fix is restarting the unit onto a complete
  build. Never `bun run build` inside `~/omp/ompweb` to try to patch it in
  place — build in a worktree instead (see
  [Three traps](#three-traps-that-cost-real-time-today)).
- 0.5.x `.deb`s no longer bundle `node_modules` (excluded from the release
  build to keep the package small); each host materializes it on install
  into `~/omp/envs/<bun.lock-sha256>/node_modules`, and the checked-out
  `node_modules` under `~/omp/ompweb` is a symlink into that store — don't
  expect a real directory there.
- Never pin a version with `apt-get install omp-web=<version>` — a plain
  `--only-upgrade` always resolves the highest Candidate, and pinning
  specifically risks landing on `0.3.9`, which has a broken `ensure_env()`
  (see [Day-2 operations](#day-2-operations)).

## Provider keys are single-sourced

`node_modules/@oh-my-pi/pi-utils/src/env.ts:199` eagerly parses
`$AGENT_DIR/.env` (`~/.omp/agent/.env`) at module init and only fills keys
that are **not already set** in the process environment. `~/.omp/agent/.env`
is therefore the one place provider keys belong on any host.

**Never duplicate a provider key into `~/omp/ops/env/5010.env`.** If it's set
there too, the systemd `EnvironmentFile` copy wins silently (it's already in
`Bun.env` before `~/.omp/agent/.env` is read), and rotating the key in the
normal place — `~/.omp/agent/.env` — then has no effect on that host. One host
had exactly this drift today; the duplicate was found and removed from its
`5010.env`.

## `OMP_WEB_ALLOWED_HOSTS` is unset on every remote — deliberately

`lib/request-security.ts` accepts any IP-literal `Host` header automatically,
and the fleet addresses every remote by IP, so no allow-list entry is needed
for the gateway to reach them. The allow-list does **exact hostname matching
with no wildcard support** — a value like `*.joysort.cn` would be dead
config, matching nothing. If a remote ever needs to be reached by DNS name
instead of IP, add that exact FQDN (not a wildcard) to that host's
`OMP_WEB_ALLOWED_HOSTS`.

## Auth

Every remote is on the `OMP_WEB_PASSWORD` migration bridge with the
hardcoded username `omp`. Register each on the gateway as:

```
authMode: "basic"
username: "omp"
token: <that remote's OMP_WEB_PASSWORD>
```

Terminals require a password on any non-loopback bind
(`lib/terminals/terminal-gate.ts`); every remote binds `0.0.0.0` and has
`OMP_WEB_PASSWORD` set, so this is already satisfied — terminals work over the
fleet without extra configuration.

## Security posture, stated plainly

Basic auth over plain HTTP on the LAN is base64, not encryption — readable by
anyone on the wire. This fleet is acceptable **only** because 172.30.3.0/24 is
a trusted VLAN. Anything that would cross an untrusted network (a different
site, a cloud host, a client on hostile Wi-Fi) needs TLS in front of it — a
reverse proxy terminating TLS, or a VPN — before Basic auth over it is
acceptable.

## Version reporting nuance

`GET /api/health` reports two version fields, and they are expected to
differ:

- `ompWebVersion` — this omp-web build's own `package.json` version, and
  emphatically **not** the `package.json` sitting on disk right now:
  `app/api/health/route.ts` gets it via a static
  `import packageJson from "../../../package.json"`, so the value is baked
  into `.next` at build time. A host can therefore show `dpkg` and an
  on-disk `package.json` at a newer version while `/api/health` still
  reports the older one, until the release's `.next` actually lands and the
  service restarts. Check a host's deployed version with `/api/health` or
  `dpkg-query`, never by reading `package.json` off the disk.
- `ompVersion` — the `@oh-my-pi/pi-coding-agent` **SDK** version that this
  omp-web build was compiled against (read from
  `node_modules/@oh-my-pi/pi-coding-agent/package.json` at build time; today
  `17.3.0`). This is **not** the standalone `omp` CLI binary installed on that
  host (today `17.3.4`) — omp-web embeds the SDK in-process and never shells
  out to the CLI binary, so the two version numbers are independent and both
  being present and different is normal, not drift. The version-drift badge
  in the Machines UI (`MachinesConfig.tsx`) compares `ompVersion` /
  `ompWebVersion` **across machines**, not against the host's CLI.

## Gateway self-upgrade: `omp-web-restart-service`

### The problem

The gateway's `omp-web.service` unit sets `KillMode=control-group`, so
`systemctl --user restart omp-web` sends `SIGTERM` to every process in that
cgroup — including any shell that issued the restart command from inside
it. A browser-driven agent session hosted by that very service (see the
warning under [Topology](#topology)) cannot reliably self-upgrade the
gateway this way: the restart command dies along with everything else
before it's guaranteed to complete.

The fix is a second, completely independent `systemd --user` unit —
`omp-web-restart-service` — with its own cgroup, started by systemd
directly rather than forked from any caller's shell. It exposes a minimal
loopback-only HTTP trigger that runs a fixed shell script **detached** (its
own session, `start_new_session=True`) so the triggering HTTP call can
return immediately (`202`) and the actual restart survives even though the
process that issued the call may die moments later when the real restart
lands. Any future host running agent sessions in-process for its own
omp-web instance (the "gateway" role) should get the same unit.

### Protocol

Source: [`ops/restart-service/server.py`](../ops/restart-service/server.py)
— Python 3 stdlib only (`http.server`, `subprocess`, `threading`), no
dependencies to install. Binds `127.0.0.1` only, port from
`RESTART_SERVICE_PORT` (gateway uses **8799**).

| Endpoint | Auth | Behavior |
| --- | --- | --- |
| `GET /health` | none | `200 ok` |
| `POST /run` | `X-Restart-Token` header must match `RESTART_SERVICE_TOKEN` | Missing/wrong token → `401`. Optional JSON body `{"mode": "restart"}` or `{"mode": "upgrade"}`; no body, unparseable JSON, or a body without `"mode"` → `upgrade` (the historical behavior, so body-less watcher scripts keep upgrading); any other mode value → `400 {"error": "invalid mode"}`. A run already in flight → `409` (never starts a second concurrent run). Script file missing → `500`, daemon does not crash. Otherwise spawns `bash <script> <mode>` detached, stdout+stderr to a timestamped log under `RESTART_SERVICE_LOG_DIR`, and returns `202` with `{"status": "started", "run_id", "pid"}` immediately — before the script has necessarily finished, or even necessarily succeeded. |
| `GET /status` | none (read-only, loopback-only anyway) | JSON: `run_id`, `mode`, `pid`, `running`, `exit_code`, `started_at`, `ended_at`, `log_path`, `log_tail` (last 50 lines) for the most recent run. `mode` is the mode of the current/last run, `null` before any run has happened. |

This is intentionally a single fixed-script trigger, not a generic
multi-tenant task runner. It has no TLS and is never exposed off loopback.

The payload ships **in the repo**: `ops/restart-service/restart-payload.sh`,
and `RESTART_SERVICE_SCRIPT` now defaults to that file (resolved next to
`server.py` itself, so the unit works on any host with the checkout at
`~/omp/ompweb` without per-host config; the old
`~/omp/ops/scripts/restart-payload.sh` default is gone — an explicit
`RESTART_SERVICE_SCRIPT` in the env file still wins, which is why the
gateway rollout drops that line). It takes the mode as `$1`:

- **`upgrade`** (default): proxy hygiene, `sudo apt-get update` +
  `apt-get install --only-upgrade -y omp-web` (postinst restarts
  `omp-web.service`). Exits non-zero if apt fails. Every host — gateway
  included — runs exactly one omp-web unit; the gateway dev instance
  (`omp-web-dev.service`, :5020) and the payload's dev-restart step were
  removed in #95.
- **`restart`**: `systemctl --user restart omp-web.service` only, no apt.

### Install

The gateway was originally installed by hand; since the v2 modes rollout
every host — gateway plus every registered remote (eight as of 2026-10),
all user `joysort` — is
deployed idempotently by
[`ops/restart-service/deploy-fleet.sh`](../ops/restart-service/deploy-fleet.sh),
run from the gateway checkout:

```
ops/restart-service/deploy-fleet.sh --all      # gateway + all remotes
ops/restart-service/deploy-fleet.sh --gateway  # this machine only
ops/restart-service/deploy-fleet.sh            # remotes only
HOSTS="172.30.3.24 172.30.3.39" ops/restart-service/deploy-fleet.sh
```

Per remote it pushes `server.py`, `restart-payload.sh` and the unit into
`~/omp/ompweb/ops/restart-service/`, creates
`~/omp/ops/env/restart-service.env` (token minted with
`openssl rand -hex 24`, mode `600`) **only when the file does not already
exist** — re-runs never rotate tokens, and tokens are never printed —
installs + restarts the unit, and verifies `systemctl --user is-active`
plus `/health` = `ok`, ending with a per-host summary table (non-zero
exit if any host failed). `--gateway` normalizes the local env file in
place: it keeps the existing token and the `PORT`/`LOG_DIR` lines but
drops the legacy `RESTART_SERVICE_SCRIPT` line so the in-repo payload
becomes the script, then reinstalls the unit and restarts the daemon.

For reference, what a hand-made env file looks like post-v2 (note there
is no `RESTART_SERVICE_SCRIPT` line any more; the payload itself ships
in the repo, so no heredoc either):

```
mkdir -p ~/omp/ops/env ~/omp/ops/logs/restart-service

TOKEN=$(python3 -c "import secrets; print(secrets.token_urlsafe(32))")
cat > ~/omp/ops/env/restart-service.env <<EOF
RESTART_SERVICE_TOKEN=$TOKEN
RESTART_SERVICE_PORT=8799
RESTART_SERVICE_LOG_DIR=/home/joysort/omp/ops/logs/restart-service
EOF
chmod 600 ~/omp/ops/env/restart-service.env
unset TOKEN

mkdir -p ~/.config/systemd/user
cp ~/omp/ompweb/ops/restart-service/omp-web-restart-service.service \
   ~/.config/systemd/user/omp-web-restart-service.service

systemctl --user daemon-reload
systemctl --user enable --now omp-web-restart-service
curl 127.0.0.1:8799/health
```

Confirm it is loopback-only, not `0.0.0.0`/`*`:

```
ss -ltnp | grep 8799
```

### Triggering a real gateway self-upgrade

Run from **any** session (it does not need to be, and for the reason above
*should not need to be*, the session that dies with the restart):

```
# Unquoted on purpose — see the note in the gateway rollout section above.
TOKEN=$(grep -oP '(?<=^RESTART_SERVICE_TOKEN=).*' ~/omp/ops/env/restart-service.env)
# upgrade — the legacy body-less form still means upgrade:
curl -s -X POST -H "X-Restart-Token: $TOKEN" http://127.0.0.1:8799/run
# restart only (no apt), via the v2 mode body:
curl -s -X POST -H "X-Restart-Token: $TOKEN" -d '{"mode":"restart"}' \
  http://127.0.0.1:8799/run
unset TOKEN
```

This returns `202` immediately. The gateway's `omp-web.service` restarts
partway through the script; if you triggered this from a session hosted by
`omp-web.service` itself, **that session dies at that point** — this is
expected, not a failure. From a **new** session (a fresh terminal, or a new
browser-driven agent session once the gateway is back), poll:

```
curl -s http://127.0.0.1:8799/status
```

until `running` is `false`, then check `exit_code` (`0` = success) and
`log_tail` for the `apt-get update`/`apt-get install` output.

The gateway dev instance (`omp-web-dev.service`, :5020) and the payload's
dev-restart step were removed in #95; `upgrade` now only apt-upgrades and
lets postinst restart `omp-web.service`.
The remotes run the same daemon on their own loopback `:8799`; their
omp-web UIs drive it through the `/api/service/restart` API route, which
POSTs `{"mode": ...}` on the operator's behalf — the curl dance above is
only for driving a host by hand.

### Verifying the loop without touching the live service

Never point `RESTART_SERVICE_SCRIPT` at anything real to test the daemon
itself. Swap the env file to a harmless throwaway script (sleeps briefly,
touches a marker file), `systemctl --user restart
omp-web-restart-service` (safe — it is not `omp-web.service`), drive the
full `401` → `202` → `409` → `GET /status` (`running: false`, `exit_code:
0`) loop against it, confirm the marker file, then point
`RESTART_SERVICE_SCRIPT` back at the real in-repo
`ops/restart-service/restart-payload.sh` and restart
`omp-web-restart-service` once more. `omp-web.service`'s own PID/uptime
must be unchanged before and after this whole exercise.

## Day-2 operations

**Apt upgrade (redeploy a remote)** (run on that host, or `ssh <host> '...'`
with absolute paths per trap #1):

```
sudo apt-get update && sudo apt-get install -y --only-upgrade omp-web
```

`~/omp/ompweb` stays the same git checkout it always was — the package
overlays it via `sync_app`'s non-deleting tar-pipe (`debian/postinst`), it
does not replace it with a fresh clone. A dirty `git status` there right
after an upgrade is that overlay, not uncommitted work — never
`git add`/`git commit` it.

**One host at a time, active-session hosts last.** The upgrade's `postinst`
restarts `omp-web.service` (same `KillMode=control-group` cgroup-wide
`SIGTERM` as a manual restart), which tears down every `AgentSession`
running in that host's process — live agent turns, terminals, and unsaved
session state on that host all die at the moment of restart. On the
gateway specifically, trigger the upgrade through
[`omp-web-restart-service`](#gateway-self-upgrade-omp-web-restart-service)
instead of running `apt-get install` directly from a session hosted by the
very service being upgraded — same reasoning as the git-pull recipe this
replaced.

**Never target `omp-web=0.3.9` explicitly.** That version's `ensure_env()`
(the step that materializes `node_modules` for a release) omits copying
`patches/` into the freshly created env dir, so
`bun install --frozen-lockfile` dies with "Couldn't find patch file" and
`dpkg` is left half-configured. Fixed in `0.3.10` (per `debian/changelog`);
`0.5.0` is a version-number-only relabel of `0.3.10`, carrying no further
code changes. A plain `apt-get install --only-upgrade omp-web` always
resolves to the highest available Candidate, so this only matters if
someone manually pins a version with `=<version>`.

**Tail logs:**

```
journalctl --user -u omp-web -f
```

**Check status:**

```
systemctl --user status omp-web
```

**Rotate a machine's password:**

1. On the remote, edit `~/omp/ops/env/5010.env`, change `OMP_WEB_PASSWORD=`,
   save (mode stays `600`).
2. `systemctl --user restart omp-web` on that remote.
3. On the gateway, update your operator copy at
   `~/omp/ops/env/fleet/<IP>.env` to match.
4. `PATCH /api/machines/<id>` on the gateway with the new `token`. The
   credential is bound to the `baseUrl` it was saved for by design — if you
   are also changing the machine's `baseUrl`, the gateway requires the
   credential to be re-entered in the same request; it will not silently
   carry an old token to a new origin.

## Adding a new host

Prerequisites, in order:

1. Configure the apt source, copying from an already-provisioned host
   rather than re-authoring by hand:
   ```
   ssh <existing-host> 'cat /etc/apt/keyrings/joysort-archive-keyring.gpg' \
     | ssh <new-host> 'sudo tee /etc/apt/keyrings/joysort-archive-keyring.gpg > /dev/null'
   ssh <existing-host> 'cat /etc/apt/sources.list.d/joysort.sources' \
     | ssh <new-host> 'sudo tee /etc/apt/sources.list.d/joysort.sources > /dev/null'
   ssh <new-host> 'sudo apt-get update'
   ```
2. Check linger: `loginctl show-user joysort -p Linger` on the new host; if
   it says `Linger=no`, run `loginctl enable-linger joysort`.
   `debian/postinst` only enables linger when it creates the `joysort` user
   itself — an already-existing user is left untouched.

Then, on the new host:

```
sudo apt-get install -y omp-web
```

`debian/postinst`'s fresh-install path (it runs because no completion
marker exists yet on this host) does everything the steps below used to do
by hand: installs the bundled Bun runtime and the `omp` CLI if either is
missing, materializes `node_modules` for the release's `bun.lock`
(`ensure_env`), tar-overlays the app tree into `~/omp/ompweb` (`sync_app`),
generates a random `OMP_WEB_PASSWORD` and writes `~/omp/ops/env/5010.env`
(`seed_env_file`), seeds `~/.omp/agent/{.env,models.yml,config.yml}` from
the package's own sealed defaults (`seed_agent_dir`), writes the
`systemd --user` unit from the packaged template, and enables + starts
`omp-web.service`. There is no `git clone`, `bun install`, or
`bun run build` step on the host itself — those already happened in the CI
job that built the package.

Still manual after install:

- Real provider API keys in `~/.omp/agent/.env` beyond whatever the
  package's sealed defaults cover (see "Provider keys are single-sourced"
  above).
- Registering the host with the gateway (below) — the package has no
  knowledge of the fleet gateway.

Verify locally on the new host, then from the gateway (see below), then:

- Copy its generated password to `~/omp/ops/env/fleet/<IP>.env` on the
  gateway, mode `600`. The seeded value is double-quoted, so strip the quotes
  when you read it or you will register a quoted token that always `401`s:
  ```
  ssh <new-host> "grep -oP '(?<=^OMP_WEB_PASSWORD=).*' ~/omp/ops/env/5010.env" \
    | sed 's/^"//; s/"$//'
  ```
- Register it: `POST /api/machines` on the gateway with
  `{"name": "<hostname>", "baseUrl": "http://<IP>:5010", "authMode": "basic", "username": "omp", "token": "<password>"}`
  (see [fleet.md](./fleet.md) for the full field reference).

## Verification commands

From the gateway, confirm a remote enforces auth and accepts the fleet
credential (401 unauthenticated, 200 with credential — do not paste the
password directly into a command line; read it from the 600-mode file):

```
curl -s -o /dev/null -w '%{http_code}\n' "http://<IP>:5010/api/health"

# The operator copies store the value double-quoted (systemd strips the
# quotes on EnvironmentFile load; a naive extraction does not). Without the
# sed the curl below sends a quoted password and returns 401 — which looks
# exactly like a rotated or wrong credential.
OMP_WEB_PASSWORD=$(grep -oP '(?<=^OMP_WEB_PASSWORD=).*' ~/omp/ops/env/fleet/<IP>.env | sed 's/^"//; s/"$//')
curl -s -o /dev/null -w '%{http_code}\n' -u "omp:${OMP_WEB_PASSWORD}" "http://<IP>:5010/api/health"
unset OMP_WEB_PASSWORD
```

Once the machine is registered on the gateway, confirm the proxy actually
reaches the right box — the `hostname` field must match the box you intended,
not another machine or the gateway itself:

```
curl -s http://127.0.0.1:5010/api/machines/<id>/api/health | jq .hostname
```
