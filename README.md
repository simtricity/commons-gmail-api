# @simtricity-commons/gmail-api

Typed Deno client and CLI for the Gmail REST API. Loopback OAuth (PKCE) for a Google "Desktop
app" client, one sign-in that grants read, labels and drafts, thread-level attachment download with
a sha256 manifest, replies, forwards and draft edits. It never sends, trashes or deletes mail.

> Unofficial. Not affiliated with or endorsed by Google LLC or TypeSafe AI, Inc. Gmail and Google
> are trademarks of Google LLC. MIT, © Simtricity Limited. Not legal advice: you are responsible
> for complying with the terms in [Terms, data and your responsibilities](#terms-data-and-your-responsibilities).
>
> [Changelog](https://github.com/simtricity/commons-gmail-api/blob/main/CHANGELOG.md) · [Issues](https://github.com/simtricity/commons-gmail-api/issues)

```ts
import {
  fetchThreadAttachments,
  FileTokenStore,
  GmailClient,
  loadClientSecretFile,
} from "@simtricity-commons/gmail-api";

const home = Deno.env.get("HOME")!;
const gmail = await GmailClient.fromStore({
  clientSecret: await loadClientSecretFile(
    `${home}/.simt/gmail-api/client-secret.json`,
  ),
  store: new FileTokenStore({
    path: `${home}/.simt/gmail-api/credentials.json`,
  }),
});

const manifest = await fetchThreadAttachments(gmail, "18c9f0a1b2d3e4f5", {
  outDir: "./out",
  include: "*.pdf",
  skipExisting: true, // name + size match against ./out; nothing downloaded to decide
});
```

## CLI

```bash
deno task cli login                      # browser sign-in: read, labels and drafts in one consent
deno task cli whoami
deno task cli search -q 'from:supplier.example has:attachment newer_than:90d'
deno task cli search -q 'from:supplier.example newer_than:90d' --threads   # grouped by thread
deno task cli read --thread 18c9f0a1b2d3e4f5 --max-chars 4000             # bodies as text
deno task cli attachments list  --thread 18c9f0a1b2d3e4f5
deno task cli attachments fetch --thread 18c9f0a1b2d3e4f5 --out ./july-invoices --include '*.pdf' --include '*.xlsx'
deno task cli attachments fetch --thread 18c9f0a1b2d3e4f5 --out ./july-invoices --skip-existing   # re-run: only what's new
deno task cli logout --yes               # revokes at Google, then deletes locally (asks first without --yes)
```

Add `--json` to any command for machine-readable output. `--account <email>` picks a mailbox when
more than one is signed in.

## Command line from JSR (0.10.0)

The CLI is published with the library, so it runs without a checkout:

```bash
deno run \
  --allow-net=gmail.googleapis.com,oauth2.googleapis.com,accounts.google.com,127.0.0.1 \
  --allow-read=$HOME/.simt/gmail-api --allow-write=$HOME/.simt/gmail-api \
  --allow-env --allow-run=open,xdg-open \
  jsr:@simtricity-commons/gmail-api/cli whoami
```

Those permissions are enough for every command: Google's Gmail, OAuth and sign-in hosts, the
loopback address for the sign-in redirect, the config directory, and `open`/`xdg-open` to start
the browser at `login`. Commands that save files (`attachments fetch --out`, `raw --out`) also need
read and write on that directory. Setup, once: create a Google Cloud OAuth client of type Desktop
app with the Gmail API enabled, save its JSON as `client-secret.json` in the config directory, then
run `login`.

The `organise` verbs are not in the published CLI yet; they run from a checkout
(`deno task cli organise …`).

The config directory is `~/.simt/gmail-api`; set `GMAIL_API_HOME` to use another. The organise
verbs read their model key from `TYPESAFE_API_KEY`, or from the file `TYPESAFE_ENV_PATH` names.

## Is this email genuine? (0.6.0)

```bash
deno task cli read --message 18c9f0a1b2d3e4f5 --links            # auth line + every link
deno task cli read --message 18c9f0a1b2d3e4f5 --headers --json   # all headers, auth, as JSON
deno task cli raw  --message 18c9f0a1b2d3e4f5 --out ./evidence   # the .eml exactly as received
```

```ts
import { authSummary, messageLinks } from "@simtricity-commons/gmail-api";

const msg = await gmail.getMessage(id, "full");
const auth = authSummary(msg); // { dkim, spf, dmarc, flags: [...warnings], notes: [...context] }
const { hosts, mismatches } = messageLinks(msg); // where the links really go
```

`auth` comes from the topmost `Authentication-Results` added by Gmail's receiving server, so a
sender cannot fake it with a header of their own. Empty `flags` means DKIM aligned with `From`,
DMARC passed and Reply-To stays on the sender's domain. It does not prove the sender is honest,
only that the mail is really from the domain it claims.

## Why did my email bounce? (0.6.0)

```bash
deno task cli read --message <bounce-id>                         # who failed, status, reason, original
deno task cli bounces --recipient someone@example.com --days 365  # that address's bounce history
```

A relay that says "not sending to previously bounced email" (`reason: "suppressed"`) is
refusing because an earlier message to the same address failed; `bounces --recipient` finds
that first failure and the remote server's reason. Gmail words any rejection by a "Send mail
as" relay as a misconfigured alias, so read the relay's own diagnostic rather than Gmail's text.

## What the sign-in can do (0.9.0: one sign-in)

Since 0.9.0 the CLI asks for one consent covering every scope the package uses:
`gmail.readonly`, `gmail.modify` (labels) and `gmail.compose` (drafts), stored in
`credentials.json`. Those Google scopes allow more than this package does: `gmail.modify` can trash
mail and `gmail.compose` can send it. The code never does either. Writes exist only on
`GmailWriter` and `GuardedWriter`, every write checks the granted scope locally first, and there is
no send, trash or delete method anywhere in the package. The library's own `loginInteractive` still
defaults to read-only; pass `SCOPES_ALL` to widen it.

Upgrading from 0.3–0.8, which kept the write sign-in in `credentials.modify.json`: the first CLI
command after the upgrade moves it into `credentials.json` (with a backup), renames the old file
and leaves a note in its place. Nothing is revoked and no new consent is needed.

The move is the library's `migrateSplitCredentials({ path, legacyPath, now? })`, so any tool
holding the same two files can run it: paths are passed in, it makes no network call and never
revokes, and it returns `{ migrated, accounts, backup?, renamedTo?, tombstone?, warning? }`. A
legacy file that is not valid JSON is left untouched and reported in `warning`, never thrown.

`appendAuthLog(path, event, extra?)` writes one sign-in event (login, logout, refresh retry or
failure; never a token) as a JSON line, file 0600 and folder 0700, with `extra` fields such as
`grant` or `via`. It is synchronous, so the line lands before a failing process exits, and it
never throws.

`logout` revokes at Google, and a revoke cancels this app's whole grant for you: every saved
sign-in stops working, in every tool. So without `--yes` it only asks "Are you sure?" and exits 1.

```bash
deno task cli login             # one consent: read, labels and drafts
deno task cli whoami            # shows the sign-in's scopes and canWrite; non-zero if not signed in
deno task cli labels
deno task cli label create organiser/2026/review          # creates parents too; idempotent
deno task cli label apply organiser/2026/review --ids 18c9…,18ca…          # dry run
deno task cli label apply organiser/2026/review --ids 18c9…,18ca… --apply  # ≤ 25 ids per call
deno task cli draft create --reply-to 18c9f0a1b2d3e4f5 --body "Thanks, received."
deno task cli draft create --reply-to 18c9f0a1b2d3e4f5 --body-file reply.txt \
  --attach drawing-E-001.pdf --attach drawing-E-002.pdf   # attachments total ≤ 25 MB
```

```ts
import { GmailClient, GmailWriter, FileTokenStore, loadClientSecretFile } from "@simtricity-commons/gmail-api";

const gmail = await GmailClient.fromStore({
  clientSecret: await loadClientSecretFile(`${home}/.simt/gmail-api/client-secret.json`),
  store: new FileTokenStore({ path: `${home}/.simt/gmail-api/credentials.json` }),
});
const w = new GmailWriter(gmail);
const label = await w.ensureLabel("organiser/2026/review");
await w.batchModifyMessages(ids, { addLabelIds: [label.id] }); // chunks at 1000, any length
const draft = await w.createDraft({ replyToMessageId: id, text: "Thanks, received." }); // not sent
await w.createDraft({
  to: ["someone@example.com"],
  subject: "Drawings",
  text: "Both attached.",
  attachments: [{ filename: "drawing.pdf", content: await Deno.readFile("drawing.pdf") }], // bytes in; type from extension
});
```

For agents and interactive tools, wrap the writer in `GuardedWriter`, which is what the CLI and
agent skills built on this package use:

```ts
const g = new GuardedWriter(w, { maxIds: 25, log: { path: `${home}/.simt/gmail-api/writes.log`, via: "my-tool" } });
await g.labelChange({ name: "organiser/2026/review", ids, kind: "thread" });              // dry run: returns the plan
await g.labelChange({ name: "organiser/2026/review", ids, kind: "thread", apply: true }); // writes and logs
```

A bulk job that owns a label prefix (a classifier, say) uses the scoped methods instead. There is
no id cap, but every label it adds or removes must sit under its prefix, system labels are refused,
and the log records a hash of the ids rather than the ids:

```ts
await g.createScopedLabel("sorter/", "sorter/2026/keep");            // parents too; idempotent
const plan = await g.scopedRelabel({                                  // dry run: returns the plan
  prefix: "sorter/", add: "sorter/2026/keep", remove: ["sorter/2026/later"], ids,
});
await g.scopedRelabel({ ...plan, add: "sorter/2026/keep", remove: ["sorter/2026/later"], apply: true });
```

Reading as text: `readMessages(gmail, { threadId })` and `bodyText(msg, { maxChars })`; grouped
search: `searchThreads(gmail, q)`. The library never refuses an unbounded query on its own;
`requireDateBound(q)` is there for callers that want that rule.

Guardrails, in the library: every write checks the granted scope locally and throws
`InsufficientScopeError` before any request; `TRASH`, `SPAM` and `INBOX` are refused in any label
change unless `allowSystem: true`; there is no send, trash or delete method. In the CLI: dry run
unless `--apply`, 25 ids per call, system labels refused outright, and every applied write appends a
JSON line to `~/.simt/gmail-api/writes.log`. Vendor quirks (parents not auto-created, 409 on
duplicates, `TRASH` reachable via modify) are in `GMAIL_API_NOTES.md`.

## Replies, forwards and edits (0.8.0)

Drafts now behave the way Gmail's own compose does. Nothing here can send: every verb writes a
draft for you to review.

```bash
# A reply keeps its thread and quotes the original underneath (--no-quote to leave it out)
deno task cli draft create --reply-to 18c9f0a1b2d3e4f5 --body "Updated quote attached." \
  --attach quote-v2.pdf --reply-all --signature
deno task cli drafts --max 5                                  # id, subject, To, date
deno task cli draft update --draft r-123 --body "Revised: see v3." --attach quote-v3.pdf --remove quote-v2.pdf
deno task cli draft forward --message 18c9f0a1b2d3e4f5 --to colleague@example.com --body "FYI"
```

- **Quoted history.** A reply carries `On <date>, <sender> wrote:` and the original, inside
  Gmail's own quote markup, so Gmail folds it as usual. The quote is the original's text, made
  safe for HTML: none of its HTML, scripts or images come along.
- **Reply-all** (`replyAll: true`) addresses everyone on the original except you: your address
  and every send-as alias are left out, Bcc is never filled in, a given `to` replaces the
  computed one and a given `cc` is added to it.
- **Signature** (`signature: true`) is your send-as signature from Gmail settings, placed above the
  quote. Scripts, styles, event handlers and `javascript:` links are stripped; images are kept.
- **HTML bodies.** `html` is sent as given, with `text` as its plain alternative.
- **Forward** (`forwardDraft`) writes Gmail's forwarded-message block, keeps the original's thread
  and carries its files (`attachments: "all" | "none" | [names]`). Inline images are reported in
  `skippedInline`, not carried. Recipients are yours only.
- **Edit** (`updateDraft`): anything not given is kept: recipients, subject, thread, body and every
  file, byte for byte (the result lists each kept file's sha256). A changed body regenerates the
  quote rather than parsing the old one. Drafts holding inline images are refused
  (`DraftNotEditableError`), and so is a draft edited in Gmail since you read it
  (`DraftChangedError`), so an edit never silently loses anything.

```ts
const g = new GuardedWriter(new GmailWriter(gmail), { log: { path: logPath, via: "my-tool" } });
const r = await g.createDraft({ replyToMessageId: id, text: "Thanks.", replyAll: true, signature: true });
r.recipients; // { to, cc, bcc } exactly as written; also r.quoted, r.signature
await g.updateDraft({ draftId: r.draft.id, text: "Thanks, both attached.", addAttachments: [file] });
await g.forwardDraft({ messageId: id, to: ["colleague@example.com"], text: "FYI" });
const drafts = await gmail.listDrafts({ max: 10 });
```

Files over Gmail's 25 MB limit are refused with `AttachmentLimitError` before anything is
downloaded or written. The write log records recipient counts and file hashes, never addresses
or filenames.

## Which address a draft comes from (0.10.0)

A mailbox with several "Send mail as" addresses (one per organisation, say) needs each reply to come
from the right one. Every draft now chooses its From address, and says which and why:

```bash
deno task cli sendas                                   # the addresses this mailbox can write from
deno task cli draft create --reply-to 18c9f0a1b2d3e4f5 --body "Paid today."
#    From: me@site-a.example (same domain as accounts@site-a.example)
deno task cli draft create --to a@b.example --subject S --body T --from me@site-b.example
```

For a reply or a forward, the first rule that matches wins:

1. `--from <addr>` (`from` in the library). It must be one of the mailbox's send-as addresses,
   or the draft is refused (`UnknownSendAsError`); it never falls back to the default.
2. The address of your own latest **sent** message in the thread. Drafts, trash and spam don't
   count, so a wrong draft can't steer the next one.
3. A send-as address the mail was sent to, in `To` or `Cc`.
4. Your send-as address on the same domain as the address it was sent to (`accounts@site-a…` →
   `me@site-a…`), then on the same organisation's domain. `Delivered-To` is used here only, never
   its topmost line, which is the mailbox's own delivery address and often an alias itself.
5. The default send-as address.

Every draft carries its `From:` header, the default included, so what you open in Gmail is the
address the command reported. A new draft uses `--from` or the default. **`draft update` keeps the draft's From as written**,
including one changed by hand in Gmail, unless `--from` is given. With `--signature`, the signature
is the chosen address's own. The choice is a pure function, `chooseFrom()`, so other tools can use
the same rules; `buildRawMessage({ from })` writes whatever it is given and checks nothing. The
write log records the reason, never the address.

Google is ending "Send mail as" for **personal** Gmail accounts in January 2027. Its notice
says "Gmail-to-Gmail aliases and Google Workspace 'Send as' functionality is not affected", so this
works for Workspace mailboxes.

## Organising a mailbox (0.7.0)

`@simtricity-commons/gmail-api/organise` sorts received mail into labels. Each message is decided
by fixed rules over its envelope (who sent it, through what, whether you have written to them)
together with a decision model's answers to plain-language questions about it. The default scheme
is a triage into `delete`, `defer`, `keep` and `important`, labelled `organiser/<year>/<category>`;
a profile can add schemes of your own, such as one label per project.

It only ever adds and removes labels inside a scheme's own prefix. Nothing is sent, trashed or
deleted, and `apply` is a dry run unless you pass `--apply`.

> **Data leaves your machine.** For each sampled message, organise sends its From, To, Subject and
> Date, whether it is a reply or a list mail, and up to `bodyChars` characters of body text (2,000
> by default), together with your profile's context and questions, to TypeSafe AI, Inc.'s System
> One API in the United States. TypeSafe's terms apply to your key:
> [Master Customer Agreement](https://typesafe.ai/legal/mca),
> [Acceptable Use Policy](https://typesafe.ai/legal/acceptable-use-policy),
> [Privacy Policy](https://typesafe.ai/legal/privacy-policy) and
> [Data Processing Addendum](https://typesafe.ai/data-processing).
>
> - TypeSafe says it does not train on inputs, but it may derive telemetry from them. Zero
>   retention is offered to enterprise customers only.
> - The people who wrote to you are data subjects. Under UK and EU GDPR you are the controller, and
>   TypeSafe processes in the US under the standard contractual clauses in its Data Processing
>   Addendum. Use organise on your own or your organisation's mail, with that in mind.
> - Google's terms: run it only on a mailbox whose owner chose to. Organise's stored findings
>   (answers, decisions, the sent-mail corpus) fall under the Workspace AI Tools Addendum's 30-day
>   limit on derived data, so delete old runs. **From 1 February 2027 organise, an AI-driven tool on
>   the REST API, falls outside that Addendum.** That is why it is not in the published CLI.
> - Model output can be wrong. `apply` is a dry run unless you pass `--apply`, and only labels
>   under the scheme's own prefix change. Email text is untrusted input to the model; that scope
>   limit is the guard.
> - Any other model can be plugged in through the `Judge` interface, under that provider's terms.

From a fresh `login` to a dry run:

```bash
export TYPESAFE_API_KEY=…                           # or any secrets manager that injects it
deno task cli organise whoami                       # grants, model key, profile, data directory
deno task cli organise capture --source sent        # sent-mail metadata: who you write to
deno task cli organise corpus
deno task cli organise sample --run first --query newer_than:30d --size 50
deno task cli organise fetch  --run first
deno task cli organise judge  --run first           # one model call per message
deno task cli organise decide --run first
deno task cli organise apply  --run first           # dry run: the labels it would create and move
```

Then:

- `explain --run first --message <id>` shows the facts and answers behind one decision, and
  `find --run first --find <text>` locates a message by subject or sender.
- `rule --message <id> --is keep [--never delete] [--sender]` records your verdict. Rulings form a
  golden set that `score --run first` checks every later decide against; `--sender` also rules
  everything from that sender.
- `apply --run first --apply` writes the labels. It needs the modify scope, which
  `deno task cli login` grants, and every applied change is logged, ids included, in the run's
  `apply.<scheme>.log`, so it can be undone.
- `reconcile --run first` compares the labels in Gmail with the decisions, and catches a label
  moved by hand.

Every verb takes `--json`, and exits 0 when done, 1 on a usage error, 2 when a grant or the model
key is missing, 3 when `score` finds a critical failure, 4 when `reconcile` finds a mismatch, and
5 when a stage finished with failures (re-run it to resume). `organise --help` lists every option.

State lives in `~/.simt/gmail-api/organise` (`GMAIL_ORGANISE_DATA` to move it): the profile,
rulings, sent-mail capture and one directory per run. With no `profile.json` you get the default
triage; `examples/organise/profile.json` is a starting point. Gmail reads are paced at 4 a second,
within the per-user quota. `examples/organise-triage.ts` drives the same steps from code; the
library reads no environment, so every path, client and key is passed in.

## Terms, data and your responsibilities

You use your own Google Cloud project and OAuth client, so **you** accept Google's terms for the
Gmail API: the [Google APIs Terms of Service](https://developers.google.com/terms), the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy)
and the [Workspace API User Data and Developer Policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy).
This package ships no credentials.

- **Your own mailbox, or your own Workspace organisation's:** that is the intended use.
- **Anyone else's mailboxes:** the Gmail scopes this package uses are restricted. Offering it to
  other people needs Google's OAuth verification, Limited Use compliance, a security assessment and
  a privacy policy. This package provides none of those.

What it stores on your disk:

| File | Holds | Mode |
|---|---|---|
| `credentials.json` | the sign-in (refresh token) | 0600 |
| `auth.log` | sign-in events, never tokens | 0600 |
| `writes.log` | label and draft changes: the mailbox, ids, counts and reasons; never recipients or content | 0600 |
| files you `attachments fetch` | the attachments you asked for, and a `manifest.json` | your default (umask) |
| `<id>.eml` from `raw` | whole messages you asked for | 0600 |
| organise's data directory | sampled envelopes, model answers, decisions, the sent-mail corpus | 0600 |

Keep what a task needs and delete the rest. Google's terms bar keeping permanent copies of API
data or building databases from it.

**Using it from an AI agent.** From 1 February 2027 Google's
[Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) requires access driven
by an AI model to go through Google's MCP servers, not the REST API this package uses. Until then
it is allowed. Read the Addendum before you wire this into an agent.

## Licence and dependencies

MIT, © Simtricity Limited. The only runtime dependency is the Deno standard library (`@std/*`,
MIT). No vendor SDKs.

## Setup

1. Google Cloud Console → APIs & Services → Credentials → **OAuth client ID, type Desktop app** →
   download JSON to `client-secret.json` in the config directory (or point
   `GMAIL_CLIENT_SECRET_PATH` at it). Enable the Gmail API on the project. The config directory is
   `GMAIL_API_HOME`, else `~/.simt/gmail-api`.
2. `deno task cli login`. Loopback callback binds `127.0.0.1:8731` (`GMAIL_API_LOOPBACK_PORT` to
   change). Set `GMAIL_NO_BROWSER=1` on a headless box and open the printed URL yourself.
3. Credentials land in `~/.simt/gmail-api/credentials.json`, mode 0600, one entry per mailbox.
   `GMAIL_API_CREDENTIALS` overrides the path.
4. Sign-in events (logins, logouts, refresh retries and failures, never tokens) are appended to
   `~/.simt/gmail-api/auth.log` (`GMAIL_API_AUTH_LOG` to move it). If a command says the sign-in
   was rejected, `deno task cli whoami` shows when you signed in and the last refresh failure,
   and the log has the history.

## Design notes

- `lib/` never reads env. All paths, ports and secrets are passed in; `cli/` is the only layer that
  consults `Deno.env`.
- `TokenStore` is an interface. `FileTokenStore` is a plain persistent file; callers with a
  TTL/sweep policy or a keychain implement their own.
- Scopes are a login option defaulting to `gmail.readonly`. `GmailClient` only issues GETs; writes
  live on `GmailWriter`, need `SCOPES_WRITE` at login, and are stored in a separate credential file.
- Attachment ids are ephemeral. `listAttachments` output is fetch-then-use; never persist an id.
- Filenames are written as sent (Gmail's `(1)` suffixes included); only path separators and control
  characters are replaced, and collisions get `(2)`, `(3)`….
- `logout --yes` deletes the local credential even if the revoke call fails, and says so. Without
  `--yes` it changes nothing: a revoke ends every sign-in for the app, so it asks first.
