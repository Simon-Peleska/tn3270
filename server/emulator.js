import { EventEmitter } from "node:events";
import net from "node:net";
import { readFileSync } from "node:fs";
import tls from "node:tls";
import { codePage } from "./charset.js";
import { ctlrConnect, erase, newCells, setRowsCols } from "./ctlr.js";
import { AppError } from "./errors.js";
import { PrinterSession } from "./printer.js";
import { splitHost } from "./host.js";
import * as kybd from "./kybd.js";
import {
  createScroll,
  scrollAction,
  scrollBufInit,
  scrollConnect,
} from "./scroll.js";
import {
  canonicalModel,
  canonicalOversize,
  replayDisconnectSets,
  set,
  toggle,
} from "./toggles.js";
import {
  createUi,
  initializeIndications,
  popupError,
  screenDisp,
  statusFlag,
  uiConnect,
} from "./ui.js";
import { query } from "./query.js";
import * as read from "./read.js";
import {
  create3270Termtype,
  netSetDefaultTermtype,
  netConnected,
  netDisconnected,
  netInput,
} from "./telnet.js";

// One emulated terminal per State; all module functions take it as `s` instead of x3270's globals.

export const NOT_CONNECTED = 0,
  RECONNECTING = 1,
  TLS_PASS = 2,
  RESOLVING = 3,
  TCP_PENDING = 4,
  TLS_PENDING = 5;
export const PROXY_PENDING = 6,
  TELNET_PENDING = 7,
  CONNECTED_3270 = 10;
// 8, 9 and 12 are x3270's NVT states, which this emulator doesn't have.
export const CONNECTED_UNBOUND = 11,
  CONNECTED_SSCP = 13,
  CONNECTED_TN3270E = 14;

/** @param {State} s */
export const isConnected = (s) => s.cstate > TCP_PENDING;
/** @param {State} s */
export const in3270 = (s) =>
  s.cstate === CONNECTED_3270 ||
  s.cstate === CONNECTED_TN3270E ||
  s.cstate === CONNECTED_SSCP;
/** @param {State} s */
export const inSscp = (s) => s.cstate === CONNECTED_SSCP;
/** @param {State} s */
export const inE = (s) => s.cstate >= CONNECTED_UNBOUND;

export const MODEL_SIZES = {
  2: [24, 80],
  3: [32, 80],
  4: [43, 80],
  5: [27, 132],
};

/**
 * b3270's defaults, so an Emulator answers a host exactly like `b3270 -model 3279-4-E` would.
 * The names are b3270's settings, which Set() and Toggle() change; an unset string is null.
 */
export const DEFAULTS = {
  /**
   * Which x3270 front end's own state hook to copy. Both clear the screen to the alternate
   * (model) size: "b3270" only when a connection starts, "s3270" on every connect and every
   * 3270 mode change, UNBIND included.
   * @type {"b3270" | "s3270"}
   */
  frontend: "b3270",
  /** Comma-separated LU names to try in turn. */
  lu: "",
  numericLock: false,
  bindUnlock: false,
  newEnviron: true,
  bsdTm: false,

  // The extended settings, in b3270's order.
  codePage: /** @type {string | null} */ ("bracket"),
  ftBufferSize: 16384,
  confDir: /** @type {string | null} */ ("/etc/x3270"),
  reconnect: false,
  retry: false,
  oerrLock: true,
  unlockDelay: false,
  unlockDelayMs: 350,
  scriptPort: /** @type {string | null} */ (null),
  printerLu: /** @type {string | null} */ (null),
  "printer.options": /** @type {string | null} */ (null),
  saveLines: 4096,
  acceptHostname: /** @type {string | null} */ (null),
  verifyHostCert: true,
  startTls: true,
  caDir: /** @type {string | null} */ (null),
  caFile: /** @type {string | null} */ (null),
  certFile: /** @type {string | null} */ (null),
  certFileType: /** @type {string | null} */ (null),
  chainFile: /** @type {string | null} */ (null),
  keyFile: /** @type {string | null} */ (null),
  keyFileType: /** @type {string | null} */ (null),
  keyPasswd: /** @type {string | null} */ (null),
  tlsMinProtocol: /** @type {string | null} */ (null),
  tlsMaxProtocol: /** @type {string | null} */ (null),
  tlsSecurityLevel: /** @type {string | null} */ (null),
  httpd: /** @type {string | null} */ (null),
  proxy: /** @type {string | null} */ (null),
  extendedDataStream: true,
  /** "3279-4", or with "-E", "IBM-" or just "4"; kept as "327X-N" like b3270 does. */
  model: "3279-4",
  /** A TELNET NOP every this many seconds while connected; 0 sends none. */
  nopSeconds: 0,
  /** "COLSxROWS", bigger than the model. */
  oversize: /** @type {string | null} */ (null),
  termName: /** @type {string | null} */ (null),
  noTelnetInputMode: /** @type {string | null} */ ("line"),
  bindLimit: true,
  wrongTerminalName: false,
  contentionResolution: true,
  tls992: true,
  loginMacro: /** @type {string | null} */ (null),
  preferIpv4: false,
  preferIpv6: false,
  /** NEW-ENVIRON's USER; null sends $USER. */
  user: /** @type {string | null} */ (null),
  devName: /** @type {string | null} */ (null),
  rpq: /** @type {string | null} */ (null),

  // The classic toggles.
  monoCase: false,
  altCursor: false,
  cursorBlink: false,
  showTiming: false,
  trace: false,
  lineWrap: false,
  blankFill: true,
  screenTrace: false,
  crosshair: false,
  visibleControl: false,
  aidWait: true,
  overlayPaste: true,
  typeahead: true,
  aplMode: false,
  alwaysInsert: false,
  rightToLeftMode: false,
  reverseInputMode: false,
  insertMode: false,
  underscoreBlankFill: true,
};
/** @typedef {typeof DEFAULTS & Record<string, any>} Options */

/** Output record builder, reused across records. */
class OutBuf {
  constructor() {
    this.bytes = new Uint8Array(4096);
    this.length = 0;
  }

  reset() {
    this.length = 0;
  }

  /** @param {...number} values */
  push(...values) {
    if (this.length + values.length > this.bytes.length)
      this.grow(values.length);
    for (const v of values) this.bytes[this.length++] = v;
  }

  /** @param {number} extra */
  grow(extra) {
    const grown = new Uint8Array(
      Math.max(this.bytes.length * 2, this.length + extra),
    );
    grown.set(this.bytes.subarray(0, this.length));
    this.bytes = grown;
  }
}

/**
 * The whole emulator state of one session.
 * @param {Partial<Options>} [opts]
 * @param {{write?: (b: Uint8Array) => void, emit?: (e: any) => void, log?: Logger}} [io]
 */
export function createState(opts = {}, io = {}) {
  /** @type {Options} */
  const options = { ...DEFAULTS, ...opts };
  const canonical = canonicalModel(options.model, false);
  if (!canonical) throw new AppError("E2902", `"${options.model}"`);
  options.model = canonical.canon;
  const { mode3279, model } = canonical;
  let [maxRows, maxCols] = MODEL_SIZES[/** @type {2|3|4|5} */ (model)];
  if (!options.extendedDataStream) options.oversize = null;
  if (options.oversize) {
    const oversize = canonicalOversize(options.oversize);
    if (!oversize) throw new AppError("E2903", `"${options.oversize}"`);
    const { cols, rows } = oversize;
    if (cols < maxCols || rows < maxRows || cols * rows > 0x3fff) {
      throw new AppError("E2904", options.oversize);
    }
    options.oversize = oversize.canon;
    maxRows = rows;
    maxCols = cols;
  } else options.oversize = null;
  const size = maxRows * maxCols;
  const s = {
    options,
    codePage: codePage(options.codePage ?? "bracket"),
    model,
    mode3279,
    termtype: "",
    maxRows,
    maxCols,
    oversized: options.oversize !== null,
    rows: 24,
    cols: 80,
    defRows: 24,
    defCols: 80,
    altRows: maxRows,
    altCols: maxCols,
    screenAlt: false,

    ...newCells(size),
    changed: false,

    cursor: 0,
    bufferAddr: 0,
    formatted: false,
    sscpStart: 0,
    defaultFg: 0,
    defaultBg: 0,
    defaultGr: 0,
    defaultCs: 0,
    defaultIc: 0,
    replyMode: 0,
    crmNattr: 0,
    crmAttr: new Uint8Array(0),
    aid: 0x60,
    flipped: false,

    kybdlock: kybd.KL_NOT_CONNECTED,
    /** @type {NodeJS.Timeout | null} the deferred unlock of unlockDelay */
    unlockTimer: null,
    deferredSince: 0,
    /** @type {{fn: Function, args: any[]}[]} */
    typeahead: [],

    cstate: NOT_CONNECTED,
    /** b3270's indications, to whoever listens */
    ui: createUi(() => {}, null),
    /** @type {RunText | null} the result text of the action Emulator.run() is running */
    runText: null,
    savedBaddr: 0,
    cursorDisables: 0,
    /** @type {NodeJS.Timeout | null} */
    nopTimer: null,
    out: new OutBuf(),
    myopts: new Uint8Array(256),
    hisopts: new Uint8Array(256),
    telnetState: 0,
    ibuf: new Uint8Array(4096),
    ibLen: 0,
    sbbuf: new Uint8Array(1024),
    sbLen: 0,
    didNeSend: false,
    deferredWillTtype: false,
    eFuncs: new Uint8Array(256),
    eXmitSeq: 0,
    responseRequired: 0,
    tn3270eNegotiated: false,
    tn3270eSubmode: 0,
    tn3270eBound: false,
    /** Open()'s "lu@host" or else options.lu, as the comma-separated LUs to try. */
    luName: "",
    /** Open()'s host prefixes, like "LN" for "L:N:host". */
    hostPrefixes: "",
    /** @type {string[] | null} */
    lus: null,
    luIndex: 0,
    /** @type {string | null} */
    tryLu: null,
    /** @type {string | null} */
    connectedLu: null,
    /** @type {string | null} */
    connectedType: null,
    pluName: "",
    connectError: "",
    connHost: "",
    connPort: 0,
    secure: false,
    verified: false,
    /** @type {string | null} */
    tlsCertInfo: null,
    /** @type {string | null} */
    tlsSessionInfo: null,
    connectTime: 0,
    /** For Query(Tasks): how many runs so far, and the action running now. */
    runSeq: 0,
    runAction: "",
    /** @type {unknown[]} */
    runArgs: [],
    stats: { brcvd: 0, rrcvd: 0, bsent: 0, rsent: 0 },
    /** Set()'s model, oversize and extendedDataStream, until they apply together. */
    modelPending: {
      /** @type {string | null} */ model: null,
      /** @type {string | null} */ oversize: null,
      /** @type {string | null} */ eds: null,
      oversizeWasPending: false,
    },
    /** @type {{name: string, value: string}[]} Set(-defer) values waiting for a disconnect */
    disconnectSets: [],

    write: io.write ?? (() => {}),
    emit: io.emit ?? (() => {}),
    log: io.log ?? SILENT,
    tracePrimed: false,
    scroll: createScroll(),
  };
  s.termtype = create3270Termtype(s, false);
  setRowsCols(s);
  // b3270 starts on the full-size screen (but not in alternate mode).
  if (options.frontend === "b3270") {
    s.rows = s.altRows;
    s.cols = s.altCols;
  }
  scrollBufInit(s);
  return s;
}

/** @typedef {ReturnType<typeof createState>} State */
/** @typedef {{text: string[], codes: (ErrorCode | null)[]}} RunText the lines, each with its error code, or null for output */
/** @typedef {import("./errors.js").ErrorCode} ErrorCode */
/** @typedef {{code: ErrorCode, lines: string[]}} OpenFailure */
/** @typedef {"string" | "paste" | "hex"} StringMode */

/**
 * What String() types once the keyboard unlocks. b3270 counts the leftover in characters
 * but resumes that many bytes before the end, so multibyte text loses characters; and a
 * resume point inside a character types nothing at all.
 * @param {string[]} chars @param {number} left
 */
function resumeAfter(chars, left) {
  const bytes = Buffer.from(chars.join(""));
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    return Array.from(utf8.decode(bytes.subarray(bytes.length - left)));
  } catch {
    return [];
  }
}

/** @typedef {{warn: (m: string) => void, info: (m: string) => void, debug: (m: string) => void}} Logger */

/** @type {Logger} */
const SILENT = { warn() {}, info() {}, debug() {} };

/**
 * change_cstate(): fires ST_CONNECT, ST_NEGOTIATING, ST_LINE_MODE and ST_3270_MODE in x3270's order.
 * The keyboard's hooks are registered with an explicit order, which puts them first.
 * @param {State} s @param {number} next
 */
export function changeCstate(s, next) {
  const old = s.cstate;
  if (old === next) return;
  s.log.debug(`cstate ${old} -> ${next}`);
  s.cstate = next;
  if (
    old > TCP_PENDING !== next > TCP_PENDING ||
    old > NOT_CONNECTED !== next > NOT_CONNECTED
  ) {
    kybd.kybdConnect(s);
    ctlrConnect(s);
    frontendHook(s);
    replayDisconnectSets(s);
    scrollConnect(s);
  }
  if (next >= RESOLVING && next <= TELNET_PENDING) uiConnect(s);
  if (next > TELNET_PENDING) {
    if (next === CONNECTED_UNBOUND) uiConnect(s);
    kybd.kybdIn3270(s);
    ctlrConnect(s);
    frontendHook(s);
    scrollConnect(s);
  }
}

/**
 * s3270_connect() or b3270_connect(): an implied EraseWriteAlternate.
 * b3270 also reports the connection, and erases only when that report leaves not-connected.
 * @param {State} s
 */
function frontendHook(s) {
  if (s.options.frontend === "b3270") uiConnect(s);
  else if (isConnected(s)) erase(s, true);
}

/** task.c's KBWAIT: the keyboard is locked for something the host will end. @param {State} s */
const kbwait = (s) => (s.kybdlock & kybd.KBWAIT_MASK) !== 0;
/** CKBWAIT: Open and an AID wait for the host to unlock the keyboard. @param {State} s */
const ckbwait = (s) => s.options.aidWait && kbwait(s);

/**
 * Dup/FieldMark from a script fail on an operator error unless told NoFailOnError.
 * @param {State} s @param {string} name @param {string[]} args
 * @param {(s: State, oerrFail: boolean) => boolean} action
 */
function withOerrFail(s, name, args, action) {
  if (args.length > 1) {
    popupError(s, "E2331", `${name}() requires 0 or 1 arguments`);
    return false;
  }
  const keyword = (args[0] ?? "failonerror").toLowerCase();
  if (keyword !== "failonerror" && keyword !== "nofailonerror") {
    popupError(
      s,
      "E2332",
      `${name}(): Parameter must be failonerror or nofailonerror`,
    );
    return false;
  }
  return action(s, keyword === "failonerror");
}

/**
 * x3270 action names, so a script written for s3270 reads the same here.
 * Each takes the State plus the action's arguments and returns false where s3270 would say "error";
 * the ones that wait for the host return that as a Promise.
 * @type {Record<string, (s: State, ...args: any[]) => boolean | Promise<boolean>>}
 */
export const ACTIONS = {
  Query: (/** @type {State} */ s, /** @type {any[]} */ ...args) =>
    query(s, "Query", args),
  Show: (/** @type {State} */ s, /** @type {any[]} */ ...args) =>
    query(s, "Show", args),
  Ascii: read.ascii,
  Ascii1: read.ascii1,
  AsciiField: read.asciiField,
  Ebcdic: read.ebcdic,
  Ebcdic1: read.ebcdic1,
  EbcdicField: read.ebcdicField,
  ReadBuffer: read.readBuffer,
  Enter: kybd.enter,
  PF: kybd.pf,
  PA: kybd.pa,
  Clear: kybd.clearKey,
  SysReq: kybd.sysReq,
  Attn: kybd.attn,
  Interrupt: kybd.interrupt,
  Reset: kybd.reset,
  Tab: kybd.tab,
  BackTab: kybd.backTab,
  Home: kybd.home,
  Left: kybd.left,
  Right: kybd.right,
  Left2: kybd.left2,
  Right2: kybd.right2,
  Up: kybd.up,
  Down: kybd.down,
  Newline: kybd.newline,
  Delete: kybd.deleteKey,
  BackSpace: kybd.backSpace,
  Erase: kybd.erase,
  EraseEOF: kybd.eraseEOF,
  EraseInput: kybd.eraseInput,
  DeleteWord: kybd.deleteWord,
  DeleteField: kybd.deleteField,
  FieldEnd: kybd.fieldEnd,
  NextWord: kybd.nextWord,
  PreviousWord: kybd.previousWord,
  Dup: (s, ...args) => withOerrFail(s, "Dup", args, kybd.dup),
  FieldMark: (s, ...args) => withOerrFail(s, "FieldMark", args, kybd.fieldMark),
  CursorSelect: kybd.cursorSelect,
  Insert: (s) => set(s, "insertMode", "true"),
  ToggleInsert: (s) => toggle(s, "insertMode"),
  ToggleReverse: (s) => toggle(s, "reverseInputMode"),
  Flip: (s) => toggle(s, "rightToLeftMode"),
  MonoCase: (s, ...args) => {
    if (!args.length) return toggle(s, "monoCase");
    popupError(s, "E2333", "MonoCase() requires 0 arguments");
    return false;
  },
  CircumNot: (s, ...args) => {
    if (args.length) {
      popupError(s, "E2334", "CircumNot() requires 0 arguments");
      return false;
    }
    kybd.keyUnicode(s, in3270(s) ? 0xac : 0x5e, { oerrFail: true });
    return true;
  },
  MoveCursor: (s, a, b) =>
    kybd.moveCursor(
      s,
      parseInt(a, 10) || 0,
      b === undefined ? b : parseInt(b, 10) || 0,
      0,
    ),
  MoveCursor1: (s, a, b) =>
    kybd.moveCursor(
      s,
      parseInt(a, 10) || 0,
      b === undefined ? b : parseInt(b, 10) || 0,
      1,
    ),
  String: (s, ...args) => {
    kybd.emulateInput(s, args.join(""), false);
    return true;
  },
  Key: kybd.keyAction,
  End: kybd.fieldEnd,
  Set: set,
  Toggle: toggle,
  Scroll: scrollAction,
};

/**
 * What String(), PasteString() and HexString() type, read from their arguments the way kybd.c does.
 * PasteString's arguments are UTF-8 in hex.
 * @param {string} name @param {string[]} args
 * @returns {{mode: StringMode | "none", text: string, margin?: boolean} | {error: string}}
 */
function stringInput(name, args) {
  const strip0x = (/** @type {string} */ a) =>
    /^0x/i.test(a) ? a.slice(2) : a;
  if (name === "String") {
    const rest = args[0]?.toLowerCase() === "-subst" ? args.slice(1) : args;
    const text = rest.join("");
    return { mode: text ? "string" : "none", text };
  }
  if (name === "PasteString") {
    if (args.length < 1 || args.length > 2)
      return { error: "PasteString() requires 1 or 2 arguments" };
    const margin = args[0].toLowerCase() !== "-nomargin";
    const rest = margin ? args : args.slice(1);
    const hex = rest.map(strip0x).join("");
    if (!hex) return { mode: "none", text: "" };
    if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2)
      return { error: "Invalid hexadecimal paste data" };
    try {
      const utf8 = new TextDecoder("utf-8", { fatal: true });
      const text = utf8.decode(Buffer.from(hex, "hex"));
      return { mode: "paste", text, margin };
    } catch {
      return { error: "Invalid hexadecimal paste data" };
    }
  }
  const ascii = args[0]?.toLowerCase() === "-ascii";
  const hex = (ascii ? args.slice(1) : args).map(strip0x).join("");
  if (!/^[0-9a-f]*$/i.test(hex))
    return { error: "HexString(): Invalid hex character" };
  if (hex.length % 2) return { error: "HexString(): Odd number of nybbles" };
  if (!hex) return { mode: "none", text: "" };
  if (!ascii) return { mode: "hex", text: hex };
  // The String() still runs, but emulate_input() types nothing when the bytes aren't UTF-8.
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    const text = utf8.decode(Buffer.from(hex, "hex"));
    return { mode: "string", text: text.split("\0")[0] };
  } catch {
    return { mode: "string", text: "" };
  }
}

/** @param {Logger} log @param {RunText} out @param {ErrorCode} code @param {string[]} lines */
function fail(log, out, code, ...lines) {
  log.warn(`${code} ${lines.join(" ")}`);
  for (const line of lines) {
    out.text.push(line);
    out.codes.push(code);
  }
}

/** Node's certificate errors as OpenSSL's verify texts and numbers, the way b3270 shows them. */
const OPENSSL_VERIFY_ERRORS = /** @type {Record<string, string>} */ ({
  CERT_NOT_YET_VALID: "certificate is not yet valid (9)",
  CERT_HAS_EXPIRED: "certificate has expired (10)",
  DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed certificate (18)",
  SELF_SIGNED_CERT_IN_CHAIN:
    "self-signed certificate in certificate chain (19)",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY:
    "unable to get local issuer certificate (20)",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE:
    "unable to verify the first certificate (21)",
  CERT_REVOKED: "certificate revoked (23)",
  ERR_TLS_CERT_ALTNAME_INVALID: "hostname mismatch (62)",
});

/** x3270 matches action names without regard to case. */
export const ACTION_NAMES = new Map(
  [
    ...Object.keys(ACTIONS),
    "Open",
    "Connect",
    "Disconnect",
    "Close",
    "Reconnect",
    "Quit",
    "Exit",
    "PasteString",
    "HexString",
  ].map((name) => [name.toLowerCase(), name]),
);

/** How long b3270 waits after reaching 3270 mode before it starts the printer. */
const PRINTER_DELAY_MS = 3000;

/**
 * A TN3270 client session over TCP or TLS.
 * Events: "update" (screen or keyboard changed), "close",
 * "print" (text the printer LU printed), "print-end" (its job ended),
 * "print-error" (the printer session failed, with an AppError).
 */
export class Emulator extends EventEmitter {
  /** @param {Partial<Options>} [options] @param {Logger} [log] */
  constructor(options = {}, log = SILENT) {
    super();
    /** @type {net.Socket | null} */
    this.socket = null;
    /** What Open() last tried, for Reconnect(). */
    this.lastTarget = "";
    /** @type {tls.ConnectionOptions | false} how the display connected, for its printer */
    this.tlsOptions = false;
    /** @type {PrinterSession | null} */
    this.printer = null;
    /** @type {NodeJS.Timeout | null} */
    this.printerDelay = null;
    this.log = log;
    /** @type {number | undefined} */
    this.lastKybdlock = undefined;
    /** @type {number | undefined} */
    this.lastCstate = undefined;
    this.s = createState(options, {
      write: (bytes) => {
        this.log.debug(`> ${bytes.length} bytes`);
        if (!this.socket) return;
        this.socket.write(bytes);
        this.s.stats.bsent += bytes.length;
        this.s.ui.b3270?.statsPoke(this.s);
      },
      emit: (e) => {
        if (e.type === "alarm") this.s.ui.out("bell", {});
        if (e.type === "timer") this.flush();
      },
      log,
    });
    initializeIndications(this.s);
  }

  /**
   * Connects; resolves once the socket is up (the TELNET negotiation follows on its own).
   * @param {string} host @param {number} port
   * @param {{tls?: boolean | tls.ConnectionOptions, lu?: string, prefixes?: string}} [how]
   *   lu overrides options.lu; prefixes are x3270's host prefixes, of which C, N and S change the protocol
   */
  connect(host, port, how = {}) {
    const s = this.s;
    if (s.cstate !== NOT_CONNECTED) throw new AppError("E2101");
    s.luName = how.lu ?? s.options.lu;
    s.hostPrefixes = how.prefixes ?? "";
    netSetDefaultTermtype(s);
    s.connHost = host;
    s.connPort = port;
    s.secure = !!how.tls;
    this.tlsOptions = how.tls
      ? typeof how.tls === "object"
        ? how.tls
        : {}
      : false;
    s.verified = false;
    s.tlsCertInfo = s.tlsSessionInfo = null;
    s.stats = { brcvd: 0, rrcvd: 0, bsent: 0, rsent: 0 };
    this.log.info(`connecting to ${host}:${port}${how.tls ? " with TLS" : ""}`);
    changeCstate(s, RESOLVING);
    changeCstate(s, TCP_PENDING);
    this.flush();
    return new Promise((resolve, reject) => {
      const tlsOptions = typeof how.tls === "object" ? how.tls : {};
      const socket = how.tls
        ? tls.connect({
            host,
            port,
            servername: net.isIP(host) ? undefined : host,
            ...tlsOptions,
          })
        : net.connect({ host, port });
      this.socket = socket;
      socket.setNoDelay(true);
      let up = false;
      // x3270 reports the TCP connection, then the TLS handshake, then TELNET.
      if (how.tls)
        socket.once("connect", () => {
          changeCstate(s, TELNET_PENDING);
          changeCstate(s, TLS_PENDING);
          this.flush();
        });
      socket.once(how.tls ? "secureConnect" : "connect", () => {
        up = true;
        if (socket instanceof tls.TLSSocket) s.verified = socket.authorized;
        this.log.info(`connected to ${host}:${port}`);
        netConnected(s);
        this.flush();
        resolve(undefined);
      });
      socket.on("data", (/** @type {Buffer} */ buf) => {
        this.log.debug(`< ${buf.length} bytes`);
        s.stats.brcvd += buf.length;
        s.ui.b3270?.statsPoke(s);
        if (!netInput(s, buf)) {
          this.log.warn(
            `E2103 disconnecting: ${s.connectError || "host data ended the session"}`,
          );
          socket.destroy();
        }
        this.flush();
      });
      socket.on("error", (e) => {
        const err = new AppError(
          how.tls ? "E2104" : "E2102",
          `${host}:${port}: ${e.message}`,
          e,
        );
        this.log.warn(`${err.code} socket error\n${e.stack}`);
        if (up) return;
        // Not connected by the time Open() answers, so a retry right after it can connect.
        this.socket = null;
        netDisconnected(s);
        this.flush();
        reject(err);
      });
      socket.on("close", () => {
        if (this.socket !== socket) return;
        this.log.info(`disconnected from ${host}:${port}`);
        this.socket = null;
        netDisconnected(s);
        this.flush();
        this.emit("close");
      });
    });
  }

  close() {
    this.socket?.destroy();
  }

  /** Like close(), but the state changes before this returns, as with b3270's Disconnect(). */
  disconnect() {
    const socket = this.socket;
    if (!socket) return;
    this.log.info("disconnecting");
    this.socket = null;
    socket.destroy();
    netDisconnected(this.s);
    this.flush();
    this.emit("close");
  }

  /**
   * Streams b3270-style indications, as {kind, body} pairs: first an initialize block, then
   * every change. A screen indication
   * only lists the rows that changed, which ui.saved holds rendered, unless `b3270` draws instead.
   * @param {(indication: {kind: string, body: any}) => void} listener
   * @param {import("./ui.js").B3270Hooks | null} [b3270]
   */
  indications(listener, b3270 = null) {
    const s = this.s;
    s.ui = createUi((kind, body) => listener({ kind, body }), b3270);
    for (const indication of initializeIndications(s)) listener(indication);
  }

  /**
   * Set()s a model and oversize, as a run. Like b3270, Set() drops a cleared oversize
   * without resizing the screen, so clearing one asks for the model's own size instead.
   * @param {2 | 3 | 4 | 5} model @param {string} oversize `<cols>x<rows>`, or "" for none
   */
  setSize(model, oversize) {
    const s = this.s;
    const now = s.options.oversize ?? "";
    const [rows, cols] = MODEL_SIZES[model];
    const wanted = oversize === "" && now !== "" ? `${cols}x${rows}` : oversize;
    /** @type {string[]} */
    const args = [];
    if (model !== s.model) args.push("model", String(model));
    if (wanted !== now) args.push("oversize", wanted);
    return this.run(args.length > 0 ? [{ action: "Set", args }] : []);
  }

  /**
   * b3270's run: the actions in order, stopping at the first failure.
   * Like b3270, Open waits for the host to let the keyboard go, and so does an action that sends an AID.
   * @param {{action: string, args?: any[], hiddenOnly?: boolean}[]} actions
   * @returns {Promise<{success: boolean, text: string[], codes: (ErrorCode | null)[], time: number}>} codes holds each line's error code, or null for output; time is in seconds
   */
  async run(actions) {
    // Never starts inside its caller: a run started from an indication would otherwise run in the middle of the one emitting it.
    await null;
    const s = this.s;
    const started = performance.now();
    /** @type {RunText} */
    const out = { text: [], codes: [] };
    let success = true;
    let quitting = false;
    s.runSeq++;
    for (const { action, args = [], hiddenOnly = false } of actions) {
      s.runAction = action;
      s.runArgs = args;
      // Only the name: the arguments can be a typed password.
      this.log.debug(`run ${action}`);
      const name = ACTION_NAMES.get(action.toLowerCase());
      if (name === "Open" || name === "Connect") {
        const failure = await this.open(String(args[0] ?? ""));
        if (failure) fail(this.log, out, failure.code, ...failure.lines);
        success = failure === null;
      } else if (name === "Disconnect" || name === "Close") {
        success = args.length === 0;
        if (success) this.disconnect();
        else fail(this.log, out, "E2327", "Disconnect() requires 0 arguments");
      } else if (name === "Reconnect") {
        const error = this.reconnectError(args);
        if (error) {
          fail(this.log, out, "E2325", error);
          success = false;
        } else {
          const failure = await this.open(this.lastTarget);
          if (failure) fail(this.log, out, failure.code, ...failure.lines);
          success = failure === null;
        }
      } else if (name === "Quit" || name === "Exit") {
        success = args.length <= 1;
        if (success) quitting = true;
        else fail(this.log, out, "E2328", "Quit() requires 0 or 1 arguments");
      } else if (
        name === "String" ||
        name === "PasteString" ||
        name === "HexString"
      ) {
        const input = stringInput(name, args.map(String));
        if ("error" in input) {
          fail(this.log, out, "E2324", input.error);
          success = false;
        } else if (input.mode !== "none")
          success = await this.string(
            input.text,
            input.mode,
            out,
            input.margin ?? true,
            hiddenOnly,
          );
      } else if (!name) {
        fail(this.log, out, "E2312", `Unknown action: ${action}`);
        success = false;
      } else {
        const waiting = kbwait(s);
        s.runText = out;
        const done = ACTIONS[name](s, ...args);
        s.runText = null;
        this.flush();
        // run_action_entry()'s return value is ignored: an action fails by popping up an error.
        const async = done instanceof Promise;
        if (async) await done;
        success = out.codes.every((code) => code === null);
        if (success && !waiting && ckbwait(s))
          await this.untilKeyboardWaitEnds();
      }
      this.flush();
      if (!success) break;
    }
    const time = Math.round(performance.now() - started) / 1000;
    if (quitting) {
      this.log.info("Quit(): ending the session");
      this.disconnect();
    }
    return { success, text: out.text, codes: out.codes, time };
  }

  /**
   * String(), PasteString() and HexString() the way stringscript.c runs them: typing pauses whenever
   * the keyboard locks for the host, and any other lock ends it.
   * @param {string} text @param {StringMode} mode @param {RunText} out
   * @param {boolean} margin
   * @param {boolean} hiddenOnly
   */
  async string(text, mode, out, margin, hiddenOnly) {
    const s = this.s;
    let rest = Array.from(text);
    let aborted = false;
    statusFlag(s, "script", true);
    try {
      for (;;) {
        if (s.kybdlock & kybd.KL_OERR_MASK) {
          fail(this.log, out, "E2329", "Operator error");
          return false;
        }
        if (kbwait(s)) {
          this.flush();
          await this.untilKeyboardWaitEnds();
          continue;
        }
        if (aborted) {
          fail(this.log, out, "E2317", "String() terminated due to error");
          return false;
        }
        if (s.kybdlock & kybd.KL_NOT_CONNECTED && rest.length === 0)
          return true;
        if (s.kybdlock) {
          fail(this.log, out, "E2314", "Canceled");
          return false;
        }
        if (rest.length === 0) return true;
        s.runText = out;
        const errors = out.codes.filter(Boolean).length;
        if (mode === "hex") {
          kybd.hexInput(s, rest.join(""));
          rest = [];
        } else {
          const left = kybd.emulateInput(
            s,
            rest.join(""),
            mode === "paste",
            margin,
            hiddenOnly,
          );
          rest = mode === "paste" ? [] : resumeAfter(rest, left);
        }
        s.runText = null;
        // stringscript.c: an error popped up by the input fails the String once it has to resume.
        aborted = out.codes.filter(Boolean).length > errors;
        if (hiddenOnly && aborted) return false;
        if (s.kybdlock & kybd.KL_OERR_MASK) {
          fail(this.log, out, "E2330", "Operator error");
          return false;
        }
        if (rest.length === 0 && !kbwait(s)) return true;
      }
    } finally {
      statusFlag(s, "script", false);
    }
  }

  /** Why Reconnect() can't, or "". @param {any[]} args */
  reconnectError(args) {
    const s = this.s;
    if (args.length) return "Reconnect() requires 0 arguments";
    if (s.cstate > NOT_CONNECTED && s.cstate !== RECONNECTING)
      return "Reconnect(): Already connected";
    if (!this.lastTarget) return "Reconnect(): No previous host to connect to";
    return "";
  }

  /** Resolves once the host has unlocked the keyboard, or the session has ended. */
  untilKeyboardWaitEnds() {
    return this.waitFor((x) => !kbwait(x.s)).catch(() => {});
  }

  /**
   * host_connect() for run(): Open("[L:][Y:][lu@]host[:port][=accept]") connects and waits for the
   * keyboard; resolves to why it failed, with the lines for the run-result, or null.
   * @param {string} target
   * @returns {Promise<OpenFailure | null>}
   */
  async open(target) {
    if (!target.trim())
      return { code: "E2115", lines: ["Invalid (empty) hostname"] };
    const spec = splitHost(target);
    if ("error" in spec) {
      this.log.warn(`E2108 open: ${spec.error}`);
      return { code: "E2108", lines: [spec.error] };
    }
    this.lastTarget = target;
    const { prefixes, lu, host, accept } = spec;
    const ignored = prefixes.replace(/[LYNSCB]/g, "");
    if (ignored)
      this.log.warn(
        `E2109 open ${target}: prefixes ${ignored} not supported, ignored`,
      );
    const port = Number(spec.port ?? 23);
    if (!/^\d+$/.test(spec.port ?? "23") || port > 65535) {
      this.log.warn(`E2110 open ${target}: invalid port ${spec.port}`);
      return {
        code: "E2110",
        lines: ["Connection failed:", `${host}/${spec.port}:`, "Invalid port"],
      };
    }
    const useTls = prefixes.includes("L");
    const caFile = this.s.options.caFile;
    let ca;
    if (useTls && caFile) {
      try {
        ca = readFileSync(caFile);
      } catch (e) {
        this.log.warn(`E2111 open ${target}: cannot read caFile\n${e}`);
        return {
          code: "E2111",
          lines: ["Connection failed:", `caFile ${caFile}: ${e}`],
        };
      }
    }
    /** @type {tls.ConnectionOptions | false} */
    const tlsOptions = useTls && {
      ca,
      rejectUnauthorized:
        this.s.options.verifyHostCert && !prefixes.includes("Y"),
      ...(accept !== null && {
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(accept, cert),
      }),
    };
    try {
      await this.connect(host, port, {
        tls: tlsOptions,
        lu: lu ?? undefined,
        prefixes,
      });
    } catch (e) {
      const err = /** @type {AppError} */ (e);
      this.log.warn(`E2106 open ${target} failed\n${err.stack}`);
      const cause = /** @type {NodeJS.ErrnoException | undefined} */ (
        err.cause
      );
      const code = err.code;
      if (cause?.code === "ECONNREFUSED")
        return {
          code,
          lines: [
            "Connection failed:",
            `${host}, port ${port}: Connection refused`,
          ],
        };
      const verifyError = cause?.code && OPENSSL_VERIFY_ERRORS[cause.code];
      if (verifyError)
        return {
          code,
          lines: [
            "Connection failed:",
            "TLS: Host certificate verification failed:",
            verifyError,
          ],
        };
      return { code, lines: ["Connection failed:", err.summary] };
    }
    try {
      await this.waitFor(
        () =>
          this.s.cstate > TELNET_PENDING &&
          !(this.s.kybdlock & kybd.KL_AWAITING_FIRST),
      );
      return null;
    } catch {
      this.log.warn(
        `E2107 open ${target}: connection closed before the keyboard unlocked`,
      );
      return { code: "E2107", lines: ["Connection failed"] };
    }
  }

  /**
   * Runs an x3270 action by name, e.g. action("PF", 3) or action("String", "logon\\n").
   * @param {string} name @param {...any} args
   */
  action(name, ...args) {
    const fn = ACTIONS[name];
    if (!fn) throw new AppError("E2311", name);
    this.log.debug(
      `action ${name}(${args.map((a) => JSON.stringify(a)).join(", ")})`,
    );
    const ok = fn(this.s, ...args);
    this.flush();
    return ok;
  }

  /** Tells listeners once per batch of changes, instead of once per cell. */
  flush() {
    const s = this.s;
    screenDisp(s);
    if (s.cstate !== this.lastCstate) this.checkPrinter();
    if (
      !s.changed &&
      s.kybdlock === this.lastKybdlock &&
      s.cstate === this.lastCstate
    )
      return;
    s.changed = false;
    this.lastKybdlock = s.kybdlock;
    this.lastCstate = s.cstate;
    this.emit("update");
  }

  /**
   * pr3287_connected() and pr3287_disconnected(): the printer LU in options.printerLu runs
   * while the display is in 3270 mode. "." associates it with the display's own LU.
   */
  checkPrinter() {
    const s = this.s;
    const lu = s.options.printerLu;
    const running = this.printer !== null || this.printerDelay !== null;
    if (!in3270(s)) {
      if (running) this.stopPrinter();
      return;
    }
    if (running) {
      if (lu === "." && !inE(s)) this.stopPrinter();
      return;
    }
    if (!lu) return;
    if (lu === "." && (s.cstate !== CONNECTED_TN3270E || !s.connectedLu))
      return;
    const assoc = lu === "." ? s.connectedLu : null;
    const delay = Number(process.env["PRINTER_DELAY_MS"]) || PRINTER_DELAY_MS;
    this.log.info(`printer starts in ${delay} ms`);
    this.printerDelay = setTimeout(() => {
      this.printerDelay = null;
      this.startPrinter(assoc, assoc ? null : lu);
    }, delay);
  }

  /** @param {string | null} assoc @param {string | null} lu */
  startPrinter(assoc, lu) {
    const s = this.s;
    const printer = new PrinterSession({
      host: s.connHost,
      port: s.connPort,
      tls: this.tlsOptions,
      assoc,
      lu,
      codePage: s.codePage,
      log: this.log,
    });
    this.printer = printer;
    s.ui.out("oia", {
      field: "printer-session",
      value: true,
      lu: assoc ?? lu,
    });
    printer.on("data", (text) => this.emit("print", text));
    printer.on("eoj", () => this.emit("print-end"));
    printer.on("close", (/** @type {AppError | undefined} */ err) => {
      if (this.printer === printer) this.printer = null;
      s.ui.out("oia", { field: "printer-session", value: false });
      if (err) this.emit("print-error", err);
    });
  }

  stopPrinter() {
    this.log.info("stopping the printer");
    if (this.printerDelay) clearTimeout(this.printerDelay);
    this.printerDelay = null;
    this.printer?.close();
    this.printer = null;
  }

  /** Resolves the first time pred() holds, checked after every update. @param {(s: Emulator) => boolean} pred */
  waitFor(pred) {
    if (pred(this)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!pred(this)) return;
        this.off("update", check);
        this.off("close", closed);
        resolve(undefined);
      };
      const closed = () => {
        this.off("update", check);
        reject(new AppError("E2105"));
      };
      this.on("update", check);
      this.once("close", closed);
    });
  }
}
