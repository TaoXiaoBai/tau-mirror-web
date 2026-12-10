import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFileMetaCache, mapLimit, readSessionHead,
  compileSearchQuery, fileMayMatch, searchSessionFile,
} from "../lib/session-scan.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tau-scan-"));

function writeSession(dir, name, messages, extra = []) {
  const lines = [JSON.stringify({ type: "session", version: 3, id: `id-${name}`, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work/demo" })];
  for (const [role, text] of messages) {
    lines.push(JSON.stringify({ type: "message", id: Math.random().toString(16).slice(2, 10), message: { role, content: [{ type: "text", text }] } }));
  }
  for (const entry of extra) lines.push(JSON.stringify(entry));
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

test("meta cache validates by size and mtime and survives a restart", () => {
  const dir = tmp();
  const file = path.join(dir, "a.jsonl");
  fs.writeFileSync(file, "one\n");
  const persistPath = path.join(dir, "cache.json");
  const cache = createFileMetaCache({ persistPath, version: 1 });
  const stat = fs.statSync(file);
  assert.equal(cache.get(file, stat), undefined);
  cache.set(file, stat, { name: "A" });
  assert.deepEqual(cache.get(file, stat), { name: "A" });
  cache.flush();

  const reloaded = createFileMetaCache({ persistPath, version: 1 });
  assert.deepEqual(reloaded.get(file, stat), { name: "A" });
  // A different schema version starts empty.
  assert.equal(createFileMetaCache({ persistPath, version: 2 }).get(file, stat), undefined);

  fs.writeFileSync(file, "one\ntwo\n");
  assert.equal(reloaded.get(file, fs.statSync(file)), undefined);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("meta cache prunes the oldest entries", () => {
  const cache = createFileMetaCache({ version: 1, maxEntries: 2 });
  const stat = { size: 1, mtimeMs: 1 };
  cache.set("/x/a", stat, 1);
  cache.set("/x/b", stat, 2);
  cache.set("/x/c", stat, 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("/x/a", stat), undefined);
  assert.equal(cache.get("/x/c", stat), 3);
});

test("mapLimit keeps order and respects the concurrency bound", async () => {
  let running = 0;
  let peak = 0;
  const result = await mapLimit([5, 1, 4, 2, 3], 2, async (value) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, value));
    running--;
    return value * 2;
  });
  assert.deepEqual(result, [10, 2, 8, 4, 6]);
  assert.ok(peak <= 2);
  assert.deepEqual(await mapLimit([], 4, async () => 1), []);
});

test("readSessionHead returns header, first user message and name", async () => {
  const dir = tmp();
  const file = writeSession(dir, "head", [["user", "first question here"], ["assistant", "an answer"]], [{ type: "session_info", name: "Named" }]);
  const head = await readSessionHead(file);
  assert.equal(head.id, "id-head");
  assert.equal(head.cwd, "/work/demo");
  assert.equal(head.firstMessage, "first question here");
  assert.equal(head.sessionName, "Named");
  assert.equal(head.userMessageCount, 1);
  assert.equal(head.lineCount, 4);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("search finds matches case-insensitively with snippets", async () => {
  const dir = tmp();
  const file = writeSession(dir, "s", [["user", "How do I tune the WebSocket buffer?"], ["assistant", "Set the websocket buffer size."]]);
  const hit = await searchSessionFile(file, compileSearchQuery("WEBSOCKET"));
  assert.equal(hit.sessionId, "id-s");
  assert.equal(hit.firstMessage, "How do I tune the WebSocket buffer?");
  assert.equal(hit.matches.length, 2);
  assert.equal(hit.matches[0].role, "user");
  assert.match(hit.matches[1].snippet, /websocket buffer/);
  assert.equal(await searchSessionFile(file, compileSearchQuery("no-such-term")), null);
  assert.equal(await searchSessionFile(file, compileSearchQuery("")), null);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("search handles CJK, quotes and newlines in the query", async () => {
  const dir = tmp();
  const file = writeSession(dir, "cjk", [["user", "请帮我优化 \"会话列表\" 的性能\n第二行"], ["assistant", "好的"]]);
  assert.ok(await searchSessionFile(file, compileSearchQuery("会话列表")));
  assert.ok(await searchSessionFile(file, compileSearchQuery('"会话列表"')));
  assert.ok(await searchSessionFile(file, compileSearchQuery("性能\n第二行")));
  assert.equal(await searchSessionFile(file, compileSearchQuery("不存在的词")), null);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("cased non-ASCII queries skip the byte prefilter but still match", async () => {
  const dir = tmp();
  const file = writeSession(dir, "accent", [["user", "Visit the CAFÉ tomorrow"]]);
  const compiled = compileSearchQuery("café");
  assert.equal(compiled.byteScan, null);
  const hit = await searchSessionFile(file, compiled);
  assert.equal(hit.matches.length, 1);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("text that only appears outside message text is not a hit", async () => {
  const dir = tmp();
  const file = writeSession(dir, "meta", [["user", "plain question"]], [{ type: "custom", note: "hidden-marker" }]);
  assert.equal(await fileMayMatch(file, compileSearchQuery("hidden-marker")), true);
  assert.equal(await searchSessionFile(file, compileSearchQuery("hidden-marker")), null);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("the byte prefilter sees matches that straddle read chunks", async () => {
  const dir = tmp();
  const file = path.join(dir, "big.jsonl");
  const needle = "straddle-needle";
  // Place the needle across the 1 MiB chunk boundary.
  const head = "a".repeat(1024 * 1024 - 7);
  fs.writeFileSync(file, `${head}${needle}${"b".repeat(5000)}\n`);
  assert.equal(await fileMayMatch(file, compileSearchQuery(needle)), true);
  assert.equal(await fileMayMatch(file, compileSearchQuery("absent-needle")), false);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
