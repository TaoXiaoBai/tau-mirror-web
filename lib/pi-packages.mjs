// Helpers for the "Packages and skills" pane. Everything that touches Pi's
// own package manager stays in the extension; what is here are the rules that
// can be checked without Pi: which package sources are accepted, how a skill
// file is read and written, and how an enable/disable choice is stored in
// settings (the same way Pi's own `pi config` screen stores it).

import path from "node:path";

const CONTROL = /[\u0000-\u001f\u007f]/;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;

/**
 * Classify a package source the way Pi does (npm:, git:, a git URL, or a
 * local path) and refuse what could be read as a command-line option.
 * @returns {{ ok: true, kind: "npm"|"git"|"local", source: string, name: string } | { ok: false, error: string }}
 */
export function checkPackageSource(input) {
  const source = String(input ?? "").trim();
  if (!source) return { ok: false, error: "empty" };
  if (source.length > 500 || CONTROL.test(source)) return { ok: false, error: "invalid" };
  if (source.startsWith("-")) return { ok: false, error: "invalid" };

  if (source.startsWith("npm:")) {
    const spec = source.slice(4);
    const at = spec.lastIndexOf("@");
    const name = at > 0 ? spec.slice(0, at) : spec;
    const version = at > 0 ? spec.slice(at + 1) : "";
    if (!NPM_NAME.test(name) || name.length > 214) return { ok: false, error: "invalid" };
    if (version && !/^[A-Za-z0-9._~^<>=*|+-]+$/.test(version)) return { ok: false, error: "invalid" };
    return { ok: true, kind: "npm", source, name };
  }
  if (source.startsWith("git:") || /^(?:https?|ssh|git):\/\//i.test(source) || /^git@[^\s:]+:/.test(source)) {
    const rest = source.startsWith("git:") ? source.slice(4) : source;
    if (!rest || /\s/.test(rest) || rest.startsWith("-")) return { ok: false, error: "invalid" };
    const noRef = rest.replace(/^(?:https?|ssh|git):\/\//i, "").replace(/^git@/, "").replace(/@[^@/]*$/, "");
    const name = noRef.replace(/\.git$/i, "").split(/[/:]/).filter(Boolean).slice(-2).join("/");
    if (!name) return { ok: false, error: "invalid" };
    return { ok: true, kind: "git", source, name };
  }
  // A local folder or file: it must look like a path, so that a mistyped
  // package name is not silently treated as one.
  if (/^(?:\.{1,2}[\\/]|[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(source) || source === "." || source === "..") {
    return { ok: true, kind: "local", source, name: path.basename(source.replace(/[\\/]+$/, "")) || source };
  }
  return { ok: false, error: "unknown_kind" };
}

/** Skill names: lowercase letters, digits and single hyphens, at most 64. */
export function validSkillName(name) {
  return typeof name === "string" && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

function unquote(value) {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

/**
 * Read the frontmatter of a SKILL.md: name, description and whether the
 * model may pick the skill up by itself. Only the YAML that skills use is
 * understood: `key: value`, quoted values, and `>` / `|` blocks.
 */
export function parseSkillFile(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  const result = { name: "", description: "", disableModelInvocation: false, body: source };
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return result;
  result.body = source.slice(match[0].length);
  const lines = match[1].split(/\r?\n/);
  const fields = {};
  for (let i = 0; i < lines.length; i++) {
    const line = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!line) continue;
    const key = line[1];
    let value = line[2];
    if (/^[>|][+-]?\s*$/.test(value) || value === "") {
      // A block, or a plain value continued on indented lines.
      const folded = !value.startsWith("|");
      const parts = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        i++;
        parts.push(lines[i].trim());
      }
      while (parts.length && parts[parts.length - 1] === "") parts.pop();
      value = folded ? parts.join(" ").replace(/\s+/g, " ") : parts.join("\n");
      fields[key] = value;
    } else {
      fields[key] = unquote(value.replace(/\s+#.*$/, (comment) => (/^["']/.test(value) ? comment : "")));
    }
  }
  result.name = String(fields.name ?? "").trim();
  result.description = String(fields.description ?? "").trim();
  result.disableModelInvocation = /^(?:true|yes|on)$/i.test(String(fields["disable-model-invocation"] ?? ""));
  return result;
}

/** The text of a new SKILL.md. Values are written as JSON strings, which YAML reads as they are. */
export function skillFileContent({ name, description, body }) {
  const text = String(body ?? "").replace(/\r\n/g, "\n").trim();
  return `---\nname: ${name}\ndescription: ${JSON.stringify(String(description ?? "").replace(/\s+/g, " ").trim())}\n---\n\n${text || `# ${name}`}\n`;
}

const stripMarker = (entry) => (/^[!+-]/.test(entry) ? entry.slice(1) : entry);

/**
 * Pi keeps a resource switched on or off as a "+path" / "-path" entry. Any
 * older entry for the same path is dropped first, so the list does not grow.
 */
export function toggleEntries(current, pattern, enabled) {
  const kept = (Array.isArray(current) ? current : []).filter((entry) => typeof entry === "string" && stripMarker(entry) !== pattern);
  kept.push(`${enabled ? "+" : "-"}${pattern}`);
  return kept;
}

/**
 * The same for a skill that comes from a package: the choice lives in that
 * package's entry, which becomes an object with a `skills` filter.
 * @returns {Array|null} the new package list, or null when the package is not listed
 */
export function togglePackageSkill(packages, source, pattern, enabled) {
  const list = Array.isArray(packages) ? packages.slice() : [];
  const index = list.findIndex((entry) => (typeof entry === "string" ? entry : entry?.source) === source);
  if (index === -1) return null;
  const entry = typeof list[index] === "string" ? { source: list[index] } : { ...list[index] };
  entry.skills = toggleEntries(entry.skills, pattern, enabled);
  list[index] = entry;
  return list;
}

/** The path Pi stores for a resource: relative to the folder it was found from. */
export function resourcePattern(resourcePath, baseDir) {
  return path.relative(baseDir, resourcePath);
}

/** Is `child` the same as, or inside, `parent`? Both must already be real paths. */
export function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
