import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";
import { FakeHost, parseTrace } from "./fakehost.js";
import { freePort } from "./helpers.js";
import { Emulator } from "../server/emulator.js";
import { TRACES, UNLOCK_KEYBOARD } from "./harness.js";
import { screenText, statusString } from "../server/read.js";

// Every trace is replayed into our Emulator and into a real s3270 with the same options.
// Everything each one sends to the host, from the first TELNET byte on, must match,
// and so must the screen, the status line and which actions fail.

const S3270 = process.env["S3270_PATH"] ?? "s3270";
const haveS3270 = !spawnSync(S3270, ["-v"], { stdio: "pipe" }).error;

/** @type {Record<string, string>} */
const SKIPPED = {};

/** Actions after which s3270 waits for the host to unlock the keyboard. */
const AID_ACTIONS = new Set(["Enter", "PF", "PA", "Clear"]);

/**
 * @typedef {[string, ...(string | number)[]]} Action
 * @typedef {{ sent: string, screen: string[], status: string, results: boolean[] }} Outcome
 */

/** @param {string} trace */
function recordCount(trace) {
  return parseTrace(TRACES + trace).filter((hex) => hex.endsWith("ffef"))
    .length;
}

/** @param {FakeHost} host @param {number} from */
function recordsSince(host, from) {
  return host.received
    .slice(from)
    .split(/(?<=ffef)/)
    .filter((record) => record.endsWith("ffef")).length;
}

/** Waits for the emulator's AID record, then unlocks the keyboard. @param {FakeHost} host @param {number} from @param {number} count */
async function answerAid(host, from, count) {
  await host.waitUntil(
    () => recordsSince(host, from) >= count,
    5000,
    "emulator sent no record",
  );
  host.socket?.write(UNLOCK_KEYBOARD);
  await host.sendTimingMark();
}

/**
 * @param {string} trace @param {Action[]} actions
 * @returns {Promise<Outcome>}
 */
async function withOurs(trace, actions) {
  const host = await FakeHost.listen(TRACES + trace);
  const session = new Emulator({ frontend: "s3270", model: "3279-4-E" });
  try {
    const connected = session.connect("127.0.0.1", host.port);
    await host.sendRecords(recordCount(trace));
    await connected;
    const from = host.received.length;
    let aids = 0;
    /** @type {boolean[]} */
    const results = [];
    for (const [name, ...args] of actions) {
      results.push(/** @type {boolean} */ (session.action(name, ...args)));
      if (AID_ACTIONS.has(name)) await answerAid(host, from, ++aids);
    }
    await host.sendTimingMark();
    return {
      sent: host.received,
      screen: screenText(session.s),
      status: statusString(session.s),
      results,
    };
  } finally {
    session.close();
    await host.close();
  }
}

/**
 * A command channel to s3270: one action per line, answered by data lines, a status line and ok/error.
 * @param {import("node:net").Socket} socket
 */
function channel(socket) {
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  /** @param {string} action @returns {Promise<{ok: boolean, data: string[], status: string}>} */
  return async (action) => {
    socket.write(`${action}\n`);
    /** @type {string[]} */
    const data = [];
    let status = "";
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw new Error(`s3270 went away during ${action}`);
      if (value === "ok" || value === "error")
        return { ok: value === "ok", data, status };
      if (value.startsWith("data: ")) data.push(value.slice(6));
      else status = value;
    }
  };
}

/**
 * Starts s3270 with two command channels: Connect() blocks one of them until the host
 * reaches 3270 mode, which some traces never do, so everything else goes over the other.
 */
async function startS3270() {
  const callback = createServer();
  await new Promise((resolve) =>
    callback.listen(0, "127.0.0.1", () => resolve(undefined)),
  );
  const scriptPort = await freePort();
  const port = /** @type {import("node:net").AddressInfo} */ (
    callback.address()
  ).port;
  const process = spawn(
    S3270,
    [
      "-model",
      "3279-4-E",
      "-callback",
      String(port),
      "-scriptport",
      `127.0.0.1:${scriptPort}`,
    ],
    {
      stdio: "ignore",
    },
  );
  const connecting = await new Promise((resolve) =>
    callback.once("connection", resolve),
  );
  callback.close();
  const commands = connect(scriptPort, "127.0.0.1");
  await new Promise((resolve, reject) =>
    commands.once("connect", resolve).once("error", reject),
  );
  return {
    connect: channel(connecting),
    run: channel(commands),
    stop() {
      commands.destroy();
      connecting.destroy();
      process.kill();
    },
  };
}

/** x3270's quoted action arguments keep backslashes as they are, except before a quote. @param {string | number} arg */
function quote(arg) {
  return `"${String(arg).replaceAll('"', '\\"')}"`;
}

/** @param {string} trace @param {Action[]} actions @returns {Promise<Outcome>} */
async function withS3270(trace, actions) {
  const host = await FakeHost.listen(TRACES + trace);
  const s3270 = await startS3270();
  try {
    s3270.connect(`Connect(127.0.0.1:${host.port})`).catch(() => {});
    await host.sendRecords(recordCount(trace));
    const from = host.received.length;
    let aids = 0;
    /** @type {boolean[]} */
    const results = [];
    for (const [name, ...args] of actions) {
      // An AID action only finishes once the host unlocks the keyboard.
      const done = s3270.run(`${name}(${args.map(quote).join(",")})`);
      if (AID_ACTIONS.has(name)) await answerAid(host, from, ++aids);
      results.push((await done).ok);
    }
    await host.sendTimingMark();
    const ascii = await s3270.run("Ascii()");
    const status = ascii.status.split(" ").slice(0, 10).join(" ");
    return { sent: host.received, screen: ascii.data, status, results };
  } finally {
    s3270.stop();
    await host.close();
  }
}

/**
 * Checks us against s3270. b3270 is compared trace by trace in stream.test.js.
 * @param {string} trace @param {Action[]} actions
 */
async function compare(trace, actions) {
  const [ours, theirs] = await Promise.all([
    withOurs(trace, actions),
    withS3270(trace, actions),
  ]);
  assert.equal(ours.sent, theirs.sent, "bytes sent to the host");
  assert.deepEqual(ours.screen, theirs.screen, "screen");
  assert.equal(ours.status, theirs.status, "status");
  assert.deepEqual(ours.results, theirs.results, "action results");
}

const noS3270 = !haveS3270 && "s3270 not installed";

describe("traces", { concurrency: 16 }, () => {
  for (const trace of readdirSync(TRACES).filter((name) =>
    name.endsWith(".trc"),
  )) {
    test(
      `${trace} replays like s3270`,
      { skip: noS3270 || SKIPPED[trace], timeout: 20_000 },
      () => compare(trace, []),
    );
  }
});

test(
  "typing into fields and pressing Enter",
  { skip: noS3270, timeout: 20_000 },
  () =>
    compare("three-fields.trc", [
      ["String", "abc"],
      ["Tab"],
      ["String", "xy"],
      ["Enter"],
    ]),
);

test("PA1 sends only the AID", { skip: noS3270, timeout: 20_000 }, () =>
  compare("fields.trc", [
    ["String", "123"],
    ["PA", 1],
  ]),
);

test(
  "Clear sends the AID and blanks the screen",
  { skip: noS3270, timeout: 20_000 },
  () => compare("fields.trc", [["Clear"]]),
);

test(
  "editing keys leave the same fields",
  { skip: noS3270, timeout: 20_000 },
  () =>
    compare("three-fields.trc", [
      ["String", "abc"],
      ["Left"],
      ["Left"],
      ["Delete"],
      ["Tab"],
      ["String", "xyz"],
      ["BackTab"],
      ["EraseEOF"],
      ["Tab"],
      ["Tab"],
      ["String", "q"],
      ["Enter"],
    ]),
);
