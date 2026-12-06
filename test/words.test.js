import test from "node:test";
import assert from "node:assert/strict";
import { Grid } from "../public/grid.js";
import { moveByWord } from "../public/words.js";

/** @param {string[]} lines */
function screen(lines) {
  const grid = new Grid(lines.length, 20);
  lines.forEach((line, row) => grid.put(row, 0, line));
  return grid;
}

/**
 * Every place a motion lands, from (0,0) until it stops moving.
 *
 * @param {Grid} grid
 * @param {import('../public/words.js').Motion} motion
 * @param {{ row: number, col: number }} [from]
 */
function walk(grid, motion, from = { row: 0, col: 0 }) {
  const stops = [];
  for (let at = from; ;) {
    const next = moveByWord(
      grid,
      (row, col) => grid.cellAt(row, col)?.ch,
      at,
      motion,
    );
    if (next.row === at.row && next.col === at.col) return stops;
    stops.push(`${next.row},${next.col}`);
    at = next;
  }
}

test("w stops at each keyword run and each punctuation run, as nvim does", () => {
  const grid = screen(["foo.bar  BAZ_1(x)", "", "  next"]);
  assert.deepEqual(walk(grid, "w"), [
    "0,3",
    "0,4",
    "0,9",
    "0,14",
    "0,15",
    "0,16",
    "2,2",
  ]);
});

test("w on the last word stays put", () => {
  const grid = screen(["foo", "  last"]);
  const last = { row: 1, col: 2 };
  assert.deepEqual(
    moveByWord(grid, (row, col) => grid.cellAt(row, col)?.ch, last, "w"),
    last,
  );
});

test("b walks the same word starts backwards", () => {
  const grid = screen(["foo.bar  BAZ_1(x)", "", "  next"]);
  assert.deepEqual(walk(grid, "b", { row: 2, col: 5 }), [
    "2,2",
    "0,16",
    "0,15",
    "0,14",
    "0,9",
    "0,4",
    "0,3",
    "0,0",
  ]);
});

test("the end of a row ends a word, even with no blank before it", () => {
  const grid = screen(["aaaaaaaaaaaaaaaaaaaa", "bbbb cc"]);
  assert.deepEqual(walk(grid, "w"), ["1,0", "1,5"]);
  assert.deepEqual(walk(grid, "e"), ["0,19", "1,3", "1,6"]);
});

test("e and ge land on word ends", () => {
  const grid = screen(["ab, cd ef"]);
  assert.deepEqual(walk(grid, "e"), ["0,1", "0,2", "0,5", "0,8"]);
  assert.deepEqual(walk(grid, "ge", { row: 0, col: 8 }), [
    "0,5",
    "0,2",
    "0,1",
    "0,0",
  ]);
});

test("protected text is walked like any other: the grid has no fields to skip", () => {
  const grid = screen(["Command ===> ", "Scroll ===> CSR"]);
  assert.deepEqual(walk(grid, "w"), ["0,8", "1,0", "1,7", "1,12"]);
});
