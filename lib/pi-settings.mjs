// The few Pi settings the page edits besides models and packages: how
// queued messages are delivered, and the network proxy.

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const QUEUE_MODES = ["one-at-a-time", "all"];

/** A proxy address with its password hidden, for showing on the page. */
export function maskProxy(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    if (url.password) url.password = "****";
    // URL adds a trailing slash to a bare origin; show what was typed.
    return url.toString().replace(/\/$/, text.endsWith("/") ? "/" : "");
  } catch {
    return text.replace(/\/\/([^:@/]+):[^@/]+@/, "//$1:****@");
  }
}

/**
 * What to store for a proxy the page sent.
 * @param {unknown} input what was typed ("" clears the proxy)
 * @param {string} [current] the value stored now
 * @returns {{ ok: true, value: string | undefined, unchanged?: boolean } | { ok: false, error: string }}
 */
export function checkProxy(input, current = "") {
  const text = String(input ?? "").trim();
  if (!text) return { ok: true, value: undefined };
  // The page only ever saw the masked form: sending that back means "keep it".
  if (current && text === maskProxy(current)) return { ok: true, value: current, unchanged: true };
  if (text.length > 2000 || /[\s\u0000-\u001f]/.test(text)) return { ok: false, error: "invalid" };
  // "127.0.0.1:7890" is how proxies are usually written down: read it as http.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let url;
  try { url = new URL(withScheme); } catch { return { ok: false, error: "invalid" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, error: "scheme" };
  if (!url.hostname) return { ok: false, error: "invalid" };
  if (url.password === "****") return { ok: false, error: "masked" };
  return { ok: true, value: withScheme };
}

/**
 * Set or remove one top-level key of a JSON settings file, leaving the rest
 * as it is. Written to a temporary file and renamed, so a reader never sees
 * half a file. A file that is not valid JSON is left untouched.
 */
export function writeJsonKey(file, key, value) {
  let data = {};
  let existed = false;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
    existed = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error("The settings file could not be read as JSON; it was not changed");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("The settings file does not hold an object; it was not changed");
  if (value === undefined) delete data[key];
  else data[key] = value;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: existed ? fs.statSync(file).mode & 0o777 : 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* nothing to clean up */ }
    throw error;
  }
}
