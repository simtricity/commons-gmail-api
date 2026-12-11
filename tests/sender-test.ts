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
import { fromBase64Url, readRaw, textOf } from "./mime-read.ts";
import { FakeGmail, type FixtureMessage, OWNER } from "./replies-fake.ts";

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

// ── Every writer chooses its From (create, forward, update) ─────────────────

const MAILBOX_SEND_AS: SendAs[] = [
  { sendAsEmail: OWNER, displayName: "Owner", isPrimary: true },
  {
    sendAsEmail: "alias@home.test",
    displayName: "Owner",
    isDefault: true,
    signature: "<b>Default</b>",
  },
  { sendAsEmail: "me@site-a.test", displayName: "Owner A", signature: "<b>Site A</b>" },
  { sendAsEmail: "me@site-b.test", displayName: "Owner B", signature: "<b>Site B</b>" },
];

/** The forwarded-invoice case, on the fake: topmost Delivered-To is the default alias. */
const INVOICE: FixtureMessage = {
  id: "inv",
  threadId: "ti",
  labelIds: ["INBOX"],
  headers: {},
  headerList: [
    ["Delivered-To", "alias@home.test"],
    ["Received", "from forwarder.test"],
    ["Delivered-To", "accounts@site-a.test"],
    ["From", "Billing <billing@supplier.test>"],
    ["To", '"accounts@site-a.test" <accounts@site-a.test>'],
    ["Subject", "Invoice 1"],
    ["Date", "Tue, 1 Dec 2026 09:00:00 +0000"],
    ["Message-ID", "<inv@supplier.test>"],
  ],
  text: "Please pay.",
};

function mailbox(...extra: FixtureMessage[]) {
  const fake = new FakeGmail([INVOICE, ...extra]);
  fake.sendAs = MAILBOX_SEND_AS;
  return fake;
}

const fromOf = (raw: string) => readRaw(raw).headers["from"];

Deno.test("reply: the invoice is answered from the same-domain alias, with that alias's signature", async () => {
  const fake = mailbox();
  const p = await fake.writers().writer.buildDraft({
    replyToMessageId: "inv",
    text: "Paid.",
    signature: true,
  });
  assertEquals(p.from, {
    address: "me@site-a.test",
    displayName: "Owner A",
    reason: "same-domain",
    matched: "accounts@site-a.test",
    matchedBy: "domain",
  });
  assertEquals(fromOf(p.message.raw), "Owner A <me@site-a.test>");
  assert(
    textOf(readRaw(p.message.raw), "text/html")!.includes("<b>Site A</b>"),
    "signature follows From",
  );
});

Deno.test("reply: an own sent message in the thread wins; a wrong draft in the thread is ignored", async () => {
  const sent: FixtureMessage = {
    id: "mine",
    threadId: "ti",
    labelIds: ["SENT"],
    headers: { "From": "Owner B <me@site-b.test>", "To": "billing@supplier.test" },
  };
  const wrongDraft: FixtureMessage = {
    id: "wrong",
    threadId: "ti",
    labelIds: ["DRAFT"],
    headers: { "From": "Owner <alias@home.test>", "To": "billing@supplier.test" },
  };
  const p = await mailbox(sent, wrongDraft).writers().writer.buildDraft({
    replyToMessageId: "inv",
    text: "x",
  });
  assertEquals([p.from.address, p.from.reason], ["me@site-b.test", "thread"]);
  assertEquals(fromOf(p.message.raw), "Owner B <me@site-b.test>");
});

Deno.test("every writer refuses an unknown --from before writing anything", async () => {
  const fake = mailbox();
  const { writer } = fake.writers();
  await writer.createDraft({ to: ["x@away.test"], subject: "s", text: "t" });
  const before = fake.writes().length;
  for (
    const attempt of [
      () =>
        writer.buildDraft({
          to: ["x@away.test"],
          subject: "s",
          text: "t",
          from: "nobody@else.test",
        }),
      () => writer.buildDraft({ replyToMessageId: "inv", text: "t", from: "accounts@site-a.test" }),
      () => writer.buildForward({ messageId: "inv", to: [OWNER], from: "nobody@else.test" }),
      () => writer.buildUpdate({ draftId: "d1", text: "t2", from: "nobody@else.test" }),
    ]
  ) {
    let err: unknown;
    try {
      await attempt();
    } catch (e) {
      err = e;
    }
    assert(err instanceof UnknownSendAsError, String(err));
  }
  assertEquals(fake.writes().length, before, "nothing written");
});

Deno.test("forward: chosen by the same rules; a given --from is used", async () => {
  const fake = mailbox();
  const { writer } = fake.writers();
  const f = await writer.buildForward({ messageId: "inv", to: [OWNER], attachments: "none" });
  assertEquals([f.from.address, f.from.reason], ["me@site-a.test", "same-domain"]);
  assertEquals(fromOf(f.message.raw), "Owner A <me@site-a.test>");
  const g = await writer.buildForward({ messageId: "inv", to: [OWNER], from: "me@site-b.test" });
  assertEquals([g.from.reason, fromOf(g.message.raw)], ["given", "Owner B <me@site-b.test>"]);
});

Deno.test("update keeps the draft's From as written, even one changed by hand; --from replaces it", async () => {
  const fake = mailbox();
  fake.seedDraft("d9", {
    id: "m-d9-1",
    threadId: "t9",
    headers: { "From": "Owner B <me@site-b.test>", "To": "x@away.test", "Subject": "S" },
    html: '<div dir="ltr">old</div><br><div class="gmail_signature"><b>Site B</b></div>',
    text: "old\n\n-- \nSite B",
  });
  const { writer } = fake.writers();
  const kept = await writer.buildUpdate({ draftId: "d9", text: "new" });
  assertEquals([kept.from.address, kept.from.reason], ["me@site-b.test", "kept"]);
  assertEquals(fromOf(kept.message.raw), "Owner B <me@site-b.test>");
  assert(
    textOf(readRaw(kept.message.raw), "text/html")!.includes("<b>Site B</b>"),
    "the kept From's signature",
  );

  const moved = await writer.buildUpdate({ draftId: "d9", text: "new", from: "me@site-a.test" });
  assertEquals([moved.from.reason, fromOf(moved.message.raw)], [
    "given",
    "Owner A <me@site-a.test>",
  ]);
  assert(textOf(readRaw(moved.message.raw), "text/html")!.includes("<b>Site A</b>"));
});

Deno.test("a reply that falls to the default states it: the default From is written explicitly", async () => {
  const fake = mailbox({
    id: "plain",
    threadId: "tp",
    headers: {
      "From": "x@away.test",
      "To": "someone@else.test",
      "Subject": "Hi",
      "Message-ID": "<p@x>",
    },
    text: "hi",
  });
  const p = await fake.writers().writer.buildDraft({
    replyToMessageId: "plain",
    text: "ok",
    quote: false,
  });
  assertEquals([p.from.address, p.from.reason], ["alias@home.test", "default"]);
  assertEquals(fromOf(p.message.raw), "Owner <alias@home.test>");
});

Deno.test("update of a draft with no From of its own writes the default explicitly", async () => {
  const fake = mailbox();
  fake.seedDraft("d8", {
    id: "m-d8-1",
    threadId: "t8",
    headers: { "To": "x@away.test", "Subject": "S" },
    text: "old",
  });
  const p = await fake.writers().writer.buildUpdate({ draftId: "d8", text: "new" });
  assertEquals([p.from.address, p.from.reason], ["alias@home.test", "default"]);
  assertEquals(fromOf(p.message.raw), "Owner <alias@home.test>");
});

Deno.test("guard: the result carries from; the write log holds the reason, never the address", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const log = `${dir}/writes.log`;
    const fake = mailbox();
    const r = await fake.writers(log).guard.createDraft({ replyToMessageId: "inv", text: "Paid." });
    assertEquals([r.from.address, r.from.reason], ["me@site-a.test", "same-domain"]);
    const text = await Deno.readTextFile(log);
    const line = JSON.parse(text.trim());
    assertEquals(line.fromReason, "same-domain");
    assert(!text.includes("site-a") && !text.includes("Owner A"), "no From address in the log");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
