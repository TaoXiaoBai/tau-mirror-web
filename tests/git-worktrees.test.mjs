import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createFileMetaCache, listSessionProjects } from "../lib/session-scan.mjs";
import { addWorktree, findRepo, listBranches, listWorktrees, parseWorktreeList, removeWorktree, repoName, samePath, suggestWorktreePath } from "../lib/git-worktrees.mjs";

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tau-wt-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// Git on Windows may check files out with CRLF line endings.
const text = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

let counter = 0;
function makeRepo() {
  const root = path.join(base, `repo${++counter}`);
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "first");
  return root;
}

test("parses the porcelain list, with and without -z", () => {
  const text = "worktree /r/main\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/feature x\nHEAD def\nbranch refs/heads/feature/x\nlocked reason\n\nworktree /r/det\nHEAD 123\ndetached\nprunable gitdir file points to non-existent location\n";
  const expected = [
    { path: "/r/main", head: "abc", branch: "main", bare: false, detached: false, locked: false, prunable: false },
    { path: "/r/feature x", head: "def", branch: "feature/x", bare: false, detached: false, locked: true, prunable: false },
    { path: "/r/det", head: "123", branch: null, bare: false, detached: true, locked: false, prunable: true },
  ];
  assert.deepEqual(parseWorktreeList(text), expected);
  assert.deepEqual(parseWorktreeList(text.replace(/\n\n/g, "\0\0").replace(/\n/g, "\0")), expected);
  assert.deepEqual(parseWorktreeList(""), []);
});

test("finds the repository of a folder without running git", async () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  const main = findRepo(path.join(root, "src", "deep"));
  assert.ok(samePath(main.root, root));
  assert.equal(main.linked, false);
  assert.equal(main.branch, "main");
  assert.equal(repoName(main.commonDir), path.basename(root));

  const added = await addWorktree(root, { branch: "feature/x", createBranch: true });
  assert.equal(added.ok, true, added.message);
  const linked = findRepo(added.worktree.path);
  assert.equal(linked.linked, true);
  assert.equal(linked.branch, "feature/x");
  assert.ok(samePath(linked.root, added.worktree.path));
  // Both checkouts belong to one repository.
  assert.ok(samePath(linked.commonDir, main.commonDir));
  assert.equal(repoName(linked.commonDir), path.basename(root));

  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  assert.equal(findRepo(plain), null);
  assert.equal(findRepo(path.join(base, "missing")), null);
});

test("adds a worktree for a new branch, next to the repository by default", async () => {
  const root = makeRepo();
  assert.equal(suggestWorktreePath(root, "feature/login form"), path.join(base, `${path.basename(root)}-feature-login-form`));
  const result = await addWorktree(root, { branch: "feature/login", createBranch: true });
  assert.equal(result.ok, true, result.message);
  assert.ok(samePath(result.worktree.path, path.join(base, `${path.basename(root)}-feature-login`)));
  assert.equal(result.worktree.branch, "feature/login");
  assert.equal(text(path.join(result.worktree.path, "a.txt")), "one\n");

  const list = await listWorktrees(root);
  assert.equal(list.length, 2);
  assert.equal(list[0].main, true);
  assert.ok(samePath(list[0].path, root));
  assert.equal(list[1].main, false);
  // Listing works from inside any worktree.
  assert.equal((await listWorktrees(result.worktree.path)).length, 2);
  assert.deepEqual((await listBranches(root)).sort(), ["feature/login", "main"]);
});

test("checks out an existing branch at a chosen path, from a starting point", async () => {
  const root = makeRepo();
  git(root, "branch", "old");
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  git(root, "commit", "-q", "-am", "second");
  const target = path.join(base, "custom place");
  const existing = await addWorktree(root, { branch: "old", path: target });
  assert.equal(existing.ok, true, existing.message);
  assert.equal(text(path.join(target, "a.txt")), "one\n");

  const fromBase = await addWorktree(root, { branch: "from-old", createBranch: true, base: "old" });
  assert.equal(fromBase.ok, true, fromBase.message);
  assert.equal(text(path.join(fromBase.worktree.path, "a.txt")), "one\n");
});

test("refuses what cannot work, with a reason", async () => {
  const root = makeRepo();
  const code = async (options, dir = root) => (await addWorktree(dir, options)).code;
  assert.equal(await code({ branch: "" }), "branch_required");
  assert.equal(await code({ branch: "bad..name", createBranch: true }), "bad_branch");
  assert.equal(await code({ branch: "--force", createBranch: true }), "bad_branch");
  assert.equal(await code({ branch: "x", createBranch: true, base: "--detach" }), "bad_base");
  assert.equal(await code({ branch: "main", createBranch: true }), "branch_exists");
  assert.equal(await code({ branch: "nope" }), "branch_missing");
  assert.equal(await code({ branch: "main" }), "branch_checked_out");
  const occupied = path.join(base, "occupied");
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, "file"), "x");
  assert.equal(await code({ branch: "y", createBranch: true, path: occupied }), "path_exists");
  assert.equal(await code({ branch: "z", createBranch: true, path: path.join(base, "no", "such", "parent") }), "parent_missing");
  const plain = path.join(base, "not-a-repo");
  fs.mkdirSync(plain);
  assert.notEqual((await addWorktree(plain, { branch: "x", createBranch: true })).ok, true);
  assert.equal((await listWorktrees(root)).length, 1, "nothing was added");
});

test("removes a worktree, keeps its branch, and asks before discarding changes", async () => {
  const root = makeRepo();
  const { worktree } = await addWorktree(root, { branch: "temp", createBranch: true });
  assert.equal((await removeWorktree(root, { path: root })).code, "main_worktree");
  assert.equal((await removeWorktree(root, { path: path.join(base, "elsewhere") })).code, "not_a_worktree");

  fs.writeFileSync(path.join(worktree.path, "new.txt"), "work in progress\n");
  const refused = await removeWorktree(root, { path: worktree.path });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "dirty");
  assert.ok(fs.existsSync(path.join(worktree.path, "new.txt")), "changes are still there");

  const forced = await removeWorktree(root, { path: worktree.path, force: true });
  assert.equal(forced.ok, true, forced.message);
  assert.equal(forced.branch, "temp");
  assert.equal(fs.existsSync(worktree.path), false);
  assert.equal((await listWorktrees(root)).length, 1);
  assert.ok((await listBranches(root)).includes("temp"), "the branch survives");

  // A clean worktree goes without force.
  const clean = await addWorktree(root, { branch: "temp" });
  assert.equal((await removeWorktree(root, { path: clean.worktree.path })).ok, true);
});

test("the session list says which repository and checkout each folder is", async () => {
  const root = makeRepo();
  const { worktree } = await addWorktree(root, { branch: "side", createBranch: true });
  const plain = path.join(base, "no-repo-here");
  fs.mkdirSync(plain);
  const sessions = path.join(base, "sessions");
  const write = (dirName, cwd) => {
    fs.mkdirSync(path.join(sessions, dirName), { recursive: true });
    const lines = [{ type: "session", version: 3, id: dirName, timestamp: "2026-01-01T00:00:00.000Z", cwd }];
    for (let i = 0; i < 12; i++) lines.push({ type: "message", id: `m${i}`, message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `message ${i}` }] } });
    fs.writeFileSync(path.join(sessions, dirName, "one.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  };
  write("--main--", root);
  write("--side--", worktree.path);
  write("--plain--", plain);
  const cache = createFileMetaCache({ persistPath: path.join(base, "meta.json"), version: 1 });
  const projects = await listSessionProjects(sessions, cache);
  const byDir = Object.fromEntries(projects.map((project) => [project.dirName, project]));
  assert.equal(byDir["--plain--"].repo, null);
  assert.equal(byDir["--main--"].repo.main, true);
  assert.equal(byDir["--main--"].repo.branch, "main");
  assert.equal(byDir["--side--"].repo.main, false);
  assert.equal(byDir["--side--"].repo.branch, "side");
  assert.equal(byDir["--side--"].repo.name, path.basename(root));
  // One repository: the same id for both checkouts.
  assert.equal(byDir["--side--"].repo.id, byDir["--main--"].repo.id);
});
