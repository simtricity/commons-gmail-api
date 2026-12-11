/**
 * Which of the account holder's send-as addresses a draft comes from. One pure function, no
 * client and no network, so every writer (create, forward, update) chooses the same way and the
 * rules can be tested on headers alone.
 * @module
 */

import { UnknownSendAsError } from "./errors.ts";
import { orgDomain } from "./headers.ts";
import { bareAddress, splitAddresses } from "./recipients.ts";
import type { HeaderLine } from "./headers.ts";
import type { SendAs } from "./types.ts";

/** Why {@link chooseFrom} picked an address. `kept` is the writers' own: an edit keeps its From. */
export type FromReason = "given" | "thread" | "sent-to" | "same-domain" | "default" | "kept";

/** A message in the thread, as {@link chooseFrom} needs it: its From and its labels. */
export interface ThreadMessageFrom {
  /** The `From` header as written. */
  from?: string;
  /** Gmail's labels on the message; `DRAFT`, `TRASH` and `SPAM` ones are never used. */
  labelIds?: string[];
}

/** What {@link chooseFrom} decides from. */
export interface ChooseFromInput {
  /** The address asked for (`--from`). Must be a send-as address, or the choice is refused. */
  given?: string;
  /** The mailbox's send-as addresses (`GmailClient.listSendAs()`). */
  sendAs: SendAs[];
  /** The mailbox's primary (sign-in) address; its `Delivered-To` lines are never a recipient. */
  primary?: string;
  /** The headers of the message being answered or forwarded, in Gmail's order (newest first). */
  original?: HeaderLine[];
  /** The thread's messages, oldest first, for the "where did I write from here" rule. */
  thread?: ThreadMessageFrom[];
}

/** The choice: the send-as entry, why it was picked, and for a domain match what it matched. */
export interface FromChoice {
  /** The address, bare. Absent only when the mailbox lists no send-as at all. */
  address?: string;
  /** The display name from the send-as entry, if it has one. */
  displayName?: string;
  /** Which rule chose it. */
  reason: FromReason;
  /** For `sent-to` and `same-domain`: the recipient address the choice came from. */
  matched?: string;
  /** For `same-domain`: whether the domains matched exactly or only as organisations. */
  matchedBy?: "domain" | "org-domain";
}

/** Labels that mean a message was not sent by the account holder as it stands. */
const NOT_SENT = new Set(["DRAFT", "TRASH", "SPAM"]);
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);
const localOf = (address: string) => address.slice(0, address.lastIndexOf("@"));

/** Every address in the named headers, in header order. */
function addressesIn(headers: HeaderLine[], name: string): string[] {
  return headers
    .filter((h) => h.name.toLowerCase() === name.toLowerCase())
    .flatMap((h) => splitAddresses(h.value).map(bareAddress))
    .filter((a) => a.includes("@"));
}

/**
 * Choose the From address for a draft. First rule that matches wins:
 *
 * 1. `given`: it must be a send-as address, else {@link UnknownSendAsError}. Never a fallback.
 * 2. `thread`: the From of the account holder's latest **sent** message in the thread (drafts,
 *    trash and spam are skipped), when that address is still a send-as address.
 * 3. `sent-to`: the first send-as address in the original's `To`, then `Cc`. Never `Delivered-To`:
 *    the topmost one is the mailbox's own delivery address, itself often a send-as alias.
 * 4. `same-domain`: the first send-as address on a recipient's domain. Recipients are `To`, `Cc`,
 *    then every `Delivered-To` except the topmost and except the primary address. A send-as
 *    address with the recipient's local part wins on that domain, else the first in list order.
 *    Exact domains are tried before organisational ones (`billing.example.org` → `example.org`).
 * 5. `default`: the default send-as, else the primary one.
 *
 * With no `original` (a new draft) only rules 1 and 5 apply.
 */
export function chooseFrom(input: ChooseFromInput): FromChoice {
  const byAddress = new Map(input.sendAs.map((s) => [bareAddress(s.sendAsEmail), s]));
  const pick = (address: string, rest: Omit<FromChoice, "address" | "displayName">): FromChoice => {
    const s = byAddress.get(address);
    return { address, displayName: s?.displayName || undefined, ...rest };
  };

  if (input.given !== undefined) {
    const want = bareAddress(input.given);
    if (!byAddress.has(want)) throw new UnknownSendAsError(input.given, [...byAddress.keys()]);
    return pick(want, { reason: "given" });
  }

  for (const m of [...(input.thread ?? [])].reverse()) {
    if (m.labelIds?.some((l) => NOT_SENT.has(l))) continue;
    const from = m.from ? bareAddress(m.from) : "";
    if (from && byAddress.has(from)) return pick(from, { reason: "thread" });
  }

  const headers = input.original ?? [];
  if (input.original) {
    const toCc = [...addressesIn(headers, "To"), ...addressesIn(headers, "Cc")];
    const exact = toCc.find((a) => byAddress.has(a));
    if (exact) return pick(exact, { reason: "sent-to", matched: exact });

    const primary = input.primary ? bareAddress(input.primary) : undefined;
    const delivered = addressesIn(headers, "Delivered-To").slice(1).filter((a) => a !== primary);
    const recipients = [...toCc, ...delivered];
    const own = [...byAddress.keys()];
    for (
      const [matchedBy, key] of [["domain", domainOf], [
        "org-domain",
        (a: string) => orgDomain(domainOf(a)),
      ]] as const
    ) {
      for (const r of recipients) {
        const same = own.filter((a) => key(a) === key(r));
        if (!same.length) continue;
        const address = same.find((a) => localOf(a) === localOf(r)) ?? same[0];
        return pick(address, { reason: "same-domain", matched: r, matchedBy });
      }
    }
  }

  const def = input.sendAs.find((s) => s.isDefault) ?? input.sendAs.find((s) => s.isPrimary);
  return def ? pick(bareAddress(def.sendAsEmail), { reason: "default" }) : { reason: "default" };
}
