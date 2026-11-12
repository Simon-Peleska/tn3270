import { AppError } from "./errors.js";
import { fieldMap } from "./fields.js";
import {
  BLUE,
  COLOR_NAMES,
  NEUTRAL_BLACK,
  NEUTRAL_WHITE,
  seeGr,
} from "./ui.js";

/**
 * @typedef {object} Cell
 * @property {string} ch A single character; ' ' when blank.
 * @property {string | null} fg Host colour name, or null for the screen default.
 * @property {string | null} bg
 * @property {string | null} gr Comma-separated graphic rendition, or null.
 * @property {boolean} editable From the emulator's field attributes, not from screen indications.
 */

/**
 * The colours a blank screen is filled with are the defaults, and a named
 * background would hide the editable-field tint.
 *
 * @param {number | undefined} value
 * @param {number} blank
 * @returns {string | null}
 */
function colorName(value, blank) {
  return value === blank ? null : (COLOR_NAMES[value ?? -1] ?? null);
}

const UTF16 = new TextDecoder("utf-16le");
/** One string per run instead of one per cell: painting is the hottest path. */
let units = new Uint16Array(256);

/**
 * @typedef {object} Cursor
 * @property {number} row 0-based
 * @property {number} col 0-based
 * @property {boolean} enabled
 */

/**
 * The screen as viewers are sent it. The size, the cursor and every cell are
 * read straight from the emulator's last render, so there is one copy of the
 * screen; the screen indications only say which rows to send again.
 */
export class ScreenModel {
  /** @param {import('./emulator.js').Emulator} emulator */
  constructor(emulator) {
    this.emulator = emulator;
    /** @type {Uint8Array} Row-major, 1 where a cell can be typed into. */
    this.editable = new Uint8Array(0);
    /** @type {boolean} False for an unformatted screen, or before the first read. */
    this.fieldsFormatted = false;
    /** @type {Uint8Array} Row-major, 1 in a non-display field: a password is typed here. */
    this.fieldsHidden = new Uint8Array(0);
    /** @type {number[]} Where the editable cells are, ascending. */
    this.inputCells = [];
    /** @type {Uint8Array | null} The emulator's field attributes the above came from. */
    this.fieldAttributes = null;
    /** @type {Set<number>} */
    this.dirtyRows = new Set();
    /** @type {number} Goes up with every change to a cell. */
    this.version = 0;
    /** @type {string} The cursor as last painted: a move touches no row, so it is tracked apart. */
    this.paintedCursor = "";
  }

  /** @returns {number} */
  get rows() {
    return this.emulator.s.ui.lastRows;
  }

  /** @returns {number} */
  get cols() {
    return this.emulator.s.ui.lastCols;
  }

  /** @returns {boolean} Whether the host reports colours: 3279 vs 3278. */
  get color() {
    return this.emulator.s.mode3279;
  }

  /** @returns {string | null} what an uncoloured cell means; erase's word for it */
  get defaultFg() {
    return this.color ? "blue" : null;
  }

  /** @returns {string | null} */
  get defaultBg() {
    return this.color ? "neutralBlack" : null;
  }

  /** @returns {Cursor} */
  get cursor() {
    const { savedBaddr, ui } = this.emulator.s;
    return {
      row: Math.floor(savedBaddr / ui.lastCols),
      col: savedBaddr % ui.lastCols,
      enabled: ui.cursorEnabled,
    };
  }

  /** @returns {void} */
  markAllDirty() {
    this.version++;
    for (let row = 0; row < this.rows; row++) this.dirtyRows.add(row);
  }

  /**
   * The render is laid out at the model's largest size, whatever the host uses now.
   *
   * @param {number} i row-major
   * @returns {number}
   */
  renderAt(i) {
    const s = this.emulator.s;
    const cols = s.ui.lastCols;
    return Math.floor(i / cols) * s.maxCols + (i % cols);
  }

  /**
   * @param {number} i row-major
   * @returns {Cell | undefined}
   */
  cell(i) {
    if (i < 0 || i >= this.rows * this.cols) return undefined;
    const s = this.emulator.s;
    const { fg, bg, gr } = s.ui.saved;
    const at = this.renderAt(i);
    return {
      ch: this.text(i, 1),
      fg: colorName(fg[at], s.mode3279 ? BLUE : NEUTRAL_WHITE),
      bg: colorName(bg[at], NEUTRAL_BLACK),
      gr: gr[at] ? seeGr(gr[at]) : null,
      editable: this.editable[i] === 1,
    };
  }

  /**
   * @param {number} start row-major; a stretch past the last cell carries on at the first
   * @param {number} length
   * @returns {string} blanks as ' '
   */
  text(start, length) {
    const cc = this.emulator.s.ui.saved.cc;
    const size = this.rows * this.cols;
    if (units.length < 2 * length) units = new Uint16Array(2 * length);
    let n = 0;
    for (let i = 0; i < length; i++) {
      const c = cc[this.renderAt((start + i) % size)] || 0x20;
      if (c <= 0xffff) units[n++] = c;
      else {
        units[n++] = 0xd800 + ((c - 0x10000) >> 10);
        units[n++] = 0xdc00 + ((c - 0x10000) & 0x3ff);
      }
    }
    return UTF16.decode(units.subarray(0, n));
  }

  /**
   * What public/paint-runs.js makes of a row, read from the render without a
   * cell object per cell.
   *
   * @param {number} row 0-based
   * @returns {import('./protocol.js').PaintRow}
   */
  paintRow(row) {
    const s = this.emulator.s;
    const { fg, bg, gr } = s.ui.saved;
    const defaultFg = s.mode3279 ? BLUE : NEUTRAL_WHITE;
    const cols = this.cols;
    /** @type {import('./protocol.js').PaintRun[]} */
    const runs = [];
    let lastFg = null;
    let lastBg = null;
    let lastGr = null;
    let lastEditable = false;
    for (let col = 0; col < cols; col++) {
      const at = row * s.maxCols + col;
      const fgName = colorName(fg[at], defaultFg);
      const bgName = colorName(bg[at], NEUTRAL_BLACK);
      const grName = gr[at] ? seeGr(gr[at]) : null;
      const editable = this.editable[row * cols + col] === 1;
      if (
        col > 0 &&
        fgName === lastFg &&
        bgName === lastBg &&
        grName === lastGr &&
        editable === lastEditable
      )
        continue;
      /** @type {import('./protocol.js').PaintRun} */
      const run = { col, text: "" };
      if (fgName !== null) run.fg = fgName;
      if (bgName !== null) run.bg = bgName;
      if (grName !== null) run.gr = grName;
      if (editable) run.editable = true;
      runs.push(run);
      lastFg = fgName;
      lastBg = bgName;
      lastGr = grName;
      lastEditable = editable;
    }
    for (let i = 0; i < runs.length; i++) {
      const end = runs[i + 1]?.col ?? cols;
      runs[i].text = this.text(row * cols + runs[i].col, end - runs[i].col);
    }
    return { row, runs };
  }

  /**
   * @param {number} row 0-based
   * @param {number} col 0-based
   * @returns {Cell}
   */
  cellAt(row, col) {
    const cell =
      col >= 0 && col < this.cols
        ? this.cell(row * this.cols + col)
        : undefined;
    if (cell === undefined)
      throw new AppError("E3004", `row=${row} col=${col}`);
    return cell;
  }

  /**
   * The fields as the emulator holds them, one attribute per cell (0 for none).
   * They seldom change between two screen updates, and mapping them is a walk
   * over every cell, so an unchanged copy is skipped.
   *
   * @param {Uint8Array} fa row-major
   * @returns {void}
   */
  applyFieldAttributes(fa) {
    const last = this.fieldAttributes;
    if (last !== null && Buffer.compare(last, fa) === 0) return;
    if (fa.length !== this.editable.length) {
      this.editable = new Uint8Array(fa.length);
      this.markAllDirty();
    }
    this.fieldAttributes = fa.slice();
    const { editable, hidden, formatted } = fieldMap(fa);
    this.applyFields(editable, hidden, formatted);
  }

  /**
   * The hidden map is kept whole rather than reduced to "the cursor is in one
   * now": the cursor moves without the fields changing, and a stale answer
   * writes a password into a recording.
   *
   * @param {Uint8Array} editable row-major, 1 where typeable
   * @param {Uint8Array} hidden row-major, 1 in a non-display field
   * @param {boolean} formatted whether the screen has any fields at all
   * @returns {void}
   */
  applyFields(editable, hidden, formatted) {
    // Every paint carries it, but a paint is only sent for a changed row.
    if (formatted !== this.fieldsFormatted) this.markAllDirty();
    this.fieldsFormatted = formatted;
    this.fieldsHidden = hidden;
    this.inputCells = [];
    for (let i = 0; i < this.editable.length; i++) {
      if (editable[i]) this.inputCells.push(i);
      if (this.editable[i] === editable[i]) continue;
      this.editable[i] = editable[i];
      this.dirtyRows.add(Math.floor(i / this.cols));
      this.version++;
    }
  }

  /** @returns {boolean} Whether what is typed now goes into a password field. */
  cursorHidden() {
    const at = this.cursor.row * this.cols + this.cursor.col;
    return this.fieldsHidden[at] === 1;
  }

  /**
   * The non-display input cells, a run per field and row, for a recording to
   * replay as password fields.
   *
   * @returns {{ row: number, col: number, length: number }[]}
   */
  hiddenRuns() {
    /** @type {{ row: number, col: number, length: number }[]} */
    const runs = [];
    for (const i of this.inputCells) {
      if (!this.fieldsHidden[i]) continue;
      const row = Math.floor(i / this.cols);
      const col = i % this.cols;
      const last = runs.at(-1);
      if (last?.row === row && last.col + last.length === col) last.length += 1;
      else runs.push({ row, col, length: 1 });
    }
    return runs;
  }

  /**
   * The rows are 1-based, as b3270 counts. They are already drawn in the
   * emulator's render; they only need sending again.
   *
   * @param {number[]} rows
   * @returns {void}
   */
  markRows(rows) {
    for (const row of rows) {
      const y = row - 1;
      if (y < 0 || y >= this.rows) continue;
      this.dirtyRows.add(y);
      this.version++;
    }
  }

  /**
   * @returns {number[]} dirty row indices, ascending; the set is then cleared
   */
  takeDirtyRows() {
    const rows = [...this.dirtyRows].sort((a, b) => a - b);
    this.dirtyRows.clear();
    return rows;
  }

  /**
   * @returns {boolean} whether the cursor moved since it was last painted
   */
  takeCursorMoved() {
    const { row, col, enabled } = this.cursor;
    const cursor = `${row},${col},${enabled}`;
    if (cursor === this.paintedCursor) return false;
    this.paintedCursor = cursor;
    return true;
  }

  /**
   * @param {number} row 0-based
   * @returns {string} trailing blanks included
   */
  rowText(row) {
    let text = "";
    for (let col = 0; col < this.cols; col++) text += this.cellAt(row, col).ch;
    return text;
  }
}
