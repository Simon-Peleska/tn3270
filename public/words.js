/**
 * Word motions with nvim's rules (`:help word`, the default 'iskeyword'): a word
 * is a run of letters, digits and underscores, or a run of other non-blank
 * characters, and blanks separate them. The end of a row ends a word too, as
 * the end of a line does in nvim, so the screen is walked as rows that each end
 * in one extra blank. Where nvim's `w` would go to the end of the last line,
 * this stays put.
 *
 * @typedef {'w' | 'b' | 'e' | 'ge'} Motion
 * @typedef {{ row: number, col: number }} Position
 */

const BLANK = 0;
const PUNCTUATION = 1;
const KEYWORD = 2;

/**
 * @param {string | null | undefined} ch
 * @returns {number}
 */
function charClass(ch) {
  if (ch === null || ch === undefined || ch === "\0" || /\s/.test(ch))
    return BLANK;
  if (/[\p{L}\p{N}_]/u.test(ch)) return KEYWORD;
  return PUNCTUATION;
}

/**
 * @param {{ rows: number, cols: number }} size
 * @param {(row: number, col: number) => string | null | undefined} charAt
 * @param {Position} from
 * @param {Motion} motion
 * @returns {Position} `from` itself when there is no word that way
 */
export function moveByWord(size, charAt, from, motion) {
  const stride = size.cols + 1;
  const last = size.rows * stride - 1;
  /** @param {number} i */
  const cls = (i) => {
    const col = i % stride;
    return col === size.cols
      ? BLANK
      : charClass(charAt(Math.floor(i / stride), col));
  };
  let at = from.row * stride + from.col;
  const start = cls(at);

  if (motion === "w") {
    if (start !== BLANK) while (at <= last && cls(at) === start) at++;
    while (at <= last && cls(at) === BLANK) at++;
    if (at > last) return from;
  } else if (motion === "b") {
    if (at === 0) return from;
    at--;
    while (at > 0 && cls(at) === BLANK) at--;
    const word = cls(at);
    while (at > 0 && cls(at - 1) === word) at--;
  } else if (motion === "e") {
    if (at >= last) return from;
    at++;
    if (cls(at) !== start || start === BLANK)
      while (at < last && cls(at) === BLANK) at++;
    const word = cls(at);
    if (word === BLANK) return from;
    while (at < last && cls(at + 1) === word) at++;
  } else {
    if (at === 0) return from;
    at--;
    if (start !== BLANK) while (at > 0 && cls(at) === start) at--;
    while (at > 0 && cls(at) === BLANK) at--;
  }
  return { row: Math.floor(at / stride), col: at % stride };
}
