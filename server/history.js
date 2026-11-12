/**
 * Undo/redo of what has been typed into the editable fields. A snapshot is the
 * text of every editable run on the screen; putting one back is an erase and a
 * retype of each run that has changed since, so nothing the host drew is ever
 * written over.
 *
 * @typedef {{ row: number, col: number, text: string }} Run
 * @typedef {{ key: string, layout: string, runs: Run[],
 *   cursor: { row: number, col: number } }} Snapshot
 * @typedef {{ rows: number, cols: number, fieldsFormatted: boolean,
 *   inputCells: number[], editable: ArrayLike<number>,
 *   cursor: { row: number, col: number },
 *   text(start: number, length: number): string }} Screen
 *   the ScreenModel, or a stand-in for one in the tests
 */

/**
 * A 3270 field can wrap past the last cell into the first, so the run there is
 * one run, taken from where it starts.
 *
 * @param {Screen} screen
 * @returns {Snapshot | null} null when there is nothing to track
 */
export function editableSnapshot(screen) {
  if (!screen.fieldsFormatted) return null;
  const cols = screen.cols;

  /** @type {{ start: number, length: number }[]} */
  const found = [];
  let previous = -2;
  for (const pos of screen.inputCells) {
    const open = found[found.length - 1];
    if (open !== undefined && pos === previous + 1) open.length++;
    else found.push({ start: pos, length: 1 });
    previous = pos;
  }
  const head = found[0];
  const tail = found[found.length - 1];
  if (
    found.length > 1 &&
    head?.start === 0 &&
    tail !== undefined &&
    tail.start + tail.length === screen.rows * cols
  ) {
    found.shift();
    tail.length += head.length;
  }
  /** @type {Run[]} */
  const runs = found.map(({ start, length }) => ({
    row: Math.floor(start / cols),
    col: start % cols,
    text: screen.text(start, length),
  }));

  return {
    key: runs.map((run) => `${run.row},${run.col}:${run.text}`).join("\n"),
    layout: runs
      .map((run) => `${run.row},${run.col},${run.text.length}`)
      .join(";"),
    runs,
    cursor: { row: screen.cursor.row, col: screen.cursor.col },
  };
}

/**
 * @param {Snapshot} snapshot
 * @param {Screen} screen
 * @returns {Run[]} the runs to erase and retype, in order
 */
export function changedRuns(snapshot, screen) {
  const size = screen.rows * screen.cols;
  /** @type {Run[]} */
  const changed = [];
  for (const run of snapshot.runs) {
    const start = run.row * screen.cols + run.col;
    let stillEditable = true;
    for (let i = 0; i < run.text.length; i++)
      if (screen.editable[(start + i) % size] !== 1) stillEditable = false;
    // The field map moved under the snapshot: not ours to put back.
    if (!stillEditable) continue;
    if (screen.text(start, run.text.length) !== run.text) changed.push(run);
  }
  return changed;
}
