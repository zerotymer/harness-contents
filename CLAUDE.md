# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Current state

Implementation follows the instructions in `instructions/` in order (0001 → 0012); each starts only when the user asks.

- `references/DEPLOY.md` (`DEPLOY_ko.md`) — deployment and operations guide; the example files it uses are in `deploy/` (env, systemd units incl. a backup timer, nginx, Caddy, fail2ban, logrotate; `deploy/docker/` has the Compose file and its backup unit, built from the root `Dockerfile`; `.dockerignore` is an allow-list, so a new runtime directory must be added to both).
- `.github/workflows/` — `ci.yml` (pull requests and `main`: `npm run check`, image build, `deploy/docker/smoke.sh`) and `release.yml` (a `v<version>` tag matching `package.json` → image on `ghcr.io` and a GitHub release).
- `references/SPEC.md` — the agreed specification v2 (2026-11-24) and the source of truth for what to build. `references/SPEC_ko.md` is its Korean translation; keep the two in sync. If the implementation needs to differ from the spec, ask before changing either.
- `agent-harness-tui` — the companion client (a separate Rust project). It is **not** in this repo; it generated `harness.toml`, `harness.lock.json`, `instructions/agent-db.*` and the managed block below. When available, run it from the project root; it never searches parent dirs, inits Git, commits, or pushes.
- `CLAUDE_ko.md` — the Korean counterpart of this file. Guidance documents come in English/Korean pairs, so mirror changes made outside the managed block there.

## Commands

Node ≥ 24.15 runs the TypeScript sources directly (type stripping) — there is no build step (the web UI in `web/` is plain JavaScript loaded through an import map). Use only erasable TypeScript syntax (no enums, namespaces or parameter properties) and import local files with the `.ts` extension.

```sh
npm install
npm run dev          # node --watch src/main.ts
npm start            # node src/main.ts (HCS_BIND=host:port, default 127.0.0.1:7878; HCS_DB_PATH, default data/hcs.db)
npm run typecheck    # tsc --noEmit
npm run lint         # biome check .   (npm run format to apply formatting)
npm test             # node --test 'src/**/*.test.ts'
npm run check        # typecheck + lint + test
npm run backup -- <file> [--force]   # online backup of HCS_DB_PATH (safe while the server runs)
node --test src/http/app.test.ts                          # one test file
node --test --test-name-pattern='health' 'src/**/*.test.ts'   # tests by name
```

Tests use `node:test` + `node:assert`; HTTP handlers are tested in-process with Hono's `app.request()`.

## Code layout

- `src/main.ts` — process entry: loads config (a bad value exits with a one-line error; an unwritable `HCS_LOG_FILE` too), logs the config summary (`describeConfig`, password only as set/unset) and warnings, starts the Hono app on `@hono/node-server`.
- `src/backup.ts` + `src/ops/backup.ts` — `npm run backup`: SQLite online backup API into one file, then `integrity_check`. `src/ops/deploy.test.ts` keeps `deploy/` (fail2ban filter vs. the log format and spec §8-1, env example vs. `loadConfig`, proxy body limits, Dockerfile and Compose settings) in step with the code.
- `src/config.ts` — configuration from `HCS_*` environment variables (`HCS_BIND`, `HCS_DB_PATH`, size limits `HCS_MAX_*`, `HCS_ADMIN_PASSWORD`, `HCS_TRUSTED_PROXIES`, `HCS_LOG_FILE`, `HCS_ALLOWED_ORIGINS`).
- `src/http/app.ts` — `createApp()` builds the Hono app; REST (`/v1`), MCP and web UI API (`/ui/api`) are mounted here as they are added.
- `src/storage/` — SQLite via `node:sqlite` (`DatabaseSync`; Node 24.22 lacks the newer `Database` name). `schema.ts` holds append-only migrations (never edit an applied one); `db.ts` opens the DB (WAL, foreign keys) and provides savepoint-based `transaction()`; `normalize.ts` implements the naming rules of spec §4-1 (NFC, case-insensitive `*_key` columns); `limits.ts` the §7-1 size limits; `store.ts` is the data-access class. Business rules (frontmatter, version-tag automation, permissions) belong to the domain layer, not here.
- `src/domain/` — content rules of spec §4, independent of entry points and permissions: `items.ts` (`ContentService`: create/save/revert with `If-Match`, version-tag automation, skill validation, search, soft delete, fork), `frontmatter.ts` (YAML frontmatter via the `yaml` package; `tags`/`version` vs free attributes), `address.ts` (`<repo>/<item>[@<ref>]`, `ADDRESS_PATTERN`), `etag.ts` (`"<item>@<rev>"`). Errors are `ValidationError` with a stable `code` (`not_found`, `precondition_required`, `precondition_failed`, `invalid_*`, `limit_exceeded`); entry points map codes to statuses. Callers pass the repositories a token may read and check write access themselves.
- `src/auth/` — spec §5 and §8-1: `tokens.ts` (`TokenService`: issue/revoke/authenticate, values hashed with SHA-256, `Principal` = anonymous/project/admin), `admin.ts` (`AdminLogin`: constant-time password check, failure delay, disabled under 8 characters), `permissions.ts` (`AccessControl`: the permission matrix; denial is the same `not_found` as absence), `guarded-content.ts` (`GuardedContent`: `ContentService` behind the permission check, with an audit record per write — entry points call this, not `ContentService`), `management.ts` (`Management`: admin-only projects — with their default repository and `write` grant —, repositories, grants and the deleted-item list, each change audited), `log.ts` (`Logger` and the fixed fail2ban line), `client-ip.ts` (`X-Forwarded-For` only from `HCS_TRUSTED_PROXIES`). `test-fixture.ts` is shared test setup.
- `src/http/auth.ts` — bearer middleware per area (`rest`, `ui`, `mcp`): sets `c.var.principal`; failures are logged and answered `404` (REST, web UI API) or `401` + `WWW-Authenticate` (MCP). `problem.ts` maps `ValidationError` codes to `application/problem+json`; `not_found` always has the same body. `app.ts` also serves `POST /ui/api/admin/login`.
- `src/http/content-routes.ts` — the item routes REST and the web UI API share (spec §6-3: same handlers) plus the request/conditional-read helpers.
- `src/http/rest.ts` — REST API v1 (spec §6-1), mounted at `/v1`: the shared item routes plus the project listing; thin routes over `GuardedContent`. JSON bodies use snake_case (`script_lang`, `repository_id`); reads send `ETag` + `Cache-Control: private, no-cache` and answer `If-None-Match` with `304`; writes are limited to `HCS_MAX_REQUEST_BYTES` (`413`). `/v1/projects/{pid}/items` is open only to that project's own tokens; a fork without `repository_id` goes to the project's default repository; write paths reject `@<ref>`.
- `src/http/json.ts` — the JSON shapes REST and MCP share, so both return the same data.
- `src/mcp/server.ts` — MCP (spec §6-2) at `POST /mcp` via the SDK v2 `createMcpHandler`: a fresh `McpServer` per request whose tools depend on the principal (read tools for everyone; `put_item`/`fork_item` for `write` project tokens only), passed in `authInfo.extra` (never the token value). Tool errors carry the REST codes; `not_found` always reads the same. 2025-era clients are served by the SDK's stateless fallback. `app.ts` checks `Origin` against `HCS_ALLOWED_ORIGINS` (`403`) before authentication. Tests use the real SDK client (`@modelcontextprotocol/client`) pinned to 2026-07-28.
- `src/http/ui.ts` — web UI API (spec §6-3) at `/ui/api`, unversioned: the shared item routes (reads honour `include_deleted=true` for the admin), `/me`, `/repos`, `/items` search, revert, aliases, fork status; `/ui/api/admin/{projects,repos,grants,tokens,items/deleted}` and item restore answer anyone but the admin with the uniform `404` and send `Cache-Control: no-store`.
- `src/http/web.ts` — serves the web UI with no build step: the page at `/ui/` (`/` and `/ui` redirect there) with an inline import map and a CSP allowing only same-origin scripts plus that map by hash; `web/` at `/ui/assets/*`; ES modules of the spec §11 libraries (and their dependencies, found from `package.json`) from `node_modules` at `/ui/vendor/*`. diff2html is loaded as its UMD browser bundle (`window.Diff2Html`) because its ES build is not browser-loadable. Paths are confined to `web/` and the mapped packages.
- `web/` — the browser side, plain ES modules (not TypeScript: the browser runs them as they are): `app.js` (hash router, login, browse/search), `item.js` (item view, CodeMirror editor, history with jsdiff + diff2html, revert, fork, delete), `admin.js` (projects, repositories, grants, tokens — a new token value is shown once —, deleted items), `markdown.js` (markdown-it with `html: false` + DOMPurify; also used by the Node tests through jsdom), `api.js` (Bearer header from `sessionStorage`, no cookies), `dom.js` (text-only DOM helpers; `trustedHtml` only for sanitized output), `i18n.js` + `ko.js` (UI language, spec §6-3: wrap every UI text as `t('English text')` with a literal string and add its Korean to `ko.js`; new API error codes go in `koErrors`; `src/http/i18n.test.ts` checks both). `src/http/preview.test.ts` is the XSS test for the preview.

## What this service is

"Harness contents service": a multi-team service that stores and serves the **skills, references and guidance docs** that project agents use, outside Git, with permissions and version history. It only provides content; reflecting it into project files (stubs, guidance blocks) is the client's (`agent-harness-tui`) job.

Key terms: a **content repository** is the unit of sharing and visibility (`private`/`public`); an **item** is one `skill` (`SKILL.md` + supporting files such as scripts), `reference` or `guidance` doc; every save creates an immutable **revision**; **tags** point at revisions and `latest` always points at the newest (docker-style); a **project** is a consumer namespace mapped to one target Git repository and is granted `read`/`write` access to repositories.

## Planned design (spec v2, 2026-11-24)

- One server program, one admin (v1). Three entry points over the same handlers and permission checks: web UI (default for humans), REST API v1, MCP (read tools, plus write tools for write tokens).
- Tokens are issued by the server and stored only as hashes: project tokens with `read` or `write`, and an admin token. Anonymous access reads only `public` repositories. Auth failure and not-found return the same `404` on REST and the web UI API (MCP uses `401`, see below).
- Attributes: free-form md frontmatter key/values plus fixed `tags` and `version`. Reads default to `latest`; `ref` selects a tag or revision. `ETag` identifies a revision; writes require `If-Match`.
- Items are addressed as `<repository UUID>/<item UUID>@<ref>`; no `@` means `latest`. Aliases are search-only (non-unique); identifiers, paths, aliases and tags compare case-insensitively. Version tags work like docker tags: saving with frontmatter `version: X` points tag `X` at the new revision (creating or moving it); revision numbers are the immutable refs. Deletion is soft. Reuse is mainly by fork.
- Storage: SQLite (WAL) with content-addressed (sha256) text blobs. The admin logs in with the `HCS_ADMIN_PASSWORD` env var and receives a server-generated, expiring admin token (Bearer header); the password is never stored. Admin tokens are for the web UI only (`/ui/api/*`; REST and MCP reject them), last 12 h, no rotation. Project tokens are never rotated: expiry (or none) is fixed at creation; the admin can revoke them. Admin features exist only in the web UI. Auth failures are logged in a fixed one-line format for fail2ban (spec §8-1). Soft delete only. Implementation: Node + TypeScript (stack in spec §11).
- MCP: Streamable HTTP at `POST /mcp`, stateless (MCP spec 2026-07-28). Auth failures there return the standard `401` + `WWW-Authenticate: Bearer realm="hcs", error="invalid_token"` (RFC 6750), unlike REST's `404`; `Origin` is checked against `HCS_ALLOWED_ORIGINS` (403). Re-check when the MCP spec is revised.
- Catalog JSON and the client-side initial config (old §8-1) are dropped.

## Invariants to preserve

- The server never executes shell commands or stored scripts; it only stores and serves them.
- Tokens are stored hashed only; never log tokens or content bodies.
- Stubs never contain bodies; fetched bodies are never stored in Git-tracked paths (client-side rule).

## Open questions (see spec §12)

None at present. If something new comes up, don't settle it unilaterally — ask.

<!-- agent-harness:begin agent-harness -->
## Agent harness

Generated by agent-harness-tui from `harness.toml`. Edit text outside this block; changes inside it are reported as conflicts.

### Paths

- `instructions/`: active work instructions.
- `instructions/.completed/<UUID>.md`: completed instructions.
- `instructions/completed.log`: completion log, append-only.
- `references/`: reference documents.
- `.skills/<id>/`: canonical skill packages. Read `SKILL.md` there when its topic comes up; listing a path here does not make an agent discover it automatically.
- `.output/`: generated output. One-way: never read it back as input. Not tracked by Git.
- `instructions/agent.db`: backlog (`backlog` table) and instruction status (`instructions` table), not tracked by Git. Manage it with `bash instructions/agent-db.sh <command>` or `pwsh -File instructions/agent-db.ps1 <command>` (run without arguments for the command list; needs the `sqlite3` CLI). `instructions/completed.log` stays the source of truth for completed instructions: the scripts only append to it and sync the database from it. Set `AGENT_DB_ACTOR` to record who made a change. Do not change the schema.

### Instructions

- One instruction per file: `instructions/NNNN_short-name.md`, where `NNNN` is a 4-digit sequence starting at `0001`.
- Instructions are Markdown written in Korean only and are never translated. English/Korean pairs apply only to references, skills and guidance documents.
- The header holds a fixed UUID and a status (`TODO`, `IN_PROGRESS`, `DONE`):

  ```markdown
  # 0001 — <title>

  > UUID: <uuid>
  > Status: TODO
  ```

- UUIDs must be unique across independent working copies. `NNNN` and the log's line order are local order only, not a global number or timeline across branches.
- An instruction is complete only when the user explicitly says so; an agent's reply or the end of a session never counts. On completion set `DONE`, move the file to `instructions/.completed/<UUID>.md`, and append one line to `instructions/completed.log`.
- Log line format: `UUID | summary | datetime with offset`, e.g. `2026-11-16 14:00:00 +0900`.
- Never truncate, rewrite, reorder or renumber the log. On a merge conflict, show it to the user instead of silently dropping history.

### Git

- Track `instructions/` (with `instructions/.completed/` and `instructions/completed.log`), `references/`, `.skills/`, `harness.toml`, `harness.lock.json` and the root guidance files.
- Ignore `.output/`, `.harness/` and `instructions/agent.db`, `instructions/agent.db-wal`, `instructions/agent.db-shm`, `instructions/agent.db-journal`. Never put credentials in tracked files.

### Skills

- Claude Code: each skill is copied from `.skills/<id>/` to `.claude/skills/<id>/`, where Claude Code discovers it. Edit `.skills/`, not the copies: copies are regenerated and not tracked by Git.
- None selected yet.

This guidance states policy. It does not enforce file system or command permissions by itself.
<!-- agent-harness:end agent-harness -->
