import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planRollover, rolloverSession } from "../lib/session-rollover.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tau-rollover-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// A small session builder: entries are chained unless a parent is given.
function session(name) {
  const lines = [JSON.stringify({ type: "session", version: 3, id: "orig-id", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work/project" })];
  let last = null;
  let counter = 0;
  const add = (entry, parentId = last) => {
    const id = entry.id ?? `e${String(++counter).padStart(4, "0")}`;
    lines.push(JSON.stringify({ ...entry, id, parentId, timestamp: "2026-01-01T00:00:01.000Z" }));
    last = id;
    return id;
  };
  const user = (text, parent) => add({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }, parent);
  const assistant = (text) => add({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], provider: "p", model: "m" } });
  const write = ({ trailingNewline = true } = {}) => {
    const file = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(file, lines.join("\n") + (trailingNewline ? "\n" : ""));
    return file;
  };
  return { add, user, assistant, write, lines };
}
const read = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

function compacted(name, { turnsBefore = 6, turnsAfter = 3 } = {}) {
  const s = session(name);
  s.add({ type: "model_change", provider: "p", modelId: "m" });
  s.add({ type: "thinking_level_change", thinkingLevel: "high" });
  s.add({ type: "session_info", name: "Named session" });
  const ids = [];
  for (let i = 0; i < turnsBefore; i++) { ids.push(s.user(`question ${i}`)); s.assistant(`answer ${i} "compaction" mentioned in text`); }
  const firstKept = ids[turnsBefore - 2];
  const compaction = s.add({ type: "compaction", summary: "what happened so far", firstKeptEntryId: firstKept, tokensBefore: 12345 });
  for (let i = 0; i < turnsAfter; i++) { s.user(`later ${i}`); s.assistant(`later answer ${i}`); }
  return { s, firstKept, compaction };
}

test("the new file starts at the first kept entry and points back", () => {
  const { s, firstKept, compaction } = compacted("basic");
  const file = s.write();
  const original = fs.readFileSync(file);
  const result = rolloverSession(file, { now: new Date("2026-02-03T04:05:06.007Z") });
  assert.equal(result.ok, true);
  assert.deepEqual(fs.readFileSync(file), original, "the original file is untouched");
  assert.equal(path.dirname(result.file), dir);
  assert.match(path.basename(result.file), /^2026-02-03T04-05-06-007Z_[0-9a-f-]{36}\.jsonl$/);

  const entries = read(result.file);
  const [header, ...rest] = entries;
  assert.equal(header.type, "session");
  assert.equal(header.cwd, "/work/project");
  assert.equal(header.parentSession, file);
  assert.notEqual(header.id, "orig-id");
  // `before` is the byte in the old file where the kept part starts.
  assert.equal(header.tauContinues.file, "basic.jsonl");
  assert.equal(original.subarray(header.tauContinues.before).toString("utf8").split("\n")[0], s.lines.find((line) => JSON.parse(line).id === firstKept));

  // Settings and name chosen before the cut are carried over, in a chain.
  assert.deepEqual(rest.slice(0, 3).map((e) => e.type), ["model_change", "thinking_level_change", "session_info"]);
  assert.equal(rest[1].thinkingLevel, "high");
  assert.equal(rest[2].name, "Named session");
  assert.equal(rest[0].parentId, null);
  assert.equal(rest[1].parentId, rest[0].id);
  assert.equal(rest[3].id, firstKept);
  assert.equal(rest[3].parentId, rest[2].id);

  // Everything from the first kept entry on is there, in order, unchanged.
  const originalTail = read(file).slice(read(file).findIndex((e) => e.id === firstKept));
  assert.deepEqual(rest.slice(3).map((e) => e.id), originalTail.map((e) => e.id));
  assert.deepEqual(rest.slice(4), originalTail.slice(1));
  assert.ok(rest.some((e) => e.id === compaction && e.firstKeptEntryId === firstKept));
  // Ids stay unique.
  assert.equal(new Set(rest.map((e) => e.id)).size, rest.length);
});

test("a rename or model change after the cut is not duplicated", () => {
  const { s } = compacted("renamed");
  s.add({ type: "session_info", name: "Renamed later" });
  s.add({ type: "model_change", provider: "q", modelId: "n" });
  s.user("after rename");
  const result = rolloverSession(s.write());
  const types = read(result.file).slice(1).map((e) => e.type);
  assert.equal(types.filter((t) => t === "session_info").length, 1);
  assert.equal(types.filter((t) => t === "model_change").length, 1);
  assert.equal(types[0], "thinking_level_change");
});

test("a caller-supplied name wins and an empty one adds nothing", () => {
  const { s } = compacted("named");
  const file = s.write();
  assert.equal(read(rolloverSession(file, { name: "From Pi" }).file).find((e) => e.type === "session_info").name, "From Pi");
  assert.equal(read(rolloverSession(file, { name: null }).file).some((e) => e.type === "session_info"), false);
});

test("a file without a final newline still yields a well-formed file", () => {
  const { s } = compacted("no-newline");
  const result = rolloverSession(s.write({ trailingNewline: false }));
  assert.equal(result.ok, true);
  assert.ok(fs.readFileSync(result.file, "utf8").endsWith("}\n"));
  assert.equal(read(result.file).at(-1).message.content[0].text, "later answer 2");
});

test("sessions that cannot be cut safely are left alone", () => {
  const none = session("none");
  none.user("hi"); none.assistant("hello");
  assert.deepEqual(planRollover(none.write()).reason, "no-compaction");

  // The conversation went back to before the compaction and continued there.
  const { s } = compacted("branched", { turnsBefore: 6, turnsAfter: 2 });
  s.user("a different direction", "e0004");
  s.assistant("on the other branch");
  const branched = s.write();
  assert.equal(planRollover(branched).reason, "branched");
  const before = fs.readdirSync(dir).length;
  assert.equal(rolloverSession(branched).ok, false);
  assert.equal(fs.readdirSync(dir).length, before, "nothing is written");

  const notSession = path.join(dir, "other.jsonl");
  fs.writeFileSync(notSession, '{"hello":1}\n');
  assert.equal(planRollover(notSession).reason, "not-a-session");
});

test("the latest of several compactions is used, across large entries", () => {
  const s = session("several");
  let kept = null;
  for (let round = 0; round < 4; round++) {
    const ids = [];
    for (let i = 0; i < 5; i++) { ids.push(s.user(`round ${round} question ${i}`)); s.assistant("x".repeat(600_000)); }
    kept = ids[3];
    s.add({ type: "compaction", summary: `summary ${round}`, firstKeptEntryId: kept, tokensBefore: 1 });
  }
  s.user("the end");
  const file = s.write();
  const plan = planRollover(file);
  assert.equal(plan.ok, true);
  assert.equal(plan.firstKeptEntryId, kept);
  const result = rolloverSession(file);
  const entries = read(result.file).slice(1);
  assert.equal(entries[0].id, kept);
  assert.equal(entries.filter((e) => e.type === "compaction").length, 1);
  assert.equal(entries.find((e) => e.type === "compaction").summary, "summary 3");
  assert.ok(result.keptBytes < result.originalBytes / 4);
});
