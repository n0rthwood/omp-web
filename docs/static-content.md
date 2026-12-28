# Static content operator notes

omp-web supports server-managed generated mappings and operator-approved
external directory mappings. The server streams bytes only; it never executes
mapped files, scans their contents, or applies per-file filtering.

## Allowed roots

External `sourceRoot` directories must be absolute and lexically below an
operator-managed allowed root. Defaults are `/opt/imagedb` and `/opt/report`.
Override them with `OMP_WEB_STATIC_ALLOWED_ROOTS` (an OS path-list). The list
is the only directory boundary used for registration; after registration,
files and symlink targets are served normally. A source mapping does not grant
access to any other unregistered path.

Inspect the configured roots locally:

```sh
STATIC_CONTENT_CLI="${OMP_WEB_STATIC_CONTENT_CLI:-/home/joysort/omp/ompweb/ops/static-content/cli.ts}"
printf '%s\n' '{"command":"list-roots"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
# {"roots":["/opt/imagedb","/opt/report"]}
```

The authenticated HTTP equivalent is `GET /api/static-roots`, returning
`{ "roots": [...] }`. This is a query surface, not a way to register a new
root.

## Local CLI

The packaged CLI is the primary same-user session-host API. Set
`OMP_WEB_STATIC_CONTENT_CLI` to an absolute `ops/static-content/cli.ts` path
when operating from a source checkout or worktree. It must use the same
runtime dependency tree as the running service. It does not make an HTTP
request and does not need browser credentials.

Commands are `list-roots`, `create`, `list`, `update`, `renew`, and `revoke`.
Use the `publicPath` returned by create/update/renew; never construct a host,
origin, machine ID, or URL yourself. The machine segment of `publicPath` is
the host's explicit fleet machine ID, resolved from `OMP_WEB_MACHINE_ID`, else
sanitized `OMP_WEB_MACHINE_NAME`, else the sanitized OS hostname. Never return
a `/static/local/...` link: the `local` segment is an internal sentinel only,
and a `/static/local/...` link resolves to the gateway's own machine and 404s.
If a tool returns a `/static/local/...` path, treat it as misconfiguration —
do not hand that URL out; set `OMP_WEB_MACHINE_ID` to the host's gateway
registry machine id, restart omp-web, and re-run the command. Every fleet
remote must set `OMP_WEB_MACHINE_ID` to its gateway registry id so
`/static/<machine-id>/...` links resolve through the gateway. Origin-relative
links keep readers on the authenticated origin; hard-coded domains can force
cross-domain re-authentication.

### Generated mapping

Generated mappings keep their existing project-aware behavior and write to a
server-managed directory:

```sh
printf '%s\n' '{"command":"create","label":"report","projectRoot":"/opt/workspace/designer","lifecycle":"temporary","ttlSeconds":3600,"entryFile":"index.html"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

The response includes `mapping`, `writeDir`, and an origin-relative
`publicPath` such as `/static/<machine-id>/<mapping-id>/index.html`. Write all
generated assets under `writeDir`. Generated mappings require an absolute
`projectRoot`; a git worktree is normalized to its main checkout.

### External mapping

Register an existing directory under an allowed root without copying it:

```sh
printf '%s\n' '{"command":"create","label":"published-report","sourceKind":"external","sourceRoot":"/opt/report/2026-12-03","entryFile":"index.html"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

External mappings do not require `projectRoot` or a project grant. Their
metadata includes `sourceRoot`, `sourceKind: "external"`, and `publicPath`;
there is no generated `writeDir`. They may be persistent or temporary.

For a temporary source directory such as `src` outside the allowed roots, use
`sourceKind: "temporary-source"`. It is always temporary and has a hard
maximum of 24 hours:

```sh
printf '%s\n' '{"command":"create","label":"src-review","sourceKind":"temporary-source","sourceRoot":"/opt/workspace/project/src","entryFile":"index.html","ttlSeconds":86400}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

Temporary-source mappings cannot become persistent. Renew them with the
dedicated command; renewal may reactivate an expired mapping and never changes
or deletes the source directory:

```sh
printf '%s\n' '{"command":"renew","id":"src-review","ttlSeconds":3600}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

`list` returns source metadata and generated metadata as applicable:

```sh
printf '%s\n' '{"command":"list"}' | bun --bun "$STATIC_CONTENT_CLI"
printf '%s\n' '{"command":"revoke","id":"review","content":"retain"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

Revoking an external mapping only unbinds metadata. Its source directory,
files, and symlink targets are never deleted; clean them up separately when
the operator chooses. Generated mappings retain their existing
`content=retain|delete` revoke behavior.

## HTTP API

The authenticated API is the Settings/Gateway management surface:

- `GET /api/static-roots` returns the configured `{ "roots": [...] }`.
- `GET /api/static-mappings` lists mappings. External rows are machine-granted
  and not project-filtered; generated and legacy rows preserve project-aware
  visibility. Rows include `sourceRoot`/`sourceKind` or `projectRoot`/`writeDir`
  as applicable, plus `publicPath`.
- `POST /api/static-mappings` accepts generated fields or external
  `{ "sourceKind":"external", "sourceRoot":"/opt/report/run-1", "entryFile":"index.html" }`.
  External mappings may be persistent or temporary. Use
  `sourceKind:"temporary-source"` for a source directory outside the allowed
  roots; it is always temporary and has a maximum TTL of 86400 seconds.
- `GET/PATCH /api/static-mappings/:id` reads or updates supported metadata;
  temporary-source mappings cannot become persistent.
- `POST /api/static-mappings/:id/renew` renews a temporary external or
  temporary-source mapping, including an expired one. Its optional
  `ttlSeconds` is capped at 86400.
- `DELETE /api/static-mappings/:id?content=retain` revokes a mapping. External
  source paths are never deleted; generated mappings retain `retain|delete`.
- `GET /api/static/:mappingId/:asset...` is the authenticated machine route;
  `GET /static/:machineId/:mappingId/:asset...` is the authenticated public
  path used through the Gateway.

Known public URLs still require authentication and a machine grant. Static
responses do not receive a restrictive CSP: browser HTML, CSS, JavaScript,
and other document behavior remains unchanged. This does not execute server
code; omp-web only streams bytes.

## Report folder and symlink workflow

Prepare a report folder under `/opt/report`, link assets from any location, and
register the report folder directly:

```sh
mkdir -p /opt/report/customer-42
ln -s /opt/imagedb/customer-42/frames /opt/report/customer-42/frames
printf '%s\n' '{"command":"create","label":"customer-42","sourceKind":"external","sourceRoot":"/opt/report/customer-42","entryFile":"index.html"}' \
  | bun --bun "$STATIC_CONTENT_CLI"
```

Use the returned `publicPath` in chat or Markdown. Symlink targets are served
normally; no copy is made and revoking the mapping never deletes either the
report folder or its targets. Remove the mapping first, then clean up files or
links when appropriate.
