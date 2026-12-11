// A note each running hub leaves on disk, so that `tau status` and `tau stop`
// can find it: where it listens, its process id, and the token needed to ask
// it anything. The folder is private to the user, as the token must be.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function hubStateDir(home = process.env.HOME || process.env.USERPROFILE || os.homedir()) {
  return path.join(home, ".pi", "tau-hub");
}

const fileFor = (dir, port) => path.join(dir, `${Number(port)}.json`);

/** Record a running hub. Returns the file written. */
export function writeHubState(state, dir = hubStateDir()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* not every file system has modes */ }
  const file = fileFor(dir, state.port);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ ...state, pid: state.pid ?? process.pid, startedAt: state.startedAt ?? Date.now() }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return file;
}

/** Forget a hub, but only if the note is still this process's own. */
export function removeHubState(port, dir = hubStateDir(), pid = process.pid) {
  const file = fileFor(dir, port);
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (state.pid !== pid) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // No permission to signal it still means it exists.
    return error?.code === "EPERM";
  }
}

/**
 * The hubs that left a note. One whose process is gone is dropped from the
 * list and its note removed.
 * @returns {Array<{ port: number, pid: number, host: string, version: string, startedAt: number, url: string, token?: string }>}
 */
export function listHubStates(dir = hubStateDir(), { alive = processAlive } = {}) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const states = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Number.isInteger(state?.port) || !Number.isInteger(state?.pid)) throw new Error("not a hub note");
      if (!alive(state.pid)) { fs.unlinkSync(file); continue; }
      states.push(state);
    } catch {
      try { fs.unlinkSync(file); } catch { /* someone else removed it */ }
    }
  }
  return states.sort((a, b) => a.port - b.port);
}
