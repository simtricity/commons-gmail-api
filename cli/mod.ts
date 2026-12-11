#!/usr/bin/env -S deno run --allow-net --allow-env --allow-read --allow-write --allow-run=open,xdg-open

/**
 * gmail-api from the command line: search and read mail, fetch attachments, check whether an
 * email is genuine, find why one bounced, apply labels and write drafts (reply, reply-all,
 * forward, edit). It never sends, trashes or deletes mail.
 *
 * ```sh
 * deno run --allow-net=gmail.googleapis.com,oauth2.googleapis.com,accounts.google.com,127.0.0.1 \
 *   --allow-read=$HOME/.config/gmail-api --allow-write=$HOME/.config/gmail-api \
 *   --allow-env --allow-run=open,xdg-open \
 *   jsr:@simtricity-commons/gmail-api/cli whoami
 * ```
 *
 * Setup, once:
 * 1. In Google Cloud, enable the Gmail API and create an OAuth client ID of type **Desktop app**.
 * 2. Save its JSON as `client-secret.json` in the config directory (`GMAIL_API_HOME`, else
 *    `$XDG_CONFIG_HOME/gmail-api`, else `~/.config/gmail-api`).
 * 3. Run `login`: one browser consent for read, labels and drafts.
 *
 * Permissions: network to Google's Gmail, OAuth and sign-in hosts plus the loopback address for
 * the sign-in redirect; read and write on the config directory (and on any `--out` directory);
 * environment; and `open`/`xdg-open` to start the browser at `login`.
 *
 * Usage:
 *   gmail-api <command> [options]   (from a checkout: deno task cli <command>)
 *
 * Commands:
 *   login        [--account <email>]              Sign in (browser): one consent for read,
 *                labels and drafts (gmail.readonly, gmail.modify, gmail.compose), stored in
 *                credentials.json. --write is accepted and ignored.
 *   logout       --yes [--account <email>]        Revoke at Google and forget. Without --yes it only
 *                asks "Are you sure?" and exits 1: a revoke ends every sign-in for this app.
 *   whoami                                        Runtime, store, scopes, mailbox — one line each.
 *   accounts     [--default <email>]              List signed-in mailboxes / set default.
 *   search       -q <gmail query> [--max N] [--threads]   Message ids + metadata, or grouped by
 *                thread with --threads. No bodies.
 *   read         --thread <id> | --message <id> [--max-chars N]   Headers + body text (default 8000/msg)
 *                [--headers] every header · [--links] body links, hosts, text/target mismatches.
 *                Always shows a DKIM/SPF/DMARC line with phishing flags.
 *   raw          --message <id> --out <dir>      Save the message as received, <id>.eml (0600)
 *   bounces      [--recipient <addr>] [--days N] [--max N]   Delivery failures, grouped by
 *                recipient, with status, reason and the remote server's words (default 90 days)
 *   attachments list  --thread <id> | --message <id>
 *   attachments fetch --thread <id> | --message <id> --out <dir>
 *                [--include <glob>]... [--filename <exact>]... [--inline] [--max-bytes N]
 *                [--skip-existing [dir]] [--dry-run]
 *
 *   Writes (need the modify and compose scopes `login` grants; never send, trash or delete):
 *   labels                                        List labels with ids
 *   label create <name>                           Create (nested "a/b/c" creates parents); idempotent
 *   label apply  <name> --ids a,b,c [--threads] [--apply]   Dry run unless --apply; max 25 ids
 *   label remove <name> --ids a,b,c [--threads] [--apply]   System labels refused
 *   draft create --to a@b --subject S --body TEXT | --reply-to <messageId> --body TEXT
 *                [--body-file <path>] [--html-file <path>] [--cc a@b]... [--bcc a@b]...
 *                [--attach <path>]...   (attachments total ≤ 25 MB)
 *                Replies quote the original (--no-quote to leave it out); --reply-all adds
 *                everyone on the original but you; --signature adds your send-as signature.
 *                Creates a draft only. Applied writes append to <config dir>/writes.log
 *   draft forward --message <id> --to a@b [--cc a@b]... [--bcc a@b]... [--body TEXT]
 *                [--body-file <path>] [--html-file <path>] [--files all|none|a.pdf,b.xlsx]
 *                [--signature]   Forwards as Gmail does (Fwd:, the original's thread and
 *                files); inline images are reported, not carried. Creates a draft only.
 *   draft update --draft <draftId> [--body TEXT | --body-file <path>] [--html-file <path>]
 *                [--subject S] [--to a@b]... [--cc a@b]... [--bcc a@b]... [--attach <path>]...
 *                [--remove a.pdf,b.xlsx] [--no-quote] [--signature] [--expect-message <msgId>]
 *                Anything not given is kept: recipients, subject, thread, body, files. Refuses
 *                drafts with inline images and drafts edited elsewhere since they were read.
 *   Every draft verb takes --from <addr> (one of the mailbox's send-as addresses). Without it a
 *                reply or forward is written from the address nearest to the one the mail was
 *                sent to (your last message in the thread, the address itself, or your address on
 *                its domain), a new draft from the default, and an update keeps its From.
 *   drafts       [--max N] [-q <query>]          List drafts: id, subject, To, date
 *   sendas                                        The addresses this mailbox can write from
 *
 *   organise <verb> ...                           From a checkout only (`deno task cli organise`):
 *                sort a mailbox into labels with a decision model. Not in the published CLI yet.
 *
 * Global options:
 *   --account <email>   Mailbox to act as (default: the store's default)
 *   --json              Machine-readable output
 *   -h, --help
 *
 * Environment:
 *   GMAIL_API_HOME             config dir; default $XDG_CONFIG_HOME/gmail-api, else ~/.config/gmail-api
 *   GMAIL_CLIENT_SECRET_PATH   default <config dir>/client-secret.json
 *   GMAIL_API_CREDENTIALS      default <config dir>/credentials.json
 *   GMAIL_API_CREDENTIALS_MODIFY  read only to migrate the old write sign-in (deprecated)
 *   GMAIL_API_LOOPBACK_PORT    default 8731
 *   GMAIL_NO_BROWSER=1         print the auth URL instead of opening a browser
 *   GMAIL_API_AUTH_LOG         default <config dir>/auth.log (sign-in events, never tokens)
 */

import { parseArgs } from "@std/cli/parse-args";
import * as commands from "./commands.ts";

/** What a checkout adds to the published CLI. */
export interface CliExtras {
  /** The organise verbs: run with the arguments minus `organise`, resolve to the exit code. */
  organise?: (argv: string[]) => Promise<number>;
}

/**
 * Run the CLI on `argv`. The published entry runs it as is; a checkout (`cli/checkout.ts`) adds the
 * organise verbs through `extras`. Exits the process with the command's code.
 */
export async function main(argv: string[], extras: CliExtras = {}): Promise<void> {
  const args = parseArgs(argv, {
    // --skip-existing takes an optional dir; bare flag parses as "" → use --out
    string: [
      "account",
      "default",
      "q",
      "thread",
      "message",
      "out",
      "max",
      "max-bytes",
      "skip-existing",
      "ids",
      "subject",
      "body",
      "reply-to",
      "max-chars",
      "body-file",
      "recipient",
      "days",
      "html-file",
      "files",
      "draft",
      "remove",
      "expect-message",
      "from",
    ],
    collect: ["include", "filename", "to", "cc", "bcc", "attach"],
    boolean: [
      "help",
      "json",
      "inline",
      "dry-run",
      "write",
      "apply",
      "threads",
      "headers",
      "links",
      "quote",
      "reply-all",
      "signature",
      "yes",
    ],
    negatable: ["quote"],
    default: { quote: true },
    alias: { h: "help" },
  });

  const [command, sub] = args._.map(String);

  // One sign-in since 0.9.0: move the old write sign-in across before anything loads a credential.
  await commands.migrateFromEnv();

  // organise has its own verbs, options and exit codes; it parses the arguments itself. It is not in
  // the published CLI yet (it drives Gmail with a model, which waits on Google's rules for AI agents):
  // a checkout passes it in (cli/checkout.ts), and this file never imports it.
  if (command === "organise") {
    if (!extras.organise) {
      console.error(
        'error: unknown command organise: it is not in the published CLI yet (README, "Command line from JSR").',
      );
      Deno.exit(1);
    }
    const at = argv.indexOf("organise");
    Deno.exit(await extras.organise([...argv.slice(0, at), ...argv.slice(at + 1)]));
  }

  function usage(): void {
    console.log(`gmail-api — Gmail from the terminal: read, labels and drafts; never sends

Usage: deno task cli <command> [options]

Commands:
  login        [--account <email>]              Sign in via browser: read, labels and drafts in one consent
  labels                                        List labels with ids
  label create <name>                           Create label (parents too); idempotent   [write]
  label apply|remove <name> --ids a,b,c [--threads] [--apply]   Dry run unless --apply   [write]
  draft create --to <a> --subject <s> --body <t> | --reply-to <msgId> --body <t>        [write]
               [--body-file <path>] (instead of --body) [--html-file <path>] (HTML body)
               [--cc <a>]... [--bcc <a>]... [--attach <path>]... (total ≤ 25 MB)
               replies: quoted by default [--no-quote]; [--reply-all] everyone but you
               [--signature] your send-as signature, above the quote
  draft forward --message <id> --to <a> [--cc <a>]... [--bcc <a>]... [--body <t>]       [write]
               [--files all|none|<name>,<name>] (default all) [--signature]
  draft update --draft <id> [--body <t>] [--subject <s>] [--to|--cc|--bcc <a>]...     [write]
               [--attach <path>]... [--remove <name>,<name>] [--no-quote] [--signature]
               [--expect-message <msgId>]   anything not given is kept
  draft …      --from <addr> on create, forward and update: a send-as address. Without it a reply
               comes from the address nearest the one it was sent to; an update keeps its From
  drafts       [--max N] [-q <query>]          List drafts (newest first; default 20)
  sendas                                        The addresses this mailbox can write from
  logout       --yes [--account <email>]        Revoke at Google and forget. Without --yes it only
               asks "Are you sure?" and exits 1: a revoke ends every sign-in for this app
  whoami                                        Runtime, store, scopes, mailbox
  accounts     [--default <email>]              List mailboxes / set default
  search       -q <gmail query> [--max N] [--threads]   Ids + metadata (grouped by thread with --threads)
  read         --thread <id> | --message <id> [--max-chars N]   Headers + body text + auth line
               [--headers] every header   [--links] body links, host counts, text/target mismatches
  raw          --message <id> --out <dir>     Save the message as received (<id>.eml) for forensics
  bounces      [--recipient <addr>] [--days N] [--max N]   Delivery failures by recipient (90 days)
  attachments list  --thread <id> | --message <id>
  attachments fetch --thread <id> | --message <id> --out <dir>
               [--include <glob>]... [--filename <exact>]... [--inline]
               [--max-bytes N] [--skip-existing [dir]] [--dry-run]
               --skip-existing: don't re-download files already in dir (default --out),
               matched on name + size, confirmed against a prior manifest.json
${
      extras.organise
        ? "  organise     <verb> [options]               Sort a mailbox into labels; organise --help\n"
        : ""
    }
Options:
  --account <email>   Mailbox to act as (default: store default)
  --json              Machine-readable output
  -h, --help          This help

Env: GMAIL_API_HOME, GMAIL_CLIENT_SECRET_PATH, GMAIL_API_CREDENTIALS, GMAIL_API_CREDENTIALS_MODIFY, GMAIL_API_LOOPBACK_PORT, GMAIL_NO_BROWSER, GMAIL_API_AUTH_LOG`);
  }

  if (!command || args.help) {
    usage();
    Deno.exit(command ? 0 : 1);
  }

  // One sign-in since 0.9.0: --write is accepted and ignored.
  if (args.write) console.error(commands.WRITE_FLAG_IGNORED);
  const ctx = commands.contextFromEnv({ account: args.account, json: args.json });

  try {
    switch (command) {
      case "login":
        await commands.login(ctx);
        break;
      case "logout": {
        const code = await commands.logout(ctx, { yes: args.yes });
        if (code) Deno.exit(code);
        break;
      }
      case "whoami":
        await commands.whoami(ctx);
        break;
      case "accounts":
        await commands.accounts(ctx, { setDefault: args.default });
        break;
      case "search":
        if (!args.q) throw new Error("search needs -q <gmail query>");
        await (args.threads ? commands.searchByThread : commands.search)(ctx, {
          q: args.q,
          max: args.max ? Number(args.max) : 20,
        });
        break;
      case "attachments": {
        const target = { thread: args.thread, message: args.message };
        if (sub === "list") {
          await commands.attachmentsList(ctx, target);
        } else if (sub === "fetch") {
          if (!args.out) throw new Error("attachments fetch needs --out <dir>");
          // `collect` yields undefined, not [], when the flag is absent.
          const include = ((args.include ?? []) as string[]).map(String);
          const filenames = ((args.filename ?? []) as string[]).map(String);
          await commands.attachmentsFetch(ctx, target, {
            outDir: args.out,
            include: include.length ? include : undefined,
            filenames: filenames.length ? filenames : undefined,
            includeInline: args.inline,
            maxBytes: args["max-bytes"] ? Number(args["max-bytes"]) : undefined,
            skipExisting: args["skip-existing"] === undefined
              ? undefined
              : (args["skip-existing"] || true),
            dryRun: args["dry-run"],
          });
        } else {
          throw new Error("attachments needs a subcommand: list | fetch");
        }
        break;
      }
      case "read":
        await commands.read(ctx, { thread: args.thread, message: args.message }, {
          maxChars: args["max-chars"] ? Number(args["max-chars"]) : 8000,
          headers: args.headers,
          links: args.links,
        });
        break;
      case "bounces":
        await commands.bounces(ctx, {
          recipient: args.recipient,
          days: args.days ? Number(args.days) : undefined,
          max: args.max ? Number(args.max) : undefined,
        });
        break;
      case "raw":
        if (!args.message) throw new Error("raw needs --message <id>");
        if (!args.out) throw new Error("raw needs --out <dir>");
        await commands.raw(ctx, { message: args.message, outDir: args.out });
        break;
      case "labels":
        await commands.labels(ctx);
        break;
      case "label": {
        const name = args._[2] !== undefined ? String(args._[2]) : undefined;
        if (!name) throw new Error("label <create|apply|remove> <name>");
        if (sub === "create") {
          await commands.labelCreate(ctx, name);
        } else if (sub === "apply" || sub === "remove") {
          await commands.labelApply(ctx, {
            name,
            ids: String(args.ids ?? "").split(",").map((x) => x.trim()).filter(Boolean),
            remove: sub === "remove",
            threads: args.threads,
            apply: args.apply,
          });
        } else {
          throw new Error("label needs a subcommand: create | apply | remove");
        }
        break;
      }
      case "draft":
        if (sub === "forward") {
          if (!args.message) throw new Error("draft forward needs --message <id>");
          if (!(args.to as string[] | undefined)?.length) {
            throw new Error("draft forward needs --to");
          }
          if (args.body && args["body-file"]) {
            throw new Error("give --body or --body-file, not both");
          }
          const files = args.files === undefined || args.files === "all"
            ? "all" as const
            : args.files === "none"
            ? "none" as const
            : String(args.files).split(",").map((x) => x.trim()).filter(Boolean);
          await commands.draftForward(ctx, {
            message: args.message,
            to: (args.to as string[]).map(String),
            cc: (args.cc as string[] | undefined)?.map(String),
            bcc: (args.bcc as string[] | undefined)?.map(String),
            text: args.body ??
              (args["body-file"] ? await Deno.readTextFile(args["body-file"]) : undefined),
            html: args["html-file"] ? await Deno.readTextFile(args["html-file"]) : undefined,
            files,
            signature: args.signature,
            from: args.from,
          });
          break;
        }
        if (sub === "update") {
          if (!args.draft) throw new Error("draft update needs --draft <draftId>");
          if (args.body && args["body-file"]) {
            throw new Error("give --body or --body-file, not both");
          }
          const list = (k: "to" | "cc" | "bcc") => (args[k] as string[] | undefined)?.map(String);
          await commands.draftUpdate(ctx, {
            draftId: args.draft,
            to: list("to"),
            cc: list("cc"),
            bcc: list("bcc"),
            subject: args.subject,
            text: args.body ??
              (args["body-file"] ? await Deno.readTextFile(args["body-file"]) : undefined),
            html: args["html-file"] ? await Deno.readTextFile(args["html-file"]) : undefined,
            attach: (args.attach as string[] | undefined)?.map(String),
            remove: args.remove
              ? String(args.remove).split(",").map((x) => x.trim()).filter(Boolean)
              : undefined,
            // --no-quote only matters when the body is rebuilt
            quote: args.quote,
            // absent means "as the draft had it", which a boolean flag's false cannot say
            signature: argv.includes("--signature") ? true : undefined,
            expectMessageId: args["expect-message"],
            from: args.from,
          });
          break;
        }
        if (sub !== "create") {
          throw new Error("draft needs a subcommand: create | forward | update");
        }
        if (!args.body && !args["body-file"]) {
          throw new Error("draft create needs --body <text> or --body-file <path>");
        }
        if (args.body && args["body-file"]) throw new Error("give --body or --body-file, not both");
        if (args["reply-all"] && !args["reply-to"]) {
          throw new Error("--reply-all needs --reply-to <messageId>");
        }
        await commands.draftCreate(ctx, {
          to: (args.to as string[] | undefined)?.map(String),
          cc: (args.cc as string[] | undefined)?.map(String),
          bcc: (args.bcc as string[] | undefined)?.map(String),
          subject: args.subject,
          text: args.body ?? await Deno.readTextFile(args["body-file"]!),
          html: args["html-file"] ? await Deno.readTextFile(args["html-file"]) : undefined,
          replyTo: args["reply-to"],
          replyAll: args["reply-all"],
          quote: args.quote,
          signature: args.signature,
          from: args.from,
          attach: (args.attach as string[] | undefined)?.map(String),
        });
        break;
      case "sendas":
        await commands.sendas(ctx);
        break;
      case "drafts":
        await commands.drafts(ctx, {
          max: args.max ? Number(args.max) : undefined,
          q: args.q,
        });
        break;
      default:
        usage();
        Deno.exit(1);
    }
  } catch (e) {
    console.error(`error: ${commands.errorText(ctx, e)}`);
    Deno.exit(1);
  }
}

if (import.meta.main) await main(Deno.args);
