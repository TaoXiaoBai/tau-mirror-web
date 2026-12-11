import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listHubStates, processAlive, removeHubState, writeHubState } from "../lib/hub-state.mjs";
import { checkForUpdate, compareVersions, detectInstall, repoSlug } from "../lib/update-check.mjs";

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "tau-ops-"));

test("a running hub leaves a private note that can be listed and removed", () => {
  const dir = path.join(scratch(), "tau-hub");
  try {
    const file = writeHubState({ port: 3000, host: "127.0.0.1", version: "2.7.0", url: "http://localhost:3000/", token: "secret" }, dir);
    writeHubState({ port: 3100, host: "0.0.0.0", version: "2.7.0", url: "http://10.0.0.2:3100/", pid: 999999 }, dir);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the note holds the token: only its owner may read it");
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    const alive = (pid) => pid === process.pid;
    const listed = listHubStates(dir, { alive });
    assert.deepEqual(listed.map((state) => [state.port, state.pid, state.token]), [[3000, process.pid, "secret"]]);
    assert.equal(fs.existsSync(path.join(dir, "3100.json")), false, "the note of a hub that is gone is cleared away");

    // Rubbish in the folder is not a hub.
    fs.writeFileSync(path.join(dir, "4000.json"), "{ broken");
    fs.writeFileSync(path.join(dir, "notes.txt"), "leave me");
    assert.equal(listHubStates(dir, { alive }).length, 1);
    assert.equal(fs.existsSync(path.join(dir, "notes.txt")), true);

    assert.equal(removeHubState(3000, dir, 12345), false, "another process's note is left alone");
    assert.equal(removeHubState(3000, dir), true);
    assert.deepEqual(listHubStates(dir, { alive }), []);
    assert.deepEqual(listHubStates(path.join(dir, "missing")), []);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test("whether a process exists", () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(0), false);
  assert.equal(processAlive(-5), false);
  assert.equal(processAlive(2 ** 22 + 12345), false);
  assert.equal(processAlive("12"), false);
});

test("version order", () => {
  assert.ok(compareVersions("2.10.0", "2.9.3") > 0);
  assert.ok(compareVersions("2.7.0", "2.7.1") < 0);
  assert.ok(compareVersions("3.0.0", "2.99.99") > 0);
  assert.equal(compareVersions("v2.7.0", "2.7.0"), 0);
  assert.ok(compareVersions("2.7.0", "2.7.0-beta.1") > 0);
  assert.ok(compareVersions("2.7.0-beta.1", "2.7.0-beta.2") < 0);
  assert.equal(compareVersions("not a version", "2.7.0"), 0);
});

test("the repository a copy names", () => {
  assert.equal(repoSlug({ repository: { type: "git", url: "https://github.com/Owner/some-repo.git" } }), "Owner/some-repo");
  assert.equal(repoSlug({ repository: "git@github.com:owner/repo.git" }), "owner/repo");
  assert.equal(repoSlug({ repository: "https://github.com/owner/repo/" }), "owner/repo");
  assert.equal(repoSlug({ repository: "https://gitlab.com/owner/repo" }), null);
  assert.equal(repoSlug({}), null);
});

test("asking for the newest version: newer, same, and every way it can fail", async () => {
  const seen = [];
  const answering = (body, ok = true) => async (url, init) => { seen.push([url, typeof init?.signal]); return { ok, text: async () => body }; };
  const base = { current: "2.7.0", slug: "owner/repo" };
  assert.deepEqual(await checkForUpdate({ ...base, fetchImpl: answering('{"version":"2.8.0"}') }), { current: "2.7.0", latest: "2.8.0", newer: true });
  assert.deepEqual(seen[0], ["https://raw.githubusercontent.com/owner/repo/master/package.json", "object"]);
  assert.equal((await checkForUpdate({ ...base, fetchImpl: answering('{"version":"2.7.0"}') })).newer, false);
  assert.equal((await checkForUpdate({ ...base, fetchImpl: answering('{"version":"2.6.9"}') })).newer, false, "an older upstream is not an update");
  const unknown = { current: "2.7.0", latest: null, newer: false };
  assert.deepEqual(await checkForUpdate({ ...base, fetchImpl: answering("<html>proxy login</html>") }), unknown);
  assert.deepEqual(await checkForUpdate({ ...base, fetchImpl: answering('{"version":"2.8.0"}', false) }), unknown);
  assert.deepEqual(await checkForUpdate({ ...base, fetchImpl: answering('{"version":"latest"}') }), unknown);
  assert.deepEqual(await checkForUpdate({ ...base, fetchImpl: async () => { throw new Error("offline"); } }), unknown);
  assert.deepEqual(await checkForUpdate({ ...base, slug: null, fetchImpl: answering("{}") }), unknown);
  // A server that never answers is given up on.
  const started = Date.now();
  const hanging = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  // (The time-out's own timer does not keep Node running; a real request's socket would.)
  const keepRunning = setTimeout(() => {}, 5000);
  assert.deepEqual(await checkForUpdate({ ...base, fetchImpl: hanging, timeoutMs: 60 }), unknown);
  clearTimeout(keepRunning);
  assert.ok(Date.now() - started < 2000);
});

test("how a copy was installed", () => {
  const root = scratch();
  try {
    const agentDir = path.join(root, ".pi", "agent");
    const viaPi = path.join(agentDir, "git", "github.com", "owner", "repo");
    const checkout = path.join(root, "src", "tau");
    const unpacked = path.join(root, "npx-cache", "tau");
    for (const dir of [viaPi, checkout, unpacked]) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(viaPi, ".git"));
    fs.mkdirSync(path.join(checkout, ".git"));
    assert.equal(detectInstall(viaPi, { agentDir }).kind, "pi", "what Pi installed is updated through Pi, checkout or not");
    assert.equal(detectInstall(checkout, { agentDir }).kind, "git");
    assert.equal(detectInstall(unpacked, { agentDir }).kind, "other");
    assert.equal(detectInstall(checkout).kind, "git");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
