// Makes RACF PassTickets here, from the application's key in its PTKTDATA
// profile, instead of asking DCAS for them. Both algorithms are IBM's, from
// z/OS Security Server RACF Macros and Interfaces, "Incorporating the
// PassTicket generator algorithm into your program": legacy, on a DES key, and
// enhanced, on an HMAC-SHA-512 key, in its UPPER or MIXED character set.
import { createCipheriv, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { codePage } from "../3270/src/charset.js";
import { AppError } from "./errors.js";

const EBCDIC = codePage("cp1047");

const LEGACY_PERMUTATIONS = [
  [10, 2, 12, 4, 14, 6, 16, 8, 9, 1, 11, 3, 13, 5, 15, 7],
  [1, 10, 3, 12, 13, 16, 7, 15, 9, 2, 11, 4, 5, 14, 8, 6],
  [3, 10, 1, 12, 13, 16, 9, 15, 7, 2, 14, 4, 5, 11, 8, 6],
  [10, 4, 12, 2, 14, 8, 16, 6, 9, 1, 13, 3, 11, 5, 15, 7],
  [4, 10, 12, 1, 8, 16, 14, 5, 9, 2, 13, 3, 11, 7, 15, 6],
  [1, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2],
];
const LEGACY_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const ENHANCED_CHARACTERS =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";

/** @typedef {'legacy' | 'upper' | 'mixed'} PassTicketType */

/** @param {string} text @returns {Buffer} 8 bytes of EBCDIC, blank padded */
function padded(text) {
  return Buffer.from(
    [...text.padEnd(8, " ")].map(
      (ch) => EBCDIC.toEbcdic.get(ch.codePointAt(0) ?? 0) ?? 0x6f,
    ),
  );
}

/** @param {Buffer} a @param {Buffer} b @returns {Buffer} */
function xor(a, b) {
  return Buffer.from(a.map((byte, i) => byte ^ b[i]));
}

/**
 * Single DES, which OpenSSL 3 keeps only in its legacy provider: triple DES
 * with the one key three times over is the same cipher.
 *
 * @param {Buffer} key 8 bytes
 * @param {Buffer} block 8 bytes
 * @returns {Buffer}
 */
function des(key, block) {
  const cipher = createCipheriv(
    "des-ede3-ecb",
    Buffer.concat([key, key, key]),
    null,
  );
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

/** @param {Buffer} key @param {Buffer} data @returns {Buffer} */
function hmac(key, data) {
  return createHmac("sha512", key).update(data).digest();
}

/**
 * @param {number} code the time-coder's 32 bits
 * @returns {string} 8 characters, each from 6 bits overlapping the next by 2
 */
export function translateLegacy(code) {
  let ticket = "";
  // Bits 31, 32, 1 to 4 make the first character, 3 to 8 the second, and so
  // on round to 27 to 32: counted from the left, from 1.
  for (let i = 0; i < 8; i++) {
    let six = 0;
    for (let k = 0; k < 6; k++) {
      const bit = (30 + 4 * i + k) % 32;
      six = (six << 1) | ((code >>> (31 - bit)) & 1);
    }
    ticket += LEGACY_CHARACTERS[six % 36];
  }
  return ticket;
}

/**
 * @param {bigint} code the time-coder's 48 bits
 * @param {'upper' | 'mixed'} type
 * @returns {string} 8 digits of base 36 or 64, the rightmost first
 */
export function translateEnhanced(code, type) {
  const radix = type === "upper" ? 36n : 64n;
  let ticket = "";
  for (let i = 0; i < 8; i++) {
    ticket = ENHANCED_CHARACTERS[Number(code % radix)] + ticket;
    code /= radix;
  }
  return ticket;
}

/**
 * @param {Buffer} key 8 bytes of DES key
 * @param {string} user
 * @param {string} applid
 * @param {number} seconds since 1970 UTC
 * @returns {string}
 */
function legacy(key, user, applid, seconds) {
  const userBytes = padded(user);
  const digest = des(key, xor(des(key, userBytes), padded(applid)));
  const time = Buffer.alloc(4);
  time.writeUInt32BE(seconds >>> 0);
  const timed = xor(digest.subarray(0, 4), time);

  const pad = Buffer.alloc(12, 0x55);
  padded(user).subarray(0, user.length).copy(pad);
  let left = timed.subarray(0, 2);
  let right = timed.subarray(2, 4);
  for (let round = 1; round <= 6; round++) {
    const half = round % 2 === 1 ? pad.subarray(0, 6) : pad.subarray(6, 12);
    const encrypted = des(key, Buffer.concat([right, half]));
    const mixed = xor(encrypted.subarray(0, 2), left);
    left = right;
    const bits = mixed.readUInt16BE(0);
    let permuted = 0;
    for (const from of LEGACY_PERMUTATIONS[round - 1])
      permuted = (permuted << 1) | ((bits >>> (16 - from)) & 1);
    right = Buffer.from([permuted >>> 8, permuted & 0xff]);
  }
  return translateLegacy(Buffer.concat([left, right]).readUInt32BE(0));
}

/**
 * @param {Buffer} key the HMAC key
 * @param {string} user
 * @param {string} applid
 * @param {number} seconds since 1970 UTC
 * @param {'upper' | 'mixed'} type
 * @returns {string}
 */
function enhanced(key, user, applid, seconds, type) {
  const names = Buffer.concat([padded(user), padded(applid)]);
  const time = Buffer.alloc(6);
  time.writeUIntBE(seconds, 0, 6);
  const timed = xor(hmac(key, names).subarray(0, 6), time);

  let left = timed.subarray(0, 3);
  let right = timed.subarray(3, 6);
  for (let round = 1; round <= 6; round++) {
    const message = Buffer.concat([right, Buffer.from([round]), names]);
    const mixed = xor(hmac(key, message).subarray(0, 3), left);
    // UPPER fits 41 bits: the top 7 of each odd round's half are dropped.
    if (type === "upper" && round % 2 === 1) mixed[0] &= 0x01;
    left = right;
    right = mixed;
  }
  const code = Buffer.concat([left, right]).readUIntBE(0, 6);
  return translateEnhanced(BigInt(code), type);
}

/**
 * @param {{ user: string, applid: string, key: Buffer, type: PassTicketType, seconds: number }} input
 *   user and applid in upper case, as RACF has them
 * @returns {string} the PassTicket
 */
export function generatePassTicket({ user, applid, key, type, seconds }) {
  if (type === "legacy") return legacy(key, user, applid, seconds);
  return enhanced(key, user, applid, seconds, type);
}

/**
 * The key file holds the key as hex, as RACF's SSIGNON segment is given it:
 * 16 digits for a legacy key, 64 to 512 for an enhanced one.
 *
 * @param {import('./config.js').PassTicketConfig} config
 * @param {string} user
 * @returns {Promise<string>}
 */
export async function makePassTicket(config, user) {
  let text;
  try {
    text = await readFile(config.keyFile, "utf8");
  } catch (cause) {
    throw new AppError("E9006", config.keyFile, cause);
  }
  const hex = text.trim();
  const length = hex.length / 2;
  const fits =
    config.type === "legacy" ? length === 8 : length >= 32 && length <= 256;
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex) || !fits)
    throw new AppError(
      "E9007",
      `${config.keyFile} needs ${config.type === "legacy" ? "16" : "64 to 512"} hex digits for a key of type ${config.type}`,
    );
  return generatePassTicket({
    user,
    applid: config.applid.toUpperCase(),
    key: Buffer.from(hex, "hex"),
    type: config.type,
    seconds: Math.floor(Date.now() / 1000),
  });
}
