import { randomUUID } from "node:crypto";
import { MODEL_SIZES, Session as Emulator } from "../3270/src/index.js";
import { editableSnapshot, changedRuns } from "./history.js";
import { ScreenModel } from "./screen.js";
import { OiaModel } from "./oia.js";
import { fullPaint, paintDelta } from "./paint.js";
import { pasteSegments } from "../public/paste.js";
import { AppError, describeError } from "./errors.js";
import { MAX_CELLS, isHostAllowed } from "./protocol.js";
import { logger, logsDebug } from "./log.js";
import { requestPassTicket } from "./dcas.js";
import { makePassTicket } from "./passticket.js";

/**
 * @typedef {object} Viewer
 * @property {string} id
 * @property {'controller' | 'observer'} role
 * @property {string} [ip]
 * @property {string} [user]
 * @property {string} [pass] what the browser came back with, from an earlier hello
 * @property {string} [tab] the id the browser tab sends with its saves
 * @property {boolean} [owner] set on attach
 * @property {boolean} [wantsEdit] an observer waiting for the owner's answer
 * @property {(message: import('./protocol.js').ServerMessage) => void} sendMessage
 * @property {(code?: number, reason?: string) => void} close ends the connection for good: the browser must not retry
 */

/**
 * What the owner is shown: the name the proxy vouched for, else the address.
 *
 * @param {Viewer} viewer
 * @returns {string}
 */
function nameOf(viewer) {
  return viewer.user || viewer.ip || "Someone";
}

/** Deep enough for a screen's worth of typing, shallow enough to forget. */
const HISTORY_LIMIT = 100;
const INPUT_QUEUE_LIMIT = 256;

/** The keys that hand the screen to the host. @type {ReadonlySet<string>} */
const AID_ACTIONS = new Set([
  "Enter",
  "PF",
  "PA",
  "Clear",
  "Attn",
  "SysReq",
  "CursorSelect",
]);

/** How a user gets out of a wait for the host, so they never wait in line. */
const INTERRUPT_ACTIONS = new Set(["Reset", "Attn", "SysReq"]);

/**
 * The emulator refuses an oversize smaller than its model.
 *
 * @param {string} oversize `<cols>x<rows>`, or ''
 * @param {number} model
 * @returns {boolean}
 */
function oversizeFits(oversize, model) {
  const asked = /^(\d+)x(\d+)$/.exec(oversize);
  if (asked === null) return false;
  const [rows, cols] = modelSize(model);
  return (
    Number(asked[1]) >= cols &&
    Number(asked[2]) >= rows &&
    Number(asked[1]) * Number(asked[2]) <= MAX_CELLS
  );
}

/** @param {number} model @returns {number[]} rows and columns */
function modelSize(model) {
  return MODEL_SIZES[/** @type {2 | 3 | 4 | 5} */ (model)];
}

/** @param {string} text @returns {string} what PasteString takes */
function hex(text) {
  return Buffer.from(text, "utf8").toString("hex");
}

/**
 * @param {{ row: number, col: number }} at 0-based
 * @returns {{ action: string, args: string[] }}
 */
function moveCursor({ row, col }) {
  return { action: "MoveCursor1", args: [String(row + 1), String(col + 1)] };
}

/**
 * @param {import('./protocol.js').TransferMessage} message
 * @returns {{ action: string, args: string[] }}
 */
function transferAction(message) {
  return {
    action: "Transfer",
    args: [
      `HostFile=${message.hostFile}`,
      `HostCommand=${message.hostCommand}`,
      ...(message.upload === undefined ? [] : ["Direction=send"]),
    ],
  };
}

/**
 * What the character picker offers: blank where a byte shows nothing that can
 * be typed back, like 0xFF, which the emulator draws as a dot.
 *
 * @param {{ base: Uint32Array }} page
 * @returns {string} one character for each EBCDIC byte from 0x40 to 0xFF
 */
export function codePageChart(page) {
  let chart = "";
  for (let byte = 0x40; byte < 0xff; byte += 1) {
    const glyph = String.fromCodePoint(page.base[byte] ?? 0);
    chart += /\p{C}/u.test(glyph) ? " " : glyph;
  }
  return `${chart} `;
}

export class Session {
  /**
   * @param {import('./config.js').Config} config
   * @param {{ model?: number, oversize?: string }} [size] what to start at
   *   instead of the configured size, so nothing has to be resized after
   */
  constructor(config, size = {}) {
    /** @type {string} */
    this.id = randomUUID();
    this.startedAt = new Date().toISOString();
    this.startedBy = "";
    /** @type {string} The name the proxy vouched for, which single sign-on logs on as. */
    this.remoteUser = "";
    /** @type {import('./config.js').Config} */
    this.config = config;
    this.log = logger("session", { session: this.id });

    /** @type {OiaModel} */
    this.oia = new OiaModel();
    /** @type {number} the emulator confirms this in screen-mode. */
    this.model = size.model ?? config.emulator.model;
    /** @type {Set<Viewer>} */
    this.viewers = new Set();

    /** @type {string | null} */
    this.lastHost = null;
    /** @type {Set<Viewer>} Asked to watch, and waiting for an owner's answer. */
    this.waiting = new Set();
    /** @type {string} Handed to the owner in hello, so a reload is the owner again. */
    this.ownerPass = randomUUID();
    /** @type {Set<string>} Handed to each guest let in, so a reload need not ask again. */
    this.guestPasses = new Set();
    /** @type {boolean} Any viewer's input sets this, and it is never cleared. */
    this.touched = false;
    /** @type {number | null} A model waiting for the connection to go away. */
    this.pendingModel = null;
    /** @type {string} `<cols>x<rows>`, or '' for the model's own size. */
    this.oversize =
      size.oversize ?? String(config.emulator.settings["oversize"] ?? "");
    if (!oversizeFits(this.oversize, this.model)) this.oversize = "";
    /** @type {boolean} Whether an oversize is waiting for the connection to go
     * away. The size itself is already in `oversize`. */
    this.pendingOversize = false;
    /** @type {string} What the emulator was told, not always what was asked for. */
    this.emulatorOversize = this.oversize;

    /** @type {boolean} */
    this.flushScheduled = false;
    /** @type {boolean} */
    this.closed = false;
    /** @type {NodeJS.Timeout | null} */
    this.idleTimer = null;
    /** @type {(() => void) | null} */
    this.onClosed = null;
    /** @type {boolean} The keyboard's state changed since viewers were told. */
    this.statusStale = false;
    /** @type {{ steps: import('./protocol.js').RecorderStep[] } | null} */
    this.recording = null;

    /** @type {boolean} Viewers see nothing of the host while this is set. */
    this.loggingOn = false;
    /** @type {{ text: string, settle: (err: AppError | null) => void } | null} */
    this.screenWait = null;
    /** @type {{ code: string, message: string } | null} Why single sign-on
     * failed, kept for an owner who has not attached yet. */
    this.logonFailure = null;

    /** @type {import('./history.js').Snapshot | null} What the fields hold now. */
    this.snapshot = null;
    /** @type {number} The screen's version when `snapshot` was last compared. */
    this.snapshotVersion = -1;
    /** @type {import('./history.js').Snapshot[]} States to undo back through. */
    this.undoStack = [];
    /** @type {import('./history.js').Snapshot[]} States undone, to redo forward. */
    this.redoStack = [];
    /** @type {Promise<void> | null} The edit in flight. Its erases and retypes
     * pass over states that were never the user's, so they are not history. */
    this.edit = null;

    /** @type {import('./protocol.js').ClientMessage[]} Input not sent to the emulator yet. */
    this.inputQueue = [];
    /** @type {Promise<void> | null} The input the emulator is working on. */
    this.input = null;
    /** @type {WeakMap<import('./protocol.js').TransferMessage, Viewer>} A macro's transfers, by who played it. */
    this.macroTransfers = new WeakMap();

    const options = {
      ...config.emulator.settings,
      model: String(this.model),
      oversize: this.oversize,
    };
    this.log.info("starting emulator", { options: JSON.stringify(options) });
    this.emulator = new Emulator(options, this.log);
    /** @type {ScreenModel} */
    this.screen = new ScreenModel(this.emulator.s);
    /** @type {string} */
    this.codePage = this.emulator.s.codePage.name;
    /** @type {string} */
    this.chart = codePageChart(this.emulator.s.codePage);

    this.startIdleTimer();

    /** @type {number} the print job streaming to the owner */
    this.printJob = 1;
    this.emulator.on("print", (/** @type {string} */ text) => {
      const owners = this.owners();
      this.log.info("print", {
        job: this.printJob,
        chars: text.length,
        owners: owners.length,
      });
      for (const owner of owners)
        owner.sendMessage({ type: "print", job: this.printJob, text });
    });
    this.emulator.on("print-end", () => {
      this.log.info("print job ended", { job: this.printJob });
      for (const owner of this.owners())
        owner.sendMessage({ type: "printEnd", job: this.printJob });
      this.printJob++;
    });
    /** @type {Viewer | null} who asked for the transfer running now */
    this.transferViewer = null;
    /** @type {number | undefined} the browser's id for it, echoed back */
    this.transferId = undefined;
    this.emulator.on("transfer", (/** @type {string} */ text) => {
      this.transferViewer?.sendMessage({
        type: "download",
        id: this.transferId,
        text,
      });
    });
    this.emulator.on("print-error", (/** @type {Error} */ err) => {
      this.reportError(new AppError("E2008", err.message, err));
    });

    // Last, as the emulator's initialize block arrives right away.
    this.emulator.indications((indication) => {
      if (!this.closed) this.handleIndication(indication);
    });
    /** @type {string} the size the viewers were last told, rows x cols */
    this.announcedSize = this.screenSize();
  }

  /**
   * @param {Array<{ action: string, args?: string[] }>} actions
   * @returns {Promise<void>} settles once the emulator has finished them, and
   *   everything they changed has been applied; never rejects
   */
  async runActions(actions) {
    if (logsDebug())
      this.log.debug("run", { actions: JSON.stringify(actions) });
    try {
      const { success, text } = await this.emulator.run(actions);
      if (success) return;
      this.log.warn("action failed", { text: text.join(" ") });
      this.sendToAll({
        type: "error",
        code: "E2005",
        message: text.join(" ") || "action failed",
      });
    } catch (cause) {
      this.reportError(new AppError("E2005", JSON.stringify(actions), cause));
    }
  }

  /**
   * @param {string} host
   * @returns {void}
   */
  connect(host) {
    if (!isHostAllowed(host, this.config.security.allowedHosts)) {
      this.reportError(new AppError("E3005", host));
      return;
    }
    this.log.info("connecting", { host });
    // The connection indication names the host without its port, so reopening
    // from it would silently land on telnet 23.
    this.lastHost = host;
    this.runActions([{ action: "Open", args: [this.openTarget(host)] }]);
  }

  /**
   * @param {string} host
   * @returns {string}
   */
  openTarget(host) {
    if (!this.config.emulator.tls || /^(?:[A-Z]:)*L:/i.test(host)) return host;
    return `L:${host}`;
  }

  /** @returns {void} */
  disconnect() {
    this.log.info("disconnecting");
    this.runActions([{ action: "Disconnect" }]);
  }

  /**
   * The emulator refuses to change the model while connected, so drop, set, reopen.
   *
   * @param {number} model
   * @returns {void}
   */
  setModel(model) {
    if (model === this.model) return;

    if (this.oia.connectionState !== "not-connected") {
      this.log.info("restarting the connection to change the model", {
        model,
        host: this.lastHost ?? "",
      });
      this.pendingModel = model;
      this.runActions([{ action: "Disconnect" }]);
      return;
    }

    this.log.info("changing model", { model, from: this.model });
    this.runActions(this.sizeActions(model));
  }

  /**
   * An oversize is what makes the emulator negotiate as IBM-DYNAMIC; like the model,
   * it only changes while disconnected.
   *
   * @param {string} value `<cols>x<rows>`, or '' for the model's own size
   * @returns {void}
   */
  setOversize(value) {
    if (value === this.oversize) return;
    this.log.info("changing oversize", {
      oversize: value,
      from: this.oversize,
    });
    this.oversize = value;

    if (this.oia.connectionState !== "not-connected") {
      this.pendingOversize = true;
      this.runActions([{ action: "Disconnect" }]);
      return;
    }

    this.runActions(this.sizeActions(this.model));
  }

  /**
   * Model and oversize go in one `Set()`: an oversize is only legal against the
   * model it was measured for. Clearing it asks for the model's own size because
   * the emulator, like b3270, drops the resource without resizing the screen.
   *
   * @param {number} model
   * @returns {Array<{ action: string, args?: string[] }>}
   */
  sizeActions(model) {
    let oversize = this.oversize;
    if (!oversizeFits(oversize, model)) {
      const [rows, cols] = modelSize(model);
      oversize = this.emulatorOversize === "" ? "" : `${cols}x${rows}`;
      this.oversize = "";
    }

    /** @type {string[]} */
    const args = [];
    if (model !== this.model) args.push("model", String(model));
    if (oversize !== this.emulatorOversize) args.push("oversize", oversize);
    this.emulatorOversize = oversize;

    return args.length > 0 ? [{ action: "Set", args }] : [];
  }

  /**
   * @param {import('./indications.js').Indication} indication
   * @returns {void}
   */
  handleIndication(indication) {
    const { kind, body } = indication;

    if (kind === "screen") {
      const update =
        /** @type {import('./indications.js').ScreenIndication} */ (body);
      this.screen.markRows(update.rows ?? []);
      this.scheduleFlush();
      return;
    }
    if (kind === "erase") {
      this.screen.markAllDirty();
      this.scheduleFlush();
      return;
    }
    if (kind === "screen-mode") {
      const mode =
        /** @type {import('./indications.js').ScreenModeIndication} */ (body);
      this.model = mode.model;
      this.screen.markAllDirty();
      this.scheduleFlush();
      return;
    }
    if (kind === "oia") {
      const { insert, lock, typeahead } = this.oia;
      this.oia.applyOia(
        /** @type {import('./indications.js').OiaIndication} */ (body),
      );
      // None of these reach a browser any other way: the lock is what macro
      // playback waits on, and insert mode shows only as a cursor shape.
      // Sent with the next paint, so the two go out as one frame.
      if (
        this.oia.insert !== insert ||
        this.oia.lock !== lock ||
        this.oia.typeahead !== typeahead
      )
        this.statusStale = true;
      this.scheduleFlush();
      return;
    }
    if (kind === "connection") {
      const connection =
        /** @type {import('./indications.js').ConnectionIndication} */ (body);
      this.log.info("connection state", {
        state: connection.state,
        host: connection.host ?? "",
      });
      const wasConnected = this.oia.connected;
      this.oia.applyConnection(connection);
      this.broadcastStatus();
      this.scheduleFlush();
      if (!this.oia.connected)
        this.screenWait?.settle(
          new AppError("E3022", "the connection dropped"),
        );
      if (!wasConnected && this.oia.connected && this.config.logon.sso)
        this.signOn();
      if (
        connection.state === "not-connected" &&
        (this.pendingModel !== null || this.pendingOversize)
      ) {
        const model = this.pendingModel ?? this.model;
        this.log.info("applying the screen size the restart was for", {
          model,
          oversize: this.oversize,
          host: this.lastHost ?? "",
        });
        this.pendingModel = null;
        this.pendingOversize = false;
        const actions = this.sizeActions(model);
        if (this.lastHost !== null)
          actions.push({
            action: "Open",
            args: [this.openTarget(this.lastHost)],
          });
        this.runActions(actions);
      }
      return;
    }
    if (kind === "popup") {
      const popup = /** @type {import('./indications.js').PopupIndication} */ (
        body
      );
      const text = popup.text ?? popup.error ?? "";
      this.log.warn("popup from emulator", { type: popup.type ?? "", text });
      this.sendToAll({ type: "error", code: "E2004", message: text });
      return;
    }
    if (kind === "ui-error") {
      const uiError =
        /** @type {import('./indications.js').UiErrorIndication} */ (body);
      this.reportError(new AppError("E2004", uiError.text ?? "protocol error"));
    }
  }

  /**
   * One frame per burst of indications, so no viewer sees a half-applied screen.
   * @returns {void}
   */
  scheduleFlush() {
    if (this.flushScheduled || this.closed) return;
    this.flushScheduled = true;
    setImmediate(() => {
      this.flushScheduled = false;
      this.flush();
    });
  }

  /** @returns {void} */
  flush() {
    if (this.closed) return;

    this.syncFields();
    this.recordHistory();

    if (this.statusStale) this.broadcastStatus();

    if (this.loggingOn) {
      this.checkScreenWait();
      return;
    }

    if (this.screenSize() !== this.announcedSize) {
      this.announceResize();
      return;
    }

    const dirtyRows = this.screen.takeDirtyRows();
    // A cursor move touches no row, and it is the whole of what a Left or a Tab
    // does, so it has to be asked about separately.
    const cursorMoved = this.screen.takeCursorMoved();
    if (dirtyRows.length === 0 && !cursorMoved) return;

    this.sendToAll(paintDelta(this.screen, dirtyRows));
  }

  /**
   * Screen indications carry no field boundaries, so the field map comes from
   * the emulator's own buffer. Cheap when nothing changed.
   *
   * @returns {void}
   */
  syncFields() {
    const { fa, rows, cols } = this.emulator.s;
    this.screen.applyFieldAttributes(fa.subarray(0, rows * cols));
  }

  /**
   * Every edit the user makes goes through here, so that one thing the
   * user did is one undo step: the emulator reports a batch in pieces, and the
   * states in the middle of it were never anyone's.
   *
   * @param {{ action: string, args?: string[] }[]} actions
   * @returns {Promise<void>}
   */
  runEdit(actions) {
    // The state the edit starts from is the step to undo back to, even when no
    // flush has recorded it yet.
    this.recordHistory();
    const edit = this.runActions(actions);
    this.edit = edit;
    return edit.then(() => {
      if (this.edit !== edit) return;
      // Settled, so the state it reached is a step to undo back to.
      this.edit = null;
      this.scheduleFlush();
    });
  }

  /**
   * One undo step per settled edit. A restore sets `snapshot` before it runs, so
   * the state it lands on comes back looking like no change at all.
   *
   * @returns {void}
   */
  recordHistory() {
    if (this.edit !== null) return;
    if (this.snapshot !== null && this.screen.version === this.snapshotVersion)
      return;
    this.snapshotVersion = this.screen.version;

    const snapshot = editableSnapshot(
      this.screen.cells,
      this.screen.inputCells,
      this.screen.fieldsFormatted,
      this.screen.cols,
      this.screen.cursor,
    );
    if (snapshot === null) return;

    if (this.snapshot === null) {
      this.snapshot = snapshot;
      return;
    }
    // A new field layout is a new screen: the old states describe fields that
    // are no longer there.
    if (snapshot.layout !== this.snapshot.layout) {
      this.clearHistory("the field layout changed");
      this.snapshot = snapshot;
      return;
    }
    if (snapshot.key === this.snapshot.key) return;

    this.undoStack.push(this.snapshot);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
    this.snapshot = snapshot;
  }

  /**
   * @param {string} why for the log; history is cheap to lose but never silently
   * @returns {void}
   */
  clearHistory(why) {
    if (this.undoStack.length === 0 && this.redoStack.length === 0) return;
    this.log.info("history cleared", {
      why,
      undo: this.undoStack.length,
      redo: this.redoStack.length,
    });
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }

  /**
   * Ctrl+Z and Ctrl+R: put the editable fields back the way they were, erasing
   * and retyping only the runs that differ, then returning the cursor.
   *
   * @param {boolean} back true undoes, false redoes
   * @returns {Promise<void> | null} null for nothing to step to
   */
  stepHistory(back) {
    this.recordHistory();
    const from = back ? this.undoStack : this.redoStack;
    const to = back ? this.redoStack : this.undoStack;
    const target = from.pop();
    if (target === undefined || this.snapshot === null) {
      this.log.info(back ? "nothing to undo" : "nothing to redo", {});
      return null;
    }
    to.push(this.snapshot);

    const runs = changedRuns(target, this.screen.cells, this.screen.cols);
    this.log.info(back ? "undo" : "redo", {
      fields: runs.length,
      undo: this.undoStack.length,
      redo: this.redoStack.length,
    });

    /** @type {{ action: string, args: string[] }[]} */
    const actions = [];
    for (const run of runs) {
      actions.push(moveCursor(run));
      actions.push({ action: "EraseEOF", args: [] });
      const text = run.text.replace(/ +$/, "");
      if (text !== "")
        actions.push({
          action: "PasteString",
          args: [hex(text)],
        });
    }
    actions.push(moveCursor(target.cursor));

    const edit = this.runEdit(actions);
    this.snapshot = target;
    return edit;
  }

  /** @returns {string} `<rows>x<cols>` */
  screenSize() {
    return `${this.screen.rows}x${this.screen.cols}`;
  }

  /** @returns {string[]} one plain-text line per row */
  screenLines() {
    const lines = [];
    for (let row = 0; row < this.screen.rows; row++)
      lines.push(this.screen.rowText(row));
    return lines;
  }

  /**
   * @param {Omit<import('./protocol.js').RecorderStep, 'cursor' | 'paint'>} step
   * @returns {void}
   */
  pushRecorderStep(step) {
    if (this.recording === null) return;
    const recorded = {
      ...step,
      paint: fullPaint(this.screen),
      cursor: { row: this.screen.cursor.row, col: this.screen.cursor.col },
    };
    const hidden = this.screen.hiddenRuns();
    if (hidden.length > 0) recorded.hidden = hidden;
    this.recording.steps.push(recorded);
    this.sendToAll({ type: "recorderStep", step: recorded });
  }

  /**
   * @param {string} action
   * @param {string[]} [args]
   * @returns {void}
   */
  record(action, args = []) {
    if (this.recording === null) return;
    this.pushRecorderStep({ screen: this.screenLines(), action, args });
  }

  /**
   * One marker per run, so a recording never carries what was typed.
   * @returns {void}
   */
  recordPassword() {
    if (this.recording === null) return;
    const steps = this.recording.steps;
    if (steps.length > 0 && steps[steps.length - 1].password === true) return;
    this.pushRecorderStep({ screen: this.screenLines(), password: true });
  }

  /**
   * Single sign-on, as the user the proxy named, with a PassTicket made here
   * from the application's key when there is one, and from DCAS otherwise.
   * Any failure hands the owner the logon dialog instead.
   *
   * @returns {Promise<void>}
   */
  async signOn() {
    const { dcas, passticket, timeoutMs } = this.config.logon;
    // RACF user IDs are upper case, and the PassTicket is made for exactly that.
    const user = this.remoteUser.toUpperCase();
    try {
      if (user === "") throw new AppError("E3023", this.id);
      await this.logon(user, () =>
        passticket.keyFile !== ""
          ? makePassTicket(passticket, user)
          : requestPassTicket(dcas, user, timeoutMs),
      );
      this.logonFailure = null;
    } catch (err) {
      this.log.error(err, { user });
      const { code, summary } = describeError(err);
      const owners = this.owners();
      for (const owner of owners)
        owner.sendMessage({ type: "logon", code, message: summary });
      this.logonFailure =
        owners.length === 0 ? { code, message: summary } : null;
    }
  }

  /**
   * The owner's logon, from the dialog.
   *
   * @param {string} pass the owner's
   * @param {string} user
   * @param {string} password
   * @returns {Promise<void>}
   */
  async logonByHand(pass, user, password) {
    if (pass !== this.ownerPass) throw new AppError("E3019", this.id);
    await this.logon(user, async () => password);
    this.logonFailure = null;
  }

  /**
   * Waits for the logon screen, types the user, Newline, the password and
   * Enter, then waits for the screen a logon lands on. Viewers are shown none
   * of the host until it has finished or failed. The password goes straight to
   * the emulator: never to the log, the recorder or the undo history.
   *
   * @param {string} user
   * @param {() => Promise<string>} password asked for only once the logon
   *   screen is up, as a PassTicket is short-lived
   * @returns {Promise<void>}
   */
  async logon(user, password) {
    const { readyText, doneText } = this.config.logon;
    if (readyText === "" || doneText === "") throw new AppError("E3024");
    if (this.loggingOn) throw new AppError("E3026", this.id);
    this.loggingOn = true;
    this.log.info("logon starts", { user });
    try {
      await this.waitForScreen(readyText, "E3020");
      const secret = await password();
      this.log.info("logon typing", { user });
      // The run settles only once the host unlocks the keyboard after the
      // Enter, so the wait for the next screen, and its timeout, start first.
      const landed = this.waitForScreen(doneText, "E3021");
      const wait = this.screenWait;
      /** @param {AppError} err */
      const fail = (err) => {
        if (wait !== null && this.screenWait === wait) wait.settle(err);
      };
      this.emulator
        .run([
          { action: "PasteString", args: [hex(user)] },
          { action: "Newline" },
          { action: "PasteString", args: [hex(secret)] },
          { action: "Enter" },
        ])
        .then(
          ({ success, text }) => {
            if (!success) fail(new AppError("E3027", text.join(" ")));
          },
          (cause) => fail(new AppError("E3027", user, cause)),
        );
      await landed;
      this.log.info("logon finished", { user });
    } finally {
      this.loggingOn = false;
      this.clearHistory("logon");
      if (!this.closed) this.releaseScreen();
    }
  }

  /**
   * @param {string} text
   * @param {'E3020' | 'E3021'} timeoutCode
   * @returns {Promise<void>}
   */
  waitForScreen(text, timeoutCode) {
    if (!this.oia.connected)
      return Promise.reject(new AppError("E3022", this.lastHost ?? ""));
    const timeoutMs = this.config.logon.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.screenWait?.settle(
          new AppError(timeoutCode, `"${text}" after ${timeoutMs} ms`),
        );
      }, timeoutMs);
      this.screenWait = {
        text,
        settle: (err) => {
          clearTimeout(timer);
          this.screenWait = null;
          if (err === null) resolve();
          else reject(err);
        },
      };
      this.checkScreenWait();
    });
  }

  /** @returns {void} */
  checkScreenWait() {
    if (this.screenWait === null) return;
    if (this.screenLines().join("\n").includes(this.screenWait.text))
      this.screenWait.settle(null);
  }

  /** @returns {void} */
  releaseScreen() {
    if (this.screenSize() !== this.announcedSize) this.announceResize();
    else this.repaintAll();
  }

  /** @returns {void} */
  announceResize() {
    this.announcedSize = this.screenSize();
    this.log.info("screen size changed", {
      model: this.model,
      rows: this.screen.rows,
      cols: this.screen.cols,
    });
    this.sendToAll({
      type: "screen",
      model: this.model,
      rows: this.screen.rows,
      cols: this.screen.cols,
      oversize: this.oversize,
    });
    this.repaintAll();
  }

  /** @returns {void} */
  repaintAll() {
    // Pending deltas are about to be painted over, and are against the old size.
    this.screen.takeDirtyRows();
    this.screen.takeCursorMoved();
    for (const viewer of this.viewers) this.repaint(viewer);
  }

  /**
   * @param {Viewer} viewer
   * @returns {void}
   */
  repaint(viewer) {
    if (this.loggingOn) return;
    viewer.sendMessage(fullPaint(this.screen));
  }

  /**
   * @param {Viewer} viewer
   * @returns {void}
   */
  attach(viewer) {
    if (
      this.viewers.size + this.waiting.size >=
      this.config.sessions.maxViewersPerSession
    ) {
      throw new AppError(
        "E3003",
        `session ${this.id} already has ${this.viewers.size} viewers`,
      );
    }

    const isGuest =
      viewer.pass !== undefined && this.guestPasses.has(viewer.pass);
    // Nobody here to ask, so whoever opens an empty session owns it.
    const empty = this.viewers.size === 0 && this.waiting.size === 0;
    viewer.owner = viewer.pass === this.ownerPass || (empty && !isGuest);
    viewer.role = viewer.owner ? "controller" : "observer";
    viewer.wantsEdit = false;
    if (viewer.owner) viewer.pass = this.ownerPass;
    if (viewer.owner || isGuest) {
      this.admit(viewer);
      return;
    }

    viewer.pass = undefined;
    this.waiting.add(viewer);
    this.log.info("viewer asks to watch", {
      viewer: viewer.id,
      ip: viewer.ip ?? "",
      user: viewer.user ?? "",
      waiting: this.waiting.size,
    });
    viewer.sendMessage({ type: "waiting" });
    this.broadcastStatus();
  }

  /**
   * @param {Viewer} viewer
   * @returns {void}
   */
  admit(viewer) {
    if (viewer.pass === undefined) {
      viewer.pass = randomUUID();
      this.guestPasses.add(viewer.pass);
    }
    this.viewers.add(viewer);
    this.stopIdleTimer();
    this.log.info("viewer attached", {
      viewer: viewer.id,
      ip: viewer.ip ?? "",
      user: viewer.user ?? "",
      role: viewer.role,
      owner: viewer.owner === true,
      total: this.viewers.size,
    });

    viewer.sendMessage({
      type: "hello",
      rows: this.screen.rows,
      cols: this.screen.cols,
      model: this.model,
      codePage: this.codePage,
      chart: this.chart,
      oversize: this.oversize,
      hostLocked: this.config.emulator.defaultHost !== null,
      role: viewer.role,
      owner: viewer.owner === true,
      pass: viewer.pass,
    });

    this.repaint(viewer);
    this.broadcastStatus();
    if (viewer.owner === true && this.logonFailure !== null) {
      viewer.sendMessage({ type: "logon", ...this.logonFailure });
      this.logonFailure = null;
    }
  }

  /**
   * Sends a viewer away for good, with the reason on its screen.
   *
   * @param {Viewer} viewer
   * @param {string} code
   * @param {string} message
   * @returns {void}
   */
  refuse(viewer, code, message) {
    this.waiting.delete(viewer);
    this.viewers.delete(viewer);
    this.log.info("viewer sent away", {
      viewer: viewer.id,
      ip: viewer.ip ?? "",
      user: viewer.user ?? "",
      code,
    });
    viewer.sendMessage({ type: "refused", code, message });
    viewer.close();
  }

  /** @param {string} pass @returns {void} */
  terminate(pass) {
    if (pass !== this.ownerPass) throw new AppError("E3014", this.id);
    this.log.info("session terminated by its owner");
    for (const viewer of [...this.viewers, ...this.waiting])
      viewer.close(4001, "E3015");
    this.close();
  }

  /**
   * @param {Viewer} viewer
   * @returns {void}
   */
  detach(viewer) {
    if (this.waiting.delete(viewer)) {
      this.log.info("viewer stopped asking", { viewer: viewer.id });
      this.broadcastStatus();
      return;
    }
    if (!this.viewers.delete(viewer)) return;
    if (this.transferViewer === viewer) {
      this.log.info("transfer canceled: its viewer left", {
        viewer: viewer.id,
      });
      this.emulator.run([{ action: "Transfer", args: ["Cancel"] }]);
    }
    this.log.info("viewer detached", {
      viewer: viewer.id,
      ip: viewer.ip ?? "",
      user: viewer.user ?? "",
      total: this.viewers.size,
    });

    this.broadcastStatus();
    if (this.viewers.size === 0) this.startIdleTimer();
  }

  /**
   * @param {Viewer} viewer
   * @param {import('./protocol.js').ClientMessage} message
   * @returns {void}
   */
  handleClientMessage(viewer, message) {
    // Not let in yet: it may not even ask to edit what it cannot see.
    if (!this.viewers.has(viewer)) {
      this.log.debug("message from a viewer not let in", {
        viewer: viewer.id,
        type: message.type,
      });
      return;
    }

    if (message.type === "askEdit") {
      if (viewer.role === "controller") return;
      viewer.wantsEdit = true;
      this.log.info("viewer asks to edit", {
        viewer: viewer.id,
        ip: viewer.ip ?? "",
        user: viewer.user ?? "",
      });
      this.broadcastStatus();
      return;
    }

    if (
      message.type === "answer" ||
      message.type === "stopSharing" ||
      message.type === "stopEditing"
    ) {
      if (viewer.owner !== true) {
        viewer.sendMessage({
          type: "error",
          code: "E3010",
          message: "Only the session's owner decides who may watch or edit.",
        });
        return;
      }
      this.decideSharing(viewer, message);
      return;
    }

    if (viewer.role !== "controller") {
      viewer.sendMessage({
        type: "error",
        code: "E3006",
        message: "This session is being controlled by someone else.",
      });
      return;
    }

    // Browsers watch `touched` to stop resizing a session someone is using.
    if (
      !this.touched &&
      (message.type === "action" ||
        message.type === "text" ||
        message.type === "paste" ||
        message.type === "macro")
    ) {
      this.touched = true;
      this.broadcastStatus();
    }

    switch (message.type) {
      case "action":
      case "text":
      case "paste":
      case "macro":
        this.queueInput(viewer, message);
        return;
      case "connect":
        // A configured host never reaches the browser, so it asks without one.
        this.connect(message.host ?? this.lastHost ?? "");
        return;
      case "disconnect":
        this.disconnect();
        return;
      case "model":
        this.setModel(message.model);
        return;
      case "oversize":
        this.setOversize(message.value);
        return;
      case "recorder":
        this.queueInput(viewer, message);
        return;
      case "transfer":
        this.transfer(viewer, message);
        return;
      case "transferCancel":
        if (this.transferViewer !== viewer) return;
        this.log.info("transfer canceled", { viewer: viewer.id });
        this.emulator.run([{ action: "Transfer", args: ["Cancel"] }]);
        return;
    }
  }

  /**
   * IND$FILE GET of a data set as text, streamed to the viewer that asked. The
   * transfer types the command and presses Enter itself, so it takes its turn
   * in the input like a REST call.
   *
   * @param {Viewer} viewer
   * @param {import('./protocol.js').TransferMessage} message
   * @returns {Promise<void>}
   */
  async transfer(viewer, message) {
    if (!this.startTransfer(viewer, message)) return;
    /** @type {{ success: boolean, text: string[] }} */
    let result;
    try {
      result = await this.runInTurn([transferAction(message)], "transfer");
    } catch (err) {
      result = { success: false, text: [String(err)] };
    }
    this.endTransfer(viewer, message, result);
  }

  /**
   * @param {Viewer} viewer
   * @param {import('./protocol.js').TransferMessage} message
   * @returns {boolean} whether the transfer may run; if not, the viewer was told
   */
  startTransfer(viewer, message) {
    const refuse = (/** @type {AppError} */ err) => {
      this.log.warn(`${err.code} ${err.summary}`, { viewer: viewer.id });
      viewer.sendMessage({
        type: "transferEnd",
        id: message.id,
        hostFile: message.hostFile,
        ok: false,
        code: err.code,
        message: err.summary,
      });
      return false;
    };
    if (viewer.owner !== true) return refuse(new AppError("E3029"));
    if (this.loggingOn) return refuse(new AppError("E3018"));
    if (this.transferViewer !== null)
      return refuse(new AppError("E3030", "another transfer is running"));
    this.log.info("transfer starts", {
      viewer: viewer.id,
      hostFile: message.hostFile,
      hostCommand: message.hostCommand,
      upload: message.upload?.length,
    });
    this.transferViewer = viewer;
    this.transferId = message.id;
    // Only one transfer runs at a time, so the next Transfer() is this one.
    if (message.upload !== undefined) this.emulator.upload(message.upload);
    return true;
  }

  /**
   * @param {Viewer} viewer
   * @param {import('./protocol.js').TransferMessage} message
   * @param {{ success: boolean, text: string[] }} result
   * @returns {void}
   */
  endTransfer(viewer, message, result) {
    this.transferViewer = null;
    const said = result.text.join(" ");
    if (!result.success) {
      const err = new AppError("E3030", said);
      this.log.warn(`${err.code} ${err.summary}`, { viewer: viewer.id });
      viewer.sendMessage({
        type: "transferEnd",
        id: message.id,
        hostFile: message.hostFile,
        ok: false,
        code: err.code,
        message: err.summary,
      });
      return;
    }
    this.log.info("transfer finished", { viewer: viewer.id, result: said });
    viewer.sendMessage({
      type: "transferEnd",
      id: message.id,
      hostFile: message.hostFile,
      ok: true,
      message: said,
    });
  }

  /**
   * The owner letting someone in, letting them edit, or taking either back.
   * One guest edits at a time: letting a second one edit takes it from the first.
   *
   * @param {Viewer} owner
   * @param {import('./protocol.js').AnswerMessage | import('./protocol.js').StopSharingMessage | import('./protocol.js').StopEditingMessage} message
   * @returns {void}
   */
  decideSharing(owner, message) {
    const ownerName = nameOf(owner);

    if (message.type === "stopSharing") {
      this.log.info("owner stopped sharing", { viewer: owner.id });
      this.guestPasses.clear();
      for (const guest of [...this.waiting, ...this.viewers]) {
        if (guest.owner === true) continue;
        this.refuse(
          guest,
          "E3009",
          `${ownerName} stopped sharing this session.`,
        );
      }
      this.broadcastStatus();
      return;
    }

    if (message.type === "stopEditing") {
      this.takeEditingBack(ownerName);
      this.broadcastStatus();
      return;
    }

    const asking = [...this.waiting, ...this.viewers].find(
      (candidate) => candidate.id === message.viewer,
    );
    // Gone, or already answered from the owner's other tab.
    if (asking === undefined) return;

    if (this.waiting.has(asking)) {
      this.log.info("owner answered a request to watch", {
        viewer: asking.id,
        allow: message.allow,
      });
      if (!message.allow) {
        this.refuse(asking, "E3008", `${ownerName} did not let you in.`);
        this.broadcastStatus();
        return;
      }
      this.waiting.delete(asking);
      this.admit(asking);
      return;
    }

    if (asking.wantsEdit !== true) return;
    asking.wantsEdit = false;
    this.log.info("owner answered a request to edit", {
      viewer: asking.id,
      allow: message.allow,
    });
    if (!message.allow) {
      asking.sendMessage({
        type: "error",
        code: "E3011",
        message: `${ownerName} did not let you edit.`,
      });
      this.broadcastStatus();
      return;
    }
    this.takeEditingBack(ownerName);
    asking.role = "controller";
    this.broadcastStatus();
  }

  /**
   * @param {string} ownerName
   * @returns {void}
   */
  takeEditingBack(ownerName) {
    for (const guest of this.viewers) {
      if (guest.owner === true || guest.role !== "controller") continue;
      guest.role = "observer";
      this.log.info("editing taken back", { viewer: guest.id });
      guest.sendMessage({
        type: "error",
        code: "E3012",
        message: `${ownerName} took editing back.`,
      });
    }
  }

  /**
   * Input goes to the emulator one message at a time, each once it has finished
   * the last. The emulator already holds an action back while the host has the keyboard,
   * but several held at once come out of that wait in the wrong order, and
   * Backspace, the typing nudge and a paste read a screen the last input must
   * have settled. Reset, Attn and SysReq are how a user gets out of a wait, so
   * they skip the line, and Reset throws away what was typed ahead, as a 3270
   * does — a macro's own Reset waits its turn like its other steps. A held-down
   * PF key or replay only repeats into an empty line, so letting go of it stops
   * at once.
   *
   * @param {Viewer} viewer
   * @param {import('./protocol.js').ClientMessage} message
   * @returns {void}
   */
  queueInput(viewer, message) {
    if (this.loggingOn) {
      viewer.sendMessage({
        type: "error",
        code: "E3018",
        message: "The keyboard is yours once the logon has finished.",
      });
      return;
    }
    if (message.type === "recorder") {
      this.runInput(message);
      return;
    }
    if (message.type === "action" && INTERRUPT_ACTIONS.has(message.action)) {
      if (message.action === "Reset") {
        const recorderCommands = this.inputQueue.filter(
          (queued) => queued.type === "recorder",
        );
        const dropped = this.inputQueue.length - recorderCommands.length;
        if (dropped > 0)
          this.log.info("reset drops typed-ahead input", {
            dropped,
          });
        this.inputQueue = recorderCommands;
        this.input = null;
      }
      this.runInput(message);
      return;
    }
    if (
      (message.type === "action" || message.type === "macro") &&
      message.repeat === true &&
      (this.input !== null || this.inputQueue.length > 0)
    ) {
      this.log.debug("held key repeats faster than the host answers", {
        action: message.type === "action" ? message.action : "macro",
      });
      return;
    }
    if (this.inputQueue.length >= INPUT_QUEUE_LIMIT) {
      this.log.warn("input queue full", {
        viewer: viewer.id,
        queued: this.inputQueue.length,
      });
      viewer.sendMessage({
        type: "error",
        code: "E3013",
        message: "Input is arriving faster than the host can process it.",
      });
      return;
    }
    if (message.type === "macro")
      for (const step of message.steps)
        if (step.type === "transfer") this.macroTransfers.set(step, viewer);
    this.inputQueue.push(message);
    if (this.input !== null)
      this.log.debug("input waits for the one before", {
        queued: this.inputQueue.length,
      });
    this.runQueuedInput();
  }

  /**
   * A REST call's actions, or a transfer, taking turns with the viewers' input
   * so neither types into the middle of the other.
   *
   * @param {{ action: string, args: string[] }[]} actions
   * @param {string} reason for the log
   * @returns {Promise<{ success: boolean, text: string[], err: boolean[], time: number }>}
   */
  async runInTurn(actions, reason) {
    while (this.input !== null) await this.input;
    // Undo would retype fields the actions have since changed.
    this.clearHistory(reason);
    const run = this.emulator.run(actions);
    const input = run.then(
      () => undefined,
      () => undefined,
    );
    this.input = input;
    try {
      return await run;
    } finally {
      if (this.input === input) {
        this.input = null;
        this.runQueuedInput();
      }
    }
  }

  /** @returns {void} */
  runQueuedInput() {
    while (this.input === null) {
      const next = this.inputQueue.shift();
      if (next === undefined) return;
      // Unpacked only now, so a Reset typed during it still drops what is left.
      if (next.type === "macro") {
        this.log.info("macro plays", { steps: next.steps.length });
        this.inputQueue.unshift(...next.steps);
        continue;
      }
      const input = this.runInput(next);
      if (input === null) continue;
      this.input = input;
      input.then(() => {
        if (this.input !== input) return;
        this.input = null;
        this.runQueuedInput();
      });
    }
  }

  /**
   * @param {import('./protocol.js').ClientMessage} message
   * @returns {Promise<void> | null} null when there was nothing to send
   */
  runInput(message) {
    // A paste, Backspace and the typing nudge read the field map, which must
    // be the one the input before them left: a macro's next step must see the
    // screen the Enter before it brought.
    this.syncFields();
    switch (message.type) {
      case "recorder":
        if (message.action === "start") this.recording = { steps: [] };
        else {
          if (this.recording !== null)
            this.pushRecorderStep({ screen: this.screenLines(), final: true });
          this.recording = null;
          this.sendToAll({ type: "recorderStopped" });
        }
        return null;
      case "action":
        // Ours alone, and not an action a recording could ever replay.
        if (message.action === "Undo" || message.action === "Redo")
          return this.stepHistory(message.action === "Undo");
        // Past an AID key the screen belongs to the host, so there is nothing
        // left to put back.
        if (AID_ACTIONS.has(message.action)) this.clearHistory(message.action);
        // Control keys carry no field content, so they are always safe to record.
        this.record(message.action, message.args ?? []);
        // The emulator's Backspace only moves left, as real 3270 hardware does; a PC
        // keyboard expects a delete, and the field map says if there is room.
        if (message.action === "Backspace") {
          if (!this.canBackspace()) return null;
          return this.runEdit([{ action: "Left" }, { action: "Delete" }]);
        }
        // The emulator has no upward Newline and no start-of-field move; the
        // field map answers both here.
        if (
          message.action === "BackNewline" ||
          message.action === "FieldStart"
        ) {
          const target =
            message.action === "BackNewline"
              ? this.backNewlineTarget()
              : this.fieldStartTarget();
          return this.runActions([moveCursor(target)]);
        }
        return this.runEdit([
          { action: message.action, args: message.args ?? [] },
        ]);
      case "text": {
        if (message.value === "") return null;
        if (this.screen.cursorHidden()) this.recordPassword();
        else this.record("String", [message.value]);
        const nudge = this.typingNudge();
        const actions =
          nudge === null
            ? [{ action: "String", args: [message.value] }]
            : [moveCursor(nudge), { action: "String", args: [message.value] }];
        return this.runEdit(actions);
      }
      case "paste": {
        if (message.text === "") return null;
        if (this.screen.cursorHidden()) this.recordPassword();
        else this.record("PasteString", [message.text]);

        // Split here, against the screen every move queued before it has left.
        const { cells, fieldsFormatted, cols, cursor } = this.screen;
        const segments = pasteSegments(
          cells,
          fieldsFormatted,
          cols,
          cursor,
          message.text,
        );
        // Batched, so nothing else can be typed between the segments.
        const actions = segments.flatMap((segment) => [
          moveCursor(segment),
          {
            action: "PasteString",
            args: [hex(segment.text)],
          },
        ]);
        if (actions.length === 0) return null;
        return this.runEdit(actions);
      }
      case "transfer": {
        // The steps after it wait for the whole data set, as they would for a
        // command typed by hand.
        const viewer = this.macroTransfers.get(message);
        if (viewer === undefined || !this.viewers.has(viewer)) return null;
        if (!this.startTransfer(viewer, message)) return null;
        this.clearHistory("transfer");
        return this.emulator
          .run([transferAction(message)])
          .then(
            (result) => result,
            (err) => ({ success: false, text: [String(err)] }),
          )
          .then((result) => this.endTransfer(viewer, message, result));
      }
      default:
        return null;
    }
  }

  /**
   * Deleting onto a field attribute byte or a protected cell locks the keyboard,
   * so Backspace checks the cell to its left first.
   *
   * @returns {boolean}
   */
  canBackspace() {
    if (!this.screen.fieldsFormatted) return true;
    const { cursor, editable, cols } = this.screen;
    const at = cursor.row * cols + cursor.col;
    return editable[(at - 1 + editable.length) % editable.length] === 1;
  }

  /**
   * Newline's mirror: first typeable cell of the nearest row above, wrapping
   * past the top exactly as Newline wraps past the bottom.
   *
   * @returns {{ row: number, col: number }}
   */
  backNewlineTarget() {
    const { cursor, editable, rows, cols } = this.screen;
    for (let above = 1; above <= rows; above++) {
      const row = (cursor.row - above + rows) % rows;
      for (let col = 0; col < cols; col++) {
        if (editable[row * cols + col] === 1) return { row, col };
      }
    }
    return { row: (cursor.row - 1 + rows) % rows, col: 0 };
  }

  /**
   * The first cell of the input field under the cursor. Off any field it stays
   * put; a screen with no fields has only rows, so it is the start of the row.
   *
   * @returns {{ row: number, col: number }}
   */
  fieldStartTarget() {
    const { cursor, editable, cols } = this.screen;
    if (!this.screen.fieldsFormatted) return { row: cursor.row, col: 0 };
    let at = cursor.row * cols + cursor.col;
    if (editable[at] !== 1) return { row: cursor.row, col: cursor.col };
    // A field can wrap past the last cell of the screen back to the first.
    for (let steps = 1; steps < editable.length; steps++) {
      const left = (at - 1 + editable.length) % editable.length;
      if (editable[left] !== 1) break;
      at = left;
    }
    return { row: Math.floor(at / cols), col: at % cols };
  }

  /**
   * The cursor may rest on a field's attribute byte, where typing would lock
   * the keyboard, so a character meant for the field after it moves over one.
   *
   * @returns {{ row: number, col: number } | null}
   */
  typingNudge() {
    if (!this.screen.fieldsFormatted) return null;
    const { cursor, editable, cols } = this.screen;
    const at = cursor.row * cols + cursor.col;
    if (editable[at] === 1) return null;
    const right = (at + 1) % editable.length;
    if (editable[right] !== 1) return null;
    return { row: Math.floor(right / cols), col: right % cols };
  }

  /** @returns {void} */
  broadcastStatus() {
    this.statusStale = false;
    const everyone = [...this.viewers];
    const requests = [
      ...[...this.waiting].map((guest) => ({
        viewer: guest.id,
        name: nameOf(guest),
        kind: /** @type {const} */ ("watch"),
      })),
      ...everyone
        .filter((guest) => guest.wantsEdit === true)
        .map((guest) => ({
          viewer: guest.id,
          name: nameOf(guest),
          kind: /** @type {const} */ ("edit"),
        })),
    ];
    const guests = everyone.filter((guest) => guest.owner !== true).length;
    const editor = everyone.find(
      (guest) => guest.owner !== true && guest.role === "controller",
    );
    for (const viewer of this.viewers) {
      viewer.sendMessage({
        type: "status",
        connection: this.oia.connectionState,
        connected: this.oia.connected,
        touched: this.touched,
        host: this.oia.host,
        lock: this.oia.lock,
        insert: this.oia.insert,
        typeahead: this.oia.typeahead,
        role: viewer.role,
        owner: viewer.owner === true,
        guests,
        editor: editor === undefined ? null : nameOf(editor),
        requests: viewer.owner === true ? requests : [],
        editRequested: viewer.wantsEdit === true,
      });
    }
  }

  /**
   * @param {import('./protocol.js').ServerMessage} message
   * @returns {void}
   */
  sendToAll(message) {
    for (const viewer of this.viewers) viewer.sendMessage(message);
  }

  /** @returns {Viewer[]} */
  owners() {
    return [...this.viewers].filter((viewer) => viewer.owner);
  }

  /**
   * @param {unknown} err
   * @returns {void}
   */
  reportError(err) {
    this.log.error(err);
    const { code, summary } = describeError(err);
    this.sendToAll({ type: "error", code, message: summary });
  }

  /** @returns {void} */
  startIdleTimer() {
    this.stopIdleTimer();
    const timeout = this.config.sessions.idleTimeoutMs;
    if (timeout <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.log.info("idle timeout reached, closing");
      this.close();
    }, timeout);
    this.idleTimer.unref();
  }

  /** @returns {void} */
  stopIdleTimer() {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** @returns {void} */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopIdleTimer();
    this.log.info("closing", { viewers: this.viewers.size });
    this.inputQueue = [];
    this.screenWait?.settle(new AppError("E3028", this.id));
    this.emulator.close();
    this.viewers.clear();
    this.waiting.clear();
    if (this.onClosed) this.onClosed();
  }
}
