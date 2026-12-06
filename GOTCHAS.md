# Gotchas

Things that cost time once and should not cost it twice.

## The wiki's field names are not always b3270's

`Screen-mode indication` on the x3270 wiki documents `cols`. Real b3270 output is
`columns`. `erase` uses `logical-rows` / `logical-columns`. The typedefs follow
the real output, which was captured with `logLevel: "debug"` — do that first
before trusting any documented field name.

## b3270's default model is 4, not 2

`b3270` with no `-model` comes up as a model 4 (43×80). The vendored traces were
recorded on a model 4, which is why `test/helpers.js` overrides the config to
match; `config.jsonc` defaults to model 2 because that is what most hosts expect.

## There is no `Model` action; `Set(model, N)` is how the grid changes

b3270 answers `Model` with "Unknown action: Model". The working call is
`{"action":"Set","args":["model","2"]}`, which emits `screen-mode` and `erase`.
It is refused while a host connection is open — _"Cannot change model or oversize
while connected"_ — because the model is negotiated during connection setup, so
`Session#setModel` checks the connection state itself: rather than surfacing the
emulator's wording it parks the choice in `pendingModel`, disconnects, and
applies it when the connection is gone, reopening the same host.

## Building b3270 without X11

`--enable-b3270` alone is not enough: suite3270's configure enables every
component by default, so `configure` fails looking for X utilities. The unwanted
ones must be disabled explicitly (`--disable-x3270 --disable-c3270
--disable-tcl3270`), while `pr3287` and `x3270if` stay enabled because the b3270
build and install targets depend on them. `s3270` is headless as well and costs
nothing in the closure, so it is built too, as an oracle for the emulator's
comparison tests. Its install target installs `pr3287` and `x3270if` a second
time, though, and two `install -c` runs racing over one path fail outright —
hence `enableParallelInstalling = false`. See `nix/b3270.nix`.

## `actualBoundingBoxAscent` is per string, not per font

Measuring a cell's height off `actualBoundingBox*` gives the ink of whatever
string was passed, so a row of `.` and a row of `Ag` measure different heights
and the baseline walks. `Screen.measure()` in `public/canvas.js` uses
`fontBoundingBoxAscent`/`Descent`, which describe the face and not the sample.

## Setting `canvas.width` in CSS pixels throws away the backing store

Any assignment to `canvas.width`/`height` resets the drawing surface — so a
device-pixel-sized store, set up once for the DPR, is silently replaced by a
CSS-pixel one and every glyph goes soft on a HiDPI screen. `Screen.layout()` is
the only place in `public/canvas.js` that touches either, and it always
multiplies by the DPR. Nothing else may set them.

## Browser measurements taken from CDP can disagree with the screenshot

An unfocused, automation-driven tab throttles `requestAnimationFrame`, so a
`ResizeObserver` callback coalesced into a frame has not run yet when the next
`javascript_exec` reads the DOM — while taking a screenshot _forces_ a frame.
That is how a screenshot showing a correctly refitted terminal sits next to a
measurement claiming it never resized. Screenshot first, then measure.

## An open WebSocket stops the server from shutting down

`server.close()` never calls back while a connection is alive, so SIGTERM would
hang forever. `server/main.js` terminates the `wss.clients` and calls
`server.closeAllConnections()` before closing.

## `settle()` does not mean the field map has arrived

The field map is copied from the emulator in `flush()`, which runs on the next
`setImmediate` — so a `settle()` right after a screen change can come back
before it, with `screen.fieldsFormatted` still false. Anything to do with fields (Backspace's guard, paste, hints) then
falls back to its unformatted behaviour and the test quietly checks nothing.
Wait for `screen.fieldsFormatted` as well.

## `node --test test/` is not a directory scan

Node 22 treats the argument as a file path. Use the glob: `node --test
"test/*.test.js"` (quoted, so node expands it rather than the shell).

## `tsc --noEmit` ignores jsconfig.json

`tsc` only picks up `tsconfig.json` automatically. The type gate is
`tsc -p jsconfig.json`.

## A cell's colour is a name or a `#rrggbb`, and the `#` is the only tell

`Cell.fg` holds either one of b3270's colour names off the wire (`red`,
`neutralWhite`) or a literal `#rrggbb` a panel picked for itself. `styleOf()` in
`public/canvas.js` branches on the `#`: a literal is used as it stands, a name
goes through `ansiColorIndex()` into the theme's sixteen slots. Put a bare
`"red"` in a theme, or a `#rrggbb` in a paint run, and it will resolve as the
other kind without complaining.

## Typing into `reverse.trc` shows nothing

The input field in that trace is nondisplay. A `String` action there advances the
cursor and produces `"rows":[]` — that is correct, not a dropped update. Assert
on the cursor, not on visible text.

## Hairline seams across coloured areas at a fractional `devicePixelRatio`

At 140% scaling `devicePixelRatio` is 1.4, so a cell edge at `col * width` lands
between two device pixels. The canvas antialiases both neighbours, and two half-
covered pixels do not add up to one opaque one: the background shows through as
a one-pixel seam wherever the colour spans more than a cell — a status bar, a
field, a reverse-video block. `Math.round`-ing every fill's edges to the device
pixel grid gives neighbouring cells the exact same boundary and the seams go.
That is `snap()` in `public/canvas.js`, and **every** fill edge goes through it —
backgrounds, the selection wash, the cursor block, the underline under both text
and cursor. One that does not is a seam.

Snapping alone leaves the seam one rounding bug away, so the edges inside a run
of one colour are not drawn at all: `render` walks the row, holds the run
open while the colour stays the same, and fills it as a single rectangle. Twenty
cells of one field are one fill twenty cells wide, and the nineteen edges down
the middle of it cannot show anything. Keep it that way — a change that goes
back to a fill per cell brings the seams back with it.

It is invisible at dpr 1 or 2, so it cannot be seen on most machines here: the
report that started it was Windows at 140% display scaling. `test/canvas.test.js`
stubs `devicePixelRatio` to 1.4 and asserts both halves — one fill per run, and
every fill edge on the device grid — which is the part that can be checked
without the laptop it happens on.

## LastPass eats presses in the top right corner

Right after the browser starts, the LastPass extension leaves an invisible
400x600 CSS px frame (`extension-pendo.html`, its in-product guides) fixed to
the page's top right at z-index 2147483647. Presses there never reach the
canvas, so a selection "never starts past some row or column"; which cells
that is moves with zoom and screen size, so it looked like a scaling bug.
A reload drops the frame. No z-index can beat it, so `#screen` is a
`popover="manual"` shown at startup: the top layer sits above every z-index.
Full screen puts `<html>` into the top layer after it; Chromium still paints
the popover on top, but by the spec's order it need not, so `raiseScreen`
shows it again on `fullscreenchange` (unverified in Firefox). Anything the
page shows has to live inside `#screen`, or it ends up under the screen. A
browser without popovers logs `E5052` and runs as before, unprotected. An
extension that puts its own frame in the top layer after startup (1Password
does for its menus) lands above us again. The browser smoke test that copies a
selection drags it under the same kind of veil.
