/**
 * Offline tests for choosing a draft's From address. Synthetic addresses only.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  buildRawMessage,
  chooseFrom,
  formatFrom,
  type HeaderLine,
  type SendAs,
  UnknownSendAsError,
} from "../mod.ts";
import { fromBase64Url, readRaw } from "./mime-read.ts";

const SEND_AS: SendAs[] = [
  { sendAsEmail: "me@default.example", displayName: "Me", isDefault: true },
  { sendAsEmail: "me@primary.example", displayName: "Me", isPrimary: true },
  { sendAsEmail: "me@site-a.example", displayName: "Me" },
  { sendAsEmail: "accounts@site-b.example", displayName: "Accounts" },
  { sendAsEmail: "me@site-b.example", displayName: "Me" },
  { sendAsEmail: "me@group.example" },
];
const PRIMARY = "me@primary.example";
const h = (...pairs: [string, string][]): HeaderLine[] =>
  pairs.map(([name, value]) => ({ name, value }));

/** The §2 case: forwarded to the mailbox, sent to a non-alias address on one of the operator's domains. */
const TRAP = h(
  ["Delivered-To", "me@default.example"],
  ["Received", "from forwarder.example"],
  ["Delivered-To", "accounts@site-a.example"],
  ["From", "Billing <billing@supplier.example>"],
  ["To", '"accounts@site-a.example" <accounts@site-a.example>'],
);

Deno.test("the trap: sent to accounts@ on a domain we own, received at the default alias", () => {
  assertEquals(chooseFrom({ sendAs: SEND_AS, primary: PRIMARY, original: TRAP }), {
    address: "me@site-a.example",
    displayName: "Me",
    reason: "same-domain",
    matched: "accounts@site-a.example",
    matchedBy: "domain",
  });
});

Deno.test("rule 1: a given address must be a send-as address; never a fallback", () => {
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, given: "Me <ME@Site-B.example>", original: TRAP }),
    { address: "me@site-b.example", displayName: "Me", reason: "given" },
  );
  const err = assertThrows(
    () => chooseFrom({ sendAs: SEND_AS, given: "accounts@site-a.example" }),
    UnknownSendAsError,
  );
  assertEquals(err.address, "accounts@site-a.example");
  assert(err.known.includes("me@site-a.example"));
});

Deno.test("rule 2: the latest sent message of ours in the thread; drafts, trash and spam never count", () => {
  const thread = [
    { from: "Billing <billing@supplier.example>", labelIds: ["INBOX"] },
    { from: "Me <me@site-b.example>", labelIds: ["SENT"] },
    { from: "Me <me@site-a.example>", labelIds: ["SENT"] },
    { from: "Me <me@default.example>", labelIds: ["DRAFT"] }, // a wrong draft must not poison the next
    { from: "Me <me@group.example>", labelIds: ["SENT", "TRASH"] },
    { from: "Me <me@site-b.example>", labelIds: ["SPAM"] },
  ];
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: TRAP, thread }),
    { address: "me@site-a.example", displayName: "Me", reason: "thread" },
  );
  const gone = [{ from: "Me <me@retired.example>", labelIds: ["SENT"] }];
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, primary: PRIMARY, original: TRAP, thread: gone }).reason,
    "same-domain",
    "an own message from an address no longer in send-as is skipped",
  );
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: TRAP, thread: [thread[3]] }).reason,
    "same-domain",
    "only a draft in the thread: rule 2 does not apply",
  );
});

Deno.test("rule 3: an exact send-as address in To, then Cc, case-insensitive; never Delivered-To", () => {
  const both = h(
    ["Delivered-To", "me@default.example"],
    ["To", "Someone <x@other.example>, ME@SITE-B.EXAMPLE"],
    ["Cc", "me@site-a.example"],
  );
  assertEquals(chooseFrom({ sendAs: SEND_AS, original: both }), {
    address: "me@site-b.example",
    displayName: "Me",
    reason: "sent-to",
    matched: "me@site-b.example",
  });
  const ccOnly = h(["To", "x@other.example"], ["Cc", "me@site-a.example"]);
  assertEquals(chooseFrom({ sendAs: SEND_AS, original: ccOnly }).address, "me@site-a.example");
  const deliveredOnly = h(["Delivered-To", "me@default.example"], ["To", "list@lists.example"]);
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: deliveredOnly }).reason,
    "default",
    "a send-as address in Delivered-To is not an exact match",
  );
});

Deno.test("rule 4: local part preferred; To and Cc before Delivered-To; topmost and primary dropped", () => {
  const local = h(["To", "accounts@site-b.example"]);
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: local }).reason,
    "sent-to",
    "accounts@site-b is itself an alias",
  );
  const local2 = h(["To", "Accounts <accounts@SITE-B.example>, other@nowhere.example"]);
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: local2 }).address,
    "accounts@site-b.example",
  );
  const pickLocal = h(["To", "me@site-b.example.invalid"], ["Cc", "invoices@site-b.example"]);
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: pickLocal }).address,
    "accounts@site-b.example",
    "no local-part match: first on the domain in send-as order",
  );

  const order = h(
    ["Delivered-To", "me@default.example"],
    ["Delivered-To", "ops@site-b.example"],
    ["To", "team@site-a.example"],
  );
  assertEquals(chooseFrom({ sendAs: SEND_AS, original: order }).matched, "team@site-a.example");

  const onlyTopmost = h(["Delivered-To", "x@site-a.example"], ["To", "x@nowhere.example"]);
  assertEquals(chooseFrom({ sendAs: SEND_AS, original: onlyTopmost }).reason, "default");

  const primaryAnywhere = h(
    ["Delivered-To", "y@nowhere.example"],
    ["Delivered-To", "me@primary.example"],
    ["To", "x@nowhere.example"],
  );
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, primary: PRIMARY, original: primaryAnywhere }).reason,
    "default",
    "a Delivered-To equal to the primary address is never a recipient",
  );
  const lower = h(["Delivered-To", "top@nowhere.example"], ["Delivered-To", "x@site-a.example"], [
    "To",
    "x@nowhere.example",
  ]);
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, primary: PRIMARY, original: lower }).matched,
    "x@site-a.example",
  );
});

Deno.test("rule 4: exact domains first, then organisational ones", () => {
  const sub = h(["To", "accounts@billing.site-a.example"]);
  assertEquals(chooseFrom({ sendAs: SEND_AS, original: sub }), {
    address: "me@site-a.example",
    displayName: "Me",
    reason: "same-domain",
    matched: "accounts@billing.site-a.example",
    matchedBy: "org-domain",
  });
  const both = h(["To", "a@billing.site-a.example, b@site-b.example"]);
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: both }).matchedBy,
    "domain",
    "an exact domain anywhere beats an organisational one first in order",
  );
});

Deno.test("rule 5: the default, else the primary; nothing when there is no send-as at all", () => {
  assertEquals(chooseFrom({ sendAs: SEND_AS }), {
    address: "me@default.example",
    displayName: "Me",
    reason: "default",
  });
  assertEquals(
    chooseFrom({ sendAs: SEND_AS.filter((s) => !s.isDefault) }).address,
    "me@primary.example",
  );
  assertEquals(chooseFrom({ sendAs: [] }), { reason: "default" });
  assertEquals(
    chooseFrom({ sendAs: SEND_AS, original: h(["To", "x@nowhere.example"]) }).reason,
    "default",
  );
  assertEquals(
    chooseFrom({ sendAs: [{ sendAsEmail: "a@x.example", isDefault: true }] }),
    { address: "a@x.example", displayName: undefined, reason: "default" },
  );
});

// ── The builder writes From ─────────────────────────────────────────────────

const firstLines = (raw: string) =>
  new TextDecoder().decode(fromBase64Url(raw)).split("\r\n").slice(0, 2);

Deno.test("builder: From is the first header when given, and absent otherwise", () => {
  const base = { to: ["a@away.test"], subject: "S", text: "t" };
  const with_ = buildRawMessage({ ...base, from: "Me <me@site-a.example>" });
  assertEquals(firstLines(with_), ["From: Me <me@site-a.example>", "To: a@away.test"]);
  assertEquals(readRaw(with_).headers["from"], "Me <me@site-a.example>");
  const without = buildRawMessage(base);
  assertEquals(firstLines(without)[0], "To: a@away.test");
  assert(!new TextDecoder().decode(fromBase64Url(without)).includes("\r\nFrom:"));
  assertThrows(
    () => buildRawMessage({ ...base, from: "me@x.example\r\nBcc: spy@x.example" }),
    TypeError,
  );
});

Deno.test("formatFrom: bare, plain, quoted when it has specials, encoded when not ASCII", () => {
  assertEquals(formatFrom("me@x.example"), "me@x.example");
  assertEquals(formatFrom("me@x.example", "  "), "me@x.example");
  assertEquals(formatFrom("me@x.example", "Jo Bloggs"), "Jo Bloggs <me@x.example>");
  assertEquals(
    formatFrom("me@x.example", 'Bloggs, Jo "JB"'),
    '"Bloggs, Jo \\"JB\\"" <me@x.example>',
  );
  assertEquals(formatFrom("me@x.example", "Zoë"), "=?UTF-8?B?Wm/Dqw==?= <me@x.example>");
});
