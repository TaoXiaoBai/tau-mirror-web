import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSessionTail, readSessionTailSync } from "../lib/session-tail.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tau-tail-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let counter = 0;
const write = (lines, { trailingNewline = true } = {}) => {
  const file = path.join(dir, `s${++counter}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + (trailingNewline ? "\n" : ""));
  return file;
};
const header = JSON.stringify({ type: "session", version: 3, id: "header-id", cwd: "/x" });
const message = (id, text) => JSON.stringify({ type: "message", id, parentId: null, message: { role: "user", content: [{ type: "text", text }] } });
const rename = (id, name) => JSON.stringify({ type: "session_info", id, parentId: null, name });

// The straightforward answer: parse every line.
function reference(file) {
  let name = null;
  let lastEntryId = null;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry.id === "string") lastEntryId = entry.id;
      if (entry.type === "session_info") name = typeof entry.name === "string" ? entry.name.trim() : "";
    } catch { /* skip */ }
  }
  return { name, lastEntryId };
}

async function check(file, label) {
  const expected = reference(file);
  assert.deepEqual(readSessionTailSync(file), expected, `${label} (sync)`);
  assert.deepEqual(await readSessionTail(file), expected, `${label} (async)`);
}

test("finds the latest name and the last entry id", async () => {
  await check(write([header]), "header only");
  await check(write([header, message("a", "hi")]), "no rename");
  await check(write([header, rename("a", "First"), message("b", "hi"), rename("c", " Second "), message("d", "bye")]), "two renames");
  await check(write([header, rename("a", "Only"), message("b", "x")], { trailingNewline: false }), "no trailing newline");
  await check(write([header, rename("a", ""), message("b", "x")]), "cleared name");
  await check(write([header, message("a", "x"), "", "  ", ""]), "blank lines at the end");
  await check(write([header, rename("a", "Kept"), message("b", "x"), '{"type":"message","id":"broken'], { trailingNewline: false }), "torn last line");
});

test("text that mentions session_info is not a rename", async () => {
  await check(write([header, rename("a", "Real"), message("b", 'the "session_info" entry'), message("c", '{"type":"session_info","name":"Fake"}')]), "mention in a message");
});

test("works across block boundaries and past very long lines", async () => {
  const filler = (n) => "x".repeat(n);
  // Rename far from the end, behind many medium lines and some huge ones.
  const lines = [header, message("a", "start"), rename("b", "Deep name")];
  for (let i = 0; i < 400; i++) lines.push(message(`m${i}`, filler(1000 + (i * 7919) % 9000)));
  lines.push(message("huge1", filler(700_000)));
  for (let i = 0; i < 50; i++) lines.push(message(`n${i}`, filler(3000)));
  await check(write(lines), "rename behind 3 MB");

  // The last line itself is larger than a block and larger than the skip limit.
  await check(write([header, rename("b", "Named"), message("big-last", filler(900_000))]), "huge last line");
  await check(write([header, message("a", "x"), message("big-last", filler(300_000))], { trailingNewline: false }), "huge last line, no rename");

  // Line boundaries falling exactly on block edges.
  for (const size of [262143, 262144, 262145]) {
    const first = rename("r", "Edge");
    const pad = size - Buffer.byteLength(header) - 1 - Buffer.byteLength(first) - 1;
    const base = message("p", "");
    await check(write([header, first, message("p", filler(pad - Buffer.byteLength(base) - 1)), message("q", "tail")]), `edge ${size}`);
  }
});

test("a range limits the scan to appended bytes", () => {
  const before = [header, rename("a", "Old"), message("b", "x")].join("\n") + "\n";
  const file = path.join(dir, "range.jsonl");
  fs.writeFileSync(file, before);
  const start = Buffer.byteLength(before);
  fs.appendFileSync(file, message("c", "more") + "\n");
  assert.deepEqual(readSessionTailSync(file, { start }), { name: null, lastEntryId: "c" });
  fs.appendFileSync(file, rename("d", "New") + "\n" + message("e", "after") + "\n");
  assert.deepEqual(readSessionTailSync(file, { start }), { name: "New", lastEntryId: "e" });
});

test("a long file without a recent rename is scanned in linear time", () => {
  // 40 MB with the rename at the very start. The previous scanner re-read
  // everything it had passed on each block and needed about a minute here.
  const file = path.join(dir, "long.jsonl");
  const fd = fs.openSync(file, "w");
  fs.writeSync(fd, header + "\n" + rename("a", "At the start") + "\n");
  const line = message("m", "y".repeat(4000)) + "\n";
  const block = line.repeat(250);
  for (let i = 0; i < 40; i++) fs.writeSync(fd, block);
  fs.closeSync(fd);
  const started = performance.now();
  assert.deepEqual(readSessionTailSync(file), { name: "At the start", lastEntryId: "m" });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `took ${Math.round(elapsed)} ms`);
});
