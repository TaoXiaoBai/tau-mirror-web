// Is there a newer Tau, and how was this one installed?
//
// The newest version is read from package.json on the default branch of the
// repository this copy names in its own package.json. Nothing is sent but
// that one request, it is given a few seconds, and any failure (no network,
// a proxy, a private fork) simply means "unknown".

import fs from "node:fs";
import path from "node:path";

/** "2.10.0" against "2.9.3": positive when the first is newer. Pre-release tags sort before the release. */
export function compareVersions(a, b) {
  const parse = (value) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value ?? "").trim());
    return match ? { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || "" } : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return 0;
  for (let index = 0; index < 3; index++) {
    if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] - right.numbers[index];
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/** "owner/repo" from the repository field of a package.json, for GitHub only. */
export function repoSlug(manifest) {
  const raw = typeof manifest?.repository === "string" ? manifest.repository : manifest?.repository?.url;
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(raw || ""));
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * @param {{ current: string, slug: string | null, branch?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<{ current: string, latest: string | null, newer: boolean }>}
 */
export async function checkForUpdate({ current, slug, branch = "master", fetchImpl = globalThis.fetch, timeoutMs = 4000 }) {
  const unknown = { current, latest: null, newer: false };
  if (!slug || typeof fetchImpl !== "function") return unknown;
  try {
    const response = await fetchImpl(`https://raw.githubusercontent.com/${slug}/${branch}/package.json`, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
    if (!response.ok) return unknown;
    const latest = String(JSON.parse(await response.text())?.version || "");
    if (!/^\d+\.\d+\.\d+/.test(latest)) return unknown;
    return { current, latest, newer: compareVersions(latest, current) > 0 };
  } catch {
    return unknown;
  }
}

/**
 * How this copy got onto the machine, which decides how it is updated.
 * @returns {{ kind: "git", root: string } | { kind: "pi", root: string } | { kind: "other", root: string }}
 */
export function detectInstall(root, { agentDir } = {}) {
  const resolved = path.resolve(root);
  const inside = (parent) => {
    if (!parent) return false;
    const relative = path.relative(path.resolve(parent), resolved);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  // Pi keeps the packages it installed under its own folder; those are
  // updated through Pi even though a git one is also a checkout.
  if (inside(agentDir)) return { kind: "pi", root: resolved };
  if (fs.existsSync(path.join(resolved, ".git"))) return { kind: "git", root: resolved };
  return { kind: "other", root: resolved };
}
