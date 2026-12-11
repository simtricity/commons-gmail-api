/**
 * The CLI's From handling: `--from` passes through, every draft prints its From line, `sendas`
 * lists addresses without signature bodies, and an unknown `--from` fails naming the known ones.
 * Temp HOME only; the CLI's Gmail calls go to the in-memory fake.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  configDir,
  contextFromEnv,
  draftCreate,
  draftForward,
  draftUpdate,
  migrateFromEnv,
  sendas,
} from "../cli/commands.ts";
import { SCOPES_ALL, UnknownSendAsError } from "../mod.ts";
import { FakeGmail, type FixtureMessage, OWNER } from "./replies-fake.ts";
import { readRaw } from "./mime-read.ts";

const PATH_VARS = [
  "GMAIL_API_HOME",
  "XDG_CONFIG_HOME",
  "GMAIL_API_CREDENTIALS",
  "GMAIL_API_CREDENTIALS_MODIFY",
  "GMAIL_CLIENT_SECRET_PATH",
  "GMAIL_API_AUTH_LOG",
] as const;
const REAL = Object.fromEntries(["HOME", ...PATH_VARS].map((k) => [k, Deno.env.get(k)]));
const GUARD_HOME = await Deno.makeTempDir({ prefix: "gmail-cli-from-guard-" });
Deno.env.set("HOME", GUARD_HOME);
for (const k of PATH_VARS) Deno.env.delete(k);

const INVOICE: FixtureMessage = {
  id: "18c9f0a1b2d3e4f5",
  threadId: "18c9f0a1b2d3e4f0",
  labelIds: ["INBOX"],
  headers: {},
  headerList: [
    ["Delivered-To", "alias@home.test"],
    ["Delivered-To", "accounts@site-a.test"],
    ["From", "Billing <billing@supplier.test>"],
    ["To", "accounts@site-a.test"],
    ["Subject", "Invoice 1"],
    ["Message-ID", "<inv@supplier.test>"],
  ],
  text: "Please pay.",
};

/** A temp HOME holding a full sign-in and a client secret; fetch goes to a fake mailbox. */
async function withCli(fn: (fake: FakeGmail, out: string[]) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "gmail-cli-from-" });
  const cfg = `${dir}/.config/gmail-api`;
  await Deno.mkdir(cfg, { recursive: true });
  await Deno.writeTextFile(
    `${cfg}/credentials.json`,
    JSON.stringify({
      version: 1,
      default: OWNER,
      accounts: {
        [OWNER]: {
          email: OWNER,
          refreshToken: "r",
          accessToken: "a",
          accessTokenExpiresAt: "2999-01-01T00:00:00.000Z",
          scope: SCOPES_ALL.join(" "),
          savedAt: "2026-12-11T00:00:00.000Z",
        },
      },
    }),
  );
  await Deno.writeTextFile(
    `${cfg}/client-secret.json`,
    JSON.stringify({ installed: { client_id: "id", client_secret: "s" } }),
  );
  const fake = new FakeGmail([INVOICE]);
  fake.sendAs = [
    { sendAsEmail: OWNER, displayName: "Owner", isPrimary: true },
    { sendAsEmail: "alias@home.test", isDefault: true, signature: "<b>secret-sig-body</b>" },
    { sendAsEmail: "me@site-a.test", displayName: "Owner A" },
  ];
  const out: string[] = [];
  const [realFetch, realLog, realErr] = [globalThis.fetch, console.log, console.error];
  globalThis.fetch = fake.handle as typeof fetch;
  console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
  console.error = () => {};
  Deno.env.set("HOME", dir);
  try {
    await fn(fake, out);
  } finally {
    [globalThis.fetch, console.log, console.error] = [realFetch, realLog, realErr];
    Deno.env.set("HOME", GUARD_HOME);
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("cli draft create: chooses the From, prints it above To, passes --from through", async () => {
  await withCli(async (fake, out) => {
    await draftCreate(contextFromEnv({}), { replyTo: "18c9f0a1b2d3e4f5", text: "Paid." });
    assert(
      out.some((l) => l.includes("From: me@site-a.test (same domain as accounts@site-a.test)")),
      out.join("\n"),
    );
    assert(out.findIndex((l) => l.includes("From:")) < out.findIndex((l) => l.includes("To:")));
    out.length = 0;
    await draftCreate(contextFromEnv({ json: true }), {
      to: ["x@away.test"],
      subject: "S",
      text: "t",
      from: "Owner <owner@home.test>",
    });
    const r = JSON.parse(out.join("\n"));
    assertEquals([r.from.address, r.from.reason], [OWNER, "given"]);
    const raw = (fake.writes().at(-1)!.body as { message: { raw: string } }).message.raw;
    assertEquals(readRaw(raw).headers["from"], `Owner <${OWNER}>`);
  });
});

Deno.test("cli draft forward and update take --from and print the From line", async () => {
  await withCli(async (_fake, out) => {
    await draftForward(contextFromEnv({}), {
      message: "18c9f0a1b2d3e4f5",
      to: [OWNER],
      files: "none",
      from: "me@site-a.test",
    });
    assert(out.some((l) => l.includes("From: me@site-a.test (as asked)")), out.join("\n"));
    out.length = 0;
    await draftCreate(contextFromEnv({}), { to: ["x@away.test"], subject: "S", text: "t" });
    out.length = 0;
    await draftUpdate(contextFromEnv({}), { draftId: "d2", text: "t2" });
    assert(
      out.some((l) => l.includes("From: ") && l.includes("(kept from the draft)")),
      out.join("\n"),
    );
  });
});

Deno.test("cli: an unknown --from fails before writing, naming the known addresses", async () => {
  await withCli(async (fake) => {
    const err = await assertRejects(
      () =>
        draftCreate(contextFromEnv({}), {
          to: ["x@away.test"],
          subject: "S",
          text: "t",
          from: "no@else.test",
        }),
      UnknownSendAsError,
    );
    assert(err.message.includes("me@site-a.test") && err.message.includes(OWNER), err.message);
    assertEquals(fake.writes().length, 0);
  });
});

Deno.test("cli sendas: every address with its marks, never a signature body", async () => {
  await withCli(async (_fake, out) => {
    await sendas(contextFromEnv({}));
    assertEquals(out, [
      `Owner <${OWNER}>  (primary)`,
      "<alias@home.test>  (default, signature)",
      "Owner A <me@site-a.test>",
    ]);
    out.length = 0;
    await sendas(contextFromEnv({ json: true }));
    const rows = JSON.parse(out.join("\n"));
    assertEquals(rows[1], {
      address: "alias@home.test",
      displayName: null,
      default: true,
      primary: false,
      hasSignature: true,
    });
    assert(!out.join("").includes("secret-sig-body"));
  });
});

// ── The config directory (publishing the CLI) ──────────────────────────────

Deno.test("config dir: GMAIL_API_HOME, then XDG_CONFIG_HOME/gmail-api, then ~/.config/gmail-api", () => {
  const dir = Deno.makeTempDirSync({ prefix: "gmail-cfg-" });
  try {
    Deno.env.set("HOME", dir);
    assertEquals(configDir(), `${dir}/.config/gmail-api`);
    Deno.env.set("XDG_CONFIG_HOME", `${dir}/xdg`);
    assertEquals(configDir(), `${dir}/xdg/gmail-api`);
    Deno.env.set("GMAIL_API_HOME", `${dir}/explicit`);
    assertEquals(configDir(), `${dir}/explicit`);
    const ctx = contextFromEnv({});
    assertEquals(
      [ctx.clientSecretPath, ctx.credentialsPath, ctx.authLogPath],
      [
        `${dir}/explicit/client-secret.json`,
        `${dir}/explicit/credentials.json`,
        `${dir}/explicit/auth.log`,
      ],
    );
    Deno.env.set("GMAIL_API_CREDENTIALS", `${dir}/elsewhere/creds.json`);
    assertEquals(
      contextFromEnv({}).credentialsPath,
      `${dir}/elsewhere/creds.json`,
      "a per-file variable wins",
    );
  } finally {
    for (const k of PATH_VARS) Deno.env.delete(k);
    Deno.env.set("HOME", GUARD_HOME);
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("config dir: the old write sign-in is migrated from inside the chosen directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "gmail-cfg-mig-" });
  const realErr = console.error;
  console.error = () => {};
  try {
    Deno.env.set("GMAIL_API_HOME", dir);
    await Deno.writeTextFile(
      `${dir}/credentials.modify.json`,
      JSON.stringify({
        version: 1,
        default: OWNER,
        accounts: {
          [OWNER]: {
            email: OWNER,
            refreshToken: "r",
            accessToken: "a",
            accessTokenExpiresAt: "2999-01-01T00:00:00.000Z",
            scope: SCOPES_ALL.join(" "),
            savedAt: "2026-12-11T00:00:00.000Z",
          },
        },
      }),
    );
    const r = await migrateFromEnv();
    assertEquals([r.migrated, r.accounts], [true, [OWNER]]);
    assert((await Deno.stat(`${dir}/credentials.json`)).isFile);
  } finally {
    console.error = realErr;
    Deno.env.delete("GMAIL_API_HOME");
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("no shipped code names a ~/.simt path", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const files: string[] = ["mod.ts", "organise.ts"];
  const walk = async (rel: string) => {
    for await (const e of Deno.readDir(`${root}${rel}`)) {
      const p = `${rel}/${e.name}`;
      if (e.isDirectory) await walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  await walk("cli");
  await walk("lib");
  const hits: string[] = [];
  for (const f of files) {
    (await Deno.readTextFile(`${root}${f}`)).split("\n").forEach((line, i) => {
      if (line.includes(".simt")) hits.push(`${f}:${i + 1}`);
    });
  }
  assertEquals(hits, []);
});

Deno.test("isolation guard: nothing above wrote under HOME outside its own temp dir", async () => {
  try {
    const left: string[] = [];
    for await (const e of Deno.readDir(GUARD_HOME)) left.push(e.name);
    assertEquals(left, [], "a test resolved a default path from HOME");
  } finally {
    await Deno.remove(GUARD_HOME, { recursive: true });
    for (const [k, v] of Object.entries(REAL)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
