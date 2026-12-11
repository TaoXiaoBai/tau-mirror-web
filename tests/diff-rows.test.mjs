import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// A browser module: import an .mjs copy (Node 20 would read the .js as CommonJS).
const source = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "diff-rows.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tau-diff-"));
fs.copyFileSync(source, path.join(tmp, "diff-rows.mjs"));
const { splitDiffRows } = await import(pathToFileURL(path.join(tmp, "diff-rows.mjs")).href);
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const DIFF = `diff --git a/src/a.js b/src/a.js
index 1111111..2222222 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1,6 +1,7 @@ function header()
 const a = 1;
-const b = 2;
-const c = 3;
+const b = 20;
 const d = 4;
+const added = true;
+const more = true;
 const e = 5;
-const gone = 0;
 const f = 6;
@@ -40,2 +42,2 @@
-old tail
+new tail
 last
\\ No newline at end of file
`;

const cell = (side) => (side ? `${side.n}${side.kind === "ctx" ? " " : side.kind === "del" ? "-" : "+"}${side.text}` : "");
const flat = (rows) => rows.map((row) => (row.type === "hunk" ? `@@ ${row.text}` : `${cell(row.left)} | ${cell(row.right)}`));

test("replaced lines face each other; lone removals and additions face an empty cell", () => {
  const { rows, truncated } = splitDiffRows(DIFF);
  assert.equal(truncated, false);
  assert.deepEqual(flat(rows), [
    "@@ @@ -1,6 +1,7 @@ function header()",
    "1 const a = 1; | 1 const a = 1;",
    "2-const b = 2; | 2+const b = 20;",
    "3-const c = 3; | ",
    "4 const d = 4; | 3 const d = 4;",
    " | 4+const added = true;",
    " | 5+const more = true;",
    "5 const e = 5; | 6 const e = 5;",
    "6-const gone = 0; | ",
    "7 const f = 6; | 7 const f = 6;",
    "@@ @@ -40,2 +42,2 @@",
    "40-old tail | 42+new tail",
    "41 last | 43 last",
  ]);
});

test("a new file, an empty diff, and text that is not a diff", () => {
  const added = splitDiffRows("--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n");
  assert.deepEqual(flat(added.rows), ["@@ @@ -0,0 +1,2 @@", " | 1+one", " | 2+two"]);
  assert.deepEqual(splitDiffRows("").rows, []);
  assert.deepEqual(splitDiffRows(null).rows, []);
  assert.deepEqual(splitDiffRows("Binary files a/x.png and b/x.png differ\n").rows, []);
});

test("lines that look like headers inside a hunk are content", () => {
  const { rows } = splitDiffRows("@@ -1,2 +1,2 @@\n--- a removed line that starts with dashes\n+++ an added line that starts with pluses\n ctx\n");
  assert.deepEqual(flat(rows), ["@@ @@ -1,2 +1,2 @@", "1--- a removed line that starts with dashes | 1+++ an added line that starts with pluses", "2 ctx | 2 ctx"]);
});

test("a very long diff stops at the limit and says so", () => {
  const body = Array.from({ length: 500 }, (_, i) => `+line ${i}`).join("\n");
  const { rows, truncated } = splitDiffRows(`@@ -0,0 +1,500 @@\n${body}\n`, { maxRows: 100 });
  assert.equal(rows.length, 100);
  assert.equal(truncated, true);
});
