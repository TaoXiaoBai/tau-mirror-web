// Tau Hub — a standalone, always-on front door for Pi sessions.
//
//   browser ──HTTP/WS──▶ hub ──┬─▶ worker A  (pi --mode rpc + Tau extension)
//                              ├─▶ worker B
//                              └─▶ any Pi TUI that already runs the Tau mirror
//
// The Pi extension keeps doing what it always did for one session. The hub
// adds what a single in-process mirror cannot: sessions that keep running
// with no terminal and no browser attached, several sessions side by side,
// one port (and one login) for all of them, and a dashboard to start, resume
// and stop them.
//
// Each worker is a headless `pi --mode rpc` child whose Tau extension listens
// on a private loopback port guarded by a per-worker secret. The hub proxies
// /w/<port>/… to it, so the regular Tau UI works unchanged under that prefix.
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { createStaticServer } from "../lib/static-assets.mjs";
import { createFileMetaCache, listSessionProjects } from "../lib/session-scan.mjs";
import { planRollover, rolloverSession } from "../lib/session-rollover.mjs";
import { createHostGuard, parseAllowedHosts, refusedHostMessage } from "../lib/host-guard.mjs";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_WS_MESSAGE = 12 * 1024 * 1024;
const MAX_BODY = 1024 * 1024;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const UNUSED_WORKER_MS = 10 * 60_000;

function readPackageVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version || "0"; }
  catch { return "0"; }
}

function timingSafeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function readJsonBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(Object.assign(new Error("Invalid JSON"), { statusCode: 400 })); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(payload));
}

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data: https: http:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'");
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host || /[\r\n]/.test(host)) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

function requestLocal(port, requestPath, { secret, timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const req = http.get({
      host: "127.0.0.1", port, path: requestPath, timeout: timeoutMs,
      headers: secret ? { "x-tau-hub-secret": secret } : {},
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { resolve({ status: res.statusCode, body: null }); }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

const LOGIN_PAGE = (message = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tau Hub</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f3ef;color:#2b2a27;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
  @media(prefers-color-scheme:dark){body{background:#161616;color:#e6e6e6}input{background:#222;color:inherit;border-color:#333}}
  form{width:min(340px,86vw);display:grid;gap:12px}
  h1{font-size:20px;margin:0}
  p{margin:0;opacity:.7;font-size:13px}
  input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #cfc9bf}
  button{background:#b5674a;color:#fff;border-color:transparent;cursor:pointer}
  .error{color:#c0392b;opacity:1}
</style></head><body>
<form method="post" action="/hub/login">
  <h1>Tau Hub</h1>
  <p>Enter the access token shown when the hub started. · 请输入启动 Hub 时显示的访问令牌。</p>
  ${message ? `<p class="error">${message}</p>` : ""}
  <input name="token" type="password" autocomplete="current-password" autofocus required>
  <button type="submit">Sign in · 登录</button>
</form></body></html>`;

/**
 * @param {{
 *   port?: number, host?: string, token?: string, piBin?: string, piArgs?: string[],
 *   idleMinutes?: number, staticDir?: string, log?: (line: string) => void,
 * }} options
 */
export function createHub(options = {}) {
  const port = Number(options.port ?? 3000);
  const host = options.host || "127.0.0.1";
  const token = String(options.token || "");
  const piBin = options.piBin || process.env.TAU_PI_BIN || "pi";
  const piArgs = options.piArgs || [];
  const idleMs = Math.max(0, Number(options.idleMinutes || 0)) * 60_000;
  const log = options.log || ((line) => console.log(line));
  const version = readPackageVersion();
  // Answer only under a Host the hub expects (see lib/host-guard.mjs), with
  // and without a token: on loopback there is no token to stop a website
  // that points a name of its own at this machine.
  const hostGuard = createHostGuard({ bindHost: host, allowed: parseAllowedHosts(options.allowedHosts, process.env.TAU_ALLOWED_HOSTS) });
  const refusedHosts = new Set();
  const hostIsExpected = (req) => {
    if (hostGuard.allows(req.headers.host)) return true;
    const shown = hostGuard.printable(req.headers.host);
    if (refusedHosts.size < 20 && !refusedHosts.has(shown)) {
      refusedHosts.add(shown);
      log(`Refused a request addressed to "${shown}".${shown.startsWith("(") ? "" : ` If that is a name you use for this computer, start the hub with --allowed-host ${shown}`}`);
    }
    return false;
  };

  const userHome = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(userHome, ".pi", "agent");
  const sessionsDir = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentDir, "sessions");
  const instancesDir = path.join(userHome, ".pi", "tau-instances");
  const extensionPath = path.join(PACKAGE_ROOT, "extensions", "mirror-server.ts");
  const statics = createStaticServer({ root: options.staticDir || path.join(PACKAGE_ROOT, "public") });
  const sessionCache = createFileMetaCache({
    persistPath: path.join(agentDir, "tau-hub-session-meta-v1.json"),
    version: 1, maxEntries: 20000, maxFileBytes: 32 * 1024 * 1024,
  });

  const cookieName = "tau_hub";
  const cookieValue = token ? crypto.createHash("sha256").update(`tau-hub-cookie:${token}`).digest("hex") : "";
  /** @type {Map<string, { count: number, until: number }>} */
  const loginFailures = new Map();

  /** @type {Map<number, any>} */
  const workers = new Map();
  let server = null;
  let wss = null;
  let reaper = null;
  let heartbeat = null;
  let stopping = false;

  // ── Auth ────────────────────────────────────────────────────────────────
  function isAuthed(req) {
    if (!token) return true;
    const auth = String(req.headers.authorization || "");
    if (auth.startsWith("Bearer ") && timingSafeEqual(auth.slice(7), token)) return true;
    const cookie = parseCookies(req.headers.cookie)[cookieName];
    return !!cookie && timingSafeEqual(cookie, cookieValue);
  }

  function authCookie(req) {
    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    return `${cookieName}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`;
  }

  function loginBlocked(req) {
    const key = req.socket.remoteAddress || "?";
    const entry = loginFailures.get(key);
    return !!entry && entry.count >= 8 && entry.until > Date.now();
  }

  function noteLoginFailure(req) {
    const key = req.socket.remoteAddress || "?";
    const entry = loginFailures.get(key) || { count: 0, until: 0 };
    if (entry.until < Date.now()) entry.count = 0;
    entry.count++;
    entry.until = Date.now() + 60_000;
    loginFailures.set(key, entry);
    if (loginFailures.size > 2000) loginFailures.clear();
  }

  // ── Workers ─────────────────────────────────────────────────────────────
  function settingsMentionTau(cwd) {
    const files = [path.join(agentDir, "settings.json"), path.join(cwd, ".pi", "settings.json")];
    for (const file of files) {
      try {
        const text = fs.readFileSync(file, "utf8");
        if (/tau-mirror/i.test(text) || text.includes(JSON.stringify(PACKAGE_ROOT).slice(1, -1))) return true;
      } catch { /* no such settings file */ }
    }
    return false;
  }

  function resolveSessionFile(candidate) {
    if (!candidate || typeof candidate !== "string") return null;
    const resolved = path.resolve(candidate);
    const root = path.resolve(sessionsDir);
    const inside = (target) => {
      const relative = path.relative(root, target);
      return !!relative && !relative.startsWith("..") && !path.isAbsolute(relative);
    };
    if (!inside(resolved) || path.extname(resolved).toLowerCase() !== ".jsonl") return null;
    try {
      // The real target must stay inside the sessions directory too.
      return inside(fs.realpathSync(resolved)) ? resolved : null;
    } catch {
      return null;
    }
  }

  function sessionCwd(sessionFile) {
    try {
      const fd = fs.openSync(sessionFile, "r");
      try {
        const buffer = Buffer.allocUnsafe(8192);
        const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
        const firstLine = buffer.subarray(0, read).toString("utf8").split("\n")[0];
        const header = JSON.parse(firstLine);
        return typeof header.cwd === "string" ? header.cwd : null;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  function samePath(a, b) {
    if (!a || !b) return false;
    const left = path.resolve(a);
    const right = path.resolve(b);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  }

  function writeToWorker(worker, record) {
    if (!worker.proc || worker.proc.stdin.destroyed) return;
    try { worker.proc.stdin.write(`${JSON.stringify(record)}\n`); } catch { /* worker is going away */ }
  }

  function broadcastToWorkerClients(worker, payload) {
    const json = JSON.stringify(payload);
    for (const client of worker.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(json);
    }
  }

  function handleWorkerRecord(worker, record) {
    if (!record || typeof record !== "object") return;
    if (record.type === "agent_start") {
      worker.state = "working";
      worker.used = true;
      worker.lastActiveAt = Date.now();
    } else if (record.type === "agent_settled" || record.type === "agent_end") {
      worker.state = "idle";
      worker.lastActiveAt = Date.now();
    } else if (record.type === "extension_ui_request") {
      // Pi runs headless here, so extension dialogs are answered by whoever is
      // looking at this session in a browser.
      if (DIALOG_METHODS.has(record.method)) {
        worker.dialogs.set(record.id, record);
        broadcastToWorkerClients(worker, { type: "event", event: record });
      } else if (record.method === "notify" || record.method === "set_editor_text") {
        broadcastToWorkerClients(worker, { type: "event", event: record });
      } else if (record.method === "setWidget" || record.method === "setStatus" || record.method === "setTitle") {
        // What an extension keeps on screen (a widget, a status line, the
        // title). The latest of each is remembered so a tab that opens later
        // shows it too; clearing one forgets it.
        const key = record.method === "setWidget" ? `widget:${record.widgetKey}` : record.method === "setStatus" ? `status:${record.statusKey}` : "title";
        const cleared = record.method === "setWidget" ? !Array.isArray(record.widgetLines) : record.method === "setStatus" ? !record.statusText : !record.title;
        if (cleared) worker.surfaces.delete(key);
        else if (worker.surfaces.size < 64 || worker.surfaces.has(key)) worker.surfaces.set(key, record);
        broadcastToWorkerClients(worker, { type: "event", event: record });
      }
    }
  }

  // Pi reads a whole session file into memory: about 1.35 bytes of memory
  // per byte of file on Pi 1.9 (1.8 GB for a 1.35 GB file). A file that would
  // take a large share of this machine's memory is not opened without asking.
  const LARGE_SESSION_BYTES = Number(options.largeSessionBytes) > 0
    ? Number(options.largeSessionBytes)
    : Math.min(
        Math.max(1, Number(process.env.TAU_HUB_LARGE_SESSION_MB) || 1024) * 1024 * 1024,
        Math.floor(os.totalmem() * 0.25),
      );
  function largeSessionInfo(sessionFile, liveWorkers) {
    const file = resolveSessionFile(sessionFile);
    if (!file) return null;
    // Already open: joining it costs nothing more.
    if (liveWorkers.some((worker) => samePath(worker.sessionFile, file))) return null;
    let sizeBytes = 0;
    try { sizeBytes = fs.statSync(file).size; } catch { return null; }
    if (sizeBytes < LARGE_SESSION_BYTES) return null;
    let plan = { ok: false, reason: "unreadable" };
    try { plan = planRollover(file); } catch { /* reported as not continuable */ }
    return {
      file,
      info: {
        sizeBytes,
        estimatedMemoryBytes: Math.round(sizeBytes * 1.35),
        totalMemoryBytes: os.totalmem(),
        canContinue: !!plan.ok,
        keptBytes: plan.ok ? plan.keptBytes : 0,
        reason: plan.ok ? null : plan.reason,
      },
    };
  }

  async function spawnWorker({ cwd, sessionFile }) {
    const resolvedSession = sessionFile ? resolveSessionFile(sessionFile) : null;
    if (sessionFile && !resolvedSession) throw Object.assign(new Error("Session file is invalid or outside the Pi session directory"), { statusCode: 400 });

    if (resolvedSession) {
      for (const existing of await listWorkers()) {
        if (samePath(existing.sessionFile, resolvedSession)) return workers.get(existing.port) || existing;
      }
    }

    let workDir = cwd ? path.resolve(String(cwd).replace(/^~(?=$|[\\/])/, userHome)) : null;
    if (!workDir && resolvedSession) workDir = sessionCwd(resolvedSession);
    if (!workDir) workDir = userHome;
    let stat = null;
    try { stat = fs.statSync(workDir); } catch { /* handled below */ }
    if (!stat?.isDirectory()) throw Object.assign(new Error(`Folder not found: ${workDir}`), { statusCode: 400 });

    const workerPort = await freePort();
    const secret = crypto.randomBytes(24).toString("hex");
    const args = ["--mode", "rpc", ...piArgs];
    if (resolvedSession) args.push("--session", resolvedSession);
    if (!settingsMentionTau(workDir)) args.push("-e", extensionPath);

    const env = {
      ...process.env,
      TAU_MIRROR_PORT: String(workerPort),
      TAU_HOST: "127.0.0.1",
      TAU_DISABLED: "0",
      TAU_HUB_WORKER: "1",
      TAU_HUB_SECRET: secret,
    };
    const isScript = /\.(?:m?js|cjs)$/i.test(piBin);
    const useShell = process.platform === "win32" && !isScript;
    const command = isScript ? process.execPath : piBin;
    const finalArgs = isScript ? [piBin, ...args] : args;
    const proc = spawn(
      useShell ? `"${command}"` : command,
      useShell ? finalArgs.map((arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg)) : finalArgs,
      { cwd: workDir, env, stdio: ["pipe", "pipe", "pipe"], shell: useShell, windowsHide: true },
    );

    const worker = {
      port: workerPort, pid: proc.pid, proc, secret, owned: true,
      cwd: workDir, sessionFile: resolvedSession, sessionName: null,
      state: "starting", startedAt: Date.now(), lastActiveAt: Date.now(),
      clients: new Set(), dialogs: new Map(), surfaces: new Map(), stderrTail: "", exited: false,
      used: false, resumed: !!resolvedSession,
    };
    workers.set(workerPort, worker);

    let buffered = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.trim()) continue;
        try { handleWorkerRecord(worker, JSON.parse(line)); } catch { /* not a protocol record */ }
      }
      // A single record without a newline should never grow unbounded.
      if (buffered.length > 64 * 1024 * 1024) buffered = "";
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      worker.stderrTail = (worker.stderrTail + chunk).slice(-4000);
    });
    proc.stdin.on("error", () => { /* closed pipe on exit */ });
    proc.on("error", (error) => {
      worker.exited = true;
      worker.stderrTail += `\n${error.message}`;
    });
    proc.on("exit", (code) => {
      worker.exited = true;
      worker.state = "stopped";
      workers.delete(workerPort);
      for (const client of worker.clients) {
        try { client.close(1012, "Session stopped"); } catch { /* already closed */ }
      }
      if (!stopping) log(`[hub] session on port ${workerPort} exited (code ${code ?? "?"})`);
    });

    const deadline = Date.now() + 45_000;
    for (;;) {
      if (worker.exited) {
        const detail = worker.stderrTail.trim().split("\n").slice(-6).join("\n");
        throw Object.assign(new Error(`Pi exited while starting.${detail ? `\n${detail}` : ""}`), { statusCode: 502 });
      }
      const health = await requestLocal(workerPort, "/api/health", { secret, timeoutMs: 1000 });
      if (health?.status === 200 && health.body?.status === "ok") break;
      if (Date.now() > deadline) {
        stopWorker(worker);
        throw Object.assign(new Error("Timed out waiting for Pi to start"), { statusCode: 504 });
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (worker.state === "starting") worker.state = "idle";
    log(`[hub] started session on port ${workerPort} in ${workDir}`);
    return worker;
  }

  function stopWorker(worker) {
    if (!worker?.proc || worker.exited) return;
    // Closing stdin asks Pi's RPC mode to shut down cleanly; escalate if it
    // does not.
    try { worker.proc.stdin.end(); } catch { /* already closed */ }
    const timer = setTimeout(() => {
      if (!worker.exited) {
        try { worker.proc.kill("SIGTERM"); } catch { /* gone */ }
      }
    }, 3000);
    timer.unref?.();
    const hardTimer = setTimeout(() => {
      if (!worker.exited) {
        try { worker.proc.kill("SIGKILL"); } catch { /* gone */ }
      }
    }, 8000);
    hardTimer.unref?.();
  }

  function externalInstances() {
    const result = [];
    let files = [];
    try { files = fs.readdirSync(instancesDir); } catch { return result; }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const info = JSON.parse(fs.readFileSync(path.join(instancesDir, file), "utf8"));
        const instancePort = Number(info.port);
        if (!Number.isInteger(instancePort) || instancePort <= 0 || instancePort === port) continue;
        if (workers.has(instancePort)) continue;
        if (!Number.isInteger(info.pid) || !isAlive(info.pid)) continue;
        result.push({ port: instancePort, pid: info.pid, owned: false, cwd: info.cwd || null, sessionFile: info.sessionFile || null });
      } catch { /* unreadable registry entry */ }
    }
    return result;
  }

  /** Find a proxy target: a hub-owned worker or a live external Tau mirror. */
  function findTarget(targetPort) {
    const owned = workers.get(targetPort);
    if (owned && !owned.exited) return owned;
    return externalInstances().find((instance) => instance.port === targetPort) || null;
  }

  function publicWorker(worker, health) {
    const body = health?.body || {};
    return {
      port: worker.port,
      pid: worker.pid,
      owned: !!worker.owned,
      cwd: body.cwd || worker.cwd || null,
      sessionFile: body.sessionFile || worker.sessionFile || null,
      sessionName: body.sessionName || worker.sessionName || null,
      state: worker.owned
        ? (body.isStreaming ? "working" : worker.state === "working" && body.isStreaming === false ? "idle" : worker.state)
        : (body.isStreaming === true ? "working" : body.isStreaming === false ? "idle" : "unknown"),
      phase: body.workState?.phase || null,
      clients: worker.clients ? worker.clients.size : (body.clients ?? null),
      dialogs: worker.dialogs ? worker.dialogs.size : 0,
      startedAt: worker.startedAt || null,
      lastActiveAt: worker.lastActiveAt || null,
      url: `/w/${worker.port}/`,
    };
  }

  async function listWorkers() {
    const all = [...workers.values()].filter((worker) => !worker.exited).concat(externalInstances());
    const views = await Promise.all(all.map(async (worker) => {
      const health = await requestLocal(worker.port, "/api/health", { secret: worker.secret, timeoutMs: 1500 });
      if (!health && !worker.owned) return null;
      const view = publicWorker(worker, health);
      if (worker.owned) {
        worker.sessionFile = view.sessionFile;
        worker.sessionName = view.sessionName;
      }
      return view;
    }));
    return views.filter(Boolean).sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
  }

  // ── HTTP proxy ──────────────────────────────────────────────────────────
  function proxyHttp(req, res, target, upstreamPath) {
    const headers = { ...req.headers };
    // Hub credentials stay at the hub; the worker trusts the hub's secret.
    delete headers.cookie;
    delete headers.authorization;
    if (target.secret) headers["x-tau-hub-secret"] = target.secret;
    const upstream = http.request({
      host: "127.0.0.1", port: target.port, method: req.method, path: upstreamPath, headers,
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) sendJson(res, 502, { error: "Session is not reachable" });
      else res.destroy();
    });
    req.pipe(upstream);
  }

  // ── WebSocket relay ─────────────────────────────────────────────────────
  function relayWebSocket(client, req, target) {
    const pending = [];
    let upstreamOpen = false;
    const headers = { host: req.headers.host };
    if (target.secret) headers["x-tau-hub-secret"] = target.secret;
    const upstream = new WebSocket(`ws://127.0.0.1:${target.port}/ws`, {
      headers, origin: req.headers.origin, perMessageDeflate: false, maxPayload: MAX_WS_MESSAGE,
    });
    const owned = !!target.owned;
    if (owned) {
      target.clients.add(client);
      target.lastActiveAt = Date.now();
    }
    client.isAlive = true;
    client.on("pong", () => { client.isAlive = true; });

    upstream.on("open", () => {
      upstreamOpen = true;
      for (const item of pending.splice(0)) upstream.send(item.data, { binary: item.binary });
      // Dialogs that were raised while nobody was looking.
      if (owned) {
        for (const record of [...target.surfaces.values(), ...target.dialogs.values()]) {
          if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "event", event: record }));
        }
      }
    });
    upstream.on("message", (data, binary) => {
      if (client.readyState !== WebSocket.OPEN) return;
      // A tab that stopped reading reconnects and resyncs instead of pinning
      // unbounded memory in the hub.
      if (client.bufferedAmount > 32 * 1024 * 1024) {
        client.terminate();
        return;
      }
      client.send(data, { binary });
    });
    upstream.on("close", (code, reason) => {
      try { client.close(code === 1005 || code === 1006 ? 1011 : code, reason); } catch { client.terminate(); }
    });
    upstream.on("error", () => {
      try { client.close(1011, "Session connection failed"); } catch { client.terminate(); }
    });

    client.on("message", (data, binary) => {
      if (owned) target.lastActiveAt = Date.now();
      if (owned && !binary && target.dialogs.size > 0) {
        const text = data.toString();
        if (text.includes('"extension_ui_response"')) {
          try {
            const message = JSON.parse(text);
            if (message.type === "extension_ui_response" && target.dialogs.has(message.id)) {
              target.dialogs.delete(message.id);
              writeToWorker(target, message);
              // Other tabs showing the same question stop asking.
              const { type: _type, ...answer } = message;
              broadcastToWorkerClients(target, { type: "event", event: { type: "extension_ui_resolved", ...answer } });
              return;
            }
          } catch { /* relay as-is */ }
        }
      }
      if (upstreamOpen) upstream.send(data, { binary });
      else if (pending.length < 256) pending.push({ data, binary });
    });
    const cleanup = () => {
      if (owned) {
        target.clients.delete(client);
        target.lastActiveAt = Date.now();
      }
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        try { upstream.close(); } catch { upstream.terminate(); }
      }
    };
    client.on("close", cleanup);
    client.on("error", cleanup);
  }

  // ── Directory picker ────────────────────────────────────────────────────
  function listDirectories(requested) {
    const base = requested ? path.resolve(String(requested).replace(/^~(?=$|[\\/])/, userHome)) : userHome;
    const entries = fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 500);
    const parent = path.dirname(base);
    return { path: base, parent: parent !== base ? parent : null, home: userHome, directories: entries };
  }

  // ── Request handling ────────────────────────────────────────────────────
  async function handleHubApi(req, res, url) {
    const route = url.pathname;
    if (req.method !== "GET" && !sameOrigin(req)) return sendJson(res, 403, { error: "Forbidden origin" });

    if (route === "/hub/info" && req.method === "GET") {
      return sendJson(res, 200, { hub: true, version, authRequired: !!token, platform: process.platform, home: userHome, update: options.update?.() || null });
    }
    // `tau stop`: the same orderly shutdown as Ctrl+C, asked for over HTTP so
    // that it works the same way on every platform.
    if (route === "/hub/shutdown" && req.method === "POST") {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: "Forbidden origin" });
      sendJson(res, 200, { ok: true, stopping: true });
      setTimeout(() => { (options.onShutdownRequest || (() => { void stop(); }))(); }, 50);
      return;
    }
    if (route === "/hub/workers" && req.method === "GET") {
      return sendJson(res, 200, { workers: await listWorkers() });
    }
    if (route === "/hub/workers" && req.method === "POST") {
      const body = await readJsonBody(req);
      let cwd = body.cwd;
      // "like": start next to an existing session, in the same folder.
      if (!cwd && !body.sessionFile && body.like) {
        cwd = (await listWorkers()).find((item) => item.port === Number(body.like))?.cwd;
      }
      let sessionFile = body.sessionFile;
      if (sessionFile) {
        const large = largeSessionInfo(sessionFile, await listWorkers());
        if (large && body.largeSession === "continue") {
          const result = rolloverSession(large.file);
          if (!result.ok) return sendJson(res, 409, { error: "This session cannot be continued in a fresh file", code: "rollover_failed", reason: result.reason });
          sessionFile = result.file;
        } else if (large && body.largeSession !== "open") {
          // Let the person choose before a multi-gigabyte file is loaded.
          return sendJson(res, 409, { error: "This session file is very large", code: "large_session", ...large.info });
        }
      }
      const worker = await spawnWorker({ cwd, sessionFile });
      return sendJson(res, 200, { port: worker.port, url: `/w/${worker.port}/` });
    }
    const stopMatch = /^\/hub\/workers\/(\d+)\/stop$/.exec(route);
    if (stopMatch && req.method === "POST") {
      const worker = workers.get(Number(stopMatch[1]));
      if (!worker) return sendJson(res, 404, { error: "Session is not managed by this hub" });
      stopWorker(worker);
      return sendJson(res, 200, { ok: true });
    }
    if (route === "/hub/sessions" && req.method === "GET") {
      return sendJson(res, 200, { projects: await listSessionProjects(sessionsDir, sessionCache) });
    }
    if (route === "/hub/dirs" && req.method === "GET") {
      try {
        return sendJson(res, 200, listDirectories(url.searchParams.get("path")));
      } catch (error) {
        return sendJson(res, 400, { error: error?.code === "ENOENT" ? "Folder not found" : "Folder cannot be read" });
      }
    }
    return sendJson(res, 404, { error: "Not found" });
  }

  async function handleRequest(req, res) {
    setSecurityHeaders(res);
    if (!hostIsExpected(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(refusedHostMessage(hostGuard.printable(req.headers.host)));
      return;
    }
    const url = new URL(req.url || "/", "http://hub.local");
    const route = url.pathname;
    const wantsHtml = req.method === "GET" && String(req.headers.accept || "").includes("text/html");

    if (route === "/hub/health") return sendJson(res, 200, { status: "ok", hub: true, version });

    // Login: a form post, or a one-time ?token= link (as printed at startup).
    if (route === "/hub/login" && req.method === "POST") {
      if (loginBlocked(req)) return sendJson(res, 429, { error: "Too many attempts. Try again in a minute." });
      let supplied = "";
      const type = String(req.headers["content-type"] || "");
      if (type.includes("application/json")) supplied = String((await readJsonBody(req)).token || "");
      else {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        supplied = new URLSearchParams(Buffer.concat(chunks).toString("utf8").slice(0, 4096)).get("token") || "";
      }
      if (token && timingSafeEqual(supplied, token)) {
        res.writeHead(303, { Location: "/", "Set-Cookie": authCookie(req) });
        return res.end();
      }
      noteLoginFailure(req);
      res.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(LOGIN_PAGE("Wrong token · 令牌不正确"));
    }
    if (token && url.searchParams.has("token") && req.method === "GET") {
      if (!loginBlocked(req) && timingSafeEqual(url.searchParams.get("token"), token)) {
        url.searchParams.delete("token");
        res.writeHead(302, { Location: url.pathname + (url.search || ""), "Set-Cookie": authCookie(req), "Cache-Control": "no-store" });
        return res.end();
      }
      noteLoginFailure(req);
    }
    if (!isAuthed(req)) {
      if (wantsHtml) {
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(LOGIN_PAGE());
      }
      return sendJson(res, 401, { error: "Unauthorized" });
    }

    // Sessions: /w/<port>/… is proxied to that session's Tau server.
    const workerMatch = /^\/w\/(\d+)(\/.*)?$/.exec(route);
    if (workerMatch) {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: "Forbidden origin" });
      const targetPort = Number(workerMatch[1]);
      if (workerMatch[2] === undefined) {
        res.writeHead(302, { Location: `/w/${targetPort}/${url.search || ""}` });
        return res.end();
      }
      const target = findTarget(targetPort);
      if (!target) {
        if (wantsHtml) {
          res.writeHead(302, { Location: `/?gone=${targetPort}` });
          return res.end();
        }
        return sendJson(res, 502, { error: "Session is not running" });
      }
      return proxyHttp(req, res, target, workerMatch[2] + (url.search || ""));
    }

    if (route.startsWith("/hub/")) return handleHubApi(req, res, url);

    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "Method not allowed" });
    const staticPath = route === "/" || route === "/index.html" ? "/hub.html" : route;
    if (!(await statics.serve(req, res, staticPath))) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    }
  }

  function handleUpgrade(req, socket, head) {
    const reject = (status, text) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(req.url || "/", "http://hub.local");
    const match = /^\/w\/(\d+)\/ws$/.exec(url.pathname);
    if (!match) return reject(404, "Not Found");
    if (!hostIsExpected(req) || !sameOrigin(req)) return reject(403, "Forbidden");
    if (!isAuthed(req)) return reject(401, "Unauthorized");
    const target = findTarget(Number(match[1]));
    if (!target) return reject(502, "Bad Gateway");
    wss.handleUpgrade(req, socket, head, (client) => relayWebSocket(client, req, target));
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────
  function start() {
    return new Promise((resolve, reject) => {
      server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
        handleRequest(req, res).catch((error) => {
          if (res.headersSent) { res.destroy(); return; }
          sendJson(res, error?.statusCode || 500, { error: error?.message || "Internal server error" });
        });
      });
      wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE, perMessageDeflate: false });
      server.on("upgrade", handleUpgrade);
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        heartbeat = setInterval(() => {
          for (const client of wss.clients) {
            if (client.isAlive === false) { client.terminate(); continue; }
            client.isAlive = false;
            try { client.ping(); } catch { /* closing */ }
          }
        }, 30_000);
        heartbeat.unref?.();
        reaper = setInterval(() => {
          const now = Date.now();
          for (const worker of workers.values()) {
            if (worker.state !== "idle" || worker.clients.size > 0 || worker.dialogs.size > 0) continue;
            const quietFor = now - worker.lastActiveAt;
            // A session that was opened but never given a prompt holds no
            // work; do not let abandoned "new session" clicks pile up.
            const abandoned = !worker.used && !worker.resumed && quietFor > UNUSED_WORKER_MS;
            if (abandoned || (idleMs > 0 && quietFor > idleMs)) {
              log(`[hub] stopping ${abandoned ? "unused" : "idle"} session on port ${worker.port}`);
              stopWorker(worker);
            }
          }
        }, 30_000);
        reaper.unref?.();
        resolve({ port: server.address().port, host });
      });
    });
  }

  async function stop() {
    stopping = true;
    if (heartbeat) clearInterval(heartbeat);
    if (reaper) clearInterval(reaper);
    sessionCache.flush();
    const running = [...workers.values()];
    for (const worker of running) stopWorker(worker);
    if (wss) for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
    // Give workers a moment to flush their session files.
    const deadline = Date.now() + 5000;
    while (running.some((worker) => !worker.exited) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  return { start, stop, spawnWorker, listWorkers, workers, version };
}
