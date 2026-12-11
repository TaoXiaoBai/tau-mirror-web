// Continue a very long session in a fresh file.
//
// Pi keeps a whole session file in memory and walks all of it on every turn,
// so a session that has grown to gigabytes is slow to open, slow per turn and
// eventually does not fit in memory at all. After a compaction, though, the
// model only sees the compaction summary and what came after it. Everything
// before that point is history: worth keeping, not worth loading.
//
// A rollover writes a new session file that starts at the latest compaction
// boundary (the first entry that compaction kept) and points back to the old
// file. The model's context in the new file is the same as in the old one.
// The old file is never modified.

import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { readSessionTailSync } from "./session-tail.mjs";

const BLOCK_BYTES = 4 * 1024 * 1024;
const NEWLINE = 10;
// How far back from the end to look for the latest compaction. A context
// window is a few megabytes of text; this leaves two orders of magnitude.
export const ROLLOVER_SCAN_BYTES = 512 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024 * 1024;

/**
 * The last line in [floor, from) that contains `needle` and whose parsed
 * entry passes `accept`. Returns byte offsets of the line and the entry.
 */
function findLastLine(fd, from, floor, needle, accept) {
  const needleBytes = Buffer.from(needle);
  let position = from;
  let carry = null;
  while (position > floor) {
    const size = Math.min(BLOCK_BYTES, position - floor);
    position -= size;
    const chunk = Buffer.allocUnsafe(size);
    fs.readSync(fd, chunk, 0, size, position);
    const data = carry ? Buffer.concat([chunk, carry]) : chunk;
    const firstNewline = data.indexOf(NEWLINE);
    // Only position 0 is known to start a line.
    const completeFrom = position === 0 ? 0 : firstNewline === -1 ? data.length : firstNewline + 1;
    let searchFrom = data.length - 1;
    while (searchFrom >= completeFrom) {
      const hit = data.lastIndexOf(needleBytes, searchFrom);
      if (hit === -1 || hit < completeFrom) break;
      const start = Math.max(completeFrom, data.lastIndexOf(NEWLINE, hit) + 1);
      let end = data.indexOf(NEWLINE, hit);
      if (end === -1) end = data.length;
      try {
        const entry = JSON.parse(data.subarray(start, end).toString("utf8"));
        if (accept(entry)) return { start: position + start, end: position + end, entry };
      } catch { /* the needle was inside another, unparsable line */ }
      searchFrom = start - 1;
    }
    if (position === 0) break;
    const partial = firstNewline === -1 ? data : data.subarray(0, firstNewline);
    if (partial.length > MAX_LINE_BYTES) return null;
    carry = Buffer.from(partial);
  }
  return null;
}

function readHeader(fd) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
  const newline = buffer.subarray(0, read).indexOf(NEWLINE);
  if (newline === -1) return null;
  try {
    const header = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
    return header?.type === "session" ? header : null;
  } catch {
    return null;
  }
}

/** The offset of the first line that starts at or after `offset`. */
function lineStartAtOrAfter(fd, offset) {
  if (offset <= 0) return 0;
  const size = fs.fstatSync(fd).size;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (let position = offset - 1; position < size;) {
    const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
    if (read <= 0) break;
    const newline = buffer.subarray(0, read).indexOf(NEWLINE);
    if (newline !== -1) return position + newline + 1;
    position += read;
  }
  return size;
}

/** Every entry from `start` to `end`, with the byte offset each line starts at. */
function readEntries(fd, start, end) {
  const entries = [];
  let position = start;
  let pending = null;
  let pendingStart = start;
  while (position < end) {
    const size = Math.min(BLOCK_BYTES, end - position);
    const chunk = Buffer.allocUnsafe(size);
    fs.readSync(fd, chunk, 0, size, position);
    let lineStart = 0;
    for (let newline = chunk.indexOf(NEWLINE); newline !== -1; newline = chunk.indexOf(NEWLINE, lineStart)) {
      const line = pending ? Buffer.concat([pending, chunk.subarray(lineStart, newline)]) : chunk.subarray(lineStart, newline);
      const offset = pending ? pendingStart : position + lineStart;
      pending = null;
      if (line.length) { try { entries.push({ offset, entry: JSON.parse(line.toString("utf8")) }); } catch { /* skip a torn line */ } }
      lineStart = newline + 1;
    }
    if (lineStart < chunk.length) {
      const rest = chunk.subarray(lineStart);
      if (pending) pending = Buffer.concat([pending, rest]);
      else { pending = Buffer.from(rest); pendingStart = position + lineStart; }
    }
    position += size;
  }
  if (pending?.length) { try { entries.push({ offset: pendingStart, entry: JSON.parse(pending.toString("utf8")) }); } catch { /* torn */ } }
  return entries;
}

/**
 * Whether `filePath` can be continued in a fresh file, and where it would be cut.
 *
 * @returns {{ ok: true, size: number, keepFrom: number, keptBytes: number, compactionId: string, firstKeptEntryId: string, header: object, tail: Array }
 *   | { ok: false, reason: "not-a-session" | "no-compaction" | "kept-entry-not-found" | "branched", size: number }}
 */
export function planRollover(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const header = readHeader(fd);
    if (!header) return { ok: false, reason: "not-a-session", size };
    const floor = Math.max(0, size - ROLLOVER_SCAN_BYTES);
    const compaction = findLastLine(fd, size, floor, '"compaction"', (entry) => entry?.type === "compaction" && typeof entry.firstKeptEntryId === "string" && typeof entry.id === "string");
    if (!compaction) return { ok: false, reason: "no-compaction", size };
    const keptId = compaction.entry.firstKeptEntryId;
    const kept = findLastLine(fd, compaction.start, Math.max(0, compaction.start - ROLLOVER_SCAN_BYTES), `"id":${JSON.stringify(keptId)}`, (entry) => entry?.id === keptId);
    if (!kept) return { ok: false, reason: "kept-entry-not-found", size };

    // The cut is only safe when the conversation's current path runs through
    // that compaction: last entry → … → compaction → … → first kept entry,
    // all inside the part that is kept.
    const tail = readEntries(fd, kept.start, size);
    const parents = new Map();
    for (const { entry } of tail) if (typeof entry?.id === "string") parents.set(entry.id, entry.parentId ?? null);
    let cursor = null;
    for (let i = tail.length - 1; i >= 0 && cursor === null; i--) if (typeof tail[i].entry?.id === "string") cursor = tail[i].entry.id;
    let sawCompaction = false;
    for (let steps = 0; cursor !== null && steps <= parents.size; steps++) {
      if (cursor === compaction.entry.id) sawCompaction = true;
      if (cursor === keptId) break;
      cursor = parents.has(cursor) ? parents.get(cursor) : null;
    }
    if (cursor !== keptId || !sawCompaction) return { ok: false, reason: "branched", size };

    return { ok: true, size, keepFrom: kept.start, keptBytes: size - kept.start, compactionId: compaction.entry.id, firstKeptEntryId: keptId, header, tail };
  } finally {
    fs.closeSync(fd);
  }
}

const sessionFileName = (date, id) => `${date.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`;

/**
 * Write the continuation file next to `filePath` and return its path.
 * Call this only while nothing is writing to the session.
 *
 * @param {string} filePath
 * @param {{ now?: Date, name?: string | null }} [options] `name`: the session's current name, when the caller knows it
 */
export function rolloverSession(filePath, { now = new Date(), name: knownName } = {}) {
  const plan = planRollover(filePath);
  if (!plan.ok) return plan;
  const fd = fs.openSync(filePath, "r");
  try {
    const used = new Set(plan.tail.map(({ entry }) => entry?.id).filter(Boolean));
    const newEntryId = () => { for (;;) { const id = randomBytes(4).toString("hex"); if (!used.has(id)) { used.add(id); return id; } } };
    const timestamp = now.toISOString();

    // Settings that were chosen before the cut and not changed since.
    const inTail = (type) => plan.tail.some(({ entry }) => entry?.type === type);
    const before = (type) => inTail(type) ? null : findLastLine(fd, plan.keepFrom, Math.max(0, plan.keepFrom - ROLLOVER_SCAN_BYTES), `"${type}"`, (entry) => entry?.type === type)?.entry
      ?? (inTail(type) ? null : readEntries(fd, 0, Math.min(plan.keepFrom, 1024 * 1024)).map(({ entry }) => entry).filter((entry) => entry?.type === type).pop() ?? null);
    const prefix = [];
    const model = before("model_change");
    if (model) prefix.push({ type: "model_change", provider: model.provider, modelId: model.modelId });
    const thinking = before("thinking_level_change");
    if (thinking) prefix.push({ type: "thinking_level_change", thinkingLevel: thinking.thinkingLevel });
    if (!inTail("session_info")) {
      // The latest rename before the cut. Looked for near the cut first, then
      // at the start of the file, where Pi names a session after its first turn.
      const name = knownName !== undefined
        ? knownName
        : readSessionTailSync(filePath, { start: lineStartAtOrAfter(fd, Math.max(0, plan.keepFrom - ROLLOVER_SCAN_BYTES)), end: plan.keepFrom }).name
          ?? readSessionTailSync(filePath, { end: Math.min(plan.keepFrom, lineStartAtOrAfter(fd, Math.min(plan.keepFrom, 4 * 1024 * 1024))) }).name;
      if (name) prefix.push({ type: "session_info", name });
    }

    const id = randomUUID();
    const target = path.join(path.dirname(filePath), sessionFileName(now, id));
    const temporary = `${target}.tmp`;
    const out = fs.openSync(temporary, "wx");
    try {
      const header = {
        type: "session",
        version: plan.header.version ?? 3,
        id,
        timestamp,
        cwd: plan.header.cwd,
        parentSession: filePath,
        // Where the earlier history ends in the parent file, so a reader can
        // carry on from there without showing the kept part twice.
        tauContinues: { file: path.basename(filePath), before: plan.keepFrom },
      };
      let lines = JSON.stringify(header) + "\n";
      let parentId = null;
      for (const entry of prefix) {
        const entryId = newEntryId();
        lines += JSON.stringify({ type: entry.type, id: entryId, parentId, timestamp, ...entry }) + "\n";
        parentId = entryId;
      }
      const first = plan.tail[0];
      const second = plan.tail[1];
      lines += JSON.stringify({ ...first.entry, parentId }) + "\n";
      fs.writeSync(out, lines);
      // Everything after the first kept entry is copied byte for byte.
      let position = second ? second.offset : plan.size;
      const buffer = Buffer.allocUnsafe(BLOCK_BYTES);
      while (position < plan.size) {
        const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, plan.size - position), position);
        if (read <= 0) break;
        fs.writeSync(out, buffer, 0, read);
        position += read;
      }
      // A session file ends with a newline even if the original was cut short.
      const last = Buffer.allocUnsafe(1);
      if (plan.size > 0 && fs.readSync(fd, last, 0, 1, plan.size - 1) === 1 && last[0] !== NEWLINE) fs.writeSync(out, "\n");
      fs.fsyncSync(out);
    } finally {
      fs.closeSync(out);
    }
    fs.renameSync(temporary, target);
    return { ok: true, file: target, originalBytes: plan.size, keptBytes: plan.keptBytes, compactionId: plan.compactionId, firstKeptEntryId: plan.firstKeptEntryId };
  } finally {
    fs.closeSync(fd);
  }
}
