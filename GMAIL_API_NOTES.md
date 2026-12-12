# Gmail API notes — quirks worth knowing

Observed while building and testing this client. Vendor behaviour, not ours.

## OAuth (Desktop-app client, loopback)

- **Testing-mode consent screens expire refresh tokens after 7 days.** If the Google Cloud project's
  OAuth consent screen is in "Testing" (not "Published" / Internal for Workspace), every refresh
  token dies a week after login. Symptom: `refresh_token` request → 400 `invalid_grant`. Publish the
  consent screen (or use an Internal app on Workspace).
- `prompt=consent` is required to reliably get a `refresh_token` on re-login. Without it a returning
  user gets only an access token.
- Google returns the granted `scope` in the token response — store it; a user can untick scopes on
  the consent screen.
- Loopback redirect for Desktop-app clients accepts **any** `127.0.0.1:<port>` — the port does not
  need registering in the console. `localhost` is discouraged; use the IP.
- The mailbox address is available from `users.getProfile` under `gmail.readonly`; no
  `userinfo.email` scope needed.
- `revoke` accepts either token type; revoking the refresh token kills the whole grant.

- **Why a refresh token stops working.** The token endpoint answers `400 invalid_grant` for all
  of these, and its `error_description` rarely says which:
  - the consent screen is in Testing (7 days, above);
  - the account's password was changed (for grants with Gmail scopes);
  - the grant was removed at myaccount.google.com/permissions, or by a Workspace admin;
  - more than 50 refresh tokens exist for one client and account (each login mints one; the
    oldest is revoked);
  - the token went unused for six months.

  An Internal app in its own Workspace has no 7-day limit. A Workspace "Google Cloud session
  control" re-authentication policy applies only to apps that ask for the `cloud-platform`
  scope.
- The token endpoint also answers 429 and 5xx, briefly. Those are not refusals: retry, and keep
  the credential. Treating every non-2xx as revoked turns a passing blip into a forced login.

- **A revoke cancels the whole grant** (checked 2026-11-23 against Google's native-app OAuth
  guide, "Revoking a token"): "Revocation removes all OAuth 2.0 scopes previously granted to a
  project, invalidating any issued access or refresh tokens for all clients registered under that
  project." Revoking one refresh token therefore ends every stored sign-in the user gave the Cloud
  project, in every tool and on every machine. That is why `logout` asks first. Google also
  caps refresh tokens at 100 per Google Account per OAuth client; a new one past the cap silently
  invalidates the oldest.
- An **Internal** app (Workspace) has no refresh-token lifetime: a sign-in ends only by a revoke,
  a password reset, the admin, or the 100-token cap. A sudden loss of every sign-in at once is a
  revoke. Workspace admins see each authorisation and revoke in the Admin console under
  Reporting → Audit and investigation → OAuth log events.

## Messages / threads

- `messages.get?format=full` returns the MIME tree with `body.attachmentId` for parts above a small
  size threshold; tiny parts come inline in `body.data` (base64url) with no `attachmentId`. Both
  shapes can appear in one message.
- **`attachmentId` is ephemeral.** It differs between `messages.get` calls for the same part.
  Fetch-then-use in one pass; never persist it.
- All `data` fields are **base64url** (`-`/`_`), frequently unpadded.
- `snippet` (a body excerpt) is returned even in `format=metadata`. Metadata-only outputs must be
  built field by field, not by spreading the API object.
- Inline images (signatures, tracking pixels) have `Content-Disposition: inline` **and** a
  `Content-ID`. Some senders mark real attachments `inline` without a Content-ID — hence the
  both-conditions rule.
- Forwarded mails attached as `.eml` come through as `message/rfc822` parts with an `attachmentId`
  like any other file.
- `sizeEstimate` on a message is roughly the RFC 822 size; `body.size` on a part is the decoded byte
  count, which matches what `attachments.get` returns.
- Gmail's web UI URLs use `FMfcgz…` tokens for threads in the new UI; these are **not** API ids and
  cannot be converted client-side. Legacy `#inbox/<16-hex>` URLs are API ids.
- `messages.list` `q` uses full Gmail search syntax. `label:` takes the label's **name as search
  spells it**: lower case, with `/` and spaces written as `-`, so `a/b c` is `label:a-b-c`. The
  organiser lists label members this way. (Ids go in the separate `labelIds` parameter.) Drafts
  appear in `messages.list` unless excluded with `-in:draft`.
- **Check thread size with one listing pass, not a read per thread.** Every `messages.list` entry
  carries its `threadId`, so listing the whole mailbox (5 units a page of 500) counts messages per
  thread far more cheaply than a `threads.get` (10 units) per candidate.
- Attachments larger than ~25 MB are Drive links in the body, not MIME parts.

## Quotas

- 250 quota units/user/second. `messages.get` = 5 units, `attachments.get` = 5, `messages.list` = 5,
  `threads.get` = 10. A thread fetch with N files costs ~10 + 5N.
- **The ceiling that binds is units per user per minute, and it is lower than the documented
  figure suggests.** In calibration on one mailbox about 30 units a second held and 50 was refused
  ("Units per minute per user"). Metadata reads topped out near 6 a second whatever the
  concurrency, because round-trip latency rose in step: extra requests in flight only queue
  server-side. Past the ceiling every retry is refused too and a run collapses, so pace by units,
  not concurrency. The organiser reads 4 messages a second and reports its quota retries.

## Writes (labels, drafts) — probed 2026-09-22 under `gmail.modify` + `gmail.compose`

- Creating label `a/b/c` creates **only the leaf**. Parents are not created; the UI shows the leaf
  nested but `a` and `a/b` cannot be searched or applied. Create prefixes in order yourself.
- `labels.create` on an existing name → 409 `Label name exists or conflicts`.
- `messages.modify` returns the message with updated `labelIds`; `messages.batchModify` returns
  **204 with an empty body** (no per-message result). Max 1000 ids per call.
- `TRASH` **can** be added via `messages.modify` (it trashes the message); `untrash` restores. So
  `gmail.modify` reaches trash through the label path — guard system labels in code.
- `gmail.labels` cannot apply a label to a message; `gmail.modify` is the least privilege that can.
- `gmail.compose` permits `drafts.create/update/delete` **and** `drafts.send`. Not implementing send
  is the only thing stopping it.
- Provenance headers (observed 2026-10-04): Gmail's `format: "full"` returns every header in
  message order, newest first. The topmost `Authentication-Results` and
  `ARC-Authentication-Results` (`i=1`) are both written by `mx.google.com` and carry the same
  verdicts; the DMARC policy only appears in Google's comment (`dmarc=pass (p=NONE sp=NONE
  dis=NONE)`), not as a property. `Return-Path` can appear twice (Google repeats it).
  Mail sent through a bulk provider passes DMARC through DKIM alignment while SPF passes for
  the provider's bounce domain, so a Return-Path on another domain is normal there.
- Bounces (observed 2026-10-05): Gmail's delivery reports are `multipart/report;
  report-type=delivery-status`. The `message/delivery-status` part has no body of its own: the
  per-message fields (`Reporting-MTA`, `Arrival-Date`, `X-Original-Message-ID`) arrive as
  **headers of its child** `text/plain` part, and the per-recipient fields as that child's body.
  The original message's headers come back as a `text/rfc822-headers` part. When sending through a
  "Send mail as" SMTP relay, any relay rejection is reported with the same "your 'Send mail as'
  settings are misconfigured" text (`?p=CustomFromDenied`); the real cause is in
  `Diagnostic-Code`. Some relays write `Final-Recipient` as free text and `Status` as a bare SMTP
  code (`550`).
- `format: "raw"` returns the whole RFC 5322 message base64url-encoded in `raw`, with no `payload`.
- Drafts with attachments (probed 2026-10-02): the plain JSON `POST /drafts` with `message.raw`
  accepted 5, 10 and 20 MB random-byte attachments (~5 s, ~9 s, ~16 s), so the
  `/upload/…?uploadType=multipart` endpoint is not needed under the 25 MB send limit. Gmail
  parses RFC 2231 `filename*=UTF-8''…` back into the plain filename, and `attachments.get` on
  the draft's message returns the exact bytes sent.
- **Draft From** (checked live 2026-12-11, one draft, never sent): `drafts.create` with a
  `From:` header naming a verified send-as alias keeps it. It read back from `drafts.get` as
  written, display name included, with only the `DRAFT` label. A `From:` that is not a send-as
  address was **not** tested; the library refuses one before writing (`UnknownSendAsError`).
- **`Delivered-To` order:** Gmail returns headers newest first, so the topmost `Delivered-To` is the
  address this mailbox received the message at. For mail forwarded in from an outside domain, that
  is a send-as alias of the mailbox, while the address the sender actually wrote to sits in a lower
  `Delivered-To`. Gmail's own compose window appears to choose the reply From from that topmost
  line: on one such forwarded invoice it offered the alias the mailbox received at, not the default
  or the alias on the invoice's domain. `chooseFrom` never takes an exact match from
  `Delivered-To`, and never uses its topmost line at all.
- `users.settings.sendAs.list` gives every send-as address with `displayName`, `signature`,
  `isDefault` and `isPrimary`. The primary (sign-in) address need not be the default.
- Forwards (observed 2026-11-12, one forward written by Gmail's web Forward, read with
  `read --headers`): the forward carries `In-Reply-To` set to the original's `Message-ID` and
  `References` ending with that same id, and it stays in the **original's thread** (its
  `threadId` is the original's, not its own). Header order: `MIME-Version`, `Date`,
  `References`, `In-Reply-To`, `Message-ID`, `Subject`, `From`, `To`, `Content-Type`. Subject
  prefix `Fwd:`. The body starts the forwarded block with `---------- Forwarded message ---------`
  (ten dashes before, nine after), then `From:`, `Date:`, `Subject:` and `To:` lines (`Cc:` when
  the original had one), a blank line, and the original's text unprefixed. Files travel as
  ordinary attachments in `multipart/mixed`. `forwardDraft` copies this threading. Also seen: a
  search on `subject:Fwd` matches replies in a forwarded thread (`Re: Fwd: …`); anchor on the
  prefix to find true forwards.
- `drafts.update` (`PUT /drafts/{id}`) replaces the draft's whole message: anything not in the
  new `raw` is gone, so an edit must rebuild every header and carry every file. The draft id
  stays; the message id changes on every update, which is what `updateDraft` uses to detect an
  edit made in Gmail meanwhile. `drafts.get` with `format=full` returns the message like
  `messages.get`. The API's part schema allows a file's bytes inline in `body.data` with no
  `attachmentId`; not seen on a draft yet, but `carryAttachments` carries both forms so an edit
  cannot drop one.
- Quota exhaustion arrives as HTTP 403 with reason `rateLimitExceeded`, not 429. Permission failures
  are also 403 (`insufficientPermissions`); branch on `GmailApiError.reason`. Quota windows are per
  minute, so backoff under ~8 s cannot outlive one; the organiser's quota retries start at 8 s.
  Metadata reads throttle at ~6/s regardless of concurrency (see Quotas).

## Senders and lists (observed while calibrating the organiser)

- **Never read addresses out of a display name.** `From` headers carry things like
  `"'no-reply@vendor.example' via redirect" <real@sender.example>` and
  `"jo jo@old.example" <jo@new.example>`. Reading every address in the header promotes that free
  text to a sender. `senderOf` reads only the angle brackets.
- **Auto-replies inflate a sent-mail corpus.** Vacation responders are sent mail too; in
  calibration on one mailbox they were close to a quarter of it, and added domains that genuine
  correspondence never touched. The corpus counts them separately.
- **A public webmail domain confers no trust.** Writing to several people at one provider makes the
  whole domain look known, so a stranger on the same provider inherits that. Trust such domains per
  address only.
- **LISTSERV lists carry neither `List-Post` nor `List-Id`**, only `List-Unsubscribe`, which makes
  them look like newsletters. The return path (`owner-<list>@host`) is what marks them.
- **A Google Group you own rewrites `From` to the group**, so relayed mail appears to come from one
  of your own addresses. The author is in `X-Original-Sender`.
- **A mass mailing signed by a person reads as personal to a model.** The envelope (VERP return
  paths, `List-Unsubscribe`) is the better witness of a campaign than the text.

## Decision-model answers: Noul versus Choice

A Noul answer is a single probability with nothing to redistribute; across identical calls it
moved by under 0.02 in calibration. A Choice answer's confidence measures how peaked the
distribution is across the options offered, so it shifts whenever probability mass moves between
them: the same measurement saw it swing by up to 0.12, enough to flip a label across a threshold.
More options, or richer descriptions of them, lower it further even when the chosen answer
improves. Gate irreversible actions on Noul probabilities; treat Choice confidence as a soft
signal. This is why a choice scheme takes the chosen option and never gates on its confidence.

## Terms read (12 Dec 2026)

The terms this package's use was checked against, as read on 12 Dec 2026, so the next review can
compare:

- Google APIs Terms of Service: https://developers.google.com/terms (no embedded developer
  credentials in open source, §4(b)(1); no permanent copies or databases of API data, §5(e)(1);
  no exposing a user's content to third parties without their explicit opt-in, §5(c); no implied
  endorsement, §6(c)).
- Google API Services User Data Policy:
  https://developers.google.com/terms/api-services-user-data-policy (restricted Gmail scopes,
  Limited Use; apps used only within your own organisation are exempt from the additional
  requirements).
- Workspace API User Data and Developer Policy:
  https://developers.google.com/workspace/workspace-api-user-data-developer-policy.
- Workspace AI Tools Addendum (dated 24 Nov 2026): https://workspace.google.com/terms/ai-tools
  (from 1 Feb 2027 AI-driven access goes through Google's MCP servers; a 30-day limit on derived
  data; no evaluation-dataset building).
- TypeSafe AI, Inc. (organise only): Master Customer Agreement https://typesafe.ai/legal/mca,
  Acceptable Use Policy https://typesafe.ai/legal/acceptable-use-policy, Privacy Policy
  https://typesafe.ai/legal/privacy-policy, Data Processing Addendum
  https://typesafe.ai/data-processing.
- Deno standard library (`@std/*`): MIT.
