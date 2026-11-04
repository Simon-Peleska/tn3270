// The host side of test/load.js, run as a child process so its CPU doesn't count as the emulator's.
// It speaks TN3270E to every connection: a full 43x80 screen at connect, on Enter and on Clear,
// one changed row on a PF key, and a bare keyboard restore on anything else.
import { createServer } from "node:net";
import { CODE_TABLE } from "../server/ctlr.js";
import { PF_AIDS } from "../server/kybd.js";
import { parseTrace, record3270 } from "./fakehost.js";
import { textToEbcdic } from "../server/charset.js";

const TRACE = new URL("./traces/three-fields.trc", import.meta.url).pathname;

const AID_ENTER = 0x7d,
  AID_CLEAR = 0x6d;
const PF1_TO_12 = new Set(PF_AIDS.slice(0, 12));

// A test runner killed mid-run must not leave its host serving forever.
process.on("disconnect", () => process.exit(0));

// TELNET negotiation only: everything up to the first TN3270E data record.
const negotiation = parseTrace(TRACE).filter((hex) => hex.startsWith("ff"));
const screen = fullScreen();
const restore = record3270([0xf1, 0xc2]);
let answers = 0;

const server = createServer((socket) => {
  socket.setNoDelay(true);
  socket.on("error", () => {});
  for (const hex of negotiation) socket.write(Buffer.from(hex, "hex"));
  socket.write(screen);
  let pending = "";
  socket.on("data", (chunk) => {
    pending += chunk.toString("latin1");
    // TELNET doubles 0xff in data, as in sequence number 255, so IAC pairs are
    // read left to right: an EOR right after a doubled 0xff still ends the record.
    const records = [];
    let start = 0;
    for (const iac of pending.matchAll(/\xff([\xff\xef])/g)) {
      if (iac[1] !== "\xef") continue;
      records.push(
        pending.slice(start, iac.index).replaceAll("\xff\xff", "\xff"),
      );
      start = iac.index + 2;
    }
    pending = pending.slice(start);
    for (const record of records) {
      // A 3270-DATA header (type, request and response flags zero, then a sequence number);
      // the first record still carries the client's TELNET replies in front of it.
      const header = record.indexOf("\0\0\0");
      if (header < 0) continue;
      const aid = record.charCodeAt(header + 5);
      answers++;
      if (aid === AID_ENTER || aid === AID_CLEAR) socket.write(screen);
      else if (PF1_TO_12.has(aid)) socket.write(pfAnswer(aid, answers));
      else socket.write(restore);
    }
  });
});
server.listen(0, "127.0.0.1", () =>
  process.send?.(/** @type {any} */ (server.address()).port),
);

/** @param {string} text */
function ebcdic(text) {
  return [...textToEbcdic(text)];
}

/** @param {number} a */
function address(a) {
  return [CODE_TABLE[(a >> 6) & 0x3f], CODE_TABLE[a & 0x3f]];
}

/** Erase/Write Alternate, WCC restore, 42 protected rows of text and one input field. */
function fullScreen() {
  const bytes = [0x7e, 0xc2];
  for (let row = 0; row < 42; row++) {
    const text = `ROW ${String(row).padStart(2, "0")} ${"ABCDEFGHI ".repeat(7)}`;
    bytes.push(
      0x11,
      ...address(row * 80),
      0x1d,
      0xf0,
      ...ebcdic(text.slice(0, 79)),
    );
  }
  bytes.push(0x11, ...address(42 * 80), 0x1d, 0xf0, ...ebcdic("COMMAND"));
  bytes.push(0x1d, 0x40, 0x13, 0x11, ...address(42 * 80 + 79), 0x1d, 0xf0);
  return record3270(bytes);
}

/** A Write with WCC restore that rewrites row 41 only. @param {number} aid @param {number} n */
function pfAnswer(aid, n) {
  const text = `PF ${aid.toString(16).toUpperCase()} ANSWER ${n}`.padEnd(40);
  return record3270([
    0xf1,
    0xc2,
    0x11,
    ...address(41 * 80 + 1),
    ...ebcdic(text.replace(/[^A-Z0-9 ]/g, " ")),
  ]);
}
