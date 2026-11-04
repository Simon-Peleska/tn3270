import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { AppError, ERRORS, describeError } from "../server/errors.js";

const sources = ["public", "server"].flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".js") && name !== "errors.js")
    .map((name) => ({
      file: `${dir}/${name}`,
      text: readFileSync(`${dir}/${name}`, "utf8"),
    })),
);

test("every source error code is registered, and every registered code is used", () => {
  /** @type {Set<string>} */
  const used = new Set();
  for (const { file, text } of sources)
    for (const [code] of text.matchAll(/\bE[1-9]\d{3}\b/g)) {
      assert.ok(code in ERRORS, `${file} uses unregistered ${code}`);
      used.add(code);
    }
  for (const code of Object.keys(ERRORS))
    assert.ok(used.has(code), `${code} is registered but never used`);
});

test("an error shows its code, and one with none shows E0000", () => {
  assert.deepEqual(describeError(new AppError("E3001", "abc")), {
    code: "E3001",
    summary: "Session not found: abc",
  });
  assert.deepEqual(describeError(new Error("boom")), {
    code: "E0000",
    summary: "boom",
  });
});

test("the specification's table lists every registered code as registered", () => {
  const spec = readFileSync("SPECIFICATION.md", "utf8");
  const rows = [...spec.matchAll(/^\| `(E[1-9]\d{3})` \| (.*?) +\|$/gm)].map(
    ([, code, meaning]) => [code, meaning.replaceAll("\\\\", "\\")],
  );
  assert.deepEqual(rows, Object.entries(ERRORS));
});
