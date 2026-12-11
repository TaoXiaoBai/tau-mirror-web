// What the file viewer needs from the server: what kind of file something
// is, its text when it has any, byte ranges for media, and safe names for
// uploads. No request handling here; see the extension.

import fs from "node:fs";
import path from "node:path";

/** Types the browser shows itself, and the exact type each is served as. */
export const RAW_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", ico: "image/x-icon",
  bmp: "image/bmp", avif: "image/avif", svg: "image/svg+xml",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", weba: "audio/webm",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg",
  pdf: "application/pdf",
};

const KIND_BY_TYPE = { image: "image", audio: "audio", video: "video" };
const BINARY_EXTENSIONS = new Set([
  "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar", "jar", "war", "class", "o", "a", "so", "dll", "dylib", "exe", "bin", "dat", "db", "sqlite",
  "woff", "woff2", "ttf", "otf", "eot", "psd", "ai", "sketch", "fig", "xlsx", "xls", "pptx", "ppt", "doc", "odt", "ods", "odp", "wasm", "pyc", "node", "iso", "dmg",
]);

const extensionOf = (name) => {
  const base = path.basename(String(name || ""));
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
};

/**
 * How a file is shown, judged by its name alone.
 * @returns {"markdown" | "image" | "audio" | "video" | "pdf" | "docx" | "binary" | "text"}
 *   `"text"` also covers unknown extensions; whether such a file really is
 *   text is decided when it is read (see readTextPreview).
 */
export function fileKind(name) {
  const extension = extensionOf(name);
  if (extension === "md" || extension === "markdown" || extension === "mdx") return "markdown";
  if (extension === "pdf") return "pdf";
  if (extension === "docx") return "docx";
  const type = RAW_TYPES[extension];
  if (type) return KIND_BY_TYPE[type.split("/")[0]] || "binary";
  if (BINARY_EXTENSIONS.has(extension)) return "binary";
  return "text";
}

const LANGUAGE_BY_NAME = { dockerfile: "dockerfile", makefile: "makefile", "cmakelists.txt": "cmake", gemfile: "ruby", rakefile: "ruby", ".bashrc": "bash", ".zshrc": "bash", ".gitignore": "ini", ".env": "ini" };

/** A language hint for the highlighter: the extension, or a well-known file name. */
export function languageFor(name) {
  const base = path.basename(String(name || "")).toLowerCase();
  return LANGUAGE_BY_NAME[base] || extensionOf(base);
}

/** Bytes that do not occur in text files. */
export function looksBinary(buffer) {
  const length = Math.min(buffer.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < length; i++) {
    const byte = buffer[i];
    if (byte === 0) return true;
    if (byte < 7 || (byte > 13 && byte < 27)) suspicious++;
  }
  return length > 0 && suspicious / length > 0.1;
}

/**
 * The text of a file, up to `maxBytes`.
 * @returns {Promise<{ binary: boolean, content: string, truncated: boolean, size: number, mtimeMs: number }>}
 */
export async function readTextPreview(filePath, maxBytes = 2 * 1024 * 1024) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    const data = buffer.subarray(0, bytesRead);
    if (looksBinary(data)) return { binary: true, content: "", truncated: false, size: stat.size, mtimeMs: stat.mtimeMs };
    let content = data.toString("utf8");
    const truncated = stat.size > bytesRead;
    // Do not end in the middle of a line (or of a multi-byte character).
    if (truncated) content = content.slice(0, Math.max(0, content.lastIndexOf("\n") + 1));
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    return { binary: false, content, truncated, size: stat.size, mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

/**
 * One `Range: bytes=…` request against a file of `size` bytes.
 * @returns {{ start: number, end: number } | null | "unsatisfiable"} null: no usable range, send everything
 */
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start;
  let end;
  if (match[1] === "") {
    // The last N bytes.
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/**
 * A file name that is safe to create inside a folder, or null.
 * Only a name is accepted: no folders, no traversal, nothing hidden behind
 * control characters or names Windows treats specially.
 */
export function safeUploadName(name) {
  const value = String(name ?? "").normalize("NFC").trim();
  if (!value || value.length > 255) return null;
  if (value === "." || value === ".." || /[\\/\0-\x1f<>:"|?*]/.test(value)) return null;
  if (/[. ]$/.test(value) || RESERVED_WINDOWS_NAMES.test(value)) return null;
  return value;
}
