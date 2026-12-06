import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../server/session.js";
import {
  generatePassTicket,
  translateEnhanced,
  translateLegacy,
} from "../server/passticket.js";
import { textToEbcdic } from "../server/charset.js";
import {
  collectingViewer,
  startTracedSession,
  testConfig,
  waitUntil,
} from "./helpers.js";

// login.trc's one screen is an AS/400 sign-on: "Uzivatel (User)" with the
// cursor in its field, "Heslo (Password)" on the line below.
const READY_TEXT = "Uzivatel (User)";
const DONE_TEXT = "READY";
// Erase/Write, keyboard restored, "READY" at the top left, end of record.
const READY_RECORD = "f5c3114040d9c5c1c4e8ffef";
const LEGACY_KEY = Buffer.from("0123456789ABCDEF", "hex");
const ENHANCED_KEY = Buffer.from(
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  "hex",
);

/** @param {string} text @returns {string} EBCDIC 037 as hex, the trace's code page */
function ebcdicHex(text) {
  return textToEbcdic(text).toString("hex");
}

/** @param {{ timeoutMs?: number }} options */
function logonConfig({ timeoutMs = 5000 }) {
  return {
    security: { trustProxyHeaders: true },
    logon: { readyText: READY_TEXT, doneText: DONE_TEXT, timeoutMs },
  };
}

/**
 * Single sign-on with a PassTicket key in a fresh directory.
 *
 * @param {string | null} keyHex what the key file holds; null for no key file at all
 * @param {import('../server/passticket.js').PassTicketType} type
 */
function passTicketConfig(keyHex, type) {
  const dir = mkdtempSync(join(tmpdir(), "tn3270-passticket-"));
  const keyFile = join(dir, "TSO.key");
  if (keyHex !== null) writeFileSync(keyFile, `${keyHex}\n`);
  const config = logonConfig({});
  return {
    dir,
    config: {
      ...config,
      logon: {
        ...config.logon,
        sso: true,
        passticket: { applid: "tso", keyFile, type },
      },
    },
  };
}

/**
 * A session whose proxy named `user`, its owner attached, connected to a host
 * that shows login.trc's sign-on screen.
 *
 * @param {Record<string, unknown>} config overrides
 * @param {string} user
 */
async function signOnSession(config, user) {
  const owner = collectingViewer("owner");
  const traced = await startTracedSession("test/traces/login.trc", {
    config,
    prepare: (session) => {
      session.remoteUser = user;
      session.attach(owner);
    },
  });
  return { ...traced, owner };
}

/** @param {ReturnType<typeof collectingViewer>} viewer @returns {boolean} */
function sawSignOnScreen(viewer) {
  return JSON.stringify(viewer.paints).includes("Uzivatel");
}

test("single sign-on keeps the host visible while input is locked", async (t) => {
  const { dir, config } = passTicketConfig(
    LEGACY_KEY.toString("hex"),
    "legacy",
  );
  const fixture = await signOnSession(config, "simon");
  t.after(async () => {
    await fixture.close();
    rmSync(dir, { recursive: true });
  });
  const { host, session, owner } = fixture;

  await waitUntil(
    () => sawSignOnScreen(owner),
    "the sign-on screen to be painted",
  );
  await host.waitUntil(
    () => host.received.includes("ffef"),
    5000,
    "the sign-on response to be sent",
  );
  session.handleClientMessage(owner, { type: "text", value: "X" });
  assert.ok(
    owner.messages.some((m) => m.type === "error" && m.code === "E3016"),
    "the keyboard waits for the logon",
  );

  host.socket?.write(Buffer.from(READY_RECORD, "hex"));
  await waitUntil(
    () => owner.grid.rowText(0).startsWith("READY"),
    "the logged-on screen to be painted",
  );
  assert.equal(session.logonEnded, null);
  assert.ok(!owner.messages.some((m) => m.type === "logon"));
});

test("with no user from the proxy, the owner can type into the host's sign-on screen", async (t) => {
  const { dir, config } = passTicketConfig(
    LEGACY_KEY.toString("hex"),
    "legacy",
  );
  const fixture = await signOnSession(config, "");
  t.after(async () => {
    await fixture.close();
    rmSync(dir, { recursive: true });
  });
  await waitUntil(
    () => fixture.owner.messages.some((m) => m.type === "logon"),
    "the sign-on failure notice",
  );
  const logon = fixture.owner.messages.find((m) => m.type === "logon");
  assert.equal(logon?.type === "logon" ? logon.code : "", "E3021");
  assert.equal(fixture.session.logonEnded, null);
  await waitUntil(
    () => sawSignOnScreen(fixture.owner),
    "the host's screen to be shown",
  );
  fixture.session.handleClientMessage(fixture.owner, {
    type: "text",
    value: "MANUAL42",
  });
  await waitUntil(
    () => JSON.stringify(fixture.owner.paints).includes("MANUAL42"),
    "manual input to be painted on the host's screen",
  );
});

test("an owner who attaches after single sign-on failed still gets the error", async (t) => {
  const { dir, config } = passTicketConfig(
    LEGACY_KEY.toString("hex"),
    "legacy",
  );
  const traced = await startTracedSession("test/traces/login.trc", { config });
  t.after(async () => {
    await traced.close();
    rmSync(dir, { recursive: true });
  });
  const { session } = traced;
  await waitUntil(() => session.logonFailure !== null, "the logon to fail");

  const owner = collectingViewer("owner");
  session.attach(owner);
  const logon = owner.messages.find((m) => m.type === "logon");
  assert.equal(logon?.type === "logon" ? logon.code : "", "E3021");
  assert.equal(session.logonFailure, null, "told once");
});

test("a PassTicket's last step turns the time-coder's bits into characters as IBM's examples do", () => {
  assert.equal(translateLegacy(0x07247f79), "QHOAH1TV");
  assert.equal(translateLegacy(0x352ca2fc), "DRSIK8LY");
  assert.equal(translateLegacy(0xd64568f4), "NWAFWEPQ");
  assert.equal(translateEnhanced(2n ** 41n - 1n, "upper"), "S27TO3CV");
  assert.equal(translateEnhanced(0n, "mixed"), "00000000");
  assert.equal(translateEnhanced(2n ** 48n - 1n, "mixed"), "________");
});

test("a PassTicket stays what it was for the same user, application, key and second", () => {
  /** @param {Buffer} key @param {import('../server/passticket.js').PassTicketType} type @param {number} seconds */
  const ticket = (key, type, seconds) =>
    generatePassTicket({ user: "IBMUSER", applid: "TSO", key, type, seconds });
  assert.equal(ticket(LEGACY_KEY, "legacy", 1700000000), "G8DV46BS");
  assert.equal(ticket(LEGACY_KEY, "legacy", 1700000001), "JUK9MPUG");
  assert.equal(ticket(ENHANCED_KEY, "upper", 1700000000), "FTM86W5V");
  assert.equal(ticket(ENHANCED_KEY, "upper", 1700000001), "6D7JTF3C");
  assert.equal(ticket(ENHANCED_KEY, "mixed", 1700000000), "SWVAHNTl");
  assert.equal(ticket(ENHANCED_KEY, "mixed", 1700000001), "5Xg6Bs1e");
});

test("single sign-on types a PassTicket made here from the application's key", async (t) => {
  for (const [key, type] of /** @type {const} */ ([
    [LEGACY_KEY, "legacy"],
    [ENHANCED_KEY, "upper"],
  ])) {
    const { dir, config } = passTicketConfig(key.toString("hex"), type);
    const now = Math.floor(Date.now() / 1000);
    const fixture = await signOnSession(config, "ibmuser");
    t.after(async () => {
      await fixture.close();
      rmSync(dir, { recursive: true });
    });
    const { host } = fixture;
    // The second the ticket is made in is after now, and well within a few.
    const tickets = [0, 1, 2, 3, 4, 5].map((later) =>
      ebcdicHex(
        generatePassTicket({
          user: "IBMUSER",
          applid: "TSO",
          key,
          type,
          seconds: now + later,
        }),
      ),
    );
    await host.waitUntil(
      () =>
        host.received.includes(ebcdicHex("IBMUSER")) &&
        tickets.some((ticket) => host.received.includes(ticket)),
      5000,
      `the user and ${type} PassTicket to be typed`,
    );
  }
});

test("an unreadable or invalid PassTicket key reports the sign-on failure", async (t) => {
  for (const [keyHex, type, code] of /** @type {const} */ ([
    [null, "legacy", "E9001"],
    ["0123456789ABCDEF", "upper", "E9002"],
    ["0123456789ABCDEG", "legacy", "E9002"],
  ])) {
    const { dir, config } = passTicketConfig(keyHex, type);
    const fixture = await signOnSession(config, "simon");
    t.after(async () => {
      await fixture.close();
      rmSync(dir, { recursive: true });
    });
    await waitUntil(
      () => fixture.owner.messages.some((m) => m.type === "logon"),
      `the sign-on failure notice for ${code}`,
    );
    const logon = fixture.owner.messages.find((m) => m.type === "logon");
    assert.equal(logon?.type === "logon" ? logon.code : "", code);
    assert.ok(!fixture.host.received.includes(ebcdicHex("SIMON")));
  }
});

test("a logon by hand types the user and password the owner gave", async (t) => {
  const fixture = await signOnSession(logonConfig({}), "");
  t.after(() => fixture.close());
  const { host, session, owner } = fixture;
  await waitUntil(() => sawSignOnScreen(owner), "the sign-on screen");

  const done = session.logonByHand(session.ownerPass, "SIMON", "secret");
  t.after(() => done.catch(() => {}));
  await host.waitUntil(
    () =>
      host.received.includes(ebcdicHex("SIMON")) &&
      host.received.includes(ebcdicHex("secret")),
    5000,
    "the user and password to be typed",
  );
  const lateViewer = collectingViewer("observer");
  lateViewer.pass = session.ownerPass;
  session.attach(lateViewer);
  assert.equal(sawSignOnScreen(lateViewer), true);
  await waitUntil(
    () => JSON.stringify(owner.paints).includes("SIMON"),
    "the sign-on screen to keep updating during logon",
  );
  assert.ok(!JSON.stringify(owner.paints).includes("secret"));
  assert.ok(!JSON.stringify(lateViewer.paints).includes("secret"));
  host.socket?.write(Buffer.from(READY_RECORD, "hex"));
  await done;
  await waitUntil(
    () => owner.grid.rowText(0).startsWith("READY"),
    "the logged-on screen",
  );
  assert.equal(session.undoStack.length, 0, "the password is not history");
});

/** @param {boolean} hidden */
function sameRowLogonScreen(hidden) {
  return (
    "f5c31140401d60" +
    ebcdicHex("USER") +
    "1d40" +
    "40".repeat(8) +
    "1d60" +
    ebcdicHex("PASSWD") +
    (hidden ? "1d4c" : "1d40") +
    "40".repeat(8) +
    "1d601140c613ffef"
  );
}

test("a logon tabs from the user to a password field on the same row", async (t) => {
  const fixture = await signOnSession(
    {
      ...logonConfig({}),
      logon: { ...logonConfig({}).logon, readyText: "PASSWD" },
    },
    "",
  );
  t.after(() => fixture.close());
  const { host, session } = fixture;
  host.socket?.write(Buffer.from(sameRowLogonScreen(true), "hex"));

  const done = session.logonByHand(session.ownerPass, "SIMON", "secret");
  await host.waitUntil(
    () => host.received.includes("1140d6" + ebcdicHex("secret")),
    5000,
    "the password to be sent from the field after the user's",
  );
  assert.ok(host.received.includes("1140c6" + ebcdicHex("SIMON")));
  host.socket?.write(Buffer.from(READY_RECORD, "hex"));
  await done;
});

test("a logon refuses to type its password into a displayable field", async (t) => {
  const config = logonConfig({});
  config.logon.readyText = "PASSWD";
  const fixture = await signOnSession(config, "");
  t.after(() => fixture.close());
  const { host, session, owner } = fixture;
  host.socket?.write(Buffer.from(sameRowLogonScreen(false), "hex"));

  await assert.rejects(
    session.logonByHand(session.ownerPass, "SIMON", "secret"),
    { code: "E3025", message: /non-display field/ },
  );
  await waitUntil(
    () => owner.grid.rowText(0).includes("PASSWD"),
    "the host screen to remain visible",
  );
  assert.ok(!JSON.stringify(owner.paints).includes("secret"));
  assert.ok(!host.received.includes(ebcdicHex("secret")));
});

test("a REST call waits for a running logon to finish", async (t) => {
  const fixture = await signOnSession(logonConfig({}), "");
  t.after(() => fixture.close());
  const { host, session, owner } = fixture;
  await waitUntil(() => sawSignOnScreen(owner), "the sign-on screen");

  /** @type {string[]} */
  const settled = [];
  const logon = session
    .logonByHand(session.ownerPass, "SIMON", "secret")
    .then(() => settled.push("logon"));
  const rest = session
    .runInTurn([{ action: "Query", args: ["Tasks"] }])
    .then((result) => {
      settled.push("rest");
      return result;
    });
  await host.waitUntil(
    () => host.received.includes(ebcdicHex("secret")),
    5000,
    "the password to be typed",
  );
  host.socket?.write(Buffer.from(READY_RECORD, "hex"));
  await logon;
  const { text } = await rest;

  assert.deepEqual(settled, ["logon", "rest"]);
  assert.ok(!text.join("\n").includes(Buffer.from("secret").toString("hex")));
});

test("a logon by hand fails with its own code, and only for the owner", async (t) => {
  const fixture = await signOnSession(logonConfig({ timeoutMs: 300 }), "");
  t.after(() => fixture.close());
  const { session } = fixture;

  await assert.rejects(
    session.logonByHand("not-the-pass", "SIMON", "secret"),
    /\[E3017\]/,
  );
  // The host never answers the Enter, so the logged-on screen never comes.
  await assert.rejects(
    session.logonByHand(session.ownerPass, "SIMON", "secret"),
    /\[E3019\]/,
  );
  assert.equal(session.logonEnded, null);

  const unconfigured = new Session(testConfig());
  t.after(() => unconfigured.close());
  await assert.rejects(
    unconfigured.logonByHand(unconfigured.ownerPass, "SIMON", "secret"),
    /\[E3022\]/,
  );
});

test("a logon on a session not connected fails at once", async (t) => {
  const session = new Session(testConfig(logonConfig({})));
  t.after(() => session.close());
  await assert.rejects(
    session.logonByHand(session.ownerPass, "SIMON", "secret"),
    /\[E3020\]/,
  );
});
