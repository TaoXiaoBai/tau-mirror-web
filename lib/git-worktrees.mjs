// Git worktrees: which repository a folder belongs to, and listing, adding
// and removing a repository's worktrees.
//
// Finding the repository is done by reading `.git` directly, because it runs
// for every project in the session list. Everything that changes something
// goes through the `git` program with an argument vector, never a shell.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const real = (target) => { try { return fs.realpathSync.native(target); } catch { return path.resolve(target); } };
export const samePath = (a, b) => {
  if (!a || !b) return false;
  const left = real(a);
  const right = real(b);
  return process.platform === "win32" || process.platform === "darwin" ? left.toLowerCase() === right.toLowerCase() : left === right;
};

/**
 * The repository `dir` is inside, without running git.
 *
 * @returns {{ root: string, gitDir: string, commonDir: string, linked: boolean, branch: string | null } | null}
 *   `root` is the worktree's top folder, `commonDir` the `.git` folder all
 *   worktrees of the repository share (its identity), `linked` whether this
 *   is an added worktree rather than the main one.
 */
export function findRepo(dir) {
  let current;
  try { current = fs.realpathSync.native(dir); } catch { return null; }
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = path.join(current, ".git");
    let stat = null;
    try { stat = fs.statSync(dotGit); } catch { /* keep walking up */ }
    if (stat?.isDirectory()) {
      return { root: current, gitDir: dotGit, commonDir: dotGit, linked: false, branch: readBranch(dotGit) };
    }
    if (stat?.isFile()) {
      // A linked worktree (or a submodule): `.git` is a file naming the real folder.
      try {
        const match = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"));
        if (!match) return null;
        const gitDir = path.resolve(current, match[1].trim());
        let commonDir = gitDir;
        try {
          const common = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
          if (common) commonDir = path.resolve(gitDir, common);
        } catch { /* a submodule has no commondir: it is its own repository */ }
        return { root: current, gitDir, commonDir: real(commonDir), linked: !samePath(commonDir, gitDir), branch: readBranch(gitDir) };
      } catch {
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

function readBranch(gitDir) {
  try {
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** A short name for the repository: the folder that holds its shared `.git`. */
export function repoName(commonDir) {
  const base = path.basename(commonDir);
  return base === ".git" ? path.basename(path.dirname(commonDir)) : base.replace(/\.git$/, "");
}

function git(args, cwd, { timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    execFile("git", args, {
      cwd,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "").trim() });
    });
  });
}

/** Parse `git worktree list --porcelain` (with or without `-z`). */
export function parseWorktreeList(text) {
  const worktrees = [];
  let current = null;
  for (const raw of String(text).split(/\0|\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) { current = null; continue; }
    const space = line.indexOf(" ");
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? "" : line.slice(space + 1);
    if (key === "worktree") {
      current = { path: value, head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
      worktrees.push(current);
    } else if (current) {
      if (key === "HEAD") current.head = value;
      else if (key === "branch") current.branch = value.replace(/^refs\/heads\//, "");
      else if (key === "bare") current.bare = true;
      else if (key === "detached") current.detached = true;
      else if (key === "locked") current.locked = true;
      else if (key === "prunable") current.prunable = true;
    }
  }
  return worktrees;
}

/**
 * All worktrees of the repository `dir` belongs to. The first is the main one.
 * @returns {Promise<Array<{ path: string, head: string | null, branch: string | null, bare: boolean, detached: boolean, locked: boolean, prunable: boolean, main: boolean }>>}
 */
export async function listWorktrees(dir) {
  let result = await git(["worktree", "list", "--porcelain", "-z"], dir);
  // `-z` needs git 2.36.
  if (!result.ok) result = await git(["worktree", "list", "--porcelain"], dir);
  if (!result.ok) return [];
  return parseWorktreeList(result.stdout).map((worktree, index) => ({ ...worktree, path: path.resolve(worktree.path), main: index === 0 }));
}

/** Local branch names, most recently committed first. */
export async function listBranches(dir) {
  const result = await git(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"], dir);
  return result.ok ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
}

const slug = (value) => String(value).replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "worktree";

/** Where a new worktree for `branch` goes by default: next to the repository. */
export function suggestWorktreePath(mainRoot, branch) {
  return path.join(path.dirname(mainRoot), `${path.basename(mainRoot)}-${slug(branch)}`);
}

const fail = (code, message) => ({ ok: false, code, message });

/**
 * Add a worktree.
 *
 * @param {string} dir a folder inside the repository
 * @param {{ branch: string, createBranch?: boolean, base?: string, path?: string }} options
 *   `createBranch`: make `branch` as a new branch from `base` (default: the current commit);
 *   otherwise check out the existing branch. `path` defaults to a folder next to the repository.
 */
export async function addWorktree(dir, { branch, createBranch = false, base = "", path: requested = "" }) {
  const name = String(branch || "").trim();
  if (!name) return fail("branch_required", "A branch name is required");
  const valid = await git(["check-ref-format", "--branch", name], dir);
  if (!valid.ok || name.startsWith("-")) return fail("bad_branch", `"${name}" is not a valid branch name`);
  const start = String(base || "").trim();
  if (start.startsWith("-")) return fail("bad_base", `"${start}" is not a valid starting point`);

  const worktrees = await listWorktrees(dir);
  if (worktrees.length === 0) return fail("not_a_repo", "This folder is not in a git repository");
  const exists = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], dir)).ok;
  if (createBranch && exists) return fail("branch_exists", `Branch "${name}" already exists`);
  if (!createBranch && !exists) return fail("branch_missing", `Branch "${name}" does not exist`);
  const taken = worktrees.find((worktree) => worktree.branch === name);
  if (taken) return fail("branch_checked_out", `Branch "${name}" is already checked out in ${taken.path}`);

  const expanded = String(requested || "").trim().replace(/^~(?=$|[\\/])/, os.homedir());
  const target = expanded ? path.resolve(worktrees[0].path, expanded) : suggestWorktreePath(worktrees[0].path, name);
  try {
    if (fs.existsSync(target) && (!fs.statSync(target).isDirectory() || fs.readdirSync(target).length > 0)) {
      return fail("path_exists", `${target} already exists and is not empty`);
    }
  } catch {
    return fail("path_unreadable", `${target} cannot be read`);
  }
  if (!fs.existsSync(path.dirname(target))) return fail("parent_missing", `${path.dirname(target)} does not exist`);

  const args = ["worktree", "add"];
  if (createBranch) args.push("-b", name);
  args.push("--", target);
  args.push(createBranch ? (start || "HEAD") : name);
  const result = await git(args, worktrees[0].path, { timeout: 120_000 });
  if (!result.ok) return fail("git_failed", result.stderr.split(/\r?\n/).filter(Boolean).pop() || "git worktree add failed");
  return { ok: true, worktree: (await listWorktrees(dir)).find((worktree) => samePath(worktree.path, target)) || { path: target, branch: name, main: false } };
}

/**
 * Remove a worktree's folder and its registration. The branch is kept.
 * Without `force`, git refuses when the worktree has changes that are not
 * committed; that case is reported as `code: "dirty"`.
 */
export async function removeWorktree(dir, { path: target, force = false }) {
  const worktrees = await listWorktrees(dir);
  const worktree = worktrees.find((item) => samePath(item.path, target));
  if (!worktree) return fail("not_a_worktree", "That folder is not a worktree of this repository");
  if (worktree.main) return fail("main_worktree", "The main worktree cannot be removed");
  const args = ["worktree", "remove"];
  if (force) args.push("--force");
  args.push("--", worktree.path);
  const result = await git(args, worktrees[0].path, { timeout: 120_000 });
  if (!result.ok) {
    const message = result.stderr.split(/\r?\n/).filter(Boolean).pop() || "git worktree remove failed";
    const dirty = /modified or untracked files|contains modified|--force/.test(result.stderr);
    return fail(dirty && !force ? "dirty" : "git_failed", message);
  }
  return { ok: true, path: worktree.path, branch: worktree.branch };
}
