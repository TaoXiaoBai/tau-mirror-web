#!/usr/bin/env node
// Tau command line.
//
//   tau serve            start the hub: many persistent Pi sessions on one port
//   tau status           is a hub running, and what are its sessions doing
//   tau stop             stop a running hub and its sessions
//   tau update           get the newest version (--check only looks)
//   tau --help
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { listHubStates, processAlive, removeHubState, writeHubState } from "../lib/hub-state.mjs";
import { checkForUpdate, detectInstall, repoSlug } from "../lib/update-check.mjs";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = (() => { try { return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")); } catch { return {}; } })();

const HELP = `Tau — browser UI for the Pi coding agent

Usage:
  tau serve [options]     Start the Tau hub
  tau status [--json]     Show running hubs and their sessions
  tau stop [--port <n>]   Stop a running hub (all of them without --port)
  tau update [--check]    Update Tau; with --check only say whether there is one

The hub keeps Pi sessions running without a terminal, shows several sessions
side by side, and serves them all on one port. Each session is a headless
"pi --mode rpc" process; Pi TUIs that already run the Tau extension appear in
the same dashboard.

Options:
  --port <n>            Port to listen on (default 3000, env TAU_HUB_PORT)
  --host <addr>         Address to bind (default 127.0.0.1, env TAU_HUB_HOST)
  --token <secret>      Access token (env TAU_HUB_TOKEN). Required for a
                        non-loopback --host; one is generated if omitted.
  --allowed-host <name> Another name the hub may be opened under, such as a
                        domain or a tunnel (repeatable, env TAU_ALLOWED_HOSTS).
                        Loopback and this machine's own addresses always work.
  --pi-bin <path>       Pi executable or its .js entry (default "pi", env TAU_PI_BIN)
  --pi-arg <arg>        Extra argument passed to every Pi process (repeatable)
  --idle-minutes <n>    Stop sessions that are idle with no browser attached
                        for this long (default 0 = keep running)
  --qr                  Print a QR code for the access URL
  --no-update-check     Do not look for a newer version at startup
                        (env TAU_NO_UPDATE_CHECK=1)
  -h, --help            Show this help
`;

function parseArgs(argv) {
  const options = { piArgs: [], allowedHosts: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--port": options.port = Number(next()); break;
      case "--host": options.host = next(); break;
      case "--token": options.token = next(); break;
      case "--allowed-host": options.allowedHosts.push(next()); break;
      case "--pi-bin": options.piBin = next(); break;
      case "--pi-arg": options.piArgs.push(next()); break;
      case "--idle-minutes": options.idleMinutes = Number(next()); break;
      case "--qr": options.qr = true; break;
      case "--no-update-check": options.noUpdateCheck = true; break;
      case "--json": options.json = true; break;
      case "--check": options.check = true; break;
      case "-h": case "--help": options.help = true; break;
      default:
        if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
        positional.push(arg);
    }
  }
  return { options, positional };
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === "IPv4" && !item.internal) return item.address;
    }
  }
  return null;
}

async function serve(options) {
  const host = options.host || process.env.TAU_HUB_HOST || "127.0.0.1";
  const port = Number.isFinite(options.port) ? options.port : Number(process.env.TAU_HUB_PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid --port");
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  let token = options.token ?? process.env.TAU_HUB_TOKEN ?? "";
  let generated = false;
  if (!loopback && !token) {
    // Never expose Pi on the network without a login.
    token = crypto.randomBytes(18).toString("base64url");
    generated = true;
  }

  // Whether a newer version exists: asked once, in the background, and
  // shown here and on the hub page. Never holds up or fails the start.
  let update = null;
  let closing = false;
  let stateWritten = null;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log("\nStopping sessions…");
    if (stateWritten !== null) removeHubState(stateWritten);
    await hub.stop();
    process.exit(0);
  };

  // Loaded here, not at the top: status, stop and update must work even
  // when the packages the hub needs are missing or half installed.
  const { createHub } = await import("../hub/hub.mjs");
  const hub = createHub({
    port, host, token,
    piBin: options.piBin,
    piArgs: options.piArgs,
    idleMinutes: options.idleMinutes,
    allowedHosts: options.allowedHosts,
    update: () => update,
    onShutdownRequest: () => { void shutdown(); },
  });
  const address = await hub.start();
  const shownHost = loopback ? "localhost" : (host === "0.0.0.0" || host === "::" ? lanAddress() || host : host);
  const base = `http://${shownHost}:${address.port}/`;
  const link = token ? `${base}?token=${encodeURIComponent(token)}` : base;
  console.log(`Tau hub ${hub.version} listening on ${host}:${address.port}`);
  console.log(`  Open:  ${link}`);
  // Inside a container the address above is the container's own; what the
  // user can open is the port they published.
  if (fs.existsSync("/.dockerenv")) console.log(`  In a container: open the published port on the Docker host instead, e.g. http://localhost:${address.port}/${token ? `?token=${encodeURIComponent(token)}` : ""}`);
  if (generated) console.log("  A random access token was generated because the hub is reachable from the network.");
  if (!loopback) console.log("  Anyone with this link can run commands as you. Keep it on a trusted network.");
  if (options.qr) {
    try {
      const { default: QRCode } = await import("qrcode");
      console.log(await QRCode.toString(link, { type: "terminal", small: true }));
    } catch {
      console.log("  (QR code unavailable: the qrcode package is not installed)");
    }
  }

  // A note for `tau status` and `tau stop`.
  try {
    writeHubState({ port: address.port, host, version: hub.version, url: base, ...(token ? { token } : {}) });
    stateWritten = address.port;
  } catch (error) {
    console.log(`  (tau status and tau stop will not find this hub: ${error.message})`);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", () => { if (stateWritten !== null) removeHubState(stateWritten); });

  if (!options.noUpdateCheck && !/^(1|true)$/i.test(process.env.TAU_NO_UPDATE_CHECK || "")) {
    void checkForUpdate({ current: hub.version, slug: repoSlug(manifest) }).then((result) => {
      if (!result.newer) return;
      update = { latest: result.latest, current: result.current };
      console.log(`  Tau ${result.latest} is available (this is ${result.current}). Update with: tau update`);
    });
  }
}

// ── status ───────────────────────────────────────────────────────────────
async function hubRequest(state, route, init = {}) {
  const response = await fetch(`http://127.0.0.1:${state.port}${route}`, {
    ...init,
    headers: { ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}), ...(init.headers || {}) },
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function since(timestamp) {
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${Math.floor(minutes / 1440)} days`;
}

async function status(options) {
  const hubs = [];
  for (const state of listHubStates()) {
    const hubInfo = { port: state.port, pid: state.pid, host: state.host, version: state.version, url: state.url, startedAt: state.startedAt, reachable: false, sessions: [] };
    try {
      const data = await hubRequest(state, "/hub/workers");
      hubInfo.reachable = true;
      hubInfo.sessions = (data.workers || []).map((worker) => ({ state: worker.state || "", cwd: worker.cwd || "", name: worker.sessionName || worker.name || "", port: worker.port, terminal: worker.owned === false, dialogs: worker.dialogs || 0 }));
    } catch (error) {
      hubInfo.error = error.message;
    }
    hubs.push(hubInfo);
  }
  if (options.json) {
    console.log(JSON.stringify({ hubs }, null, 2));
    return hubs.length > 0 ? 0 : 1;
  }
  if (hubs.length === 0) {
    console.log("No Tau hub is running. Start one with: tau serve");
    return 1;
  }
  const home = os.homedir();
  const short = (dir) => (dir && dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir);
  for (const hubInfo of hubs) {
    console.log(`Tau hub ${hubInfo.version} on ${hubInfo.host}:${hubInfo.port}, pid ${hubInfo.pid}, up ${since(hubInfo.startedAt)}`);
    console.log(`  ${hubInfo.url}`);
    if (!hubInfo.reachable) { console.log(`  The process is there but did not answer (${hubInfo.error}).`); continue; }
    if (hubInfo.sessions.length === 0) { console.log("  No sessions."); continue; }
    const working = hubInfo.sessions.filter((session) => session.state === "working").length;
    console.log(`  ${hubInfo.sessions.length} session${hubInfo.sessions.length === 1 ? "" : "s"}, ${working} working`);
    for (const session of hubInfo.sessions) {
      const waiting = session.dialogs > 0 ? "  (waiting for an answer)" : "";
      console.log(`    ${String(session.state || "?").padEnd(8)} ${short(session.cwd)}${session.name ? `  "${session.name}"` : ""}${session.terminal ? "  (not started by this hub)" : ""}${waiting}`);
    }
  }
  return 0;
}

// ── stop ─────────────────────────────────────────────────────────────────
async function stop(options) {
  const all = listHubStates();
  const targets = Number.isFinite(options.port) ? all.filter((state) => state.port === options.port) : all;
  if (targets.length === 0) {
    console.log(Number.isFinite(options.port) ? `No Tau hub is running on port ${options.port}.` : "No Tau hub is running.");
    return 1;
  }
  let failed = 0;
  for (const state of targets) {
    try {
      await hubRequest(state, "/hub/shutdown", { method: "POST" });
    } catch {
      // It did not take the request: ask the process itself.
      try { process.kill(state.pid, "SIGTERM"); } catch { /* already gone */ }
    }
    const deadline = Date.now() + 12000;
    while (processAlive(state.pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 150));
    if (processAlive(state.pid)) {
      console.log(`The hub on port ${state.port} (pid ${state.pid}) is still running.`);
      failed++;
    } else {
      console.log(`Stopped the hub on port ${state.port}.`);
    }
  }
  listHubStates();   // clears the notes of the ones that are gone
  return failed > 0 ? 1 : 0;
}

// ── update ───────────────────────────────────────────────────────────────
function run(command, args, cwd) {
  console.log(`  $ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw new Error(`${command} could not be run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`);
}

async function update(options) {
  const current = manifest.version || "0";
  const result = await checkForUpdate({ current, slug: repoSlug(manifest), timeoutMs: 8000 });
  if (!result.latest) console.log(`This is Tau ${current}. The newest version could not be looked up.`);
  else if (result.newer) console.log(`Tau ${result.latest} is available (this is ${current}).`);
  else console.log(`Tau ${current} is the newest version.`);
  if (options.check) return result.newer ? 10 : 0;
  if (result.latest && !result.newer) return 0;

  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const install = detectInstall(PACKAGE_ROOT, { agentDir });
  if (install.kind === "git") {
    console.log(`Updating the checkout in ${install.root}`);
    run("git", ["pull", "--ff-only"], install.root);
    run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], install.root);
  } else if (install.kind === "pi") {
    console.log("This copy was installed by Pi; updating it through Pi.");
    run(process.env.TAU_PI_BIN || "pi", ["update", "--extensions"], process.cwd());
  } else {
    console.log(`This copy in ${install.root} was not installed with git or by Pi, so it cannot update itself.`);
    console.log("  Run it again from a fresh download, for example: npx github:" + (repoSlug(manifest) || "<owner>/<repo>") + " serve");
    return 1;
  }
  console.log("Updated. Restart what is running to use it: tau stop, then tau serve; and restart Pi in any terminal that shows Tau.");
  return 0;
}

try {
  const { options, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (options.help || !command) {
    console.log(HELP);
    process.exit(options.help ? 0 : command ? 0 : 1);
  }
  if (command === "serve") await serve(options);
  else if (command === "status") process.exitCode = await status(options);
  else if (command === "stop") process.exitCode = await stop(options);
  else if (command === "update") process.exitCode = await update(options);
  else throw new Error(`Unknown command: ${command}`);
} catch (error) {
  console.error(`tau: ${error.message}`);
  process.exit(1);
}
