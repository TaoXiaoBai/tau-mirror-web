// Finds the latest session name and the id of the last entry by reading a
// session file from its end.
//
// A session can be gigabytes long and the last rename can be anywhere in it,
// so the scan has to stay linear and cheap per byte: it searches the raw
// bytes for `"session_info"` and only parses the few lines that contain it.

import fs from "node:fs";

const NEEDLE = Buffer.from('"session_info"');
const BLOCK_BYTES = 256 * 1024;
// A rename entry is a few hundred bytes. A line longer than this is a large
// tool result or an image; its bytes are skipped instead of being collected.
const MAX_LINE_BYTES = 256 * 1024;
const NEWLINE = 10;

function idFromLine(line) {
  const text = line.toString("utf8").trim();
  if (!text) return undefined;
  try {
    const entry = JSON.parse(text);
    return typeof entry?.id === "string" ? entry.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Consumes a file's bytes back to front, one block at a time.
 * `push` returns `{ name }` once the latest `session_info` entry is found.
 */
export class SessionTailScan {
  constructor() {
    this.carry = null;        // start of a line whose beginning lies in an earlier block
    this.skipping = false;    // inside a line longer than MAX_LINE_BYTES
    this.lastEntryId = null;
    this.idDone = false;
  }

  push(chunk, atStart) {
    let data = chunk;
    if (this.skipping) {
      // Drop bytes up to the newline that ends the previous line.
      const newline = chunk.lastIndexOf(NEWLINE);
      if (newline === -1) return undefined;
      this.skipping = false;
      if (!this.idDone) {
        // The oversized line was the last entry: its id is near its start.
        const head = chunk.subarray(newline + 1, newline + 1 + 2048).toString("latin1");
        const match = head.match(/"id"\s*:\s*"([^"\\]+)"/);
        if (match) { this.lastEntryId = match[1]; this.idDone = true; }
      }
      data = chunk.subarray(0, newline + 1);
    } else if (this.carry) {
      data = Buffer.concat([chunk, this.carry]);
    }
    this.carry = null;

    // Lines that are complete in `data`: everything after its first newline,
    // or all of it when `data` starts at the beginning of the scanned range.
    const firstNewline = data.indexOf(NEWLINE);
    const completeFrom = atStart ? 0 : firstNewline === -1 ? data.length : firstNewline + 1;

    if (!this.idDone) {
      let end = data.length;
      while (end > completeFrom) {
        const start = Math.max(completeFrom, data.lastIndexOf(NEWLINE, end - 1) + 1);
        const id = idFromLine(data.subarray(start, end));
        if (id !== undefined) { this.lastEntryId = id; this.idDone = true; break; }
        end = start - 1;
      }
    }

    let from = data.length - 1;
    while (from >= completeFrom) {
      const hit = data.lastIndexOf(NEEDLE, from);
      if (hit === -1 || hit < completeFrom) break;
      const start = Math.max(completeFrom, data.lastIndexOf(NEWLINE, hit) + 1);
      let end = data.indexOf(NEWLINE, hit);
      if (end === -1) end = data.length;
      try {
        const entry = JSON.parse(data.subarray(start, end).toString("utf8"));
        if (entry?.type === "session_info") {
          return { name: typeof entry.name === "string" ? entry.name.trim() : "" };
        }
      } catch { /* the words appeared inside some other, unparsable line */ }
      from = start - 1;
    }

    if (!atStart) {
      const partial = firstNewline === -1 ? data : data.subarray(0, firstNewline);
      if (partial.length > MAX_LINE_BYTES) this.skipping = true;
      else this.carry = Buffer.from(partial);
    }
    return undefined;
  }
}

/**
 * @param {string} filePath
 * @param {{ start?: number, end?: number }} [range] byte range to scan; `start` must be the beginning of a line
 * @returns {{ name: string | null, lastEntryId: string | null }} `name` is null when the range holds no rename
 */
export function readSessionTailSync(filePath, { start = 0, end } = {}) {
  const fd = fs.openSync(filePath, "r");
  try {
    let position = end ?? fs.fstatSync(fd).size;
    const scan = new SessionTailScan();
    while (position > start) {
      const size = Math.min(BLOCK_BYTES, position - start);
      position -= size;
      const chunk = Buffer.allocUnsafe(size);
      const read = fs.readSync(fd, chunk, 0, size, position);
      const found = scan.push(read === size ? chunk : chunk.subarray(0, read), position === start);
      if (found) return { name: found.name, lastEntryId: scan.lastEntryId };
    }
    return { name: null, lastEntryId: scan.lastEntryId };
  } finally {
    fs.closeSync(fd);
  }
}

/** Same as readSessionTailSync, without holding the event loop on a long file. */
export async function readSessionTail(filePath, { start = 0, end } = {}) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    let position = end ?? (await handle.stat()).size;
    const scan = new SessionTailScan();
    let blocks = 0;
    while (position > start) {
      const size = Math.min(BLOCK_BYTES, position - start);
      position -= size;
      const chunk = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(chunk, 0, size, position);
      const found = scan.push(bytesRead === size ? chunk : chunk.subarray(0, bytesRead), position === start);
      if (found) return { name: found.name, lastEntryId: scan.lastEntryId };
      // Let streaming and interface events through on a cold scan.
      if (++blocks % 32 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return { name: null, lastEntryId: scan.lastEntryId };
  } finally {
    await handle.close();
  }
}
