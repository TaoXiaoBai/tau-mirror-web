// A Pi session file is a tree: every entry names its parent, and the
// conversation is the path from the root to the current leaf. Editing an
// earlier message moves the leaf back and the next message starts a second
// branch from there, in the same file.
//
// This module answers, from the plain list of entries: which entries are on
// the current path, and where along it (or at its end) other branches leave,
// so the page can show one conversation at a time and offer the others.

const MAX_POINTS = 60;
const MAX_OPTIONS = 24;

function textOf(entry) {
  const content = entry?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join(" ");
  return "";
}

const isUserMessage = (entry) => entry?.type === "message" && entry.message?.role === "user";
const isMessage = (entry) => entry?.type === "message";

/**
 * @param {Array<{ id: string, parentId?: string | null, type?: string, message?: any, timestamp?: string }>} entries every entry of the session, in file order
 * @param {string | null | undefined} leafId the current leaf
 * @param {{ previewLength?: number }} [options]
 * @returns {{
 *   path: string[],
 *   hasBranches: boolean,
 *   points: Array<{ at: string | null, anchor: string | null, active: number, options: Array<{ id: string, leaf: string, preview: string, timestamp: string }> }>
 * }}
 * `points` lists the places where the conversation splits. `anchor` is the
 * user message on the current path that the split belongs to (the edited
 * message, or the first one after the split); it is null for a split at the
 * very end of the path, where no branch is being followed yet. `active` is
 * the index of the option on the current path, -1 at the end.
 */
export function describeBranches(entries, leafId, { previewLength = 80 } = {}) {
  const byId = new Map();
  const children = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string") continue;
    byId.set(entry.id, entry);
    const parent = typeof entry.parentId === "string" ? entry.parentId : null;
    let list = children.get(parent);
    if (!list) children.set(parent, (list = []));
    list.push(entry);
  }

  // Root → leaf. A parent that is missing from the file ends the walk, and a
  // cycle (which a damaged file could contain) is cut.
  const path = [];
  const onPath = new Set();
  for (let id = typeof leafId === "string" ? leafId : null; id && byId.has(id) && !onPath.has(id); id = byId.get(id).parentId ?? null) {
    onPath.add(id);
    path.push(id);
  }
  path.reverse();

  // The newest end of a branch: keep taking the last child.
  const describe = (entry) => {
    let node = entry;
    let preview = "";
    let hasMessage = false;
    const seen = new Set();
    while (node && !seen.has(node.id)) {
      seen.add(node.id);
      if (isMessage(node)) hasMessage = true;
      if (!preview && isUserMessage(node)) preview = textOf(node).replace(/\s+/g, " ").trim().slice(0, previewLength);
      const next = children.get(node.id);
      if (!next || next.length === 0) break;
      node = next[next.length - 1];
    }
    return { id: entry.id, leaf: node.id, preview, timestamp: String(entry.timestamp || ""), hasMessage };
  };

  // A side branch with no message in it (say, a model change made while
  // looking around) is not a conversation anyone would want to return to.
  const optionsAt = (parentKey, keepId) => {
    const list = (children.get(parentKey) || []).map(describe).filter((option) => option.hasMessage || option.id === keepId);
    return list.slice(-MAX_OPTIONS).map(({ hasMessage, ...option }) => option);
  };

  const points = [];
  for (let index = 0; index < path.length && points.length < MAX_POINTS; index++) {
    const entry = byId.get(path[index]);
    const parentKey = typeof entry.parentId === "string" ? entry.parentId : null;
    if ((children.get(parentKey) || []).length < 2) continue;
    const options = optionsAt(parentKey, entry.id);
    if (options.length < 2) continue;
    let anchor = null;
    for (let next = index; next < path.length; next++) {
      if (isUserMessage(byId.get(path[next]))) { anchor = path[next]; break; }
    }
    points.push({ at: parentKey, anchor, active: options.findIndex((option) => option.id === entry.id), options });
  }

  // Branches that leave from the leaf itself: where the reader stands right
  // after choosing to edit a message, before sending the new one.
  const leafKey = path.length > 0 ? path[path.length - 1] : null;
  const ahead = optionsAt(leafKey, null);
  if (ahead.length > 0 && (leafKey !== null || path.length === 0) && points.length < MAX_POINTS) {
    points.push({ at: leafKey, anchor: null, active: -1, options: ahead });
  }

  return { path, hasBranches: byId.size > path.length, points };
}
