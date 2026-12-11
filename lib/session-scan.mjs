// Session-history helpers shared by the Pi extension and the hub.
//
// Listing and searching used to re-read every JSONL file on every request.
// This module keeps both proportional to what actually changed:
//
//   • createFileMetaCache  — a persisted cache validated by size + mtime, so
//     an unchanged session costs one stat() instead of a file parse.
//   • mapLimit             — bounded-concurrency async map.
//   • readSessionHead      — the header/first-message scan used by the list.
//   • searchSessionFile    — full-text search that rejects non-matching files
//     with a raw byte scan and only JSON.parses lines that can matter.
import { findRepo, repoName } from "./git-worktrees.mjs";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

// ─────────────────────────────────────────────────────────────
// Persisted (size, mtime)-validated cache
// ─────────────────────────────────────────────────────────────

/**
 * @template T
 * @param {{ persistPath?: string, version: number, maxEntries?: number, maxFileBytes?: number }} options
 */
export function createFileMetaCache({ persistPath, version, maxEntries = 5000, maxFileBytes = 8 * 1024 * 1024 }) {
  /** @type {Map<string, { size: number, mtimeMs: number, value: T }>} */
  const entries = new Map();
  let dirty = false;
  let timer = null;

  const keyOf = (filePath) => {
    const resolved = path.resolve(filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };

  if (persistPath) {
    try {
      const stat = fs.statSync(persistPath);
      if (stat.size <= maxFileBytes) {
        const payload = JSON.parse(fs.readFileSync(persistPath, "utf8"));
        if (payload?.version === version && Array.isArray(payload.entries)) {
          for (const item of payload.entries.slice(-maxEntries)) {
            if (!item || typeof item.path !== "string" || typeof item.size !== "number" || typeof item.mtimeMs !== "number") continue;
            entries.set(keyOf(item.path), { size: item.size, mtimeMs: item.mtimeMs, value: item.value });
          }
        }
      }
    } catch {
      // The cache is only an optimisation; a missing or corrupt file is
      // rebuilt from the authoritative session files.
    }
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty || !persistPath) return;
    dirty = false;
    try {
      fs.mkdirSync(path.dirname(persistPath), { recursive: true });
      const list = Array.from(entries.entries())
        .slice(-maxEntries)
        .map(([filePath, entry]) => ({ path: filePath, size: entry.size, mtimeMs: entry.mtimeMs, value: entry.value }));
      const tmp = `${persistPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version, entries: list }), "utf8");
      fs.renameSync(tmp, persistPath);
    } catch {
      dirty = true;
    }
  }

  function schedule() {
    if (timer || !persistPath) return;
    timer = setTimeout(flush, 500);
    timer.unref?.();
  }

  return {
    /** @returns {T | undefined} */
    get(filePath, stat) {
      const entry = entries.get(keyOf(filePath));
      if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) return undefined;
      return entry.value;
    },
    /** @param {T} value */
    set(filePath, stat, value) {
      const key = keyOf(filePath);
      // Re-insert so pruning keeps the most recently used sessions.
      entries.delete(key);
      entries.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, value });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (typeof oldest !== "string") break;
        entries.delete(oldest);
      }
      dirty = true;
      schedule();
    },
    delete(filePath) {
      if (entries.delete(keyOf(filePath))) {
        dirty = true;
        schedule();
      }
    },
    flush,
    get size() { return entries.size; },
  };
}

/**
 * Async map with bounded concurrency. Results keep the input order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return results;
}

// ─────────────────────────────────────────────────────────────
// Session head scan (sidebar list)
// ─────────────────────────────────────────────────────────────

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join(" ");
}

/**
 * Read the start of a session file: header, first user message and an early
 * session name. Stops as soon as the first user message is known and at
 * least 50 lines were seen, exactly like the original list scanner.
 */
export async function readSessionHead(filePath) {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let header = null;
  let firstMessage = null;
  let sessionName = null;
  let userMessageCount = 0;
  let lineCount = 0;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lineCount++;
      try {
        const entry = JSON.parse(line);
        if (entry.type === "session") header = entry;
        else if (entry.type === "session_info" && entry.name) sessionName = entry.name;
        else if (entry.type === "message" && entry.message?.role === "user") {
          userMessageCount++;
          if (!firstMessage) {
            const content = entry.message.content;
            if (typeof content === "string") firstMessage = content.substring(0, 120);
            else if (Array.isArray(content)) {
              const block = content.find((item) => item?.type === "text");
              if (block && typeof block.text === "string") firstMessage = block.text.substring(0, 120);
            }
          }
        }
      } catch { /* skip malformed line */ }
      if (lineCount > 50 && firstMessage) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return {
    id: header?.id || null,
    timestamp: header?.timestamp || "",
    cwd: header?.cwd || null,
    firstMessage,
    sessionName,
    userMessageCount,
    lineCount,
  };
}

// ─────────────────────────────────────────────────────────────
// Search
// ─────────────────────────────────────────────────────────────

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Compile a query once for many files.
 *
 * `byteScan` is a case-insensitive pattern over the file's raw bytes (read as
 * latin1). It can only produce false positives, never false negatives, and is
 * null when the query contains cased non-ASCII letters, whose UTF-8 bytes do
 * not fold reliably.
 */
export function compileSearchQuery(query) {
  const needle = String(query || "").toLowerCase();
  // How the needle appears inside a JSON string literal on disk.
  const escaped = JSON.stringify(needle).slice(1, -1);
  const nonAscii = needle.replace(/[\x00-\x7f]/g, "");
  const casedNonAscii = nonAscii.toLowerCase() !== nonAscii.toUpperCase();
  let byteScan = null;
  let overlap = 0;
  if (needle && !casedNonAscii) {
    const bytes = Buffer.from(escaped, "utf8");
    byteScan = new RegExp(escapeRegExp(bytes.toString("latin1")), "i");
    overlap = Math.max(0, bytes.length - 1);
  }
  const lineScan = needle && !casedNonAscii ? new RegExp(escapeRegExp(escaped), "i") : null;
  return { needle, byteScan, overlap, lineScan };
}

/** True when the file may contain the query. Never a false negative. */
export async function fileMayMatch(filePath, compiled, signal) {
  if (!compiled.byteScan) return true;
  const handle = await fs.promises.open(filePath, "r");
  try {
    const chunkSize = 1024 * 1024;
    const buffer = Buffer.allocUnsafe(chunkSize + compiled.overlap);
    let carried = 0;
    let position = 0;
    for (;;) {
      if (signal?.aborted) return false;
      const { bytesRead } = await handle.read(buffer, carried, chunkSize, position);
      if (bytesRead === 0) return false;
      const filled = carried + bytesRead;
      if (compiled.byteScan.test(buffer.latin1Slice(0, filled))) return true;
      position += bytesRead;
      // Keep the tail so a match that straddles two chunks is still seen.
      carried = Math.min(compiled.overlap, filled);
      if (carried > 0) buffer.copy(buffer, 0, filled - carried, filled);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Search one session file.
 * @returns {Promise<null | { sessionId: string, sessionName: string, sessionTimestamp: string, firstMessage: string, matches: Array<{ role: string, snippet: string }> }>}
 * null when the file has no matching message.
 */
export async function searchSessionFile(filePath, compiled, { maxMatches = 3, signal } = {}) {
  if (!compiled.needle) return null;
  if (!(await fileMayMatch(filePath, compiled, signal))) return null;

  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let sessionId = "";
  let sessionName = "";
  let sessionTimestamp = "";
  let firstMessage = "";
  let seenFirstLine = false;
  const matches = [];
  try {
    for await (const line of rl) {
      if (signal?.aborted) return null;
      if (!line.trim()) continue;
      // Only parse lines that can contribute: the header, name records, the
      // first user message, and lines whose raw text contains the needle.
      const mayMatch = compiled.lineScan ? compiled.lineScan.test(line) : true;
      const structural = !seenFirstLine
        || line.includes('"session_info"')
        || (!firstMessage && line.includes('"role":"user"'));
      seenFirstLine = true;
      if (!mayMatch && !structural) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type === "session") {
        sessionId = entry.id;
        sessionTimestamp = entry.timestamp || "";
      } else if (entry.type === "session_info" && entry.name) {
        sessionName = entry.name;
      } else if (entry.type === "message") {
        const text = messageText(entry.message?.content);
        if (!firstMessage && entry.message?.role === "user" && text) firstMessage = text.substring(0, 120);
        if (!mayMatch || !text) continue;
        const lower = text.toLowerCase();
        const index = lower.indexOf(compiled.needle);
        if (index < 0) continue;
        const start = Math.max(0, index - 60);
        const end = Math.min(text.length, index + compiled.needle.length + 60);
        const snippet = (start > 0 ? "…" : "") + text.substring(start, end) + (end < text.length ? "…" : "");
        matches.push({ role: entry.message?.role || "unknown", snippet: snippet.replace(/\n/g, " ") });
        if (matches.length >= maxMatches) break;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  if (matches.length === 0) return null;
  return { sessionId, sessionName, sessionTimestamp, firstMessage, matches };
}

// ─────────────────────────────────────────────────────────────
// Project/session listing (hub dashboard)
// ─────────────────────────────────────────────────────────────

/** Latest session_info name near the end of a file, or null when none is found there. */
export async function readLatestSessionName(filePath, tailBytes = 256 * 1024) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, tailBytes);
    if (length === 0) return null;
    const buffer = Buffer.allocUnsafe(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"session_info"')) continue;
      try {
        const entry = JSON.parse(lines[i]);
        if (entry.type === "session_info" && typeof entry.name === "string") return entry.name;
      } catch { /* partial first line of the window */ }
    }
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * List sessions grouped by project directory, newest first.
 * @param {string} sessionsDir
 * @param {ReturnType<typeof createFileMetaCache>} cache
 */
export async function listSessionProjects(sessionsDir, cache) {
  let dirEntries;
  try {
    dirEntries = await fs.promises.readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const projects = await mapLimit(dirEntries.filter((dir) => dir.isDirectory()), 4, async (dir) => {
    const projectDir = path.join(sessionsDir, dir.name);
    let files;
    try {
      files = (await fs.promises.readdir(projectDir)).filter((file) => file.endsWith(".jsonl"));
    } catch {
      return null;
    }
    const sessions = (await mapLimit(files, 8, async (file) => {
      const filePath = path.join(projectDir, file);
      try {
        const stat = await fs.promises.stat(filePath);
        let meta = cache.get(filePath, stat);
        if (!meta) {
          const head = await readSessionHead(filePath);
          const latest = await readLatestSessionName(filePath);
          meta = {
            id: head.id,
            timestamp: head.timestamp,
            name: latest ?? head.sessionName,
            firstMessage: head.firstMessage,
            cwd: head.cwd,
            userMessageCount: head.userMessageCount,
            lineCount: head.lineCount,
          };
          cache.set(filePath, stat, meta);
        }
        if (!meta.id) return null;
        if (meta.userMessageCount <= 1 && meta.lineCount <= 8) return null;
        return {
          id: meta.id, timestamp: meta.timestamp, name: meta.name, firstMessage: meta.firstMessage,
          cwd: meta.cwd, file, filePath, mtime: stat.mtimeMs,
        };
      } catch {
        return null;
      }
    })).filter(Boolean);
    if (sessions.length === 0) return null;
    sessions.sort((a, b) => b.mtime - a.mtime);
    const decoded = dir.name.replace(/^--/, "/").replace(/--$/, "").replace(/-/g, "/");
    const projectPath = sessions.find((session) => session.cwd)?.cwd || decoded;
    const repo = findRepo(projectPath);
    return {
      path: projectPath,
      dirName: dir.name,
      sessions,
      // Which repository and checkout the folder is, so sessions of one
      // repository can be shown together.
      repo: repo ? { id: repo.commonDir, name: repoName(repo.commonDir), root: repo.root, branch: repo.branch, main: !repo.linked } : null,
    };
  });
  return projects.filter(Boolean).sort((a, b) => (b.sessions[0]?.mtime || 0) - (a.sessions[0]?.mtime || 0));
}
