---
name: static-content
description: "Publish generated or operator-approved static bytes through the omp-web static-content API and return their public link."
---

# Static content

Use this skill when the user needs HTML, CSS, JavaScript, images, reports, or
other static bytes served by omp-web. There are two mapping modes:

- **Generated mappings** store content below the server-managed agent static
  directory. They retain the existing project-aware behavior.
- **External mappings** bind a directory that an operator has explicitly put
  under an allowed root. They are useful for reports and other files produced
  outside the agent static directory. External mappings are machine-managed;
  they do not require a project grant.

The server streams mapped bytes only. It never executes files, interprets
HTML/JavaScript on the server, scans source contents, or applies per-file
filters. An external mapping serves files and symlink targets normally after
its source directory has passed the registration check.

## Rules

- Do not construct a host name, origin, machine ID, mapping ID, or public URL.
  Use the returned explicit-host `publicPath` exactly; it is normally
  `/static/<machine-id>/<mapping-id>/index.html`. The machine segment of
  `publicPath` is this host's explicit fleet machine ID, resolved from
  `OMP_WEB_MACHINE_ID`, else sanitized `OMP_WEB_MACHINE_NAME`, else the
  sanitized OS hostname.
- Never return a `/static/local/...` link. The `local` segment is an internal
  sentinel only: a `/static/local/...` link resolves to the gateway's own
  machine and 404s, so it must NEVER be returned to the user. If a tool
  returns a `/static/local/...` path, treat it as misconfiguration — do not
  hand that URL out. Set `OMP_WEB_MACHINE_ID` to the host's gateway registry
  machine id, restart omp-web, and re-run the command; existing mappings
  then report the explicit path.
- Generated mappings use the returned `writeDir`; never guess the server's
  storage directory. External mappings use their existing `sourceRoot` and do
  not return a writable directory.
- External `sourceRoot` must be an absolute directory below one of the
  operator's allowed roots. The default roots are `/opt/imagedb` and
  `/opt/report`; operators may override them with
  `OMP_WEB_STATIC_ALLOWED_ROOTS` (the platform path-list separator). This
  registration check is the only external-directory boundary.
- Use `sourceKind: "external"` for an operator-approved directory. External
  mappings may be persistent or temporary. Use
  `sourceKind: "temporary-source"` for a source directory such as `src`
  outside the allowed roots; it is always temporary and capped at 24 hours.
- Once registered, an external mapping serves all files and symlink targets
  normally. Do not scan or filter the mapped directory.
- Expiry and revoke of any external mapping only unbind metadata. They never
  delete `sourceRoot`, files, or symlink targets. For generated mappings, use
  the explicit content behavior documented below.
- The local CLI is a same-user session-host API. It does not make an HTTP
  request and never needs browser credentials. HTTP examples require the
  current authenticated origin and normal auth/session path.
- Generated output must use relative asset links or origin-relative
  `/static/...` links. Never hard-code a hostname or protocol URL. An
  origin-relative link keeps the reader on the authenticated origin; a
  hard-coded domain can force cross-domain re-authentication.

- When the local CLI runs inside an omp session, an omitted `sessionId` is
  stamped automatically from the session environment; no manual provenance
  field is needed for normal publish commands.
- In the final response, return only the returned explicit-host `publicPath`
  link — never a `/static/local/...` path.

## Primary CLI path

```sh
STATIC_CONTENT_CLI="${OMP_WEB_STATIC_CONTENT_CLI:-/home/joysort/omp/ompweb/ops/static-content/cli.ts}"
```

## Discover roots first

The operator-controlled roots are queryable locally and through the
authenticated UI API. The response includes the default or overridden roots,
so agents can choose a `sourceRoot` without guessing:

```sh
printf '%s\n' '{"command":"list-roots"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
# {"roots":["/opt/imagedb","/opt/report"]}
```

The HTTP equivalent is `GET /api/static-roots`. It returns an object containing
`roots`; it does not grant access to paths outside that list.

## Local packaged CLI

Use the fleet checkout entrypoint (it shares the runtime dependency tree used
by the running omp-web service). Set `OMP_WEB_STATIC_CONTENT_CLI` to an
absolute `ops/static-content/cli.ts` path for a source checkout, worktree, or
custom deployment. It must belong to the same checkout/runtime dependency
tree as the running service.


Supported commands are `list-roots`, `create`, `list`, `update`, `renew`, and
`revoke`. `op` and `action` are accepted aliases for `command`; mutation
objects may be supplied as `input`, `patch`, or `mapping` where supported.

### Generated mapping

```sh
printf '%s\n' '{"command":"create","label":"report","projectRoot":"/opt/workspace/designer","lifecycle":"temporary","ttlSeconds":3600,"entryFile":"index.html"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

The response includes `mapping`, `writeDir`, and `publicPath`. Write generated
assets below `writeDir`, then publish the returned `publicPath`:

```json
{
  "mapping": {
    "id": "...",
    "sourceKind": "generated",
    "projectRoot": "/opt/workspace/designer",
    "lifecycle": "temporary",
    "state": "active",
    "entryFile": "index.html",
    "expiresAt": "..."
  },
  "writeDir": "/server-provided/writable/directory",
  "publicPath": "/static/<machine-id>/<mapping-id>/index.html"
}
```

Generated mappings keep the existing rules: `projectRoot` is an absolute main
project path (worktrees collapse to their main checkout), and durable mappings
may be `persistent`.

### External directory

Choose a directory from `list-roots`, then register it without copying files:

```sh
printf '%s\n' '{"command":"create","label":"published-report","sourceKind":"external","sourceRoot":"/opt/report/2026-12-03","entryFile":"index.html"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

The source directory must already exist and be below an allowed root. The
response reports `sourceRoot`, `sourceKind`, and `publicPath`; it does not
provide a generated `writeDir` for an external source. Symlinks inside the
directory are served as ordinary filesystem links, including targets reached
outside the source directory.

External mappings do not require `projectRoot`. They may be persistent or
temporary. Revoke them with `content: "retain"` (or omit `content`); external
source paths are always retained.

### Temporary source directory and renewal

Use `sourceKind: "temporary-source"` for a source directory such as `src`
that is not under an allowed root. It is always temporary and the server caps
its lifetime at 24 hours:

```sh
printf '%s\n' '{"command":"create","label":"src-review","sourceKind":"temporary-source","sourceRoot":"/opt/workspace/project/src","entryFile":"index.html","ttlSeconds":86400}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

It cannot be changed to `persistent`. Renew it with its dedicated command;
renewal may reactivate an expired mapping but never modifies or deletes the
source directory:

```sh
printf '%s\n' '{"command":"renew","id":"src-review","ttlSeconds":3600}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

The renewal response returns the updated `mapping` and `publicPath`.

### Inspect and revoke

```sh
printf '%s\n' '{"command":"list"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
printf '%s\n' '{"command":"revoke","id":"review","content":"retain"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

`list` returns source metadata (`sourceRoot`, `sourceKind`) and generated
metadata (`projectRoot`, `writeDir`) as applicable. Generated mappings support
`content: "retain"` or `content: "delete"`; external mappings only unbind
metadata and retain their source content.

## HTTP API

The authenticated HTTP API is the management surface for the Settings UI and
Gateway. External mappings are machine-granted resources and are not filtered
by project grants; generated and legacy mappings preserve their existing
project-aware visibility.

- `GET /api/static-roots` returns `{ "roots": [...] }` for the machine.
- `GET /api/static-mappings` lists mappings. Rows include `sourceRoot` and
  `sourceKind` when applicable, plus `projectRoot`, `writeDir`, and
  `publicPath` where applicable.
- `POST /api/static-mappings` accepts generated fields or an external
  `{ "sourceKind":"external", "sourceRoot":"/opt/report/run-1", "entryFile":"index.html" }`.
  External mappings may be persistent or temporary. Use
  `sourceKind:"temporary-source"` for a source directory outside the allowed
  roots; it is always temporary and has a maximum TTL of 86400 seconds.
- `GET/PATCH /api/static-mappings/:id` reads or updates supported metadata.
  Temporary-source mappings cannot become persistent.
- `POST /api/static-mappings/:id/renew` renews a temporary external or
  temporary-source mapping and may reactivate an expired one. Its optional
  `ttlSeconds` is capped at 86400.
- `DELETE /api/static-mappings/:id?content=retain` revokes a mapping. External
  source paths are never deleted; generated mappings retain their existing
  `retain|delete` behavior.
- `GET /api/static/:mappingId/:asset...` serves internal machine content, and
  `GET /static/:machineId/:mappingId/:asset...` is the authenticated public
  path used through the Gateway.

Known public URLs still require authentication and a machine grant. Expired
or revoked mappings stop serving immediately. omp-web does not inject a CSP
into static documents: browser HTML, CSS, JavaScript, and other document
behavior is preserved. This does not execute server code; the server only
streams bytes.

## Report-folder and symlink workflow

An operator can prepare a report folder under `/opt/report`, including links to
assets, then register that folder directly:

```sh
mkdir -p /opt/report/customer-42
ln -s /opt/imagedb/customer-42/frames /opt/report/customer-42/frames
printf '%s\n' '{"command":"create","label":"customer-42","sourceKind":"external","sourceRoot":"/opt/report/customer-42","entryFile":"index.html"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

Use the returned `publicPath` in chat or Markdown. The mapping exposes the
report files and their symlink targets without copying or deleting either
location. To remove access, revoke the mapping; clean up the report folder or
symlinks separately when the operator chooses.
