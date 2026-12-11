# @simtricity-commons/gmail-api

Typed Deno client + CLI for the Gmail REST API. © Simtricity Limited, MIT. Lives in the
`simt-commons` workspace; follows its conventions (see the workspace `CLAUDE.md`) and mirrors the
`informdirect-api` reference layout.

## Structure

- `lib/` — publishable library. **Env-agnostic**: no `Deno.env`, no dotenv. Everything is passed in.
  `mime.ts` is pure (no I/O) and is what the unit tests exercise.
- `cli/` — `deno task cli`. The only layer that reads env (`commands.ts:contextFromEnv`).
- `tests/unit-test.ts` offline; `tests/live-test.ts` read-only against the signed-in mailbox.
- `examples/` runnable scripts. `mod.ts` barrel.

## Commands

```bash
deno task check          # type-check every entry point
deno task test           # offline unit tests
deno task test:live      # needs a prior `deno task cli login`; never writes to Gmail
deno task cli --help
deno task publish:dry    # validate the JSR package before tagging
```

## Provenance

Ported from an internal Gmail probe (loopback OAuth flow, MIME walk, revoke-then-delete).
Tenant keying, TTL sweeps, date floors and cursors were deliberately NOT ported — that is consumer
policy, expressed as a custom `TokenStore` on top of this client.

## Consumers

Internal tooling (a personal Claude skill for attachment retrieval; planned:
email-ingress adapters and supplier-document pipelines). Consumers import from JSR.

## Specs

Specs are **not kept in this repo** and never committed. They live in the workspace
`../_specs/` (`backlog/` → `current/` → `delivered/` | `shelved/`) as
`SPEC-GMAIL-API-<SLUG>-YYYY-MM-DD.md`; see the workspace `CLAUDE.md`. Open: scheduled send
(`../_specs/backlog/SPEC-GMAIL-API-SCHEDULED-SEND-2026-10-02.md`).

## Rules

- Read-only stays the default. Writes exist only on `GmailWriter` (`lib/writes.ts`): labels and
  drafts, decided in the workspace spec `../_specs/delivered/SPEC-GMAIL-API-WRITE-SUPPORT-2026-09-22.md` (2026-09-22). No send, trash or delete; adding any of
  those is a new decision and a new spec. Since 0.9.0 the CLI holds **one sign-in** with every
  scope (`SCOPES_ALL`) in `credentials.json`; the old `credentials.modify.json` is migrated, never
  revoked (`lib/migrate.ts`, called by the CLI and the skill; spec `../_specs/current/SPEC-GMAIL-API-ONE-SIGN-IN-2026-11-23.md`).
  The library default stays read-only. `logout` without `--yes` only asks: a revoke ends the app's
  whole grant for the user.
- Never log or echo the client secret, refresh token, or attachment ids in error text.
- Config: the CLI resolves one directory, `GMAIL_API_HOME`, else `$XDG_CONFIG_HOME/gmail-api`, else
  `~/.config/gmail-api` (0.10.0; the CLI is published, so no `~/.simt` path may appear in `cli/` or
  `lib/`, and a test enforces it). Our own config stays in `~/.simt/gmail-api/` (workspace
  convention): `deno task cli` sets `GMAIL_API_HOME` to it and `TYPESAFE_ENV_PATH` to
  `~/.simt/typesafe/env`. `client-secret.json` is the Desktop-app OAuth client; `credentials.json`
  the per-mailbox sign-ins (read, labels, drafts). Per-file overrides: `GMAIL_CLIENT_SECRET_PATH`,
  `GMAIL_API_CREDENTIALS`, `GMAIL_API_AUTH_LOG`; `GMAIL_API_CREDENTIALS_MODIFY` is read only by the
  migration. Tests run with `HOME` at a scratch dir and clear all of these.
- Loopback port 8731 is claimed in `~/DEV_PORTS.md`.
- **Do not push, tag, or `deno publish` without explicit go-ahead.** Publishing is by `v*` tag via
  `.github/workflows/publish.yml`. Run the workspace pre-publish leak checklist first.
- Vendor quirks go in `GMAIL_API_NOTES.md`, not in code comments.
- Commit `deno.lock`.
- Every release gets a `CHANGELOG.md` entry before the tag.

## Consumers and vendoring

- The `simt:gmail` skill (`~/.simt-marketplace/plugins/simt/skills/gmail`) **vendors `lib/`** into
  `scripts/lib/` (hosted sandboxes return 403 for jsr.io, so this is permanent) and checks drift with
  `deno task verify-vendor`. After any `lib/` change, run `deno task vendor` in the skill folder and
  update the version line in `scripts/lib/VENDORED.md`. From 0.9.0 the skill uses the same one
  sign-in (`credentials.json`, every scope) and runs the same migration; a read-only sign-in still
  makes the vendored `GmailWriter` fail locally with `InsufficientScopeError` ("Run login.").
- Since 0.4.0 the skill's Gmail logic (body text, thread search, write guards and log) lives in
  `lib/`; the skill keeps only arguments, `~/.simt/gmail-api/` paths, agent rules (date bound,
  `-in:chats`) and output. Keep new Gmail behaviour here, not in the skill. `lib/` must import
  nothing beyond `globToRegExp`, `join`, `resolve`, `dirname` from `@std/path` (the skill shims
  exactly those because hosted sandboxes 403 jsr.io).
- Planned: supplier-paper pipelines in an operator workspace, importing from JSR.
- `skipExisting` (0.2.0) originated as a skill-side workaround; it now lives in `selector()` so the
  double-reporting the skill had to suppress is gone.
