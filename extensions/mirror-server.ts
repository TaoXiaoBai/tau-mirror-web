/**
 * Mirror Server Extension
 * 
 * Starts a WebSocket + HTTP server inside the running Pi process,
 * allowing a browser to connect and mirror the TUI session in real-time.
 * 
 * - Forwards all Pi events to connected browser clients
 * - Accepts commands from the browser and executes them via the extension API
 * - Serves static files for the Tau web UI
 * - Sends full state snapshot on client connect (messages, model, etc.)
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WebSocketServer, WebSocket } from "ws";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import QRCode from "qrcode";
import { createStaticServer } from "../lib/static-assets.mjs";
import { createFileMetaCache, mapLimit, readSessionHead, compileSearchQuery, searchSessionFile } from "../lib/session-scan.mjs";
import { leanMessage, leanAssistantEvent } from "../lib/slim-message.mjs";
import { readSessionTail, readSessionTailSync } from "../lib/session-tail.mjs";
import { rolloverSession } from "../lib/session-rollover.mjs";
import { RAW_TYPES, fileKind, languageFor, parseRange, readTextPreview, safeUploadName } from "../lib/file-preview.mjs";
import { docxPreview } from "../lib/docx-preview.mjs";
import { QUEUE_MODES, checkProxy, maskProxy, writeJsonKey } from "../lib/pi-settings.mjs";
import { createCardStore } from "../lib/extension-cards.mjs";
import { createHostGuard, parseAllowedHosts, refusedHostMessage } from "../lib/host-guard.mjs";
import { describeBranches } from "../lib/session-branches.mjs";
import { DEFAULT_REFERENCE_CHARS, buildSessionReference, readSessionForReference } from "../lib/session-reference.mjs";
import { createLoginSessions } from "../lib/provider-login.mjs";
import { checkPackageSource, isInside, parseSkillFile, resourcePattern, skillFileContent, toggleEntries, togglePackageSkill, validSkillName } from "../lib/pi-packages.mjs";
import { addWorktree, findRepo, listBranches, listWorktrees, removeWorktree, repoName, samePath as sameFolder, suggestWorktreePath } from "../lib/git-worktrees.mjs";

// Load tau settings from ~/.pi/agent/settings.json (falls back to env vars)
function loadTauSettings(): { port: number; host: string; autoStart: boolean; user: string; pass: string; authEnabled?: boolean; projectsDir?: string; allowedHosts: string[] } {
  let settings: any = {};
  try {
    const settingsPath = path.join(process.env.HOME || "~", ".pi/agent/settings.json");
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")).tau || {};
  } catch {}
  return {
    port: parseInt(process.env.TAU_MIRROR_PORT || settings.port || "3001"),
    // Secure by default: remote/LAN access must be explicitly enabled.
    host: process.env.TAU_HOST || settings.host || "127.0.0.1",
    autoStart: !(
      process.env.TAU_DISABLED === "1" || process.env.TAU_DISABLED === "true" ||
      settings.disabled === true
    ),
    user: process.env.TAU_USER || settings.user || "",
    pass: process.env.TAU_PASS || settings.pass || "",
    authEnabled: settings.authEnabled,
    projectsDir: process.env.TAU_PROJECTS_DIR || settings.projectsDir,
    // Extra names this page may be opened under (a domain, a tunnel, a
    // reverse proxy), on top of loopback and this machine's own addresses.
    allowedHosts: parseAllowedHosts(process.env.TAU_ALLOWED_HOSTS, settings.allowedHosts),
  };
}

const TAU_SETTINGS = loadTauSettings();
// Hub worker mode: `tau serve` runs this extension inside headless Pi
// processes. The hub owns the public port and the login, so a worker only
// listens on loopback and only answers requests that carry the hub's secret.
const HUB_WORKER = process.env.TAU_HUB_WORKER === "1" && !!process.env.TAU_HUB_SECRET;
const HUB_SECRET = HUB_WORKER ? String(process.env.TAU_HUB_SECRET) : "";
const PORT = TAU_SETTINGS.port;
const TAU_AUTO_START = HUB_WORKER || TAU_SETTINGS.autoStart;
const AUTH_USER = TAU_SETTINGS.user;
const AUTH_PASS = TAU_SETTINGS.pass;
const AUTH_CONFIGURED = !!(AUTH_USER && AUTH_PASS);
let authEnabled = !HUB_WORKER && AUTH_CONFIGURED && TAU_SETTINGS.authEnabled !== false;
const REQUESTED_HOST = TAU_SETTINGS.host;
const REQUESTED_LOOPBACK = REQUESTED_HOST === "127.0.0.1" || REQUESTED_HOST === "::1" || REQUESTED_HOST === "localhost";
// Never make Pi unavailable because of an unsafe old setting. Fall back to
// loopback and require a restart after credentials are configured.
const HOST = HUB_WORKER || (!REQUESTED_LOOPBACK && (!AUTH_CONFIGURED || !authEnabled)) ? "127.0.0.1" : REQUESTED_HOST;
// @ts-ignore — __dirname is provided by jiti at runtime
const STATIC_DIR = process.env.TAU_STATIC_DIR || findPublicDir();
const STATIC_ROOT = path.resolve(STATIC_DIR);
const staticServer = createStaticServer({ root: STATIC_ROOT });
const MAX_FILE_PREVIEW = 8 * 1024 * 1024;
const MAX_HTTP_BODY = 12 * 1024 * 1024;
const MAX_WS_MESSAGE = 12 * 1024 * 1024;
const IS_LOOPBACK_BIND = HOST === "127.0.0.1" || HOST === "::1" || HOST === "localhost";
// Requests are answered only under a Host this server expects, which is what
// stops a website from reaching it through the browser by pointing a name of
// its own at this machine (DNS rebinding). This holds with and without a
// password. Under the hub the check is the hub's: it is what browsers reach.
const hostGuard = createHostGuard({ bindHost: HOST, allowed: TAU_SETTINGS.allowedHosts });
const refusedHostsLogged = new Set<string>();
function hostIsExpected(req: http.IncomingMessage): boolean {
  if (HUB_WORKER || hostGuard.allows(req.headers.host)) return true;
  const shown = hostGuard.printable(req.headers.host);
  if (refusedHostsLogged.size < 20 && !refusedHostsLogged.has(shown)) {
    refusedHostsLogged.add(shown);
    console.warn(`[Mirror] Refused a request addressed to "${shown}".${shown.startsWith("(") ? "" : ` If that is a name you use for this computer, set TAU_ALLOWED_HOSTS=${shown}`}`);
  }
  return false;
}
if (HOST !== REQUESTED_HOST) {
  console.warn(`[Mirror] Refusing unauthenticated listener on ${REQUESTED_HOST}; using 127.0.0.1 instead`);
}

function setSecurityHeaders(res: http.ServerResponse) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https: http:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'");
}

function requestHasSameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host || /[\r\n]/.test(host)) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

function hasHubSecret(req: http.IncomingMessage): boolean {
  const supplied = req.headers["x-tau-hub-secret"];
  if (typeof supplied !== "string" || supplied.length !== HUB_SECRET.length) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(HUB_SECRET));
}

function readJsonBody(req: http.IncomingMessage, limit = MAX_HTTP_BODY): Promise<any> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > limit) {
      reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 })); }
    });
    req.on('error', (error) => {
      if (!settled) reject(error);
      settled = true;
    });
  });
}

function findPublicDir(): string {
    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (dir: string) => {
      const normalized = path.resolve(dir);
      if (seen.has(normalized)) return;
      seen.add(normalized);
      candidates.push(normalized);
    };

    // 1) Common extension-relative paths
    addCandidate(path.resolve(__dirname, "public"));
    addCandidate(path.resolve(__dirname, "../public"));

    // 2) Installed package path (for npm-installed extension execution)
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const pkgPath = require.resolve("tau-mirror/package.json");
      addCandidate(path.join(path.dirname(pkgPath), "public"));
    } catch {}

    // 3) Development fallback from current working directory
    addCandidate(path.resolve(process.cwd(), "public"));
    addCandidate(path.resolve(process.cwd(), "node_modules/tau-mirror/public"));

    for (const candidate of candidates) {
      if (fs.existsSync(path.join(candidate, "index.html"))) return candidate;
    }

    // Keep previous fallback behavior
    return path.resolve(process.cwd(), "public");
}
const USER_HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(USER_HOME, ".pi", "agent");
const SESSIONS_DIR = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(PI_AGENT_DIR, "sessions");
const INSTANCES_DIR = path.join(USER_HOME, ".pi", "tau-instances");
const MODELS_JSON_PATH = path.join(PI_AGENT_DIR, "models.json");
const BUILTIN_PROVIDERS = new Set([
  "openai", "anthropic", "google", "google-gemini", "google-generative-ai",
  "google-vertex", "amazon-bedrock", "azure", "azure-openai", "groq",
  "mistral", "openrouter", "xai", "grok", "cerebras", "github-copilot",
  "opencode", "cloudflare", "vercel", "together", "fireworks",
]);
const RELAY_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);

function normalizeRelayApi(baseUrl?: string, api?: string): string {
  const requested = RELAY_APIS.has(String(api || "")) ? String(api) : "openai-completions";
  if (requested === "anthropic-messages") return requested;
  const host = String(baseUrl || "").toLowerCase();
  const officialOpenAI = /api\.openai\.com/.test(host);
  // Relays almost never implement /v1/responses. Keep that only for official OpenAI.
  if (requested === "openai-responses" && !officialOpenAI) return "openai-completions";
  return requested;
}

function isOfficialOpenAI(baseUrl?: string): boolean {
  return /api\.openai\.com/i.test(String(baseUrl || ""));
}

function defaultRelayCompat(baseUrl?: string, api?: string, existing?: any) {
  const next = existing && typeof existing === "object" ? { ...existing } : {};
  if (!isOfficialOpenAI(baseUrl) && String(api || "openai-completions") !== "anthropic-messages") {
    next.supportsDeveloperRole = false;
  }
  return next;
}

function migrateRelayProtocols(file: { providers: Record<string, any> }): boolean {
  let changed = false;
  for (const cfg of Object.values(file.providers || {})) {
    if (!cfg || typeof cfg !== "object") continue;
    const nextApi = normalizeRelayApi(cfg.baseUrl, cfg.api);
    if (cfg.api !== nextApi) {
      cfg.api = nextApi;
      changed = true;
    }
    const nextCompat = defaultRelayCompat(cfg.baseUrl, cfg.api, cfg.compat);
    if (JSON.stringify(cfg.compat || {}) !== JSON.stringify(nextCompat)) {
      cfg.compat = nextCompat;
      changed = true;
    }
  }
  return changed;
}

let modelsFileCache: { mtimeMs: number; data: { providers: Record<string, any> } } | null = null;

function readModelsFile(): { providers: Record<string, any> } {
  try {
    if (!fs.existsSync(MODELS_JSON_PATH)) {
      modelsFileCache = null;
      return { providers: {} };
    }
    const stat = fs.statSync(MODELS_JSON_PATH);
    if (modelsFileCache && modelsFileCache.mtimeMs === stat.mtimeMs) return modelsFileCache.data;
    const parsed = JSON.parse(fs.readFileSync(MODELS_JSON_PATH, "utf8"));
    if (!parsed || typeof parsed !== "object") return { providers: {} };
    if (!parsed.providers || typeof parsed.providers !== "object") parsed.providers = {};
    modelsFileCache = { mtimeMs: stat.mtimeMs, data: parsed };
    return parsed;
  } catch {
    return { providers: {} };
  }
}

function writeModelsFile(data: { providers: Record<string, any> }) {
  fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
  if (fs.existsSync(MODELS_JSON_PATH)) {
    fs.copyFileSync(MODELS_JSON_PATH, `${MODELS_JSON_PATH}.bak`);
  }
  const payload = JSON.stringify(data, null, 2) + "\n";
  const tmp = `${MODELS_JSON_PATH}.tmp`;
  fs.writeFileSync(tmp, payload, "utf8");
  try {
    fs.renameSync(tmp, MODELS_JSON_PATH);
  } catch {
    fs.writeFileSync(MODELS_JSON_PATH, payload, "utf8");
    try { fs.unlinkSync(tmp); } catch {}
  }
  try {
    modelsFileCache = { mtimeMs: fs.statSync(MODELS_JSON_PATH).mtimeMs, data };
  } catch {
    modelsFileCache = null;
  }
}

function normalizeModelId(id: unknown): string {
  // Keep leading slashes (/CN/...) and internal slashes exactly.
  return String(id ?? "").trim();
}

function maskApiKey(key?: string): { set: boolean; hint: string } {
  if (!key) return { set: false, hint: "" };
  if (key.startsWith("$") || key.startsWith("${")) return { set: true, hint: key };
  if (key.startsWith("!")) return { set: true, hint: "（命令获取）" };
  return { set: true, hint: key.length > 8 ? `••••${key.slice(-4)}` : "••••" };
}

function resolveConfiguredApiKey(value?: string): string {
  if (!value) return "";
  if (value.startsWith("$$") || value.startsWith("$!")) return value.slice(1);
  const envMatch = value.match(/^\$\{([A-Z0-9_]+)\}$/) || value.match(/^\$([A-Z0-9_]+)$/);
  if (envMatch) return process.env[envMatch[1]] || "";
  return value;
}

function isRelayProvider(providerId: string, cfg?: any): boolean {
  if (!providerId || BUILTIN_PROVIDERS.has(providerId)) return false;
  const api = String(cfg?.api || "openai-completions");
  return !!cfg?.baseUrl && RELAY_APIS.has(api);
}

function summarizeProvider(id: string, cfg: any) {
  const models = Array.isArray(cfg?.models) ? cfg.models : [];
  const key = maskApiKey(cfg?.apiKey);
  return {
    id,
    name: cfg?.name || id,
    baseUrl: cfg?.baseUrl || "",
    api: cfg?.api || "openai-completions",
    authHeader: cfg?.authHeader !== false,
    compat: cfg?.compat || {},
    apiKeySet: key.set,
    apiKeyHint: key.hint,
    modelCount: models.length,
    sampleModels: models.slice(0, 8).map((m: any) => normalizeModelId(m?.id)).filter(Boolean),
    liveSync: isRelayProvider(id, cfg),
  };
}

async function fetchRelayModelRecords(baseUrl: string, apiKey?: string, extraHeaders?: Record<string, string>) {
  const url = String(baseUrl || "").replace(/\/+$/, "");
  if (!url) throw new Error("供应商没有配置 API 地址");
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(extraHeaders || {}),
  };
  if (apiKey && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`${url}/models`, { headers, signal: controller.signal });
    if (!response.ok) {
      let detail = "";
      try { detail = (await response.text()).slice(0, 240); } catch {}
      throw new Error(`供应商模型接口返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }
    const payload: any = await response.json();
    const records = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
    return records
      .map((item: any) => {
        const id = normalizeModelId(item?.id ?? item?.name ?? item?.model);
        return id ? { id, name: String(item?.name || item?.id || id).trim(), raw: item } : null;
      })
      .filter(Boolean) as Array<{ id: string; name: string; raw: any }>;
  } finally {
    clearTimeout(timeout);
  }
}

// Instance registry — tracks all running Tau servers
function registerInstance(port: number, sessionFile: string, cwd: string) {
  fs.mkdirSync(INSTANCES_DIR, { recursive: true });
  const info = { port, pid: process.pid, sessionFile, cwd, startedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(INSTANCES_DIR, `${process.pid}.json`), JSON.stringify(info));
}

function updateInstanceSession(sessionFile: string) {
  const file = path.join(INSTANCES_DIR, `${process.pid}.json`);
  if (!fs.existsSync(file)) return;
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    info.sessionFile = sessionFile;
    fs.writeFileSync(file, JSON.stringify(info));
  } catch {}
}

function unregisterInstance() {
  try { fs.unlinkSync(path.join(INSTANCES_DIR, `${process.pid}.json`)); } catch {}
}

function getRunningInstances(): Array<{ port: number; pid: number; sessionFile: string; cwd: string }> {
  if (!fs.existsSync(INSTANCES_DIR)) return [];
  const instances: any[] = [];
  for (const file of fs.readdirSync(INSTANCES_DIR)) {
    if (!file.endsWith(".json")) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(INSTANCES_DIR, file), "utf8"));
      // Check if process is still alive
      try {
        process.kill(info.pid, 0);
        instances.push(info);
      } catch {
        // Process dead — clean up stale file
        try { fs.unlinkSync(path.join(INSTANCES_DIR, file)); } catch {}
      }
    } catch {}
  }
  return instances;
}

/**
 * Kill zombie Tau instances — processes that are alive but orphaned
 * (e.g. tmux pane was killed without session_shutdown firing).
 * A zombie is detected by checking if the process has a controlling terminal.
 * If it doesn't, the HTTP server is the only thing keeping it alive.
 */
function cleanupZombieInstances() {
  if (process.platform === "win32") return;
  if (!fs.existsSync(INSTANCES_DIR)) return;
  for (const file of fs.readdirSync(INSTANCES_DIR)) {
    if (!file.endsWith(".json")) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(INSTANCES_DIR, file), "utf8"));
      // Skip our own process
      if (info.pid === process.pid) continue;
      // Check if process is alive
      try {
        process.kill(info.pid, 0);
      } catch {
        // Already dead — clean up
        try { fs.unlinkSync(path.join(INSTANCES_DIR, file)); } catch {}
        continue;
      }
      // Use shared zombie detection
      if (isZombieProcess(info.pid)) {
        console.log(`[Mirror] Killing zombie Tau instance (PID ${info.pid}, port ${info.port})`);
        process.kill(info.pid, "SIGTERM");
        try { fs.unlinkSync(path.join(INSTANCES_DIR, file)); } catch {}
      }
    } catch {}
  }
}

function isZombieProcess(pid: number): boolean {
  if (process.platform === "win32") return false;
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    const { execFileSync } = require("node:child_process");
    const tty = execFileSync("ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return !tty || tty === "??" || tty === "-";
  } catch {
    return true;
  }
}

function agentSettingsPath(): string {
  return path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "settings.json");
}

function saveTauSetting(key: string, value: any) {
  const settingsPath = agentSettingsPath();
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    if (!settings.tau) settings.tau = {};
    settings.tau[key] = value;
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  } catch {}
}

function checkBasicAuth(req: http.IncomingMessage): boolean {
  if (!authEnabled) return true;
  const header = req.headers.authorization;
  if (!header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString();
  const colon = decoded.indexOf(":");
  if (colon === -1) return false;
  return decoded.slice(0, colon) === AUTH_USER && decoded.slice(colon + 1) === AUTH_PASS;
}

function sendAuthRequired(res: http.ServerResponse) {
  res.writeHead(401, {
    "WWW-Authenticate": 'Basic realm="Tau"',
    "Content-Type": "application/json",
  });
  res.end(JSON.stringify({ error: "Unauthorized" }));
}

export default function (pi: ExtensionAPI) {
  // Tau must run once per Pi process. When the hub passes this extension with
  // -e to a Pi that also has Tau installed as a package, the second copy
  // (a different file) stays inactive instead of fighting over the port.
  const loadedFrom = (globalThis as any).__tauMirrorOwner as string | undefined;
  if (loadedFrom && loadedFrom !== __filename) {
    console.warn(`[Mirror] Tau is already active from ${loadedFrom}; skipping the copy at ${__filename}.`);
    return;
  }
  (globalThis as any).__tauMirrorOwner = __filename;

  try {
    const file = readModelsFile();
    if (migrateRelayProtocols(file)) writeModelsFile(file);
  } catch (e: any) {
    console.warn(`[Mirror] Could not migrate relay protocols: ${e?.message || e}`);
  }

  // Extension event/tool contexts intentionally do not expose session control
  // methods. Register a command so the WebSocket layer can request the same
  // supported reload path as Pi's interactive command context.
  pi.registerCommand("tau-reload-models", {
    description: "Reload Pi settings and model providers for Tau",
    handler: async (_args, ctx) => {
      // Reload invalidates this entire extension closure. Do not execute any
      // extension code after the await (including notifications via old ctx).
      await ctx.reload();
      return;
    },
  });

  function workspaceRoot(): string {
    return path.resolve(latestCtx?.cwd || process.cwd());
  }

  function resolveAllowedWorkspacePath(candidate: string, expected: "file" | "directory" | "either" = "either"): string | null {
    if (!candidate || typeof candidate !== "string") return null;
    const root = workspaceRoot();
    const resolved = path.resolve(candidate);
    const relative = path.relative(root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
    try {
      const stat = fs.statSync(resolved);
      const realRoot = fs.realpathSync(root);
      const real = fs.realpathSync(resolved);
      const realRelative = path.relative(realRoot, real);
      if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) return null;
      if (expected === "file" && !stat.isFile()) return null;
      if (expected === "directory" && !stat.isDirectory()) return null;
      return resolved;
    } catch {
      return null;
    }
  }

  function resolveAllowedSessionPath(candidate: string): string | null {
    if (!candidate) return null;
    const resolved = path.resolve(candidate);
    const root = path.resolve(SESSIONS_DIR);
    const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    if (path.extname(resolved).toLowerCase() !== ".jsonl" || !fs.existsSync(resolved)) return null;
    // Reject symlink escapes: the real target must still live inside the
    // sessions directory. Keep returning the resolved (not real) path so the
    // session replacement uses the path the browser actually selected.
    try {
      const real = fs.realpathSync(resolved);
      const realRelative = path.relative(root, real);
      if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) return null;
    } catch {
      return null;
    }
    return resolved;
  }

  function sanitizeSessionName(name: string): string {
    return String(name || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  }

  type SessionNameCacheEntry = {
    size: number;
    mtimeMs: number;
    name: string | null;
  };
  const SESSION_NAME_CACHE_PATH = path.join(PI_AGENT_DIR, "tau-session-names-v1.json");
  const MAX_SESSION_NAME_CACHE_ENTRIES = 5000;
  const sessionNameCache = new Map<string, SessionNameCacheEntry>();
  let sessionNameCacheDirty = false;
  let sessionNameCacheTimer: NodeJS.Timeout | null = null;

  function sessionCacheKey(filePath: string): string {
    const resolved = path.resolve(filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  function loadSessionNameCache(): void {
    try {
      const stat = fs.statSync(SESSION_NAME_CACHE_PATH);
      if (stat.size > 4 * 1024 * 1024) return;
      const payload = JSON.parse(fs.readFileSync(SESSION_NAME_CACHE_PATH, "utf8"));
      if (payload?.version !== 1 || !Array.isArray(payload.entries)) return;
      for (const item of payload.entries.slice(-MAX_SESSION_NAME_CACHE_ENTRIES)) {
        if (!item || typeof item.path !== "string" || typeof item.size !== "number" || typeof item.mtimeMs !== "number") continue;
        const name = item.name === null ? null : typeof item.name === "string" ? item.name : null;
        sessionNameCache.set(sessionCacheKey(item.path), { size: item.size, mtimeMs: item.mtimeMs, name });
      }
    } catch {}
  }

  function persistSessionNameCache(): void {
    if (sessionNameCacheTimer) {
      clearTimeout(sessionNameCacheTimer);
      sessionNameCacheTimer = null;
    }
    if (!sessionNameCacheDirty) return;
    sessionNameCacheDirty = false;
    try {
      fs.mkdirSync(path.dirname(SESSION_NAME_CACHE_PATH), { recursive: true });
      const entries = Array.from(sessionNameCache.entries())
        .slice(-MAX_SESSION_NAME_CACHE_ENTRIES)
        .map(([filePath, value]) => ({ path: filePath, ...value }));
      // This file is only an optimization. A partial write after a crash is
      // ignored on next startup and rebuilt from the authoritative JSONL files.
      fs.writeFileSync(SESSION_NAME_CACHE_PATH, JSON.stringify({ version: 1, entries }), "utf8");
    } catch (error: any) {
      sessionNameCacheDirty = true;
      console.warn(`[Mirror] Could not persist session-name cache: ${error?.message || error}`);
    }
  }

  function scheduleSessionNameCachePersist(): void {
    if (sessionNameCacheTimer) return;
    sessionNameCacheTimer = setTimeout(persistSessionNameCache, 250);
    sessionNameCacheTimer.unref?.();
  }

  function cacheSessionName(filePath: string, stat: fs.Stats, name: string | null): void {
    const key = sessionCacheKey(filePath);
    const current = sessionNameCache.get(key);
    if (current?.size === stat.size && current.mtimeMs === stat.mtimeMs && current.name === name) return;
    // Refresh insertion order so pruning retains recently used sessions.
    sessionNameCache.delete(key);
    sessionNameCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, name });
    while (sessionNameCache.size > MAX_SESSION_NAME_CACHE_ENTRIES) {
      const oldest = sessionNameCache.keys().next().value;
      if (typeof oldest !== "string") break;
      sessionNameCache.delete(oldest);
    }
    sessionNameCacheDirty = true;
    scheduleSessionNameCachePersist();
  }

  loadSessionNameCache();

  type SessionTailInfo = { name: string | null; lastEntryId: string | null };

  function sessionPathsEqual(a: string | undefined | null, b: string | undefined | null): boolean {
    if (!a || !b) return false;
    const left = path.resolve(a);
    const right = path.resolve(b);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  }

  /**
   * The latest session name and the id of the last entry, read from the end
   * of the file.
   *
   * A fixed-size tail is not sufficient: after a rename, a long assistant/tool
   * response can move the name megabytes away from EOF. That made Tau fall back
   * to an older title after Pi or the computer restarted. The scan itself lives
   * in lib/session-tail.mjs and stays linear on files of any length.
   */
  function inspectSessionFileTail(filePath: string): SessionTailInfo {
    return readSessionTailSync(filePath);
  }

  function inspectSessionFileTailAsync(filePath: string): Promise<SessionTailInfo> {
    return readSessionTail(filePath);
  }

  function readLatestSessionName(filePath: string): string | null {
    const stat = fs.statSync(filePath);
    const cached = sessionNameCache.get(sessionCacheKey(filePath));
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.name;
    const name = inspectSessionFileTail(filePath).name;
    cacheSessionName(filePath, stat, name);
    return name;
  }

  async function inspectAppendedSessionNames(
    filePath: string,
    start: number,
    end: number,
  ): Promise<{ validBoundary: boolean; found: boolean; name: string | null }> {
    const handle = await fs.promises.open(filePath, "r");
    try {
      if (start > 0) {
        const boundary = Buffer.allocUnsafe(1);
        const { bytesRead } = await handle.read(boundary, 0, 1, start - 1);
        if (bytesRead !== 1 || boundary[0] !== 10) return { validBoundary: false, found: false, name: null };
      }

      // Only the bytes added since the cached size are read.
      const tail = await readSessionTail(filePath, { start, end });
      return { validBoundary: true, found: tail.name !== null, name: tail.name };
    } finally {
      await handle.close();
    }
  }

  async function readLatestSessionNameForList(filePath: string): Promise<string | null> {
    const stat = await fs.promises.stat(filePath);
    const cached = sessionNameCache.get(sessionCacheKey(filePath));
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.name;

    if (cached && stat.size > cached.size) {
      const appended = await inspectAppendedSessionNames(filePath, cached.size, stat.size);
      if (appended.validBoundary) {
        const name = appended.found ? appended.name : cached.name;
        cacheSessionName(filePath, stat, name);
        return name;
      }
    }

    // Cold cache reads use asynchronous file I/O so listing long sessions does
    // not pause Pi's WebSocket events or token streaming. Truncation, in-place
    // edits, and invalid append boundaries intentionally take this safe path.
    if (stat.size > COLD_NAME_SCAN_BYTES) {
      // A multi-gigabyte file takes many seconds to read through, and the
      // session list waits for every file. Look in the most recent part now;
      // if the latest rename is older than that, the list shows the name from
      // the start of the file while the rest is read in the background.
      const recent = await readSessionTail(filePath, { start: stat.size - COLD_NAME_SCAN_BYTES, end: stat.size });
      if (recent.name !== null) {
        cacheSessionName(filePath, stat, recent.name);
        return recent.name;
      }
      finishColdNameScan(filePath, stat);
      return null;
    }
    const name = (await inspectSessionFileTailAsync(filePath)).name;
    cacheSessionName(filePath, stat, name);
    return name;
  }

  const COLD_NAME_SCAN_BYTES = 64 * 1024 * 1024;
  const coldNameScans = new Set<string>();
  function finishColdNameScan(filePath: string, stat: fs.Stats): void {
    const key = sessionCacheKey(filePath);
    if (coldNameScans.has(key)) return;
    coldNameScans.add(key);
    void readSessionTail(filePath, { end: stat.size })
      .then((older) => {
        cacheSessionName(filePath, stat, older.name);
        // The list entry was stored with the name from the start of the file.
        if (older.name !== null) sessionMetaCache.delete(filePath);
      })
      .catch(() => {})
      .finally(() => coldNameScans.delete(key));
  }

  function rememberCurrentSessionName(filePath: string, name: string): void {
    const stat = fs.statSync(filePath);
    cacheSessionName(filePath, stat, name);
  }

  function flushSessionFile(filePath: string): void {
    if (!fs.existsSync(filePath)) return;
    const fd = fs.openSync(filePath, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  function appendSessionInfoToFile(filePath: string, name: string): string {
    const { lastEntryId } = inspectSessionFileTail(filePath);
    const entry = {
      type: "session_info",
      id: randomBytes(4).toString("hex"),
      parentId: lastEntryId,
      timestamp: new Date().toISOString(),
      name,
    };
    const fd = fs.openSync(filePath, "a");
    try {
      fs.writeSync(fd, JSON.stringify(entry) + "\n", undefined, "utf8");
      // Do not report success while the rename exists only in the OS write cache.
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Verify independently before populating the cache. A stale cache must
    // never be able to turn an unsuccessful disk write into reported success.
    const verified = inspectSessionFileTail(filePath).name;
    if (verified !== name) throw new Error("rename_verify_failed");
    rememberCurrentSessionName(filePath, name);
    return name;
  }

  async function proxyRenameToOwner(port: number, filePath: string, name: string): Promise<string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Tau-Rename-Owner": "1",
    };
    if (authEnabled && AUTH_CONFIGURED) {
      headers.Authorization = `Basic ${Buffer.from(`${AUTH_USER}:${AUTH_PASS}`).toString("base64")}`;
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/rename`, {
        method: "POST",
        headers,
        body: JSON.stringify({ filePath, name }),
        signal: AbortSignal.timeout(5000),
      });
      const data: any = await response.json().catch(() => ({}));
      if (!response.ok || !data?.success) throw new Error(data?.error || "owner_unavailable");
      return sanitizeSessionName(data.name) || name;
    } catch (error: any) {
      if (error?.message && error.message !== "owner_unavailable") {
        console.warn(`[Mirror] Live session rename proxy failed on port ${port}: ${error.message}`);
      }
      throw new Error("owner_unavailable");
    }
  }

  async function renameSessionFile(
    filePath: string,
    rawName: string,
    ownerRequest = false,
  ): Promise<{ name: string; live: boolean; ownerPid?: number }> {
    const name = sanitizeSessionName(rawName);
    if (!name) throw new Error("empty");

    const currentFile = latestCtx?.sessionManager.getSessionFile();
    if (runtimeActive && sessionPathsEqual(currentFile, filePath)) {
      pi.setSessionName(name);
      if (pi.getSessionName() !== name) throw new Error("rename_verify_failed");
      flushSessionFile(filePath);
      const verified = inspectSessionFileTail(filePath).name;
      if (verified !== name) throw new Error("rename_verify_failed");
      rememberCurrentSessionName(filePath, name);
      return { name, live: true, ownerPid: process.pid };
    }

    // Never append behind another live SessionManager's back. Its in-memory
    // leaf would not include the rename and a later rewrite could discard it.
    if (ownerRequest) throw new Error("owner_mismatch");

    const owner = getRunningInstances().find((instance) =>
      instance.pid !== process.pid && sessionPathsEqual(instance.sessionFile, filePath)
    );
    if (owner) {
      const saved = await proxyRenameToOwner(owner.port, filePath, name);
      if (readLatestSessionName(filePath) !== saved) throw new Error("rename_verify_failed");
      return { name: saved, live: true, ownerPid: owner.pid };
    }

    appendSessionInfoToFile(filePath, name);
    return { name, live: false };
  }

  pi.registerCommand("tau-new", {
    description: "Create a new Pi session selected from Tau",
    handler: async (_args, ctx) => {
      try {
        await ctx.waitForIdle();
        await ctx.newSession();
      } catch (e: any) {
        console.error("[Mirror] New session failed:", e?.message || e);
        ctx.ui.notify(`Tau 新建会话失败：${e?.message || e}`, "error");
      }
    },
  });

  // Fork the session before a chosen user message (same switch path as
  // /tau-resume: only a command context may replace the session).
  pi.registerCommand("tau-fork", {
    description: "Fork the Pi session at a message selected from Tau",
    handler: async (args, ctx) => {
      const entryId = args.trim();
      if (!entryId) return;
      try {
        await ctx.waitForIdle();
        await ctx.fork(entryId, { position: "before" });
      } catch (e: any) {
        console.error("[Mirror] Fork failed:", e?.message || e);
        ctx.ui.notify(`Tau 分叉会话失败：${e?.message || e}`, "error");
      }
    },
  });

  // Move within the session's tree: to just before a user message (so it can
  // be edited and sent again as a new branch of the same session), or to the
  // end of another branch. Pi does the move; the page learns the new path
  // from the snapshot sent when Pi reports it.
  pi.registerCommand("tau-branch", {
    description: "Move to another point of this session's tree, chosen in Tau",
    handler: async (args, ctx) => {
      const entryId = args.trim();
      if (!entryId) return;
      try {
        await ctx.waitForIdle();
        await ctx.navigateTree(entryId, { summarize: false });
      } catch (e: any) {
        console.error("[Mirror] Branch navigation failed:", e?.message || e);
        ctx.ui.notify(`Tau: could not move within the session: ${e?.message || e}`, "error");
        broadcast({ type: "event", event: { type: "branch_failed", error: String(e?.message || e) } });
      }
    },
  });

  // Also covers /tree used in the terminal: the page follows.
  pi.on("session_tree" as any, async (_event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    branchCache = null;
    broadcastSessionSnapshot(ctx);
  });

  // Session replacement is available only on a command context. The browser
  // asks the event context to queue this command, then reconnects after Pi has
  // rebound the selected historical session.
  pi.registerCommand("tau-rollover", {
    description: "Continue this session in a fresh file from the latest compaction (the old file is kept)",
    handler: async (_args, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile || !fs.existsSync(sessionFile)) {
        ctx.ui.notify("Tau：当前会话还没有写入文件，无需续接", "warning");
        return;
      }
      try {
        await ctx.waitForIdle();
        const result: any = rolloverSession(sessionFile, { name: pi.getSessionName() || null });
        if (!result.ok) {
          const reasons: Record<string, string> = {
            "no-compaction": "最近的记录里没有压缩点。先执行一次 /compact，再续接。",
            "branched": "当前分支不经过最近一次压缩，无法安全地从那里截断。",
            "kept-entry-not-found": "找不到压缩保留的起始记录。",
            "not-a-session": "会话文件格式无法识别。",
          };
          ctx.ui.notify(`Tau 无法续接：${reasons[result.reason] || result.reason}`, "warning");
          return;
        }
        await ctx.switchSession(result.file);
        const megabytes = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / 1048576).toFixed(bytes >= 100 * 1048576 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
        ctx.ui.notify(`Tau 已续接到新的会话文件：${megabytes(result.originalBytes)} → ${megabytes(result.keptBytes)}。原文件保持不变，向上滚动仍可看到之前的记录。`, "info");
      } catch (e: any) {
        console.error("[Mirror] Rollover failed:", e?.message || e);
        ctx.ui.notify(`Tau 续接失败：${e?.message || e}`, "error");
      }
    },
  });

  pi.registerCommand("tau-resume", {
    description: "Resume a Pi session selected from Tau",
    handler: async (args, ctx) => {
      let decoded = "";
      try {
        decoded = Buffer.from(args.trim(), "base64url").toString("utf8");
      } catch {}
      const sessionPath = resolveAllowedSessionPath(decoded);
      if (!sessionPath) {
        ctx.ui.notify("Tau 无法继续该会话：会话路径无效", "error");
        return;
      }
      try {
        await ctx.waitForIdle();
        await ctx.switchSession(sessionPath);
      } catch (e: any) {
        console.error("[Mirror] Session switch failed:", e?.message || e);
        ctx.ui.notify(`Tau 切换会话失败：${e?.message || e}`, "error");
      }
    },
  });

  let server: http.Server | null = null;
  let wss: WebSocketServer | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  const clients = new Set<WebSocket>();

  // Store latest context reference for use in command handlers. Session-bound
  // API calls must stop as soon as Pi begins replacing/reloading the session;
  // callbacks from closing sockets can otherwise outlive this extension ctx.
  let latestCtx: ExtensionContext | null = null;
  let runtimeActive = true;
  let runtimeGeneration = 0;

  // Provider metadata is intentionally fetched only for providers explicitly
  // opted in here. This avoids silently calling every configured endpoint when
  // a browser opens Tau. Credentials are resolved by Pi and never sent to the UI.
  const LIVE_MODEL_METADATA_PROVIDERS = new Set<string>();
  // Providers whose /v1/models response is the authoritative model list.
  // Tau re-fetches it on refresh, registers discovered models back into Pi, and
  // drops stale entries so the web list follows the relay exactly.
  // Custom providers from models.json are included automatically so /CN models
  // and newly added relays stay selectable without editing this set.
  const LIVE_MODEL_SYNC_ALWAYS = new Set(["newapi-futureppo", "ccswitch-cl"]);
  const MANUAL_MODEL_PROVIDERS = new Set(["tavern-openai", "newapi-zhyxulei"]);

  function getLiveSyncProviders(): Set<string> {
    const file = readModelsFile();
    const ids = new Set<string>(LIVE_MODEL_SYNC_ALWAYS);
    for (const [id, cfg] of Object.entries(file.providers || {})) {
      if (MANUAL_MODEL_PROVIDERS.has(id)) continue;
      if (isRelayProvider(id, cfg)) ids.add(id);
    }
    return ids;
  }
  const providerMetadataCache = new Map<string, { fetchedAt: number; models: Map<string, any>; error?: string }>();
  const PROVIDER_METADATA_TTL = 5 * 60 * 1000;

  function readPositiveNumber(value: unknown): number | undefined {
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  function firstPositive(...values: unknown[]): number | undefined {
    for (const value of values) {
      const parsed = readPositiveNumber(value);
      if (parsed) return parsed;
    }
    return undefined;
  }

  // Leftover numbers Tau used to invent. Never treat these as a user choice
  // when a real official or relay value exists.
  const INVENTED_CONTEXT_DEFAULTS = new Set([128000, 16384, 258000, 1000000]);

  type ModelInputType = "text" | "image";
  type OfficialModelInfo = {
    contextWindow?: number;
    maxTokens?: number;
    name?: string;
    reasoning?: boolean;
    input?: ModelInputType[];
  };
  let officialCatalog: Map<string, OfficialModelInfo[]> | null = null;
  const OFFICIAL_PRIMARY_FILES = [
    "openai.json", "openai-codex.json", "anthropic.json", "google.json", "google-vertex.json",
    "xai.json", "deepseek.json", "mistral.json", "groq.json", "moonshotai.json", "moonshotai-cn.json",
    "minimax.json", "minimax-cn.json", "zai.json", "zai-coding-cn.json", "kimi-coding.json", "xiaomi.json",
  ];
  const GENERIC_MODEL_IDS = new Set([
    "auto", "default", "latest", "chat", "image", "video", "embedding", "moderation", "router",
  ]);

  function isDistinctiveModelId(id: string): boolean {
    const value = String(id || "").toLowerCase();
    if (!value || GENERIC_MODEL_IDS.has(value)) return false;
    return /\d/.test(value) || value.length >= 10;
  }

  function loadOfficialCatalog(): Map<string, OfficialModelInfo> {
    if (officialCatalog) return officialCatalog;
    officialCatalog = new Map();
    const dirs: string[] = [];
    try {
      const pkg = require.resolve("@earendil-works/pi-ai/package.json");
      dirs.push(path.join(path.dirname(pkg), "dist", "providers", "data"));
    } catch {}
    try {
      const pkg = require.resolve("@earendil-works/pi-coding-agent/package.json");
      dirs.push(path.join(path.dirname(pkg), "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"));
    } catch {}
    dirs.push(path.join(USER_HOME, "AppData", "Roaming", "npm", "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"));
    const dir = dirs.find((item) => fs.existsSync(item));
    if (!dir) return officialCatalog;
    // Only vendor catalogs. Skip aggregator dumps (OpenRouter / Vercel / Cloudflare)
    // so first paint does not parse 200KB+ of someone else's model list.
    const files = OFFICIAL_PRIMARY_FILES.filter((file) => fs.existsSync(path.join(dir, file)));
    for (const file of files) {
      const primary = true;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        const walk = (node: any) => {
          if (!node || typeof node !== "object") return;
          if (typeof node.id === "string" && (node.contextWindow || node.context_window)) {
            const rec: OfficialModelInfo = {
              contextWindow: readPositiveNumber(node.contextWindow ?? node.context_window),
              maxTokens: readPositiveNumber(node.maxTokens ?? node.max_tokens),
              name: node.name,
              reasoning: typeof node.reasoning === "boolean" ? node.reasoning : undefined,
              input: normalizeModelInput(node.input),
            };
            const id = String(node.id);
            const addKey = (key: string) => {
              if (!key || GENERIC_MODEL_IDS.has(key.toLowerCase())) return;
              const lower = key.toLowerCase();
              const current = officialCatalog!.get(lower) || [];
              // The same ID may exist under several official APIs (for example
              // OpenAI and Codex). Keep all records and union capabilities.
              if (!current.includes(rec)) current.push(rec);
              officialCatalog!.set(lower, current);
            };
            addKey(id);
            const last = id.split(/[\/:]/).filter(Boolean).pop() || "";
            if (last && last !== id && isDistinctiveModelId(last) && (primary || last === id)) addKey(last);
            return;
          }
          for (const value of Object.values(node)) walk(value);
        };
        walk(data);
      } catch {}
    }
    return officialCatalog;
  }

  function officialIdCandidates(modelId: string): string[] {
    const raw = normalizeModelId(modelId);
    const out: string[] = [];
    const add = (value: string) => {
      if (value && !out.includes(value)) out.push(value);
    };
    add(raw);
    const trimmed = raw.replace(/^\/+/, "");
    add(trimmed);
    const parts = trimmed.split(/[\/:]/).filter(Boolean);
    const last = parts[parts.length - 1] || trimmed;
    if (parts.length > 1 && isDistinctiveModelId(last)) add(last);
    const strippedNone = last.replace(/-thinking-none$/i, "");
    const strippedThinking = last.replace(/-thinking(-[a-z0-9]+)?$/i, "");
    if (strippedNone !== last && isDistinctiveModelId(strippedNone)) add(strippedNone);
    if (strippedThinking !== last && isDistinctiveModelId(strippedThinking)) add(strippedThinking);
    return out;
  }

  function lookupOfficialModel(modelId: string): OfficialModelInfo | undefined {
    const catalog = loadOfficialCatalog();
    for (const key of officialIdCandidates(modelId)) {
      const hits = catalog.get(key.toLowerCase());
      if (!hits?.length) continue;
      const first = hits[0];
      return {
        contextWindow: first.contextWindow,
        maxTokens: first.maxTokens,
        name: first.name,
        reasoning: hits.some((item) => item.reasoning === true)
          ? true
          : hits.every((item) => item.reasoning === false)
            ? false
            : first.reasoning,
        input: hits.some((item) => item.input?.includes("image"))
          ? ["text", "image"]
          : first.input,
      };
    }
    return undefined;
  }

  function fileModelEntry(provider: string, modelId: string): any | undefined {
    const cfg = readModelsFile().providers?.[provider];
    if (!cfg) return undefined;
    const id = normalizeModelId(modelId);
    const models = Array.isArray(cfg.models) ? cfg.models : [];
    const direct = models.find((item: any) => normalizeModelId(item?.id) === id);
    if (direct) return direct;
    const overrides = cfg.modelOverrides && typeof cfg.modelOverrides === "object" ? cfg.modelOverrides : {};
    if (overrides[id] || overrides[modelId]) return { id, ...(overrides[id] || overrides[modelId]), fromOverride: true };
    return undefined;
  }

  function resolveModelContext(modelId: string, existing: any, upstream: any, error?: string) {
    const official = lookupOfficialModel(modelId);
    const officialContextWindow = official?.contextWindow;
    const providerContextWindow = upstreamContextWindow(upstream);
    const configured = readPositiveNumber(existing?.contextWindow);
    const markedCustom = !!(existing?.contextCustom && configured);
    const implicitCustom = !!(configured && officialContextWindow && configured !== officialContextWindow && !INVENTED_CONTEXT_DEFAULTS.has(configured));
    const customContextWindow = markedCustom || implicitCustom ? configured : undefined;

    if (customContextWindow) {
      return {
        contextWindow: customContextWindow,
        contextSource: "custom",
        customContextWindow,
        providerContextWindow,
        officialContextWindow,
      };
    }
    if (providerContextWindow) {
      return {
        contextWindow: providerContextWindow,
        contextSource: "provider",
        customContextWindow: undefined,
        providerContextWindow,
        officialContextWindow,
      };
    }
    if (officialContextWindow) {
      return {
        contextWindow: officialContextWindow,
        contextSource: "official",
        customContextWindow: undefined,
        providerContextWindow,
        officialContextWindow,
      };
    }
    if (configured && !INVENTED_CONTEXT_DEFAULTS.has(configured)) {
      return {
        contextWindow: configured,
        contextSource: "config",
        customContextWindow: undefined,
        providerContextWindow,
        officialContextWindow,
      };
    }
    return {
      contextWindow: undefined,
      contextSource: error ? "unknown-error" : "unknown",
      customContextWindow: undefined,
      providerContextWindow,
      officialContextWindow,
    };
  }

  function upstreamContextWindow(model: any): number | undefined {
    if (!model || typeof model !== "object") return undefined;
    return firstPositive(
      model.context_window,
      model.contextWindow,
      model.context_length,
      model.contextLength,
      model.max_context_length,
      model.max_model_len,
      model.max_input_tokens,
      model.input_token_limit,
      model.n_ctx,
      model.max_position_embeddings,
      model?.info?.context_length,
      model?.info?.context_window,
      model?.meta?.context_length,
      model?.capabilities?.context_window,
    );
  }

  function upstreamMaxTokens(model: any): number | undefined {
    if (!model || typeof model !== "object") return undefined;
    return firstPositive(
      model.max_output_tokens,
      model.maxOutputTokens,
      model.max_completion_tokens,
      model.max_tokens,
      model.maxTokens,
      model?.info?.max_tokens,
    );
  }

  function upstreamReasoning(model: any): boolean | undefined {
    if (!model || typeof model !== "object") return undefined;
    if (typeof model.reasoning === "boolean") return model.reasoning;
    if (typeof model.supports_reasoning === "boolean") return model.supports_reasoning;
    if (typeof model.thinking === "boolean") return model.thinking;
    return undefined;
  }

  function normalizeModelInput(raw: any): ModelInputType[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const values = raw.map((item: any) => String(item).toLowerCase());
    const input: ModelInputType[] = [];
    if (values.some((item: string) => item.includes("text"))) input.push("text");
    if (values.some((item: string) => item.includes("image") || item.includes("vision"))) input.push("image");
    return input.length > 0 ? input : undefined;
  }

  function capabilityFlag(value: any): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.toLowerCase();
      if (["true", "yes", "supported", "enabled", "available"].includes(normalized)) return true;
      if (["false", "no", "unsupported", "disabled", "unavailable"].includes(normalized)) return false;
    }
    if (value && typeof value === "object") {
      return capabilityFlag(value.supported ?? value.enabled ?? value.available);
    }
    return undefined;
  }

  function upstreamImageSupport(model: any): boolean | undefined {
    if (!model || typeof model !== "object") return undefined;
    const input = normalizeModelInput(
      model.input ?? model.input_modalities ?? model.modalities?.input ?? model.architecture?.input_modalities,
    );

    const explicit = [
      model.supports_images,
      model.supports_image,
      model.supports_vision,
      model.vision,
      model.capabilities?.image,
      model.capabilities?.vision,
      model.capabilities?.image_input,
      model.features?.vision,
    ];
    for (const value of explicit) {
      const flag = capabilityFlag(value);
      if (flag !== undefined) return flag;
    }
    if (input?.includes("image")) return true;
    // A provider returning only ["text"] is not an explicit denial. Many
    // OpenAI-compatible /models endpoints expose an incomplete modality list.
    return undefined;
  }

  function inferredModelInput(modelId: string): ModelInputType[] | undefined {
    const id = normalizeModelId(modelId).toLowerCase();
    const last = id.split(/[\/:]/).filter(Boolean).pop() || id;
    if (/embedding|moderation|rerank|speech|tts|transcri|audio-only/.test(last)) return undefined;
    const multimodal =
      /(?:^|[-_.])(vision|vl)(?:$|[-_.])/.test(last) ||
      /^gemini-/.test(last) ||
      /^claude-(?:3|4|5|haiku|sonnet|opus|fable)/.test(last) ||
      /^gpt-(?:4o|4\.1|5(?:[.-]|$))/.test(last) ||
      /^grok-(?:4|5)(?:[.-]|$)/.test(last) ||
      /^kimi-k(?:2\.[5-9]|[3-9])(?:[.-]|$)/.test(last) ||
      /^glm-(?:4v|5v)/.test(last) ||
      /^qwen(?:2|3)?(?:[.-])?vl(?:[.-]|$)/.test(last);
    return multimodal ? ["text", "image"] : undefined;
  }

  function resolveModelInput(modelId: string, existing: any, upstream: any): ModelInputType[] {
    const configured = normalizeModelInput(existing?.input);
    if ((existing?.inputCustom === true || existing?.inputProviderExplicit === true) && configured) return configured;

    const explicitUpstream = upstreamImageSupport(upstream);
    if (explicitUpstream === false) return ["text"];

    const official = lookupOfficialModel(modelId)?.input;
    const inferred = inferredModelInput(modelId);
    const supportsImage =
      explicitUpstream === true ||
      configured?.includes("image") === true ||
      official?.includes("image") === true ||
      inferred?.includes("image") === true;
    return supportsImage ? ["text", "image"] : ["text"];
  }

  async function fetchProviderModelMetadata(ctx: ExtensionContext, provider: string, sampleModel: any, force = false) {
    const cached = providerMetadataCache.get(provider);
    if (!force && cached && Date.now() - cached.fetchedAt < PROVIDER_METADATA_TTL) return cached;

    try {
      const fileCfg = readModelsFile().providers?.[provider] || {};
      let baseUrl = "";
      let apiKey = "";
      let headers: Record<string, string> = { Accept: "application/json" };

      if (sampleModel) {
        try {
          const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(sampleModel);
          if (resolved.ok) {
            baseUrl = String(resolved.baseUrl || sampleModel.baseUrl || "");
            apiKey = resolved.apiKey || "";
            headers = { ...headers, ...(resolved.headers || {}) };
          }
        } catch {}
      }
      if (!baseUrl) baseUrl = String(fileCfg.baseUrl || sampleModel?.baseUrl || "");
      if (!apiKey) apiKey = resolveConfiguredApiKey(fileCfg.apiKey);
      if (fileCfg.headers && typeof fileCfg.headers === "object") {
        headers = { ...headers, ...fileCfg.headers };
      }
      baseUrl = baseUrl.replace(/\/+$/, "");
      if (!baseUrl) throw new Error("供应商没有配置 API 地址");
      if (apiKey && !headers.Authorization && !headers.authorization) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const records = await fetchRelayModelRecords(baseUrl, apiKey, headers);
      const result = {
        fetchedAt: Date.now(),
        models: new Map(records.map((item) => [item.id, item.raw])),
      };
      providerMetadataCache.set(provider, result);
      return result;
    } catch (e: any) {
      // Keep the error concise and secret-free. Never include headers or command output.
      const result = {
        fetchedAt: Date.now(),
        models: new Map<string, any>(),
        error: e?.name === "AbortError" ? "供应商模型接口超时" : (e?.message || "供应商模型接口不可用"),
      };
      providerMetadataCache.set(provider, result);
      return result;
    }
  }

  function liveModelConfig(id: string, existing: any, upstream: any, error?: string) {
    const official = lookupOfficialModel(id);
    const resolved = resolveModelContext(id, existing, upstream, error);
    const maxTokens = upstreamMaxTokens(upstream) || official?.maxTokens || existing?.maxTokens;
    return {
      id,
      name: existing?.name || official?.name || String(upstream?.name || id),
      reasoning: upstreamReasoning(upstream) ?? existing?.reasoning ?? official?.reasoning ?? true,
      input: resolveModelInput(id, existing, upstream),
      cost: existing?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(resolved.contextWindow ? { contextWindow: resolved.contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      contextSource: resolved.contextSource,
      customContextWindow: resolved.customContextWindow,
      providerContextWindow: resolved.providerContextWindow,
      officialContextWindow: resolved.officialContextWindow,
    };
  }

  function markActiveRuntimeModel(models: any[], ctx: ExtensionContext) {
    const active = ctx.model;
    if (!active) return models;
    return models.map((model: any) => {
      if (model.provider !== active.provider || normalizeModelId(model.id) !== normalizeModelId(active.id)) return model;
      const runtimeWindow = readPositiveNumber(active.contextWindow);
      const listedWindow = readPositiveNumber(model.contextWindow);
      if (!runtimeWindow) return model;
      return {
        ...model,
        contextWindow: runtimeWindow,
        contextSource: "runtime",
        configuredContextWindow: listedWindow && listedWindow !== runtimeWindow ? listedWindow : undefined,
      };
    });
  }

  function toPiModelConfig(model: any) {
    const official = lookupOfficialModel(model.id);
    return {
      id: normalizeModelId(model.id),
      name: model.name || official?.name || normalizeModelId(model.id),
      reasoning: model.reasoning ?? official?.reasoning ?? true,
      input: resolveModelInput(model.id, model, null),
      cost: model.cost || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: readPositiveNumber(model.contextWindow) || official?.contextWindow || 128000,
      maxTokens: readPositiveNumber(model.maxTokens) || official?.maxTokens || 16384,
      ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
      ...(model.samplingParams ? { samplingParams: model.samplingParams } : {}),
      ...(model.headers ? { headers: model.headers } : {}),
      ...(model.compat ? { compat: model.compat } : {}),
    };
  }

  function repairSavedModelCapabilities(): void {
    const file = readModelsFile();
    const changedProviders: Array<[string, any]> = [];
    let changed = false;
    for (const [provider, cfg] of Object.entries(file.providers || {})) {
      if (!cfg || !Array.isArray(cfg.models)) continue;
      let providerChanged = false;
      for (const model of cfg.models) {
        if (!model?.id) continue;
        const resolvedInput = resolveModelInput(model.id, model, null);
        const currentInput = normalizeModelInput(model.input) || [];
        if (JSON.stringify(currentInput) === JSON.stringify(resolvedInput)) continue;
        model.input = resolvedInput;
        providerChanged = true;
        changed = true;
      }
      if (providerChanged) changedProviders.push([provider, cfg]);
    }
    if (!changed) return;

    writeModelsFile(file);
    for (const [provider, cfg] of changedProviders) {
      try {
        pi.registerProvider(provider, {
          name: cfg.name || provider,
          baseUrl: cfg.baseUrl,
          api: normalizeRelayApi(cfg.baseUrl, cfg.api),
          apiKey: cfg.apiKey,
          authHeader: cfg.authHeader !== false,
          compat: defaultRelayCompat(cfg.baseUrl, cfg.api, cfg.compat),
          headers: cfg.headers,
          models: cfg.models.filter((model: any) => model?.id).map(toPiModelConfig),
        });
      } catch (error: any) {
        console.warn(`[Mirror] Could not apply repaired capabilities for ${provider}: ${error?.message || error}`);
      }
    }
    console.log(`[Mirror] Repaired model capabilities for ${changedProviders.length} provider(s)`);
  }

  repairSavedModelCapabilities();

  // Full model-list sync for providers: fetch /v1/models, register the
  // discovered models into Pi so they stay selectable, then return a display
  // list that exactly mirrors the provider (adds new, removes stale).
  async function syncOneLiveProvider(
    ctx: ExtensionContext,
    provider: string,
    models: any[],
    file: { providers: Record<string, any> },
    force: boolean,
  ): Promise<any[]> {
    try {
      const cfg = file.providers?.[provider] || {};
      const sample = models.find((model) => model.provider === provider) || (cfg.models?.[0]
        ? { provider, id: normalizeModelId(cfg.models[0].id), baseUrl: cfg.baseUrl }
        : { provider, id: "default", baseUrl: cfg.baseUrl });

      const meta = await fetchProviderModelMetadata(ctx, provider, sample, force);
      const providerModels = models.filter((model) => model.provider === provider);
      if (meta.models.size === 0) {
        const fallback = providerModels.length > 0
          ? providerModels
          : (cfg.models || []).map((model: any) => ({
              provider,
              id: normalizeModelId(model.id),
              name: model.name || normalizeModelId(model.id),
              reasoning: model.reasoning,
              input: model.input,
              contextWindow: model.contextWindow,
              maxTokens: model.maxTokens,
            }));
        return fallback.filter((model: any) => model.id).map((model: any) => {
          const fileEntry = fileModelEntry(provider, model.id) || model;
          const resolved = resolveModelContext(model.id, fileEntry, null, meta.error);
          return {
            ...model,
            ...resolved,
            input: resolveModelInput(model.id, fileEntry, null),
            providerMetadataError: meta.error,
            providerMetadataCheckedAt: meta.fetchedAt,
          };
        });
      }

      const existingById = new Map(providerModels.map((model) => [normalizeModelId(model.id), model]));
      const configs = [...meta.models.entries()].map(([id, upstream]) => {
        const fileEntry = fileModelEntry(provider, id) || existingById.get(id);
        return liveModelConfig(id, fileEntry, upstream);
      });
      try {
        if (providerModels.length > 0) {
          pi.registerProvider(provider, {
            api: normalizeRelayApi(cfg.baseUrl, cfg.api),
            compat: defaultRelayCompat(cfg.baseUrl, cfg.api, cfg.compat),
            models: configs.map(toPiModelConfig),
          });
        } else {
          pi.registerProvider(provider, {
            name: cfg.name || provider,
            baseUrl: cfg.baseUrl,
            api: normalizeRelayApi(cfg.baseUrl, cfg.api),
            apiKey: cfg.apiKey,
            authHeader: cfg.authHeader !== false,
            compat: defaultRelayCompat(cfg.baseUrl, cfg.api, cfg.compat),
            headers: cfg.headers,
            models: configs.map(toPiModelConfig),
          });
        }
      } catch (e: any) {
        console.warn(`[Mirror] Could not register live models for ${provider}: ${e?.message || e}`);
      }

      return [...meta.models.entries()].map(([id, upstream]) => {
        const existing = existingById.get(id);
        const fileEntry = fileModelEntry(provider, id) || existing;
        const config = liveModelConfig(id, fileEntry, upstream);
        return {
          ...(existing || {}),
          ...config,
          provider,
          providerMetadataCheckedAt: meta.fetchedAt,
          providerMetadataError: meta.error,
        };
      });
    } catch (e: any) {
      console.warn(`[Mirror] Live sync failed for ${provider}: ${e?.message || e}`);
      return models.filter((model) => model.provider === provider);
    }
  }

  async function syncLiveModels(ctx: ExtensionContext, models: any[], force = false) {
    const liveSyncProviders = getLiveSyncProviders();
    const file = readModelsFile();
    const syncProviders = [...liveSyncProviders];
    const localOnly = models.filter((model) => !liveSyncProviders.has(model.provider));
    const chunks = await Promise.all(
      syncProviders.map((provider) => syncOneLiveProvider(ctx, provider, models, file, force)),
    );
    return [...localOnly, ...chunks.flat()];
  }

  async function enrichModelsWithProviderMetadata(ctx: ExtensionContext, models: any[], force = false) {
    const byProvider = new Map<string, any[]>();
    for (const model of models) {
      if (!LIVE_MODEL_METADATA_PROVIDERS.has(model.provider)) continue;
      if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
      byProvider.get(model.provider)!.push(model);
    }

    const metadata = new Map<string, Awaited<ReturnType<typeof fetchProviderModelMetadata>>>();
    await Promise.all([...byProvider.entries()].map(async ([provider, providerModels]) => {
      metadata.set(provider, await fetchProviderModelMetadata(ctx, provider, providerModels[0], force));
    }));

    return models.map((model: any) => {
      if (getLiveSyncProviders().has(model.provider)) return model;
      const fileEntry = fileModelEntry(model.provider, model.id);
      const providerResult = LIVE_MODEL_METADATA_PROVIDERS.has(model.provider)
        ? metadata.get(model.provider)
        : undefined;
      const upstream = providerResult?.models.get(String(model.id));
      const resolved = resolveModelContext(
        model.id,
        fileEntry || model,
        upstream,
        providerResult?.error,
      );
      const input = resolveModelInput(model.id, fileEntry || model, upstream);
      if (!LIVE_MODEL_METADATA_PROVIDERS.has(model.provider) && !fileEntry && !resolved.officialContextWindow) {
        return { ...model, ...resolved, input, contextSource: resolved.contextWindow ? "pi-registry" : resolved.contextSource };
      }
      return {
        ...model,
        ...resolved,
        input,
        providerMetadataCheckedAt: providerResult?.fetchedAt,
        providerMetadataError: providerResult?.error,
      };
    });
  }

  let tokenSaverEnabled = false;
  let tokenSaverPreviousThinking = "medium";
  let autoCompactionEnabled = true;
  function readAutoCompactionSetting() {
    try {
      const settingsPath = agentSettingsPath();
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      autoCompactionEnabled = settings?.compaction?.enabled !== false;
    } catch {
      autoCompactionEnabled = true;
    }
    return autoCompactionEnabled;
  }
  readAutoCompactionSetting();
  type MirrorWorkPhase = "idle" | "starting" | "thinking" | "writing" | "tool" | "compacting";
  type CompactionReason = "manual" | "threshold" | "overflow";
  type CompactionStage = "starting" | "summarizing" | "finalizing" | "awaiting_usage" | "completed" | "failed" | "cancelled";
  let compactionSequence = 0;
  let compactionState: {
    active: boolean;
    operationId: number;
    reason: CompactionReason;
    stage: CompactionStage;
    willRetry: boolean;
    startedAt: number;
    stageStartedAt: number;
    updatedAt: number;
    error: string;
    tokensBefore: number | null;
    continuityAnchors: number;
    estimatedTokensAfter: number | null;
    awaitingFreshUsage: boolean;
    contextWindow: number;
  } = {
    active: false,
    operationId: 0,
    reason: "manual",
    stage: "completed",
    willRetry: false,
    startedAt: 0,
    stageStartedAt: 0,
    updatedAt: Date.now(),
    error: "",
    tokensBefore: null,
    continuityAnchors: 0,
    estimatedTokensAfter: null,
    awaitingFreshUsage: false,
    contextWindow: 0,
  };
  type QueuedPrompt = {
    id: string;
    sessionFile: string;
    message: string;
    images?: Array<{ type?: string; data: string; mimeType: string }>;
    // Other sessions attached with "#": already read and shortened.
    references?: SessionReference[];
    queuedAt: number;
  };

  // ── "#": another session as context ───────────────────────────────────
  // The transcript of the chosen session goes into this one as a custom
  // message just before the user's own, so the model reads it as background
  // and the page can show it as a small card instead of a wall of text.
  const SESSION_REF_TYPE = "tau-session-ref";
  const MAX_SESSION_REFERENCES = 5;
  const SESSION_REF_MAX_CHARS = Math.max(2_000, Math.min(200_000, Number(process.env.TAU_SESSION_REF_MAX_CHARS) || DEFAULT_REFERENCE_CHARS));
  type SessionReference = { content: string; details: { name: string; file: string; messages: number; truncated: boolean; chars: number } };

  async function readSessionReferences(requested: any, currentSessionFile: string): Promise<SessionReference[]> {
    const list = Array.isArray(requested) ? requested.slice(0, MAX_SESSION_REFERENCES) : [];
    const out: SessionReference[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      const filePath = resolveAllowedSessionPath(String(item?.filePath || ""));
      if (!filePath) throw new Error("A referenced session could not be found");
      if (sessionPathsEqual(filePath, currentSessionFile)) throw new Error("A session cannot reference itself");
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      const read = await readSessionForReference(filePath);
      const firstUser = read.entries.find((entry: any) => entry?.type === "message" && entry.message?.role === "user");
      const firstText = typeof firstUser?.message?.content === "string"
        ? firstUser.message.content
        : Array.isArray(firstUser?.message?.content) ? firstUser.message.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join(" ") : "";
      const name = String(read.name || sessionNameCache.get(sessionCacheKey(filePath))?.name || firstText || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const built = buildSessionReference(read.entries, { name, maxChars: SESSION_REF_MAX_CHARS, partial: read.partial });
      out.push({ content: built.text, details: { name: name || "untitled session", file: path.basename(filePath), messages: built.messages, truncated: built.truncated, chars: built.text.length } });
    }
    return out;
  }

  function sendSessionReferences(references: SessionReference[] | undefined, deliverAs?: "steer" | "followUp") {
    for (const reference of references || []) {
      pi.sendMessage({ customType: SESSION_REF_TYPE, content: reference.content, display: true, details: reference.details }, deliverAs ? { deliverAs } : undefined);
    }
  }
  let compactionPromptQueue: QueuedPrompt[] = [];
  let pendingPromptConfirmations: QueuedPrompt[] = [];
  const promptConfirmationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let compactionFinalizeTimer: ReturnType<typeof setTimeout> | null = null;
  let compactionFinalizeDetails: { reason?: unknown; willRetry?: unknown; error?: unknown; aborted?: unknown; summary?: unknown; estimatedTokensAfter?: unknown; tokensBefore?: unknown } | null = null;
  let contextUsageProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let continuityAnchor: { sessionFile: string; text: string; items: string[]; sourceCount: number } | null = null;

  let mirrorWorkState: {
    active: boolean;
    phase: MirrorWorkPhase;
    startedAt: number;
    updatedAt: number;
    toolName: string;
  } = { active: false, phase: "idle", startedAt: 0, updatedAt: Date.now(), toolName: "" };

  function setMirrorWorkState(active: boolean, phase: MirrorWorkPhase, toolName = "", notify = true) {
    const now = Date.now();
    const nextPhase: MirrorWorkPhase = active ? phase : "idle";
    const nextToolName = active && nextPhase === "tool" ? String(toolName || "") : "";
    const changed = mirrorWorkState.active !== active || mirrorWorkState.phase !== nextPhase || mirrorWorkState.toolName !== nextToolName;
    mirrorWorkState = {
      active,
      phase: nextPhase,
      startedAt: active ? (mirrorWorkState.active && mirrorWorkState.startedAt ? mirrorWorkState.startedAt : now) : 0,
      updatedAt: now,
      toolName: nextToolName,
    };
    if (notify && changed) broadcast({ type: "work_state", data: mirrorWorkState });
    return mirrorWorkState;
  }

  function getAuthoritativeWorkState(ctx?: ExtensionContext | null) {
    if (compactionState.active) {
      return setMirrorWorkState(true, "compacting", "", false);
    }
    if (!ctx || ctx.isIdle()) {
      if (mirrorWorkState.active) return setMirrorWorkState(false, "idle", "", false);
      return mirrorWorkState;
    }
    if (!mirrorWorkState.active) return setMirrorWorkState(true, "starting", "", false);
    return mirrorWorkState;
  }

  function publicCompactionState() {
    const { contextWindow: _contextWindow, ...publicState } = compactionState;
    return { ...publicState, queuedPrompts: compactionPromptQueue.length };
  }

  // Pi works this out by walking the whole conversation, which takes tens of
  // milliseconds at a hundred thousand entries and seconds at millions. Tau
  // asks on every snapshot and several times per turn, so the answer is kept
  // until the conversation moves: a new entry (the leaf changes), another
  // branch, another session or another model.
  let contextUsageMemo: { key: string; usage: any } | null = null;
  function piContextUsage(ctx?: ExtensionContext | null) {
    if (!ctx) return undefined;
    let key: string | null = null;
    try {
      const sessions = ctx.sessionManager;
      const model: any = ctx.model;
      key = [sessions.getSessionFile() || sessions.getSessionId(), sessions.getLeafId(), model?.provider, model?.id, model?.contextWindow].join("|");
    } catch {}
    if (key !== null && contextUsageMemo?.key === key) return contextUsageMemo.usage;
    const usage = ctx.getContextUsage();
    contextUsageMemo = key === null ? null : { key, usage };
    return usage;
  }

  function currentContextUsage(ctx?: ExtensionContext | null) {
    const usage = piContextUsage(ctx);
    const contextWindow = Number(usage?.contextWindow || compactionState.contextWindow || ctx?.model?.contextWindow) || 0;
    if (compactionState.active) {
      return { tokens: null, contextWindow, compacting: true };
    }
    if (compactionState.awaitingFreshUsage) {
      // Pi's getContextUsage() rejects pre-compaction assistant usage itself.
      // Therefore, the first numeric value after the compaction boundary is
      // already authoritative; publish it immediately instead of waiting for
      // the entire multi-turn agent/Plan task to reach agent_end.
      if (typeof usage?.tokens === "number") {
        compactionState.awaitingFreshUsage = false;
        compactionState.estimatedTokensAfter = null;
        setCompactionStage("completed", {}, false);
        return usage;
      }
      // The estimate remains available in compactionState for the lifecycle
      // row, but must not masquerade as live header/context usage. Pi has no
      // authoritative post-compaction count until a new assistant turn exists.
      // Pi can briefly retain the pre-compaction provider count. Mark it
      // explicitly unknown instead of presenting stale usage as current.
      return { tokens: null, contextWindow, awaitingFreshUsage: true };
    }
    if (typeof usage?.tokens === "number") {
      compactionState.estimatedTokensAfter = null;
      return usage;
    }
    return usage;
  }

  function broadcastCompactionState(eventType = "compaction_state", extra: Record<string, any> = {}) {
    broadcast({ type: eventType, ...publicCompactionState(), ...extra });
  }

  function scheduleFreshContextUsageProbe(ctx: ExtensionContext) {
    if (compactionState.active || !compactionState.awaitingFreshUsage) return;
    if (contextUsageProbeTimer) clearTimeout(contextUsageProbeTimer);
    const operationId = compactionState.operationId;
    const sessionFile = ctx.sessionManager.getSessionFile() || "";
    // Extension message_end handlers run just before Pi persists that message.
    // Probe on the next task so getContextUsage() can see the newly persisted
    // assistant turn, even while a long-running tool or Plan task continues.
    contextUsageProbeTimer = setTimeout(() => {
      contextUsageProbeTimer = null;
      if (!runtimeActive || compactionState.active || compactionState.operationId !== operationId) return;
      if ((latestCtx?.sessionManager.getSessionFile() || "") !== sessionFile) return;
      const usage = currentContextUsage(ctx);
      if (typeof usage?.tokens === "number" && !usage.estimatedAfterCompaction) {
        broadcastCompactionState();
        broadcast({ type: "context_usage", contextUsage: usage });
      }
    }, 0);
  }

  function messageTextForContinuity(message: any): string {
    if (typeof message?.content === "string") return message.content;
    if (!Array.isArray(message?.content)) return "";
    return message.content
      .filter((block: any) => block?.type === "text" && typeof block.text === "string")
      .map((block: any) => block.text)
      .join("");
  }

  function buildContinuityAnchor(event: any, ctx: ExtensionContext) {
    const preparation = event?.preparation;
    const candidates = [
      ...(Array.isArray(preparation?.messagesToSummarize) ? preparation.messagesToSummarize : []),
      ...(Array.isArray(preparation?.turnPrefixMessages) ? preparation.turnPrefixMessages : []),
    ].filter((message: any) => message?.role === "user");
    if (!candidates.length) return null;

    // This is deliberately a small safety net, not a second memory system. Keep
    // the latest substantial user instructions that are about to leave raw
    // context. Scale the cap with the active model while keeping it bounded.
    const contextWindow = Number(ctx.model?.contextWindow) || 128000;
    const charBudget = Math.max(1600, Math.min(6000, Math.round(contextWindow * 0.012)));
    const selected: string[] = [];
    let used = 0;
    for (let i = candidates.length - 1; i >= 0 && selected.length < 4; i--) {
      let text = messageTextForContinuity(candidates[i]).trim();
      if (text.length < 12) continue;
      // Never turn likely credentials into durable/injected context.
      text = text
        .split(/\r?\n/)
        .filter((line) => !/(api[-_ ]?key|password|passwd|secret|access[-_ ]?token|bearer\s+[a-z0-9._-]+)/i.test(line))
        .join("\n")
        .trim();
      if (!text) continue;
      const remaining = charBudget - used;
      if (remaining <= 0) break;
      if (text.length > remaining) text = `${text.slice(0, Math.max(0, remaining - 1)).trimEnd()}…`;
      if (!text || selected.includes(text)) continue;
      selected.unshift(text);
      used += text.length;
    }
    // Carry a few anchors from the previous boundary as a fallback if the
    // rolling summary later over-compresses them. Newer boundary items win.
    for (const oldText of continuityAnchor?.items || []) {
      if (selected.length >= 4 || selected.includes(oldText)) continue;
      const remaining = charBudget - used;
      if (remaining <= 0) break;
      const text = oldText.length > remaining ? `${oldText.slice(0, Math.max(0, remaining - 1)).trimEnd()}…` : oldText;
      if (!text) continue;
      selected.unshift(text);
      used += text.length;
    }
    if (!selected.length) return null;
    return {
      sessionFile: ctx.sessionManager.getSessionFile() || "",
      items: selected,
      sourceCount: selected.length,
      text: `## Tau continuity anchors\nThese are recent user instructions crossing the compaction boundary. Preserve their intent. If they conflict with newer user messages, the newer message wins.\n\n${selected.map((text, index) => `${index + 1}. ${text}`).join("\n\n")}`,
    };
  }

  function setCompactionStage(stage: CompactionStage, details: { tokensBefore?: unknown } = {}, notify = true) {
    const now = Date.now();
    if (compactionState.stage !== stage) compactionState.stageStartedAt = now;
    compactionState.stage = stage;
    compactionState.updatedAt = now;
    const tokensBefore = Number(details.tokensBefore);
    if (Number.isFinite(tokensBefore) && tokensBefore >= 0) compactionState.tokensBefore = tokensBefore;
    if (notify) broadcastCompactionState();
  }

  function startCompaction(reason: unknown, willRetry: unknown) {
    const wasActive = compactionState.active;
    if (compactionFinalizeTimer) {
      clearTimeout(compactionFinalizeTimer);
      compactionFinalizeTimer = null;
    }
    compactionFinalizeDetails = null;
    if (!compactionState.active) {
      compactionState = {
        active: true,
        operationId: ++compactionSequence,
        reason: (reason === "threshold" || reason === "overflow" ? reason : "manual") as CompactionReason,
        stage: "starting",
        willRetry: !!willRetry,
        startedAt: Date.now(),
        stageStartedAt: Date.now(),
        updatedAt: Date.now(),
        error: "",
        tokensBefore: null,
        continuityAnchors: 0,
        estimatedTokensAfter: null,
        awaitingFreshUsage: false,
        contextWindow: Number(latestCtx?.model?.contextWindow) || 0,
      };
    } else {
      compactionState.reason = (reason === "threshold" || reason === "overflow" ? reason : compactionState.reason) as CompactionReason;
      compactionState.willRetry = compactionState.willRetry || !!willRetry;
    }
    if (!wasActive) {
      safeRuntimeEmit("tau-plan-mode:compaction", {
        active: true,
        reason: compactionState.reason,
        willRetry: compactionState.willRetry,
      });
    }
    setMirrorWorkState(true, "compacting");
    broadcastCompactionState(wasActive ? "compaction_state" : "auto_compaction_start");
  }

  function buildPromptContent(prompt: QueuedPrompt): string | any[] {
    if (!prompt.images?.length) return prompt.message;
    const validMimes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
    const content: any[] = [{ type: "text", text: prompt.message || "(see attached image)" }];
    for (const image of prompt.images) {
      if (!image?.data || typeof image.data !== "string") continue;
      const data = image.data.includes(",") ? image.data.slice(image.data.indexOf(",") + 1) : image.data;
      content.push({
        type: "image",
        data,
        mimeType: validMimes.has(image.mimeType) ? image.mimeType : "image/png",
      });
    }
    return content.some((block) => block.type === "image") ? content : prompt.message;
  }

  function userMessageText(message: any): string {
    if (typeof message?.content === "string") return message.content;
    if (Array.isArray(message?.content)) {
      return message.content.filter((block: any) => block?.type === "text").map((block: any) => String(block.text || "")).join("\n");
    }
    return "";
  }

  function confirmQueuedPrompt(message: any) {
    if (message?.role !== "user" || pendingPromptConfirmations.length === 0) return;
    const text = userMessageText(message);
    const index = pendingPromptConfirmations.findIndex((prompt) => prompt.message === text);
    if (index < 0) return;
    const [prompt] = pendingPromptConfirmations.splice(index, 1);
    const timer = promptConfirmationTimers.get(prompt.id);
    if (timer) clearTimeout(timer);
    promptConfirmationTimers.delete(prompt.id);
    broadcast({ type: "queued_prompt_delivered", id: prompt.id, queuedPrompts: compactionPromptQueue.length });
  }

  async function deliverQueuedPrompt(prompt: QueuedPrompt) {
    const ctx = latestCtx;
    const currentSessionFile = ctx?.sessionManager.getSessionFile() || "";
    if (!ctx || prompt.sessionFile !== currentSessionFile) {
      broadcast({ type: "queued_prompt_failed", id: prompt.id, error: "The active session changed before this queued message could be delivered" });
      return;
    }
    const content = buildPromptContent(prompt);
    try {
      pendingPromptConfirmations.push(prompt);
      promptConfirmationTimers.set(prompt.id, setTimeout(() => {
        const index = pendingPromptConfirmations.findIndex((item) => item.id === prompt.id);
        if (index >= 0) pendingPromptConfirmations.splice(index, 1);
        promptConfirmationTimers.delete(prompt.id);
        broadcast({ type: "queued_prompt_failed", id: prompt.id, error: "Pi did not confirm the queued message" });
      }, 15000));
      if (!ctx.isIdle()) {
        sendSessionReferences(prompt.references, "followUp");
        pi.sendUserMessage(content as any, { deliverAs: "followUp" });
      } else {
        sendSessionReferences(prompt.references);
        pi.sendUserMessage(content as any);
      }
    } catch (error: any) {
      const index = pendingPromptConfirmations.findIndex((item) => item.id === prompt.id);
      if (index >= 0) pendingPromptConfirmations.splice(index, 1);
      const timer = promptConfirmationTimers.get(prompt.id);
      if (timer) clearTimeout(timer);
      promptConfirmationTimers.delete(prompt.id);
      broadcast({ type: "queued_prompt_failed", id: prompt.id, error: error?.message || String(error) });
    }
  }

  function flushCompactionPromptQueue() {
    if (compactionState.active || compactionPromptQueue.length === 0) return;
    // Start exactly one prompt. Once Pi becomes active, later prompts can be
    // queued as follow-ups; starting several idle prompts concurrently races
    // model/auth preflight inside Pi.
    const prompt = compactionPromptQueue.shift();
    if (prompt) void deliverQueuedPrompt(prompt);
    broadcastCompactionState();
  }

  function finishCompaction(details: { reason?: unknown; willRetry?: unknown; error?: unknown; aborted?: unknown; summary?: unknown; estimatedTokensAfter?: unknown; tokensBefore?: unknown } = {}) {
    if (!compactionState.active) return;
    const completed = {
      ...compactionState,
      active: false,
      reason: (details.reason === "threshold" || details.reason === "overflow" ? details.reason : compactionState.reason) as CompactionReason,
      willRetry: details.willRetry === undefined ? compactionState.willRetry : !!details.willRetry,
      error: String(compactionState.error || details.error || ""),
    };
    compactionState = completed;
    const ctx = latestCtx;
    const authoritativeUsage = piContextUsage(ctx);
    const estimatedTokensAfter = typeof details.estimatedTokensAfter === "number"
      ? details.estimatedTokensAfter
      : Number.NaN;
    const contextWindow = Number(authoritativeUsage?.contextWindow || ctx?.model?.contextWindow) || 0;
    compactionState.estimatedTokensAfter = Number.isFinite(estimatedTokensAfter) && estimatedTokensAfter >= 0 ? estimatedTokensAfter : null;
    compactionState.awaitingFreshUsage = !completed.error;
    compactionState.contextWindow = contextWindow;
    const reportedTokensBefore = Number(details.tokensBefore);
    if (Number.isFinite(reportedTokensBefore) && reportedTokensBefore >= 0) compactionState.tokensBefore = reportedTokensBefore;
    setCompactionStage(completed.error ? (details.aborted ? "cancelled" : "failed") : "awaiting_usage", {}, false);
    if (completed.error) {
      continuityAnchor = null;
      compactionState.continuityAnchors = 0;
    }
    const immediateUsage = completed.error
      ? authoritativeUsage
      : { tokens: null, contextWindow, awaitingFreshUsage: true };
    broadcastCompactionState("auto_compaction_end", {
      aborted: !!details.aborted,
      summary: details.summary,
      tokensBefore: Number(details.tokensBefore) || undefined,
      estimatedTokensAfter: Number.isFinite(estimatedTokensAfter) ? estimatedTokensAfter : undefined,
      contextUsage: immediateUsage,
    });
    safeRuntimeEmit("tau-plan-mode:compaction", {
      active: false,
      reason: completed.reason,
      willRetry: completed.willRetry,
      error: completed.error,
    });
    const continuing = (!!ctx && !ctx.isIdle()) || compactionPromptQueue.length > 0;
    setMirrorWorkState(continuing, continuing ? "starting" : "idle");
    flushCompactionPromptQueue();
  }

  function scheduleCompactionFinish(details: { reason?: unknown; willRetry?: unknown; error?: unknown; aborted?: unknown; summary?: unknown; estimatedTokensAfter?: unknown; tokensBefore?: unknown } = {}) {
    compactionFinalizeDetails = { ...(compactionFinalizeDetails || {}), ...details };
    if (compactionFinalizeTimer) clearTimeout(compactionFinalizeTimer);
    // session_compact and ctx.compact.onComplete can arrive in either order.
    // Coalesce both so richer callback data, especially the explicit estimate,
    // is not discarded by whichever lifecycle event arrives first.
    compactionFinalizeTimer = setTimeout(() => {
      const merged = compactionFinalizeDetails || {};
      compactionFinalizeTimer = null;
      compactionFinalizeDetails = null;
      finishCompaction(merged);
    }, 40);
  }

  function queuePromptDuringCompaction(command: any, ctx: ExtensionContext, references?: SessionReference[]) {
    const queued: QueuedPrompt = {
      id: String(command.clientMessageId || randomBytes(8).toString("hex")),
      sessionFile: ctx.sessionManager.getSessionFile() || "",
      message: String(command.message || ""),
      images: Array.isArray(command.images) ? command.images : undefined,
      references: references?.length ? references : undefined,
      queuedAt: Date.now(),
    };
    compactionPromptQueue.push(queued);
    broadcastCompactionState();
    return queued;
  }

  pi.on("agent_settled" as any, async (_event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    flushCompactionPromptQueue();
  });

  // HTTP RPC requests are handled concurrently. Serialize model changes so
  // two quick clicks cannot finish out of order and leave Pi on the older one.
  let modelChangeQueue: Promise<void> = Promise.resolve();

  async function waitForRuntimeIdle(ctx: ExtensionContext, timeoutMs = 10000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (runtimeActive && !ctx.isIdle() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return runtimeActive && ctx.isIdle();
  }

  async function setModelSerially(model: any): Promise<boolean> {
    const operation = modelChangeQueue.then(() => pi.setModel(model));
    modelChangeQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async function interruptForLiveControl(ctx: ExtensionContext, commandName: string) {
    const wasBusy = !ctx.isIdle();
    if (!wasBusy) return { wasBusy: false, planWasActive: false, error: "" };
    if (compactionState.active) {
      return { wasBusy: true, planWasActive: false, error: "Context compaction is in progress; wait for it to finish" };
    }

    // Resolve Plan ownership before aborting. The cached event-bus state can lag
    // by a tick, and aborting first lets Plan continuation race the control.
    const freshPlan = await requestPlanMode("get_state", {}, 800);
    if (freshPlan.available && !freshPlan.error) planModeState = freshPlan;
    const planWasActive = planModeState.enabled === true || planModeState.executing === true;
    if (planWasActive) {
      const paused = await requestPlanMode("pause_for_model_switch", {}, 1200);
      if (!paused.available || paused.error) {
        return { wasBusy: true, planWasActive, error: `Could not pause Plan Mode for ${commandName}: ${paused.error || "Plan Mode unavailable"}` };
      }
      planModeState = paused;
    }

    ctx.abort();
    if (!await waitForRuntimeIdle(ctx, 12000)) {
      if (planWasActive) await requestPlanMode("resume", {}, 2500);
      return { wasBusy: true, planWasActive, error: `Timed out waiting for the current response to stop before ${commandName}` };
    }
    return { wasBusy: true, planWasActive, error: "" };
  }

  async function resumePlanAfterLiveControl(planWasActive: boolean) {
    if (!planWasActive) return { resumedPlan: false, resumeWarning: "" };
    await new Promise((resolve) => setTimeout(resolve, 0));
    const resumed = await requestPlanMode("resume", {}, 2500);
    if (!resumed.available || resumed.error) {
      return { resumedPlan: false, resumeWarning: resumed.error || "Plan Mode unavailable" };
    }
    planModeState = resumed;
    return { resumedPlan: true, resumeWarning: "" };
  }

  // Pending authoritative Plan Mode requests. The plan extension replies on the
  // shared event bus with the same requestId; Tau never guesses the next state.
  const pendingPlanRequests = new Map<string, (state: any) => void>();

  // ═══════════════════════════════════════
  // Helper: send to one client
  // ═══════════════════════════════════════
  function sendTo(ws: WebSocket, data: any) {
    flushPendingDelta();
    if (ws.readyState === WebSocket.OPEN) {
      // Never drop command responses: callers are waiting for these IDs.
      ws.send(JSON.stringify(data));
    }
  }

  // ═══════════════════════════════════════
  // Helper: broadcast to all clients
  // ═══════════════════════════════════════
  // Streaming deltas arrive once per token. They are merged for a few
  // milliseconds and sent as one frame; every other broadcast flushes the
  // pending delta first, so ordering on the wire is unchanged.
  const DELTA_COALESCE_MS = 24;
  const COALESCED_DELTA_TYPES = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);
  let pendingDelta: { type: string; contentIndex: unknown; delta: string; rest: Record<string, any> } | null = null;
  let pendingDeltaTimer: NodeJS.Timeout | null = null;

  function flushPendingDelta() {
    if (pendingDeltaTimer) {
      clearTimeout(pendingDeltaTimer);
      pendingDeltaTimer = null;
    }
    if (!pendingDelta) return;
    const merged = { ...pendingDelta.rest, type: pendingDelta.type, contentIndex: pendingDelta.contentIndex, delta: pendingDelta.delta };
    pendingDelta = null;
    broadcastNow({ type: "event", event: { type: "message_update", assistantMessageEvent: merged } });
  }

  function broadcastMessageUpdate(assistantMessageEvent: any) {
    if (!assistantMessageEvent || typeof assistantMessageEvent !== "object") {
      broadcast({ type: "event", event: { type: "message_update", assistantMessageEvent } });
      return;
    }
    // `partial` repeats the whole accumulated message on every token. The
    // browser rebuilds the text from deltas, so sending it made streaming
    // cost grow with the square of the answer length. The end-of-block events
    // repeat the block's full text as well.
    const lean = leanAssistantEvent(assistantMessageEvent);
    if (!COALESCED_DELTA_TYPES.has(lean.type) || typeof lean.delta !== "string") {
      broadcast({ type: "event", event: { type: "message_update", assistantMessageEvent: lean } });
      return;
    }
    if (pendingDelta && (pendingDelta.type !== lean.type || pendingDelta.contentIndex !== lean.contentIndex)) {
      flushPendingDelta();
    }
    if (pendingDelta) {
      pendingDelta.delta += lean.delta;
    } else {
      const { type, contentIndex, delta, ...rest } = lean;
      pendingDelta = { type, contentIndex, delta, rest };
    }
    if (!pendingDeltaTimer) {
      pendingDeltaTimer = setTimeout(flushPendingDelta, DELTA_COALESCE_MS);
    }
  }

  function broadcast(data: any) {
    flushPendingDelta();
    broadcastNow(data);
  }

  function broadcastNow(data: any) {
    const json = JSON.stringify(data);
    const eventType = data?.type === "event" ? data.event?.type : data?.type;
    const droppable = eventType === "message_update" || eventType === "tool_execution_update";
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        // Only intermediate streaming frames may be dropped for a slow tab.
        // Lifecycle events and command/state messages must always arrive.
        if (droppable && (client as any).bufferedAmount > 4 * 1024 * 1024) continue;
        client.send(json);
      }
    }
  }

  function broadcastSessionSnapshot(ctx: ExtensionContext) {
    buildStateSnapshot(ctx).then((snapshot) => broadcast(snapshot)).catch((error) => {
      console.warn(`[Mirror] Could not broadcast session snapshot: ${error?.message || error}`);
    });
  }
  // connection/session changes because its startup broadcast may precede Tau's
  // listener. Control requests resolve only after an authoritative reply.
  let planModeState: any = { available: false, mode: "unavailable", enabled: false, executing: false, awaitingAction: false, todos: [] };
  pi.events.on("tau-plan-mode:state", (state: any) => {
    planModeState = state && typeof state === "object"
      ? { available: true, mode: state.executing ? "executing" : state.enabled ? "planning" : "off", awaitingAction: false, todos: [], ...state }
      : planModeState;
    broadcast({ type: "plan_mode_state", data: planModeState });
    const requestId = String(state?.requestId || "");
    const resolve = requestId ? pendingPlanRequests.get(requestId) : undefined;
    if (resolve) {
      pendingPlanRequests.delete(requestId);
      resolve(planModeState);
    }
  });

  function isStaleExtensionError(error: unknown): boolean {
    // Avoid instanceof: errors crossing loader/module realms need not share the
    // same Error constructor.
    return String((error as any)?.message || error).includes("extension ctx is stale");
  }

  function safeRuntimeEmit(event: string, payload: any): boolean {
    if (!runtimeActive) return false;
    try {
      pi.events.emit(event, payload);
      return true;
    } catch (error) {
      // Pi marks the old API stale before/while reload teardown runs. Socket
      // close/error callbacks can race that transition, so runtimeActive alone
      // cannot make an emit safe. Treat staleness as teardown, never as an
      // uncaught process-level error.
      if (isStaleExtensionError(error)) {
        runtimeActive = false;
        latestCtx = null;
        return false;
      }
      console.error(`[Mirror] Failed to emit ${event}:`, error);
      return false;
    }
  }

  function requestPlanMode(action: string, extra: Record<string, any> = {}, timeoutMs = 1400): Promise<any> {
    const unavailable = (error: string) => ({ available: false, mode: "unavailable", enabled: false, executing: false, awaitingAction: false, todos: [], error });
    if (!runtimeActive) {
      return Promise.resolve(unavailable("Tau session runtime is shutting down"));
    }
    const requestId = randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingPlanRequests.delete(requestId);
        resolve(unavailable("Plan Mode extension did not respond"));
      }, timeoutMs);
      pendingPlanRequests.set(requestId, (state) => {
        clearTimeout(timer);
        resolve(state);
      });
      if (!safeRuntimeEmit("tau-plan-mode:control", { action, requestId, ...extra })) {
        clearTimeout(timer);
        pendingPlanRequests.delete(requestId);
        resolve(unavailable("Tau session runtime is shutting down"));
      }
    });
  }

  function publishPlanClientCount() {
    // WebSocket close/error events can arrive asynchronously after Pi has
    // invalidated this extension, even before session_shutdown updates our
    // local flags. safeRuntimeEmit handles both sides of that race.
    safeRuntimeEmit("tau-plan-mode:clients", clients.size);
  }

  let mirrorUrl = "";
  let tailscaleUrl = "";

  // ═══════════════════════════════════════
  // Helper: stop the server
  // ═══════════════════════════════════════
  function stopServer() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (wss) {
      for (const client of clients) {
        // Terminate immediately (no close handshake) so the underlying sockets
        // release the listening port before the replacement server rebinds it.
        try { client.terminate(); } catch { try { client.close(); } catch {} }
      }
      clients.clear();
      publishPlanClientCount();
      try { wss.close(); } catch {}
      wss = null;
    }
    if (server) {
      // Release the port promptly after a session switch. Without this the
      // next server can hit EADDRINUSE and drift to another port, breaking
      // the browser reconnect (it dials the original port).
      try { (server as any).closeAllConnections?.(); } catch {}
      try { (server as any).closeIdleConnections?.(); } catch {}
      server.close();
      server = null;
    }
    unregisterInstance();
    mirrorUrl = "";
    tailscaleUrl = "";
  }

  // ═══════════════════════════════════════
  // /tau-stop and /tau-start commands
  // ═══════════════════════════════════════
  pi.registerCommand("taustop", {
    description: "Stop the Tau mirror server",
    handler: async (_args, ctx) => {
      if (!server) {
        ctx.ui.notify("Tau is not running", "warning");
        return;
      }
      stopServer();
      ctx.ui.setStatus("mirror", "");
      ctx.ui.notify("Tau mirror server stopped", "info");
      console.log("[Mirror] Server stopped via /taustop");
    },
  });

  pi.registerCommand("taustart", {
    description: "Start the Tau mirror server",
    handler: async (_args, ctx) => {
      if (server) {
        ctx.ui.notify(`Tau is already running at ${mirrorUrl}`, "warning");
        return;
      }
      startServer(ctx);
      ctx.ui.notify("Tau mirror server starting...", "info");
    },
  });

  // ═══════════════════════════════════════
  // /qr command — show QR code to connect
  // ═══════════════════════════════════════
  function openExternal(url: string): void {
    const { execFile } = require("node:child_process");
    if (process.platform === "win32") {
      execFile("rundll32.exe", ["url.dll,FileProtocolHandler", url]);
    } else if (process.platform === "darwin") {
      execFile("open", [url]);
    } else {
      execFile("xdg-open", [url]);
    }
  }

  pi.registerCommand("tau", {
    description: "Open Tau web UI in browser",
    handler: async (_args, ctx) => {
      if (!mirrorUrl) {
        ctx.ui.notify("Mirror server not running yet", "warning");
        return;
      }
      openExternal(mirrorUrl);
      ctx.ui.notify(`Opened ${mirrorUrl}`, "info");
    },
  });

  // The hub must outlive this Pi process, so it is started from a separate
  // terminal. This command prints the exact command for this installation.
  pi.registerCommand("tau-hub", {
    description: "Show how to start the Tau hub (persistent, parallel sessions)",
    handler: async (_args, ctx) => {
      const hubScript = path.resolve(__dirname, "..", "bin", "tau.mjs");
      ctx.ui.notify(
        `Tau hub keeps sessions running without this terminal. In another terminal run:\n  node ${JSON.stringify(hubScript)} serve\nThen open http://localhost:3000`,
        "info",
      );
    },
  });

  pi.registerCommand("qr", {
    description: "Show QR code for Tau mirror URL",
    handler: async (_args, ctx) => {
      if (!mirrorUrl) {
        ctx.ui.notify("Mirror server not running yet", "warning");
        return;
      }
      const qrPageUrl = `${mirrorUrl}/api/qr`;
      ctx.ui.notify(`Tau: ${mirrorUrl}  •  QR: ${qrPageUrl}`, "info");
      // Open in default browser.
      openExternal(qrPageUrl);
    },
  });

  // ═══════════════════════════════════════
  // Event forwarding — subscribe to all Pi events
  // ═══════════════════════════════════════
  const eventTypes = [
    "agent_start", "agent_end",
    "turn_start", "turn_end",
    "message_start", "message_update", "message_end",
    "tool_execution_start", "tool_execution_update", "tool_execution_end",
    "model_select", "thinking_level_select",
  ] as const;

  for (const eventType of eventTypes) {
    pi.on(eventType as any, async (event: any, ctx: ExtensionContext) => {
      latestCtx = ctx;

      // Keep a compact backend-authoritative work phase. Browser tabs can miss
      // individual lifecycle frames while sleeping, so snapshots and pongs also
      // carry this state for reconciliation.
      if (eventType === "message_start" && event?.message?.role === "user") {
        confirmQueuedPrompt(event.message);
      }

      if (eventType === "agent_start" || eventType === "turn_start") {
        setMirrorWorkState(true, "starting");
      } else if (eventType === "message_start" && event?.message?.role === "assistant") {
        setMirrorWorkState(true, "starting");
      } else if (eventType === "message_update") {
        const updateType = event?.assistantMessageEvent?.type;
        if (updateType === "thinking_delta") setMirrorWorkState(true, "thinking");
        else if (updateType === "text_delta") setMirrorWorkState(true, "writing");
      } else if (eventType === "tool_execution_start") {
        setMirrorWorkState(true, "tool", event?.toolName);
      } else if (eventType === "tool_execution_end") {
        setMirrorWorkState(true, "starting");
      }

      // Forward only the event payload needed by the browser. Pi's
      // message_update also carries the complete accumulated assistant message;
      // broadcasting that on every delta creates quadratic JSON/network work.
      if (eventType === "message_update") {
        broadcastMessageUpdate(event?.assistantMessageEvent);
      } else if (eventType === "model_select") {
        // Model switches can originate in either the TUI or the browser. Include
        // the effective thinking level because Pi may clamp/change it as part of
        // the model switch before emitting model_select.
        broadcast({ type: "event", event: {
          type: eventType,
          ...event,
          thinkingLevel: pi.getThinkingLevel(),
          contextUsage: currentContextUsage(ctx),
        } });
      } else if (eventType === "thinking_level_select") {
        broadcast({ type: "event", event: {
          type: eventType,
          ...event,
          contextUsage: currentContextUsage(ctx),
        } });
      } else if (eventType === "turn_end") {
        // A turn ends after its assistant/tool messages have been persisted, so
        // this is an authoritative refresh point inside a longer agent task.
        // The browser only reads the refreshed context usage here. The turn's
        // message and tool results (possibly large) already arrived through
        // message_end / tool_execution_end.
        broadcast({ type: "event", event: {
          type: eventType,
          contextUsage: currentContextUsage(ctx),
        } });
      } else if (eventType === "agent_end") {
        // agent_end repeats every message of the run. The browser only needs
        // the final assistant message as a safety net after missed frames.
        const runMessages = Array.isArray(event?.messages) ? event.messages : [];
        let lastAssistant: any = null;
        for (let i = runMessages.length - 1; i >= 0; i--) {
          if (runMessages[i]?.role === "assistant") { lastAssistant = runMessages[i]; break; }
        }
        broadcast({ type: "event", event: {
          type: eventType,
          messages: lastAssistant ? [leanMessage(lastAssistant)] : [],
          contextUsage: currentContextUsage(ctx),
        } });
        // During automatic compaction agent_end precedes compaction_start/end.
        // Do not expose a false idle window that lets browser queues race Pi's
        // compaction lock; snapshots will reconcile once the lifecycle settles.
        if (compactionState.active) setMirrorWorkState(true, "compacting");
        else setMirrorWorkState(false, "idle");
      } else if ((eventType === "message_start" || eventType === "message_end") && event?.message) {
        // Encrypted reasoning and signatures stay on the server.
        broadcast({ type: "event", event: { type: eventType, ...event, message: leanMessage(event.message) } });
      } else {
        broadcast({ type: "event", event: { type: eventType, ...event } });
      }

      if (eventType === "message_end" && event?.message?.role === "assistant" && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
        scheduleFreshContextUsageProbe(ctx);
      }
    });
  }

  // Pi's core compaction lifecycle is surfaced through session hooks. Start is
  // deduplicated against the manual RPC pre-notification; successful completion
  // is delayed one tick because session_compact fires just before Pi clears its
  // internal compaction lock. Failures have their own hook.
  pi.on("session_before_compact" as any, async (event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    startCompaction(event.reason, event.willRetry);
    continuityAnchor = buildContinuityAnchor(event, ctx);
    compactionState.continuityAnchors = continuityAnchor?.sourceCount || 0;
    setCompactionStage("summarizing", { tokensBefore: event?.preparation?.tokensBefore });
  });

  pi.on("session_compact" as any, async (event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    setCompactionStage("finalizing", { tokensBefore: event?.compactionEntry?.tokensBefore });
    scheduleCompactionFinish({
      reason: event.reason,
      willRetry: event.willRetry,
      tokensBefore: event?.compactionEntry?.tokensBefore,
    });
  });

  pi.on("session_compact_failed" as any, async (event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    if (compactionFinalizeTimer) {
      clearTimeout(compactionFinalizeTimer);
      compactionFinalizeTimer = null;
    }
    compactionFinalizeDetails = null;
    finishCompaction({
      reason: event.reason,
      willRetry: false,
      aborted: event.aborted,
      error: event.errorMessage || (event.aborted ? "Compaction cancelled" : "Compaction failed"),
    });
  });

  // Add a small, hidden continuity note after Pi has built its normal
  // compaction-aware context. This does not replace or mutate Pi's rolling
  // summary, and it is only injected when a successful compaction actually
  // removed the captured user messages from raw context.
  pi.on("context" as any, async (event: any, ctx: ExtensionContext) => {
    const anchor = continuityAnchor;
    if (!anchor || compactionState.active) return;
    if (anchor.sessionFile !== (ctx.sessionManager.getSessionFile() || "")) return;
    const branch = ctx.sessionManager.getBranch();
    if (!branch.some((entry: any) => entry?.type === "compaction")) return;
    const duplicate = event.messages.some((message: any) => {
      if (message?.role === "custom" && message.customType === "tau-continuity") return true;
      const text = messageTextForContinuity(message);
      return text.includes("## Tau continuity anchors");
    });
    if (duplicate) return;
    return {
      messages: [
        {
          role: "custom",
          customType: "tau-continuity",
          content: anchor.text,
          display: false,
          details: { sourceCount: anchor.sourceCount },
          timestamp: Date.now(),
        },
        ...event.messages,
      ],
    };
  });

  // Summarization retries belong to the active compaction lifecycle. Surface
  // the provider backoff rather than making a long operation look frozen.
  pi.on("summarization_retry_scheduled" as any, async (event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    if (!compactionState.active) return;
    compactionState.updatedAt = Date.now();
    broadcastCompactionState("compaction_state", {
      retry: {
        state: "waiting",
        attempt: Number(event.attempt) || 0,
        maxAttempts: Number(event.maxAttempts) || 0,
        delayMs: Number(event.delayMs) || 0,
        error: String(event.errorMessage || ""),
      },
    });
  });
  pi.on("summarization_retry_attempt_start" as any, async (_event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    if (!compactionState.active) return;
    setCompactionStage("summarizing", {}, false);
    broadcastCompactionState("compaction_state", { retry: { state: "running" } });
  });
  pi.on("summarization_retry_finished" as any, async (_event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    if (!compactionState.active) return;
    compactionState.updatedAt = Date.now();
    broadcastCompactionState("compaction_state", { retry: null });
  });

  // Auto-retry events (session-level, registered via pi.on with cast)
  pi.on("auto_retry_start" as any, async (event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    broadcast({ type: "event", event: { type: "auto_retry_start", ...event } });
  });
  pi.on("auto_retry_end" as any, async (event: any, ctx: ExtensionContext) => {
    latestCtx = ctx;
    broadcast({ type: "event", event: { type: "auto_retry_end", ...event } });
  });

  // Also capture context from session events
  // Auto-title: collect user messages and generate a title after a few turns
  let turnCount = 0;
  let titleSet = false;
  let userMessages: string[] = [];

  pi.on("session_start", async (_event, ctx) => {
    runtimeActive = true;
    const generation = ++runtimeGeneration;
    latestCtx = ctx;
    setMirrorWorkState(!ctx.isIdle(), ctx.isIdle() ? "idle" : "starting", "", false);
    turnCount = 0;
    titleSet = false;
    userMessages = [];
    // Update instance registry with new session file
    updateInstanceSession(ctx.sessionManager.getSessionFile() || "");
    // Existing browser sockets can survive an in-process session replacement.
    // Push a full authoritative snapshot so every tab changes session exactly
    // once even when the connection itself never closes.
    queueMicrotask(() => {
      if (!runtimeActive || generation !== runtimeGeneration || latestCtx !== ctx) return;
      broadcastSessionSnapshot(ctx);
    });
    // Extensions receive session_start in load order. Defer one tick so the
    // Plan extension has restored this session before Tau requests its state.
    setTimeout(() => {
      if (!runtimeActive || generation !== runtimeGeneration) return;
      requestPlanMode("get_state").then((state) => {
        if (!runtimeActive || generation !== runtimeGeneration) return;
        planModeState = state;
        broadcast({ type: "plan_mode_state", data: state });
      });
    }, 0);
  });

  // This is the authoritative notification for /name and every
  // pi.setSessionName() call, including names edited from Tau.
  pi.on("session_info_changed", async (event, ctx) => {
    latestCtx = ctx;
    titleSet = !!event.name;
    broadcast({ type: "event", event: { type: "session_name", name: event.name || "" } });
  });

  pi.on("turn_start", async (_event, _ctx) => {
    turnCount++;
  });

  // Capture user messages for title generation via message_start
  pi.on("message_start", async (event, _ctx) => {
    if (titleSet) return;
    const msg = event.message;
    if (!msg || msg.role !== "user") return;
    const content = msg.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      const tb = content.find((b: any) => b.type === "text");
      if (tb) text = tb.text;
    }
    if (text) userMessages.push(text.substring(0, 300));
  });

  pi.on("turn_end", async (_event, _ctx) => {
    if (titleSet || turnCount < 2) return;

    const sessionName = pi.getSessionName();
    if (sessionName && sessionName !== "New Session" && sessionName !== "Untitled") {
      titleSet = true;
      return;
    }

    // Generate title from collected messages
    const title = generateSessionTitle(userMessages);
    if (title) {
      pi.setSessionName(title);
      titleSet = true;
      // Broadcast to connected clients
      broadcast({ type: "event", event: { type: "session_name", name: title } });
    }
  });

  function generateSessionTitle(messages: string[]): string | null {
    if (messages.length === 0) return null;

    // Find first substantive message (skip greetings and memory instructions)
    const greetings = /^(hey|hello|hi|morning|good morning|howdy|yo|sup)[\s!.:,]*$/i;
    const memoryInstructions = /read (your |the )?(memory|seed|persona|working) files/i;

    let bestMessage = "";
    for (const msg of messages) {
      const cleaned = msg.trim();
      if (greetings.test(cleaned)) continue;
      if (memoryInstructions.test(cleaned)) continue;
      if (cleaned.length < 10) continue;
      bestMessage = cleaned;
      break;
    }

    if (!bestMessage) {
      // Fall back to first message with any content
      bestMessage = messages.find(m => m.trim().length > 0) || "";
    }

    if (!bestMessage) return null;

    // Extract a clean title: first sentence or clause, max ~60 chars
    let title = bestMessage
      .replace(/^(ok |okay |so |actually |hey |please |can you |could you |i want(ed)? to |i wanna |let'?s )/i, "")
      .replace(/\n.*/s, "") // first line only
      .trim();

    // Take first sentence
    const sentenceEnd = title.search(/[.!?]\s/);
    if (sentenceEnd > 10 && sentenceEnd < 80) {
      title = title.substring(0, sentenceEnd);
    }

    // Truncate cleanly
    if (title.length > 60) {
      const spaceIdx = title.lastIndexOf(" ", 57);
      title = title.substring(0, spaceIdx > 20 ? spaceIdx : 57) + "…";
    }

    // Capitalize first letter
    title = title.charAt(0).toUpperCase() + title.slice(1);

    return title;
  }

  function entrySignature(entry: any): string {
    if (!entry) return "";
    const msg = entry.message || {};
    const content = Array.isArray(msg.content) ? msg.content : [];
    const last = content[content.length - 1];
    const text = typeof last?.text === "string" ? last.text : "";
    return [entry.type || "", msg.role || "", content.length, text.length, text.slice(-24)].join(":");
  }

  // Entries travel to the browser without inline base64 images: each image
  // block becomes a small reference that the <img> tag fetches lazily (and the
  // browser caches). Oversized text blocks in the live snapshot are shortened
  // and flagged, and the full entry stays available on demand, so nothing is
  // silently lost.
  const MAX_ENTRY_TEXT_LEN = 30000;
  const MIN_INLINE_IMAGE_REF = 2048;

  function slimEntry(entry: any, refQuery: string, trimText: boolean): any {
    // An attached session is shown as a card; its transcript is fetched
    // only when the card is opened.
    if (entry?.type === "custom_message" && entry.customType === SESSION_REF_TYPE) {
      const text = typeof entry.content === "string" ? entry.content : "";
      const PREVIEW = 400;
      return text.length > PREVIEW ? { ...entry, content: text.slice(0, PREVIEW), truncated: true, fullRef: `/api/session-entry?${refQuery}` } : entry;
    }
    if (entry?.type !== "message" || !entry.message || !Array.isArray(entry.message.content)) return entry;
    // Encrypted reasoning and signatures stay on the server.
    const leaned = leanMessage(entry.message);
    let modified = leaned !== entry.message;
    let truncated = false;
    const content = leaned.content.map((block: any, index: number) => {
      if (block?.type === "image" && typeof block.data === "string" && block.data.length > MIN_INLINE_IMAGE_REF) {
        modified = true;
        return {
          type: "image",
          mimeType: block.mimeType || "image/png",
          ref: `/api/session-blob?${refQuery}&block=${index}`,
          bytes: Math.floor(block.data.length * 0.75),
        };
      }
      if (trimText && block?.type === "text" && typeof block.text === "string" && block.text.length > MAX_ENTRY_TEXT_LEN) {
        modified = true;
        truncated = true;
        return {
          ...block,
          text: block.text.slice(0, MAX_ENTRY_TEXT_LEN) + `\n\n…[内容过长，已截断显示前 ${Math.round(MAX_ENTRY_TEXT_LEN / 1000)}K 字符，共 ${Math.round(block.text.length / 1000)}K 字符]`,
          truncated: true,
          fullLength: block.text.length,
        };
      }
      return block;
    });
    if (!modified) return entry;
    return {
      ...entry,
      ...(truncated ? { truncated: true, fullRef: `/api/session-entry?${refQuery}` } : {}),
      message: { ...entry.message, content },
    };
  }

  // Read one JSONL line that starts at a known byte offset.
  async function readSessionLineAt(filePath: string, offset: number): Promise<any | null> {
    const MAX_LINE_BYTES = 96 * 1024 * 1024;
    const handle = await fs.promises.open(filePath, "r");
    try {
      const chunks: Buffer[] = [];
      let position = offset;
      let total = 0;
      for (;;) {
        const buffer = Buffer.allocUnsafe(256 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        const slice = buffer.subarray(0, bytesRead);
        const newline = slice.indexOf(10);
        if (newline >= 0) {
          chunks.push(slice.subarray(0, newline));
          break;
        }
        chunks.push(slice);
        position += bytesRead;
        total += bytesRead;
        if (total > MAX_LINE_BYTES) return null;
      }
      try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
    } finally {
      await handle.close();
    }
  }

  // Resolve an entry reference produced by slimEntry: either a byte offset in
  // a stored session file, or an id in the live session's in-memory entries.
  async function resolveEntryRef(params: URLSearchParams): Promise<any | null> {
    const entryId = params.get("entry") || "";
    if (!entryId) return null;
    const dirName = params.get("dir");
    const file = params.get("file");
    if (dirName && file) {
      const filePath = resolveAllowedSessionPath(path.join(SESSIONS_DIR, dirName, file));
      const offset = Number(params.get("offset"));
      if (!filePath || !Number.isSafeInteger(offset) || offset < 0) return null;
      const entry = await readSessionLineAt(filePath, offset);
      return entry && String(entry.id) === entryId ? entry : null;
    }
    const entries = latestCtx?.sessionManager.getEntries() || [];
    for (let i = entries.length - 1; i >= 0; i--) {
      if (String((entries[i] as any)?.id) === entryId) return entries[i];
    }
    return null;
  }

  // ── Cards from other extensions ───────────────────────────────────────
  // An extension loaded next to Tau can put a card on the page (see
  // lib/extension-cards.mjs for the three events). Open cards are kept here
  // so a tab that connects later shows them too.
  const cardStore = createCardStore({
    onChange: (change: any) => broadcast({ type: "event", event: change.type === "card" ? { type: "tau_card", card: change.card } : { type: "tau_card_closed", id: change.id } }),
  });
  pi.events.on("tau:card", (card: any) => { cardStore.put(card); });
  pi.events.on("tau:card:close", (payload: any) => { cardStore.close(typeof payload === "string" ? payload : payload?.id); });

  // ── Branches inside one session ───────────────────────────────────────
  // The conversation is the path from the root of the session's tree to its
  // leaf. Most sessions are a single line and need none of this; once a
  // message has been edited in place the file holds several branches, and
  // everything the page is shown has to follow the current one.
  let branchCache: { key: string; info: ReturnType<typeof describeBranches>; onPath: Set<string> | null; branch: any[] } | null = null;
  function branchState(ctx: ExtensionContext) {
    const sessions: any = ctx.sessionManager;
    const entries = sessions.getEntries();
    const leafId = sessions.getLeafId?.() ?? null;
    const key = `${sessions.getSessionFile() || sessions.getSessionId()}|${entries.length}|${leafId}`;
    if (branchCache?.key === key) return branchCache;
    // The usual case, decided without building the tree: every entry is on
    // the path.
    const branch = sessions.getBranch();
    const linear = leafId !== null && branch.length === entries.length;
    const info = linear ? { path: [], hasBranches: false, points: [] } : describeBranches(entries, leafId);
    branchCache = { key, info, onPath: info.hasBranches ? new Set(info.path) : null, branch };
    return branchCache;
  }

  function branchPathIds(ctx: ExtensionContext): Set<string> {
    return branchState(ctx).onPath || new Set((ctx.sessionManager.getBranch() as any[]).map((entry) => String(entry?.id)));
  }

  function prepareSyncEntries(ctx: ExtensionContext) {
    // For very long sessions, only send the tail to avoid transmitting
    // tens of MB over WebSocket, which freezes both the server (JSON.stringify)
    // and the browser (JSON.parse + DOM rendering).
    // getBranch() is the current path, which in a session without branches
    // is every entry.
    let entries = branchState(ctx).branch;
    const MAX_SYNC_ENTRIES = 80;
    if (entries.length > MAX_SYNC_ENTRIES) {
      entries = entries.slice(-MAX_SYNC_ENTRIES);
    }

    return entries.map((entry: any) => slimEntry(entry, `entry=${encodeURIComponent(String(entry?.id || ""))}`, true));
  }

  // ═══════════════════════════════════════
  // Build state snapshot for new connections
  // ═══════════════════════════════════════
  async function buildStateSnapshot(ctx: ExtensionContext) {
    const entries = prepareSyncEntries(ctx);
    const model = ctx.model;
    const thinkingLevel = pi.getThinkingLevel();
    const sessionName = pi.getSessionName();
    const sessionFile = ctx.sessionManager.getSessionFile();
    const contextUsage = currentContextUsage(ctx);
    let sessionBytes = 0;
    try { if (sessionFile) sessionBytes = fs.statSync(sessionFile).size; } catch {}

    return {
      type: "mirror_sync",
      entries,
      sessionBytes,
      longSessionBytes: LONG_SESSION_BYTES,
      model,
      thinkingLevel,
      tokenSaverEnabled,
      autoCompactionEnabled,
      sessionName,
      sessionFile,
      isStreaming: compactionState.active || !ctx.isIdle(),
      workState: getAuthoritativeWorkState(ctx),
      compactionState: publicCompactionState(),
      contextUsage,
      planMode: planModeState,
      // Where the conversation splits (empty for nearly every session).
      branches: branchState(ctx).info.points,
      cards: cardStore.list(),
      leafId: (ctx.sessionManager as any).getLeafId?.() ?? null,
      entryCount: entries.length,
      entrySig: entrySignature(entries[entries.length - 1]),
    };
  }

  // Slash commands available in this session (extension commands, skills
  // and prompt templates). Tau's own plumbing commands are not offered.
  const INTERNAL_COMMANDS = new Set(["tau-new", "tau-resume", "tau-fork", "tau-branch", "tau-reload-models", "tau", "tau-hub", "taustart", "taustop", "qr"]);

  function listSlashCommands(): Array<{ name: string; description: string; source: string }> {
    try {
      return pi.getCommands()
        .filter((item: any) => item?.name && !INTERNAL_COMMANDS.has(item.name))
        .map((item: any) => ({
          name: String(item.name),
          description: String(item.description || ""),
          source: String(item.source || ""),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }

  function slashCommandName(text: string): string | null {
    const match = /^\/([^\s/]+)/.exec(String(text || "").trimStart());
    if (!match) return null;
    try {
      return pi.getCommands().some((item: any) => item?.name === match[1]) ? match[1] : null;
    } catch {
      return null;
    }
  }

  // ═══════════════════════════════════════
  // Handle commands from browser clients
  // ═══════════════════════════════════════
  async function handleCommand(ws: WebSocket, command: any) {
    const id = command.id;
    if (!runtimeActive) return;
    const ctx = latestCtx;

    const success = (cmd: string, data?: any) => {
      const resp: any = { type: "response", command: cmd, success: true, id };
      if (data !== undefined) resp.data = data;
      return resp;
    };

    const error = (cmd: string, message: string) => {
      return { type: "response", command: cmd, success: false, error: message, id };
    };

    try {
      switch (command.type) {
        case "ping": {
          sendTo(ws, {
            type: "pong",
            t: command.t || Date.now(),
            isStreaming: compactionState.active || (!!ctx && !ctx.isIdle()),
            workState: getAuthoritativeWorkState(ctx),
            compactionState: publicCompactionState(),
            contextUsage: currentContextUsage(ctx),
          });
          break;
        }

        case "mirror_hello": {
          (ws as any).helloHandled = true;
          if ((ws as any).helloWait) {
            clearTimeout((ws as any).helloWait);
            (ws as any).helloWait = null;
          }
          if (!ctx) {
            sendTo(ws, { type: "mirror_sync", entries: [], model: null, entryCount: 0, entrySig: "" });
            break;
          }
          const entries = prepareSyncEntries(ctx);
          const sessionFile = ctx.sessionManager.getSessionFile();
          const entryCount = entries.length;
          const entrySig = entrySignature(entries[entries.length - 1]);
          const same =
            !!command.sessionFile &&
            command.sessionFile === sessionFile &&
            Number(command.entryCount) === entryCount &&
            command.entrySig === entrySig;
          if (same) {
            sendTo(ws, {
              type: "mirror_hello_ok",
              sessionFile,
              model: ctx.model,
              thinkingLevel: pi.getThinkingLevel(),
              tokenSaverEnabled,
              autoCompactionEnabled,
              isStreaming: compactionState.active || !ctx.isIdle(),
              workState: getAuthoritativeWorkState(ctx),
              compactionState: publicCompactionState(),
              contextUsage: currentContextUsage(ctx),
              planMode: planModeState,
              entryCount,
              entrySig,
            });
          } else {
            sendTo(ws, await buildStateSnapshot(ctx));
          }
          break;
        }

        // ─── Prompting ───
        case "prompt": {
          if (!ctx) {
            sendTo(ws, error("prompt", "No context available"));
            break;
          }
          // Sessions attached with "#" are read before anything is sent, so
          // a missing one refuses the whole message instead of half of it.
          let references: SessionReference[] = [];
          if (Array.isArray(command.references) && command.references.length > 0) {
            try {
              references = await readSessionReferences(command.references, ctx.sessionManager.getSessionFile() || "");
            } catch (referenceError: any) {
              sendTo(ws, error("prompt", String(referenceError?.message || referenceError)));
              break;
            }
          }
          if (compactionState.active) {
            const queued = queuePromptDuringCompaction(command, ctx, references);
            sendTo(ws, success("prompt", { accepted: true, queued: true, queue: "compaction", messageId: queued.id }));
            break;
          }
          const prompt: QueuedPrompt = {
            id: String(command.clientMessageId || randomBytes(8).toString("hex")),
            sessionFile: ctx.sessionManager.getSessionFile() || "",
            message: String(command.message || ""),
            images: Array.isArray(command.images) ? command.images : undefined,
            references: references.length ? references : undefined,
            queuedAt: Date.now(),
          };
          const content = buildPromptContent(prompt);
          // "/name …" for a registered extension command, skill or prompt
          // template runs that command, as it does in the Pi terminal,
          // instead of being sent to the model as plain text.
          const asCommand = !prompt.images?.length && slashCommandName(prompt.message) !== null;
          try {
            if (!ctx.isIdle()) {
              const behavior = command.streamingBehavior === "followUp" ? "followUp" : "steer";
              sendSessionReferences(prompt.references, behavior);
              pi.sendUserMessage(asCommand ? prompt.message : content as any, { deliverAs: behavior, ...(asCommand ? { expandPromptTemplates: true } : {}) });
            } else if (asCommand) {
              sendSessionReferences(prompt.references);
              pi.sendUserMessage(prompt.message, { expandPromptTemplates: true });
            } else {
              sendSessionReferences(prompt.references);
              pi.sendUserMessage(content as any);
            }
            sendTo(ws, success("prompt", { accepted: true, queued: false, messageId: prompt.id, references: references.map((reference) => reference.details) }));
          } catch (sendError: any) {
            // A manual compaction can begin between the state check and submit.
            // Queue this race instead of acknowledging a message Pi rejected.
            const message = String(sendError?.message || sendError);
            if (/compaction is in progress/i.test(message)) {
              startCompaction("manual", false);
              const queued = queuePromptDuringCompaction(command, ctx, references);
              sendTo(ws, success("prompt", { accepted: true, queued: true, queue: "compaction", messageId: queued.id }));
            } else {
              sendTo(ws, error("prompt", message));
            }
          }
          break;
        }

        case "get_commands": {
          sendTo(ws, success("get_commands", { commands: listSlashCommands() }));
          break;
        }

        case "steer": {
          pi.sendUserMessage(command.message, { deliverAs: "steer" });
          sendTo(ws, success("steer"));
          break;
        }

        case "follow_up": {
          pi.sendUserMessage(command.message, { deliverAs: "followUp" });
          sendTo(ws, success("follow_up"));
          break;
        }

        case "abort": {
          if (ctx) ctx.abort();
          sendTo(ws, success("abort"));
          break;
        }

        case "get_plan_mode": {
          const state = await requestPlanMode("get_state");
          planModeState = state;
          sendTo(ws, success("get_plan_mode", state));
          break;
        }

        case "set_plan_mode":
        case "toggle_plan_mode": {
          if (!ctx) {
            sendTo(ws, error(command.type, "No context available"));
            break;
          }
          const action = command.type === "toggle_plan_mode" ? "toggle" : String(command.action || "get_state");
          if (compactionState.active && action !== "get_state" && action !== "pause") {
            sendTo(ws, error(command.type, "Context compaction is in progress; wait for it to finish"));
            break;
          }
          if (!ctx.isIdle() && action !== "get_state" && action !== "pause") {
            sendTo(ws, error(command.type, "Pi is busy; wait until the current response finishes"));
            break;
          }
          const allowed = new Set(["get_state", "enable", "disable", "toggle", "execute", "pause", "stay", "refine", "pause_for_model_switch", "resume"]);
          if (!allowed.has(action)) {
            sendTo(ws, error(command.type, "Unknown Plan Mode action"));
            break;
          }
          const state = await requestPlanMode(action, { instruction: String(command.instruction || "") });
          planModeState = state;
          if (!state.available || state.error) {
            sendTo(ws, error(command.type, state.error || "Plan Mode extension is not available"));
          } else {
            sendTo(ws, success(command.type, state));
          }
          break;
        }

        // ─── State ───
        case "get_state": {
          if (!ctx) {
            sendTo(ws, error("get_state", "No context available"));
            break;
          }
          const model = ctx.model;
          const state = {
            model,
            thinkingLevel: pi.getThinkingLevel(),
            tokenSaverEnabled,
            isStreaming: compactionState.active || !ctx.isIdle(),
            workState: getAuthoritativeWorkState(ctx),
            compactionState: publicCompactionState(),
            contextUsage: currentContextUsage(ctx),
            sessionFile: ctx.sessionManager.getSessionFile(),
            sessionName: pi.getSessionName(),
            autoCompactionEnabled,
            planMode: planModeState,
          };
          sendTo(ws, success("get_state", state));
          break;
        }

        case "get_messages": {
          if (!ctx) {
            sendTo(ws, error("get_messages", "No context available"));
            break;
          }
          const entries = ctx.sessionManager.getEntries();
          sendTo(ws, success("get_messages", { entries }));
          break;
        }

        case "new_session": {
          if (!ctx) {
            sendTo(ws, error("new_session", "No context available"));
            break;
          }
          if (!ctx.isIdle()) {
            sendTo(ws, error("new_session", "Pi is busy; wait until the current response finishes"));
            break;
          }
          // Notify every live tab before ctx.newSession() shuts down this
          // extension. The HTTP command uses a synthetic response socket, so a
          // response alone cannot move the real WebSocket clients into their
          // session-switch state.
          const previousSessionFile = ctx.sessionManager.getSessionFile() || "";
          broadcast({ type: "session_switch", action: "new", previousSessionFile, switching: true });
          sendTo(ws, success("new_session", { switching: true, previousSessionFile }));
          // The command supplies the required command-capable context without
          // creating a user-visible message.
          pi.sendUserMessage("/tau-new", { expandPromptTemplates: true });
          break;
        }

        case "get_fork_messages": {
          if (!ctx) {
            sendTo(ws, error("get_fork_messages", "No context available"));
            break;
          }
          const messages: Array<{ entryId: string; text: string; timestamp: string }> = [];
          for (const entry of ctx.sessionManager.getBranch() as any[]) {
            if (entry?.type !== "message" || entry.message?.role !== "user") continue;
            const content = entry.message.content;
            const text = typeof content === "string"
              ? content
              : Array.isArray(content) ? content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join(" ") : "";
            if (!text.trim()) continue;
            messages.push({ entryId: String(entry.id), text: text.replace(/\s+/g, " ").trim().slice(0, 160), timestamp: entry.timestamp || "" });
          }
          sendTo(ws, success("get_fork_messages", { messages }));
          break;
        }

        case "fork": {
          if (!ctx) {
            sendTo(ws, error("fork", "No context available"));
            break;
          }
          if (!ctx.isIdle()) {
            sendTo(ws, error("fork", "Pi is busy; wait until the current response finishes"));
            break;
          }
          const forkEntry = (ctx.sessionManager.getBranch() as any[]).find((entry) => String(entry?.id) === String(command.entryId || ""));
          if (!forkEntry || forkEntry.type !== "message" || forkEntry.message?.role !== "user" || !/^[\w-]+$/.test(String(forkEntry.id))) {
            sendTo(ws, error("fork", "That message cannot be forked"));
            break;
          }
          const forkContent = forkEntry.message.content;
          const forkText = typeof forkContent === "string"
            ? forkContent
            : Array.isArray(forkContent) ? forkContent.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("") : "";
          const forkedFrom = ctx.sessionManager.getSessionFile() || "";
          // Same hand-over as a new session: every tab learns that the
          // authoritative session is about to change before Pi replaces it.
          broadcast({ type: "session_switch", action: "new", previousSessionFile: forkedFrom, switching: true });
          sendTo(ws, success("fork", { switching: true, previousSessionFile: forkedFrom, text: forkText }));
          pi.sendUserMessage(`/tau-fork ${forkEntry.id}`, { expandPromptTemplates: true });
          break;
        }

        // Edit a message in place: the session moves to just before it, the
        // text goes back to the composer, and what is sent next becomes a
        // new branch of this session. "switch_branch" goes to the newest end
        // of another branch.
        case "branch_from":
        case "switch_branch": {
          const name = command.type;
          if (!ctx) {
            sendTo(ws, error(name, "No context available"));
            break;
          }
          if (!ctx.isIdle()) {
            sendTo(ws, error(name, "Pi is busy; wait until the current response finishes"));
            break;
          }
          const sessions: any = ctx.sessionManager;
          const targetId = String(command.entryId || "");
          const target = /^[\w-]+$/.test(targetId) ? sessions.getEntry?.(targetId) : null;
          if (!target) {
            sendTo(ws, error(name, "That point is no longer in this session"));
            break;
          }
          const isUser = target.type === "message" && target.message?.role === "user";
          if (name === "branch_from" && (!isUser || !branchPathIds(ctx).has(targetId))) {
            sendTo(ws, error(name, "That message cannot be edited from here"));
            break;
          }
          // Pi treats a user message as "go to just before it"; its text is
          // what the composer should hold afterwards.
          let text = "";
          if (isUser) {
            const content = target.message.content;
            text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("") : "";
          }
          sendTo(ws, success(name, { text, editing: isUser }));
          pi.sendUserMessage(`/tau-branch ${targetId}`, { expandPromptTemplates: true });
          break;
        }

        // The answer to a card another extension posted.
        case "card_response": {
          const answered = cardStore.answer(String(command.cardId || ""), command.value);
          if (!answered) {
            sendTo(ws, error("card_response", "That card is not waiting for this answer"));
            break;
          }
          safeRuntimeEmit("tau:card:response", answered);
          sendTo(ws, success("card_response", { ok: true }));
          break;
        }

        // The user messages of the current path with their entry ids (the
        // page needs them for messages it drew while they were being sent),
        // and where the conversation splits.
        case "get_branches": {
          if (!ctx) {
            sendTo(ws, error("get_branches", "No context available"));
            break;
          }
          const userMessages: string[] = [];
          const branch = ctx.sessionManager.getBranch() as any[];
          for (let i = branch.length - 1; i >= 0 && userMessages.length < 400; i--) {
            if (branch[i]?.type === "message" && branch[i].message?.role === "user") userMessages.push(String(branch[i].id));
          }
          sendTo(ws, success("get_branches", { userMessages: userMessages.reverse(), points: branchState(ctx).info.points, leafId: (ctx.sessionManager as any).getLeafId?.() ?? null }));
          break;
        }

        case "resume_session": {
          if (!ctx) {
            sendTo(ws, error("resume_session", "No context available"));
            break;
          }
          if (!ctx.isIdle()) {
            sendTo(ws, error("resume_session", "Pi is busy; wait until the current response finishes"));
            break;
          }
          const sessionPath = resolveAllowedSessionPath(String(command.sessionFile || ""));
          if (!sessionPath) {
            sendTo(ws, error("resume_session", "Session file is invalid or outside the Pi session directory"));
            break;
          }

          // Tell every connected tab which session will become authoritative.
          // The old server may close immediately after the command is queued.
          sendTo(ws, { type: "session_switch", sessionFile: sessionPath, switching: true });
          sendTo(ws, success("resume_session", { switching: true, sessionFile: sessionPath }));
          const encodedPath = Buffer.from(sessionPath, "utf8").toString("base64url");
          pi.sendUserMessage(`/tau-resume ${encodedPath}`, { expandPromptTemplates: true });
          break;
        }

        // ─── Model ───
        case "get_available_models": {
          if (!ctx) {
            sendTo(ws, error("get_available_models", "No context available"));
            break;
          }
          const registryModels = await ctx.modelRegistry.getAvailable();
          const force = command.refreshProviderMetadata === true;
          let models = registryModels;
          try {
            if (force) {
              models = await syncLiveModels(ctx, registryModels, true);
              models = await enrichModelsWithProviderMetadata(ctx, models, true);
            } else {
              models = registryModels.map((model: any) => {
                const fileEntry = fileModelEntry(model.provider, model.id);
                const resolved = resolveModelContext(model.id, fileEntry || model, null);
                return { ...model, ...resolved };
              });
            }
          } catch (e: any) {
            console.warn(`[Mirror] Model sync failed: ${e?.message || e}`);
            models = registryModels;
          }
          // The active model object is what Pi actually uses for budgeting and
          // getContextUsage(). Metadata refreshes may know a newer configured or
          // official value, but showing that value on the selected card while
          // Pi is still running another limit creates contradictory UI.
          models = markActiveRuntimeModel(models, ctx);
          sendTo(ws, success("get_available_models", {
            models,
            metadataMode: force ? "provider-first" : "local-first",
          }));
          break;
        }

        case "reload_models": {
          if (!ctx) {
            sendTo(ws, error("reload_models", "No context available"));
            break;
          }
          if (!ctx.isIdle()) {
            sendTo(ws, error("reload_models", "Pi is busy; wait until the current response finishes"));
            break;
          }

          // Reloading the session re-reads settings.json/models.json and the
          // extension itself. Send the acknowledgement first because the
          // normal session_shutdown event closes this WebSocket by design.
          sendTo(ws, success("reload_models", { reloading: true }));
          // Event/tool contexts cannot call ctx.reload() directly. Queue the
          // extension command above so Pi creates a command-capable context.
          // A moment later, so that the acknowledgement has left before the
          // reload closes this server's connections (an HTTP caller would
          // otherwise see a reset instead of the answer).
          setTimeout(() => {
            pi.sendUserMessage("/tau-reload-models", {
              expandPromptTemplates: true,
            });
          }, 150);
          break;
        }

        case "set_model": {
          if (!ctx) {
            sendTo(ws, error("set_model", "No context available"));
            break;
          }
          const models = await ctx.modelRegistry.getAvailable();
          const wantedProvider = String(command.provider || "");
          const wantedId = normalizeModelId(command.modelId);
          const model = models.find(
            (m: any) => m.provider === wantedProvider && normalizeModelId(m.id) === wantedId
          );
          if (!model) {
            const sameProvider = models.filter((m: any) => m.provider === wantedProvider).map((m: any) => m.id);
            sendTo(ws, error("set_model", sameProvider.length
              ? `没有找到模型 ${wantedProvider} :: ${wantedId}`
              : `没有找到模型 ${wantedProvider} :: ${wantedId}（该供应商尚未加载）`));
            break;
          }
          // A model request captures its model at start, so changing only Pi's
          // stored selection while it streams cannot affect that request. Stop
          // it first, then apply the selection at a real idle boundary.
          const interruption = await interruptForLiveControl(ctx, "model switch");
          if (interruption.error) {
            sendTo(ws, error("set_model", interruption.error));
            break;
          }

          // pi.setModel is already session-scoped. Saving a startup default is
          // a separate explicit Pi action, so never rewrite settings.json here.
          const ok = await setModelSerially(model);
          if (!ok) {
            if (interruption.planWasActive) await requestPlanMode("resume", {}, 2500);
            sendTo(ws, error("set_model", "No API key for this model"));
            break;
          }

          const { resumedPlan, resumeWarning } = await resumePlanAfterLiveControl(interruption.planWasActive);
          broadcast({ type: "context_usage", data: currentContextUsage(ctx) });
          broadcast({ type: "work_state", data: getAuthoritativeWorkState(ctx) });

          // Return Pi's authoritative post-switch state rather than the
          // browser's requested catalogue object. A rare resume failure is a
          // warning, not a false claim that the already-completed switch failed.
          sendTo(ws, success("set_model", {
            model: ctx.model || model,
            thinkingLevel: pi.getThinkingLevel(),
            interrupted: interruption.wasBusy,
            resumedPlan,
            resumeWarning: resumeWarning || undefined,
            planMode: planModeState,
          }));
          break;
        }

        case "cycle_model": {
          // Extension API doesn't have cycleModel directly
          // Workaround: get available models, find current, pick next
          if (!ctx) {
            sendTo(ws, success("cycle_model", null));
            break;
          }
          const availModels = await ctx.modelRegistry.getAvailable();
          const currentModel = ctx.model;
          if (!currentModel || availModels.length <= 1) {
            sendTo(ws, success("cycle_model", null));
            break;
          }
          const idx = availModels.findIndex(
            (m: any) => m.provider === currentModel.provider && m.id === currentModel.id
          );
          const nextModel = availModels[(idx + 1) % availModels.length];
          const changed = await setModelSerially(nextModel);
          if (!changed) {
            sendTo(ws, error("cycle_model", "No API key for this model"));
            break;
          }
          sendTo(ws, success("cycle_model", {
            model: nextModel,
            thinkingLevel: pi.getThinkingLevel(),
          }));
          break;
        }

        // ─── Thinking ───
        case "cycle_thinking_level": {
          if (!ctx) {
            sendTo(ws, error("cycle_thinking_level", "No context available"));
            break;
          }
          if (tokenSaverEnabled) {
            sendTo(ws, success("cycle_thinking_level", { level: "off" }));
            break;
          }
          const levels = ["off", "minimal", "low", "medium", "high"];
          const current = pi.getThinkingLevel();
          const idx = levels.indexOf(current);
          const next = levels[(idx + 1) % levels.length];
          const interruption = await interruptForLiveControl(ctx, "thinking-level switch");
          if (interruption.error) {
            sendTo(ws, error("cycle_thinking_level", interruption.error));
            break;
          }
          pi.setThinkingLevel(next as any);
          const { resumedPlan, resumeWarning } = await resumePlanAfterLiveControl(interruption.planWasActive);
          broadcast({ type: "work_state", data: getAuthoritativeWorkState(ctx) });
          sendTo(ws, success("cycle_thinking_level", {
            level: pi.getThinkingLevel(),
            interrupted: interruption.wasBusy,
            resumedPlan,
            resumeWarning: resumeWarning || undefined,
            planMode: planModeState,
          }));
          break;
        }

        case "set_thinking_level": {
          if (!ctx) {
            sendTo(ws, error("set_thinking_level", "No context available"));
            break;
          }
          if (tokenSaverEnabled) {
            sendTo(ws, success("set_thinking_level", { level: "off" }));
            break;
          }
          // Reasoning effort is captured when the provider request starts. To
          // make a live change honest and immediate, interrupt that request and
          // apply the new level only after Pi has settled.
          const interruption = await interruptForLiveControl(ctx, "thinking-level switch");
          if (interruption.error) {
            sendTo(ws, error("set_thinking_level", interruption.error));
            break;
          }
          pi.setThinkingLevel(command.level);
          const { resumedPlan, resumeWarning } = await resumePlanAfterLiveControl(interruption.planWasActive);
          broadcast({ type: "work_state", data: getAuthoritativeWorkState(ctx) });
          sendTo(ws, success("set_thinking_level", {
            level: pi.getThinkingLevel(),
            interrupted: interruption.wasBusy,
            resumedPlan,
            resumeWarning: resumeWarning || undefined,
            planMode: planModeState,
          }));
          break;
        }

        case "set_token_saver": {
          const enabled = command.enabled === true;
          if (enabled && !tokenSaverEnabled) {
            tokenSaverPreviousThinking = pi.getThinkingLevel();
            if (tokenSaverPreviousThinking !== "off") {
              pi.setThinkingLevel("off");
            }
          } else if (!enabled && tokenSaverEnabled) {
            pi.setThinkingLevel(tokenSaverPreviousThinking || "off");
          }
          tokenSaverEnabled = enabled;
          const data = { enabled: tokenSaverEnabled, thinkingLevel: pi.getThinkingLevel() };
          broadcast({ type: "token_saver_state", data });
          sendTo(ws, success("set_token_saver", data));
          break;
        }

        // ─── Session ───
        case "get_session_stats": {
          if (!ctx) {
            sendTo(ws, error("get_session_stats", "No context available"));
            break;
          }
          const usage = currentContextUsage(ctx);
          const entries = ctx.sessionManager.getEntries();
          let userMessages = 0, assistantMessages = 0, toolCalls = 0;
          for (const e of entries) {
            if (e.type === "message") {
              if (e.message?.role === "user") userMessages++;
              else if (e.message?.role === "assistant") assistantMessages++;
              else if (e.message?.role === "toolResult") toolCalls++;
            }
          }
          sendTo(ws, success("get_session_stats", {
            sessionFile: ctx.sessionManager.getSessionFile(),
            userMessages,
            assistantMessages,
            toolCalls,
            totalMessages: entries.length,
            tokens: usage ? { input: usage.tokens, total: usage.tokens } : null,
          }));
          break;
        }

        case "set_session_name": {
          const name = sanitizeSessionName(command.name);
          if (!name) {
            sendTo(ws, error("set_session_name", "empty"));
            break;
          }
          const sessionPath = command.sessionFile ? resolveAllowedSessionPath(String(command.sessionFile)) : null;
          if (command.sessionFile && !sessionPath) {
            sendTo(ws, error("set_session_name", "invalid"));
            break;
          }
          const currentSessionPath = sessionPath || latestCtx?.sessionManager.getSessionFile();
          if (!currentSessionPath) {
            sendTo(ws, error("set_session_name", "no_session"));
            break;
          }
          const result = await renameSessionFile(currentSessionPath, name);
          sendTo(ws, success("set_session_name", result));
          break;
        }

        case "set_auto_compaction": {
          autoCompactionEnabled = command.enabled !== false;
          try {
            const settingsPath = agentSettingsPath();
            const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
            settings.compaction = { ...(settings.compaction || {}), enabled: autoCompactionEnabled };
            fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
            broadcast({ type: "auto_compaction_setting", enabled: autoCompactionEnabled });
            sendTo(ws, success("set_auto_compaction", { enabled: autoCompactionEnabled }));
          } catch (settingError: any) {
            readAutoCompactionSetting();
            sendTo(ws, error("set_auto_compaction", settingError?.message || String(settingError)));
          }
          break;
        }

        case "compact": {
          if (!ctx) {
            sendTo(ws, error("compact", "No context available"));
            break;
          }
          if (compactionState.active) {
            sendTo(ws, success("compact", { started: false, alreadyRunning: true, ...publicCompactionState() }));
            break;
          }
          if (!ctx.isIdle()) {
            sendTo(ws, error("compact", "Pi is busy; wait until the current response finishes"));
            break;
          }
          startCompaction("manual", false);
          const operationId = compactionState.operationId;
          try {
            ctx.compact({
              customInstructions: command.customInstructions,
              onComplete: (result: any) => {
                if (compactionState.operationId !== operationId) return;
                // Coalesce this richer callback with session_compact. It carries
                // the estimate that the session lifecycle hook may omit.
                scheduleCompactionFinish({
                  reason: "manual",
                  summary: result?.summary,
                  tokensBefore: result?.tokensBefore,
                  estimatedTokensAfter: result?.estimatedTokensAfter,
                });
              },
              onError: (err: any) => {
                if (compactionState.operationId !== operationId) return;
                finishCompaction({ reason: "manual", error: err?.message || String(err) });
              },
            });
            sendTo(ws, success("compact", { started: true, ...publicCompactionState() }));
          } catch (compactError: any) {
            const message = compactError?.message || String(compactError);
            finishCompaction({ reason: "manual", error: message });
            sendTo(ws, error("compact", message));
          }
          break;
        }

        case "export_html": {
          if (!ctx) {
            sendTo(ws, error("export_html", "No context available"));
            break;
          }
          try {
            const sessionFile = ctx.sessionManager.getSessionFile();
            if (!sessionFile) throw new Error("No session file to export");
            const { execFileSync } = require("node:child_process");
            const args = ["--export", sessionFile];
            if (command.outputPath) {
              const outputPath = resolveAllowedWorkspacePath(String(command.outputPath));
              if (!outputPath) throw new Error("Export path must already exist inside the active workspace");
              args.push(outputPath);
            }
            const output = execFileSync("pi", args, { cwd: process.cwd(), timeout: 30000, encoding: "utf-8" });
            // pi prints the output path
            const result = output.trim().split("\n").pop() || sessionFile.replace(".jsonl", ".html");
            sendTo(ws, success("export_html", { path: result }));
          } catch (e: any) {
            sendTo(ws, error("export_html", e.message));
          }
          break;
        }

        // ─── Commands & Files ───
        // ─── Sync ───
        case "mirror_sync_request": {
          if (ctx) {
            const snapshot = await buildStateSnapshot(ctx);
            sendTo(ws, snapshot);
          } else {
            sendTo(ws, { type: "mirror_sync", entries: [], model: null });
          }
          break;
        }

        // ─── Auth ───
        case "get_auth": {
          sendTo(ws, success("get_auth", { configured: AUTH_CONFIGURED, enabled: authEnabled }));
          break;
        }

        case "set_auth": {
          if (HUB_WORKER) {
            sendTo(ws, error("set_auth", "Access is managed by the Tau hub"));
            break;
          }
          if (!AUTH_CONFIGURED) {
            sendTo(ws, error("set_auth", "No credentials configured. Set tau.user and tau.pass in settings.json"));
            break;
          }
          if (!IS_LOOPBACK_BIND && command.enabled !== true) {
            sendTo(ws, error("set_auth", "Authentication cannot be disabled on a non-loopback listener"));
            break;
          }
          authEnabled = !!command.enabled;
          saveTauSetting("authEnabled", authEnabled);
          broadcast({ type: "event", event: { type: "auth_changed", enabled: authEnabled } });
          sendTo(ws, success("set_auth", { enabled: authEnabled }));
          break;
        }

        case "get_providers": {
          const file = readModelsFile();
          const providers = Object.entries(file.providers || {}).map(([id, cfg]) => summarizeProvider(id, cfg));
          sendTo(ws, success("get_providers", { providers, path: MODELS_JSON_PATH }));
          break;
        }

        case "test_provider": {
          const baseUrl = String(command.baseUrl || "").trim();
          const existing = readModelsFile().providers?.[String(command.id || "")] || {};
          const apiKey = command.apiKey ? String(command.apiKey) : resolveConfiguredApiKey(existing.apiKey);
          try {
            const records = await fetchRelayModelRecords(baseUrl, apiKey, command.headers);
            sendTo(ws, success("test_provider", {
              ok: true,
              count: records.length,
              models: records.slice(0, 40).map((item) => ({ id: item.id, name: item.name })),
            }));
          } catch (e: any) {
            sendTo(ws, error("test_provider", e?.name === "AbortError" ? "连接供应商超时" : (e?.message || "无法连接供应商")));
          }
          break;
        }

        case "save_provider": {
          const id = String(command.id || "").trim();
          if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)) {
            sendTo(ws, error("save_provider", "供应商 ID 只能用字母开头，并包含字母、数字、下划线或短横线"));
            break;
          }
          if (BUILTIN_PROVIDERS.has(id)) {
            sendTo(ws, error("save_provider", "不能覆盖 Pi 内置供应商，请换一个 ID"));
            break;
          }
          const baseUrl = String(command.baseUrl || "").trim();
          if (!/^https?:\/\//i.test(baseUrl)) {
            sendTo(ws, error("save_provider", "请填写以 http:// 或 https:// 开头的 API 地址"));
            break;
          }
          const api = normalizeRelayApi(baseUrl, command.api);
          const file = readModelsFile();
          const previous = file.providers[id] || {};
          const apiKey = command.apiKey ? String(command.apiKey) : previous.apiKey;
          if (!apiKey) {
            sendTo(ws, error("save_provider", "请填写 API Key"));
            break;
          }
          const compat = defaultRelayCompat(
            baseUrl,
            api,
            command.compat && typeof command.compat === "object"
              ? command.compat
              : previous.compat || {
                  supportsReasoningEffort: true,
                  maxTokensField: "max_tokens",
                },
          );
          let models = Array.isArray(previous.models) ? previous.models : [];
          let fetchError = "";
          if (command.fetchModels !== false) {
            try {
              const records = await fetchRelayModelRecords(baseUrl, resolveConfiguredApiKey(apiKey), command.headers);
              if (records.length > 0) {
                const existingById = new Map(models.map((m: any) => [normalizeModelId(m.id), m]));
                models = records.map((item) => {
                  const prev = existingById.get(item.id);
                  const official = lookupOfficialModel(item.id);
                  const resolved = resolveModelContext(item.id, prev, item.raw);
                  const maxTokens = upstreamMaxTokens(item.raw) || official?.maxTokens || prev?.maxTokens;
                  const persistWindow = resolved.customContextWindow || upstreamContextWindow(item.raw);
                  const explicitImageSupport = upstreamImageSupport(item.raw);
                  return {
                    id: item.id,
                    name: prev?.name || official?.name || item.name || item.id,
                    reasoning: upstreamReasoning(item.raw) ?? prev?.reasoning ?? official?.reasoning ?? true,
                    input: resolveModelInput(item.id, prev, item.raw),
                    ...(explicitImageSupport === false ? { inputProviderExplicit: true } : {}),
                    ...(persistWindow ? { contextWindow: persistWindow } : {}),
                    ...(maxTokens ? { maxTokens } : {}),
                    ...(resolved.customContextWindow ? { contextCustom: true } : {}),
                  };
                });
              }
            } catch (e: any) {
              fetchError = e?.message || "拉取模型列表失败";
            }
          }
          const nextCfg = {
            ...previous,
            name: String(command.name || previous.name || id),
            baseUrl: baseUrl.replace(/\/+$/, ""),
            api,
            apiKey,
            authHeader: command.authHeader !== false,
            compat,
            models,
          };
          if (command.headers && typeof command.headers === "object") nextCfg.headers = command.headers;
          file.providers[id] = nextCfg;
          writeModelsFile(file);
          providerMetadataCache.delete(id);
          try {
            pi.registerProvider(id, {
              name: nextCfg.name,
              baseUrl: nextCfg.baseUrl,
              api: nextCfg.api,
              apiKey: nextCfg.apiKey,
              authHeader: nextCfg.authHeader,
              compat: nextCfg.compat,
              headers: nextCfg.headers,
              models: (nextCfg.models || []).map(toPiModelConfig),
            });
          } catch (e: any) {
            console.warn(`[Mirror] Could not register provider ${id}: ${e?.message || e}`);
          }
          sendTo(ws, success("save_provider", {
            provider: summarizeProvider(id, nextCfg),
            fetchError: fetchError || undefined,
          }));
          break;
        }

        case "delete_provider": {
          const id = String(command.id || "").trim();
          if (!id) {
            sendTo(ws, error("delete_provider", "缺少供应商 ID"));
            break;
          }
          const file = readModelsFile();
          if (!file.providers[id]) {
            sendTo(ws, error("delete_provider", `没有找到供应商 ${id}`));
            break;
          }
          delete file.providers[id];
          writeModelsFile(file);
          providerMetadataCache.delete(id);
          try { pi.unregisterProvider(id); } catch {}
          sendTo(ws, success("delete_provider", { id }));
          break;
        }

        case "save_model_context": {
          const provider = String(command.provider || "").trim();
          const modelId = normalizeModelId(command.modelId || command.id);
          if (!provider || !modelId) {
            sendTo(ws, error("save_model_context", "缺少供应商或模型 ID"));
            break;
          }
          if (BUILTIN_PROVIDERS.has(provider)) {
            sendTo(ws, error("save_model_context", "内置供应商请在 models.json 里改 modelOverrides"));
            break;
          }
          const file = readModelsFile();
          const cfg = file.providers[provider];
          if (!cfg) {
            sendTo(ws, error("save_model_context", `没有找到供应商 ${provider}`));
            break;
          }
          const reset = command.reset === true || command.contextWindow === null || command.contextWindow === "";
          const nextWindow = reset ? undefined : readPositiveNumber(command.contextWindow);
          if (!reset && !nextWindow) {
            sendTo(ws, error("save_model_context", "请填写大于 0 的上下文长度"));
            break;
          }
          const models = Array.isArray(cfg.models) ? [...cfg.models] : [];
          const idx = models.findIndex((item: any) => normalizeModelId(item?.id) === modelId);
          const prev = idx >= 0 ? models[idx] : { id: modelId };
          const next = { ...prev, id: modelId };
          if (reset) {
            delete next.contextCustom;
            delete next.contextWindow;
          } else {
            next.contextWindow = nextWindow;
            next.contextCustom = true;
          }
          if (idx >= 0) models[idx] = next;
          else models.push(next);
          cfg.models = models;
          file.providers[provider] = cfg;
          writeModelsFile(file);
          providerMetadataCache.delete(provider);
          const resolved = resolveModelContext(modelId, next, null);
          let activeModelRefreshed = false;
          try {
            const registered = (cfg.models || []).map(toPiModelConfig);
            if (registered.length > 0) {
              pi.registerProvider(provider, {
                api: normalizeRelayApi(cfg.baseUrl, cfg.api),
                compat: defaultRelayCompat(cfg.baseUrl, cfg.api, cfg.compat),
                models: registered,
              });
              // Re-registering updates the registry but does not mutate the
              // already-selected model object. Refresh it immediately when safe
              // so a context edit affects Pi's real budget, not only the picker.
              if (ctx && ctx.isIdle() && ctx.model?.provider === provider && normalizeModelId(ctx.model?.id) === modelId) {
                const refreshed = (await ctx.modelRegistry.getAvailable()).find(
                  (item: any) => item.provider === provider && normalizeModelId(item.id) === modelId,
                );
                if (refreshed) activeModelRefreshed = await setModelSerially(refreshed);
              }
            }
          } catch (e: any) {
            console.warn(`[Mirror] Could not re-register ${provider} after context edit: ${e?.message || e}`);
          }
          sendTo(ws, success("save_model_context", {
            provider,
            modelId,
            ...resolved,
            activeModelRefreshed,
            runtimeContextWindow: ctx?.model?.provider === provider && normalizeModelId(ctx.model?.id) === modelId
              ? readPositiveNumber(ctx.model?.contextWindow)
              : undefined,
          }));
          break;
        }

        default: {
          sendTo(ws, error(command.type, `Unknown command: ${command.type}`));
        }
      }
    } catch (e: any) {
      sendTo(ws, error(command.type || "unknown", e.message || String(e)));
    }
  }

  // ═══════════════════════════════════════
  // Static file server
  // ═══════════════════════════════════════
  function serveStaticFile(req: http.IncomingMessage, res: http.ServerResponse) {
    setSecurityHeaders(res);
    let urlPath = req.url || "/";

    // Before anything else, including the health check and the password.
    if (!hostIsExpected(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(refusedHostMessage(hostGuard.printable(req.headers.host)));
      return;
    }

    // A hub worker is reachable only through the hub.
    if (HUB_WORKER && !hasHubSecret(req)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "This session is served through the Tau hub" }));
      return;
    }

    // Auth gate — exempt /api/health for monitoring
    if (authEnabled && urlPath !== "/api/health" && !checkBasicAuth(req)) {
      sendAuthRequired(res);
      return;
    }

    // Handle API routes
    if (urlPath.startsWith("/api/")) {
      void handleApiRoute(req, res, urlPath).catch((error: any) => {
        if (res.headersSent || res.writableEnded) return;
        res.writeHead(error?.statusCode || 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: error?.message || "Internal server error" }));
      });
      return;
    }

    // Strip query params
    urlPath = urlPath.split("?")[0];

    // Default to index.html
    if (urlPath === "/") urlPath = "/index.html";

    // Compressed, memory-cached static serving shared with the hub.
    staticServer.serve(req, res, urlPath).then((handled) => {
      if (handled) return;
      res.writeHead(404);
      res.end("Not Found");
    }).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }

  // ═══════════════════════════════════════
  // API routes (sessions list, etc.)
  // ═══════════════════════════════════════
  async function handleApiRoute(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) {
    setSecurityHeaders(res);
    // The control plane is same-origin only. This blocks cross-site browser
    // requests even when Basic Auth credentials are cached by the browser.
    const origin = req.headers.origin;
    const host = req.headers.host || "localhost";
    if (!requestHasSameOrigin(req)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden origin" }));
      return;
    }
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Vary", "Origin");

    if (req.method === "OPTIONS") {
      res.writeHead(200);
      res.end();
      return;
    }

    if (urlPath === "/api/qr") {
      if (!mirrorUrl) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Server not ready" }));
        return;
      }
      const qrPromises = [QRCode.toDataURL(mirrorUrl, { width: 256, margin: 2 })];
      if (tailscaleUrl) qrPromises.push(QRCode.toDataURL(tailscaleUrl, { width: 256, margin: 2 }));
      Promise.all(qrPromises).then((dataUrls: string[]) => {
        const tsSection = tailscaleUrl && dataUrls[1]
          ? `<p style="margin-top:24px;color:rgba(255,255,255,0.3);font-size:11px">TAILSCALE</p><img src="${dataUrls[1]}" width="256" height="256" alt="Tailscale QR"><a href="${tailscaleUrl}">${tailscaleUrl}</a>`
          : "";
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!DOCTYPE html>
<html><head><meta name="viewport" content="width=device-width"><title>Tau — Connect</title>
<style>body{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#131316;color:#fff;font-family:-apple-system,sans-serif}
img{border-radius:12px}a{color:#b87a5c;font-size:18px;margin-top:16px}p{color:rgba(255,255,255,0.5);font-size:13px;margin-top:8px}</style>
</head><body><p style="color:rgba(255,255,255,0.3);font-size:11px">LAN</p><img src="${dataUrls[0]}" width="256" height="256" alt="QR Code"><a href="${mirrorUrl}">${mirrorUrl}</a>${tsSection}<p style="margin-top:16px">Scan to open Tau on your phone</p></body></html>`);
      }).catch((e: any) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      });
      return;
    }

    if (urlPath === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      const health: Record<string, any> = { status: "ok", mode: "mirror", mirrorUrl, tailscaleUrl: tailscaleUrl || undefined, platform: process.platform };
      // Session details are for the hub dashboard and for callers that are
      // already allowed to use this API; an anonymous probe gets status only.
      if (HUB_WORKER || !authEnabled || checkBasicAuth(req)) {
        health.hubWorker = HUB_WORKER;
        health.sessionFile = latestCtx?.sessionManager.getSessionFile() || null;
        health.sessionName = (runtimeActive ? pi.getSessionName() : null) || null;
        health.cwd = workspaceRoot();
        health.isStreaming = compactionState.active || (!!latestCtx && !latestCtx.isIdle());
        health.workState = getAuthoritativeWorkState(latestCtx);
        health.clients = clients.size;
      }
      res.end(JSON.stringify(health));
      return;
    }

    // Queue modes and the network proxy
    if (urlPath === "/api/settings/pi") {
      await handlePiSettingsRequest(req, res);
      return;
    }

    // Packages and skills
    if (urlPath === "/api/packages" || urlPath.startsWith("/api/packages/") || urlPath.startsWith("/api/packages?") || urlPath.startsWith("/api/skills/")) {
      await handlePackagesRequest(req, res, urlPath);
      return;
    }

    // Provider accounts (sign in, sign out) and model tests
    if (urlPath.startsWith("/api/providers/") || urlPath === "/api/models/test") {
      await handleProviderRequest(req, res, urlPath);
      return;
    }

    // File viewer: what a file is, its text, its bytes, a Word preview, and
    // where a reference from the conversation points.
    const fileAction = /^\/api\/file\/(info|text|raw|docx|resolve)(?:\?|$)/.exec(urlPath)?.[1];
    if (fileAction && (req.method === "GET" || (fileAction === "raw" && req.method === "HEAD"))) {
      await handleFileRequest(req, res, fileAction);
      return;
    }
    if ((urlPath === "/api/files/upload" || urlPath.startsWith("/api/files/upload?")) && req.method === "POST") {
      await handleFileUpload(req, res);
      return;
    }

    // File preview — serve image bytes for thumbnail display in the browser
    if ((urlPath === "/api/file/preview" || urlPath.startsWith("/api/file/preview?")) && req.method === "GET") {
      const previewUrl = new URL(`http://localhost${req.url}`);
      const filePath = previewUrl.searchParams.get("path");
      if (!filePath) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "path required" }));
        return;
      }
      const allowedPath = resolveAllowedWorkspacePath(filePath, "file");
      if (!allowedPath) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "File is outside the active workspace" }));
        return;
      }
      const IMAGE_PREVIEW_MIMES: Record<string, string> = {
        png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
        gif: "image/gif", webp: "image/webp", ico: "image/x-icon",
      };
      const ext = path.extname(allowedPath).toLowerCase().slice(1);
      const mimeType = IMAGE_PREVIEW_MIMES[ext];
      if (!mimeType) {
        res.writeHead(415, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not a previewable image" }));
        return;
      }
      try {
        const stat = fs.statSync(allowedPath);
        if (stat.size > MAX_FILE_PREVIEW) throw new Error("File too large");
        res.writeHead(200, { "Content-Type": mimeType, "Cache-Control": "private, max-age=60" });
        fs.createReadStream(allowedPath).pipe(res);
      } catch (err: any) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (urlPath === "/api/instances") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ instances: getRunningInstances() }));
      return;
    }

    if (urlPath === "/api/projects" && req.method === "GET") {
      serveProjectsList(res);
      return;
    }

    if (urlPath === "/api/projects/launch" && req.method === "POST") {
      try {
          const { path: projectPath } = await readJsonBody(req, 64 * 1024);
          if (!projectPath || typeof projectPath !== "string") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "path required" }));
            return;
          }
          // Resolve ~ in path
          const resolved = projectPath.startsWith("~")
            ? path.join(process.env.HOME || "", projectPath.slice(1))
            : projectPath;
          if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Directory not found" }));
            return;
          }
          if (process.platform !== "darwin") {
            res.writeHead(501, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Project launching is supported on macOS only" }));
            return;
          }
          const { execFile } = await import("node:child_process");
          const shellCommand = `cd ${JSON.stringify(path.resolve(resolved))} && pi`;
          const script = 'tell app "iTerm2" to create window with default profile command ' + JSON.stringify(shellCommand);
          execFile("osascript", ["-e", script], (error) => {
            if (error) console.error("[Mirror] project launch failed:", error.message);
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e: any) {
          res.writeHead(e?.statusCode || 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: e.message }));
        }
      return;
    }

    if (urlPath === "/api/sessions" && req.method === "GET") {
      serveSessionsList(res);
      return;
    }

    // Lazy payloads referenced by slimmed entries: one image block, or the
    // complete entry when the snapshot shortened its text.
    if ((urlPath.startsWith("/api/session-blob?") || urlPath.startsWith("/api/session-entry?")) && req.method === "GET") {
      const params = new URL(`http://localhost${req.url}`).searchParams;
      const entry = await resolveEntryRef(params);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Entry not found" }));
        return;
      }
      if (urlPath.startsWith("/api/session-entry?")) {
        const refQuery = (req.url || "").split("?")[1]?.replace(/(^|&)block=\d+/g, "") || "";
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        // An attached session is asked for in full here; everything else
        // keeps its images as references.
        res.end(JSON.stringify({ entry: entry.type === "custom_message" ? entry : slimEntry(entry, refQuery, false) }));
        return;
      }
      const block = entry.message?.content?.[Number(params.get("block"))];
      const allowed = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
      if (block?.type !== "image" || typeof block.data !== "string" || !allowed.has(block.mimeType || "image/png")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Image not found" }));
        return;
      }
      const body = Buffer.from(block.data, "base64");
      // Entry ids never change, so the browser may keep the decoded image.
      res.writeHead(200, {
        "Content-Type": block.mimeType || "image/png",
        "Content-Length": body.length,
        "Cache-Control": "private, max-age=86400, immutable",
      });
      res.end(body);
      return;
    }

    // Full-text search across sessions
    if (urlPath.startsWith("/api/search") && req.method === "GET") {
      const searchUrl = new URL(`http://localhost${req.url}`);
      const q = searchUrl.searchParams.get("q") || "";
      serveSearch(res, q, req);
      return;
    }

    // Git worktrees: list, add, remove, and the session to open in one
    if (((urlPath === "/api/git/worktrees" || urlPath.startsWith("/api/git/worktrees?")) && (req.method === "GET" || req.method === "POST")) ||
        ((urlPath === "/api/git/worktrees/remove" || urlPath === "/api/git/worktrees/session") && req.method === "POST")) {
      await handleWorktreeRequest(req, res, urlPath);
      return;
    }

    // Git: changed files and per-file diff for the Changes panel
    if (urlPath === "/api/git/status" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(await gitStatus()));
      return;
    }
    if (urlPath.startsWith("/api/git/diff?") && req.method === "GET") {
      const diffUrl = new URL(`http://localhost${req.url}`);
      const result = await gitDiff(diffUrl.searchParams.get("path") || "");
      res.writeHead(result ? 200 : 404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(result || { error: "No diff for that path" }));
      return;
    }

    // File finder for @-mentions in the composer
    if (urlPath.startsWith("/api/files/find") && req.method === "GET") {
      const findUrl = new URL(`http://localhost${req.url}`);
      const result = await findWorkspaceFiles(String(findUrl.searchParams.get("q") || "").slice(0, 200));
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(result));
      return;
    }

    // File browser: list directory
    if (urlPath === "/api/files" || urlPath.startsWith("/api/files?")) {
      if (req.method !== "GET") { res.writeHead(405); res.end(); return; }
      try {
        const filesUrl = new URL(`http://localhost${req.url}`);
        const explicitPath = filesUrl.searchParams.get("path");
        let dirPath = explicitPath || workspaceRoot();
        if (!explicitPath && latestCtx) {
          try {
            const entries = latestCtx.sessionManager.getEntries();
            const sessionEntry = entries.find((e: any) => e.type === "session");
            if (sessionEntry?.cwd) dirPath = sessionEntry.cwd;
          } catch {}
        }
        const allowedDir = resolveAllowedWorkspacePath(dirPath, "directory");
        if (!allowedDir) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Directory is outside the active workspace" }));
          return;
        }
        serveFileList(res, allowedDir);
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // File browser: open file natively
    if (urlPath === "/api/open" && req.method === "POST") {
        try {
          const { filePath: requestedPath } = await readJsonBody(req, 64 * 1024);
          const fp = resolveAllowedWorkspacePath(String(requestedPath || ""));
          if (!fp) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Path is outside the active workspace" }));
            return;
          }
          const { execFile } = await import("node:child_process");
          if (process.platform === "win32") {
            execFile("explorer.exe", [fp], (err) => {
              if (err) console.error("[Mirror] open failed:", err.message);
            });
          } else if (process.platform === "darwin") {
            execFile("open", [fp], (err) => {
              if (err) console.error("[Mirror] open failed:", err.message);
            });
          } else {
            execFile("xdg-open", [fp], (err) => {
              if (err) console.error("[Mirror] open failed:", err.message);
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (err: any) {
          res.writeHead(err?.statusCode || 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      return;
    }

    // Session file endpoint: /api/sessions/:dirName/:file
    const sessionUrl = new URL(`http://localhost${req.url || urlPath}`);
    const sessionMatch = sessionUrl.pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)$/);
    if (sessionMatch && req.method === "GET") {
      const beforeRaw = sessionUrl.searchParams.get("before");
      const limitRaw = sessionUrl.searchParams.get("limit");
      const before = beforeRaw === null ? undefined : Number(beforeRaw);
      const limit = Math.max(20, Math.min(200, Number(limitRaw) || 120));
      const pageDir = decodeURIComponent(sessionMatch[1]);
      const pageFile = decodeURIComponent(sessionMatch[2]);
      // The live session with branches in it: only the current path is shown.
      let onPath: Set<string> | null = null;
      if (latestCtx && sessionPathsEqual(latestCtx.sessionManager.getSessionFile(), path.join(SESSIONS_DIR, pageDir, pageFile))) {
        try { onPath = branchState(latestCtx).onPath; } catch {}
      }
      serveSessionFilePage(
        res,
        pageDir,
        pageFile,
        Number.isFinite(before) ? before : undefined,
        limit,
        onPath,
      );
      return;
    }

    // RPC proxy — handle via WebSocket command handler
    if (urlPath === "/api/rpc" && req.method === "POST") {
        try {
          const command = await readJsonBody(req);
          // Create a fake WebSocket-like object to capture the response.
          const responsePromise = new Promise<any>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("RPC timed out")), 30000);
            const fakeWs = {
              readyState: WebSocket.OPEN,
              send: (data: string) => {
                // A command may announce something to its socket before it
                // answers (resume_session sends session_switch first). The
                // HTTP caller is waiting for the answer.
                const message = JSON.parse(data);
                if (message?.type === "session_switch") return;
                clearTimeout(timer);
                resolve(message);
              },
            } as any;
            void handleCommand(fakeWs, command);
          });
          const response = await responsePromise;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(response));
        } catch (e: any) {
          res.writeHead(e?.statusCode || 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: e.message }));
        }
      return;
    }

    // Session switch — in mirror mode, this is a no-op (session is controlled by TUI)
    if (urlPath === "/api/sessions/switch" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, mirror: true, note: "Session switching is controlled by the TUI in mirror mode" }));
      return;
    }

    // Session delete — only jsonl files inside the Pi sessions directory.
    if (urlPath === "/api/sessions/delete" && req.method === "POST") {
        try {
          const { filePath } = await readJsonBody(req, 64 * 1024);
          const sessionPath = resolveAllowedSessionPath(String(filePath || ""));
          if (!sessionPath) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid" }));
            return;
          }
          const currentFile = latestCtx?.sessionManager.getSessionFile();
          const isLive =
            (currentFile && path.resolve(currentFile) === sessionPath) ||
            getRunningInstances().some((inst) => {
              try { return path.resolve(inst.sessionFile || "") === sessionPath; }
              catch { return false; }
            });
          if (isLive) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "live" }));
            return;
          }
          fs.unlinkSync(sessionPath);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true }));
        } catch (err: any) {
          res.writeHead(err?.statusCode || 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message || "delete_failed" }));
        }
      return;
    }

    if (urlPath === "/api/sessions/rename" && req.method === "POST") {
        try {
          const { filePath, name } = await readJsonBody(req, 64 * 1024);
          const sessionPath = resolveAllowedSessionPath(String(filePath || ""));
          if (!sessionPath) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid" }));
            return;
          }
          const ownerRequest = req.headers["x-tau-rename-owner"] === "1";
          const result = await renameSessionFile(sessionPath, String(name || ""), ownerRequest);
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ success: true, ...result }));
        } catch (err: any) {
          const message = err?.message || "rename_failed";
          const code = err?.statusCode || (message === "empty" ? 400 : message === "owner_unavailable" ? 409 : 500);
          res.writeHead(code, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ error: message }));
        }
      return;
    }

    // Memoryd check
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  }

  // ═══════════════════════════════════════
  // Sessions list endpoint
  // ═══════════════════════════════════════
  // tmux/pgrep/lsof are synchronous child processes. Probing them on every
  // sidebar refresh blocked Pi's event loop, so the answer is reused briefly.
  let tmuxFilesCache: { at: number; files: Set<string> } | null = null;
  function getTmuxSessionFiles(): Set<string> {
    const now = Date.now();
    if (tmuxFilesCache && now - tmuxFilesCache.at < 15000) return tmuxFilesCache.files;
    const files = probeTmuxSessionFiles();
    tmuxFilesCache = { at: now, files };
    return files;
  }

  function probeTmuxSessionFiles(): Set<string> {
    if (process.platform === "win32") return new Set();
    try {
      const { execFileSync } = require("node:child_process");
      // Get tmux pane PIDs without invoking a shell.
      const paneOutput = execFileSync("tmux", ["list-panes", "-a", "-F", "#{pane_pid}"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const tmuxFiles = new Set<string>();

      for (const shellPid of paneOutput.trim().split("\n").filter((value: string) => /^\d+$/.test(value))) {
        try {
          // Find Pi (node) processes that are children of tmux shells.
          const children = execFileSync("pgrep", ["-P", shellPid], { encoding: "utf8" });
          for (const pid of children.trim().split("\n").filter((value: string) => /^\d+$/.test(value))) {
            // Check what .jsonl files this process has open. Filter in-process
            // rather than piping through grep.
            const lsofOut = execFileSync("lsof", ["-p", pid], { encoding: "utf8" });
            for (const line of lsofOut.trim().split("\n").filter(Boolean)) {
              const match = line.match(/\/.+\.jsonl$/);
              if (match) tmuxFiles.add(match[0]);
            }
          }
        } catch { /* no match */ }
      }
      return tmuxFiles;
    } catch {
      return new Set();
    }
  }

  function serveProjectsList(res: http.ServerResponse) {
    const projectsDir = TAU_SETTINGS.projectsDir;
    if (!projectsDir) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: [] }));
      return;
    }

    const resolved = projectsDir.startsWith("~")
      ? path.join(process.env.HOME || "", projectsDir.slice(1))
      : projectsDir;

    if (!fs.existsSync(resolved)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: [], error: "Directory not found" }));
      return;
    }

    try {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      const instances = getRunningInstances();

      // Build session count + recency map from session history
      const sessionInfo = new Map<string, { count: number; lastActive: number }>();
      if (fs.existsSync(SESSIONS_DIR)) {
        for (const dir of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
          if (!dir.isDirectory()) continue;
          const decodedPath = dir.name.replace(/^--/, "/").replace(/--$/, "").replace(/-/g, "/");
          // Check if this session dir maps to a subdirectory of the projects folder
          if (!decodedPath.startsWith(resolved + "/") && !decodedPath.startsWith(resolved)) continue;

          const sessionDir = path.join(SESSIONS_DIR, dir.name);
          const files = fs.readdirSync(sessionDir).filter(f => f.endsWith(".jsonl"));
          let lastMtime = 0;
          for (const f of files) {
            try {
              const stat = fs.statSync(path.join(sessionDir, f));
              if (stat.mtimeMs > lastMtime) lastMtime = stat.mtimeMs;
            } catch {}
          }
          sessionInfo.set(decodedPath, { count: files.length, lastActive: lastMtime });
        }
      }

      const projects = entries
        .filter(e => e.isDirectory() && !e.name.startsWith("."))
        .map(e => {
          const fullPath = path.join(resolved, e.name);
          const info = sessionInfo.get(fullPath) || { count: 0, lastActive: 0 };
          const isActive = instances.some(i => i.cwd === fullPath);
          return {
            name: e.name,
            path: fullPath,
            sessionCount: info.count,
            lastActive: info.lastActive || null,
            active: isActive,
          };
        });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects }));
    } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
  }

  // Parsed list metadata per session file, validated by size + mtime and
  // persisted across restarts. An unchanged session costs one stat().
  type SessionListMeta = {
    id: string | null;
    timestamp: string;
    name: string | null;
    firstMessage: string | null;
    cwd: string | null;
    userMessageCount: number;
    lineCount: number;
  };
  const sessionMetaCache = createFileMetaCache({
    persistPath: path.join(PI_AGENT_DIR, "tau-session-meta-v1.json"),
    version: 1,
    maxEntries: 20000,
    maxFileBytes: 32 * 1024 * 1024,
  });

  async function sessionListMeta(filePath: string, stat: fs.Stats): Promise<SessionListMeta> {
    const cached = sessionMetaCache.get(filePath, stat) as SessionListMeta | undefined;
    if (cached) return cached;
    const head = await readSessionHead(filePath);
    let name: string | null = head.sessionName;
    const latestName = await readLatestSessionNameForList(filePath);
    if (latestName !== null) name = latestName || null;
    const meta: SessionListMeta = {
      id: head.id,
      timestamp: head.timestamp,
      name,
      firstMessage: head.firstMessage,
      cwd: head.cwd,
      userMessageCount: head.userMessageCount,
      lineCount: head.lineCount,
    };
    sessionMetaCache.set(filePath, stat, meta);
    return meta;
  }

  async function serveSessionsList(res: http.ServerResponse) {
    try {
      let dirEntries: fs.Dirent[];
      try {
        dirEntries = await fs.promises.readdir(SESSIONS_DIR, { withFileTypes: true });
      } catch {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ projects: [] }));
        return;
      }

      const tmuxFiles = getTmuxSessionFiles();
      const currentFile = latestCtx?.sessionManager.getSessionFile() || "";
      const directories = dirEntries.filter((dir) => dir.isDirectory());

      const projectResults = await mapLimit(directories, 4, async (dir) => {
        const projectDir = path.join(SESSIONS_DIR, dir.name);
        let files: string[];
        try {
          files = (await fs.promises.readdir(projectDir)).filter((f) => f.endsWith(".jsonl"));
        } catch {
          return null;
        }
        const decodedPath = dir.name.replace(/^--/, "/").replace(/--$/, "").replace(/-/g, "/");

        const parsedSessions = await mapLimit(files, 8, async (file) => {
          try {
            const filePath = path.join(projectDir, file);
            const stat = await fs.promises.stat(filePath);
            const meta = await sessionListMeta(filePath, stat);
            if (!meta.id) return null;
            const isCurrent = !!currentFile && sessionPathsEqual(currentFile, filePath);
            // Pipe-mode runs leave tiny files that are not real conversations.
            if (!isCurrent && meta.userMessageCount <= 1 && meta.lineCount <= 8) return null;
            const isTmux = tmuxFiles.has(filePath);
            return {
              id: meta.id,
              timestamp: meta.timestamp,
              name: meta.name,
              firstMessage: meta.firstMessage,
              cwd: meta.cwd,
              file,
              filePath,
              mtime: stat.mtimeMs,
              ...(isTmux && { tmux: true }),
            };
          } catch {
            return null;
          }
        });

        const sessions = parsedSessions.filter(Boolean) as any[];
        sessions.sort((a, b) => b.mtime - a.mtime);
        // The directory name encodes the cwd lossily ("-" stands for both "/"
        // and a literal dash). Prefer the cwd recorded in the session header.
        const recordedCwd = sessions.find((session) => typeof session.cwd === "string" && session.cwd)?.cwd;
        if (sessions.length === 0) return null;
        const projectPath = recordedCwd || decodedPath;
        knownProjectDirs.add(projectPath);
        return { path: projectPath, dirName: dir.name, sessions, repo: projectRepo(projectPath) };
      });

      const projects = projectResults.filter(Boolean) as any[];
      projects.sort((a, b) => {
        const aTime = a.sessions[0]?.mtime || 0;
        const bTime = b.sessions[0]?.mtime || 0;
        return bTime - aTime;
      });

      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ projects }));
    } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
  }

  // From this size on the interface suggests continuing in a fresh file.
  // Measured on Pi 1.9: at 270 MB a turn waits about half a second longer and
  // Pi holds 0.45 GB; at 1.35 GB it is eight seconds and 1.8 GB.
  const LONG_SESSION_BYTES = Math.max(1, Number(process.env.TAU_LONG_SESSION_MB) || 256) * 1024 * 1024;

  // A session file written by /tau-rollover records which file it continues
  // and at which byte that file's part of the history ends.
  function sessionContinuation(filePath: string, dirName: string): { dirName: string; file: string; before: number } | null {
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, "r");
      const head = Buffer.allocUnsafe(16 * 1024);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      const newline = head.subarray(0, read).indexOf(10);
      if (newline < 0) return null;
      const link = JSON.parse(head.subarray(0, newline).toString("utf8"))?.tauContinues;
      const before = Number(link?.before);
      if (typeof link?.file !== "string" || !Number.isSafeInteger(before) || before <= 0) return null;
      // Only a sibling file, never a path.
      const file = path.basename(link.file);
      const parent = resolveAllowedSessionPath(path.join(path.dirname(filePath), file));
      if (!parent || sessionPathsEqual(parent, filePath) || fs.statSync(parent).size < before) return null;
      return { dirName, file, before };
    } catch {
      return null;
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    }
  }

  // Session history is read backwards in pages. This keeps a long JSONL file
  // from being fully parsed + serialized on the server and fully JSON.parsed
  // by the browser before the newest messages become usable.
  function serveSessionFilePage(
    res: http.ServerResponse,
    dirName: string,
    file: string,
    before: number | undefined,
    limit: number,
    onPath: Set<string> | null = null,
  ) {
    const candidate = path.join(SESSIONS_DIR, dirName, file);
    const filePath = resolveAllowedSessionPath(candidate);

    if (!filePath) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Session not found" }));
      return;
    }

    let fd: number | null = null;
    try {
      const stat = fs.statSync(filePath);
      let end = Math.max(0, Math.min(stat.size, before ?? stat.size));
      const blockSize = 64 * 1024;
      fd = fs.openSync(filePath, "r");
      let entries: any[] = [];
      let cursor = 0;
      // When only one branch is shown, a stretch of the file can belong
      // entirely to other branches; keep reading back until something of
      // this one turns up (bounded, so a request cannot scan without end).
      for (let round = 0; round < 400; round++) {
      let pos = end;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let newlineCount = 0;

      // One extra newline is needed because the first line in a backwards-read
      // buffer may be partial. Single huge JSONL entries are still supported.
      while (pos > 0 && newlineCount < limit + 1) {
        const size = Math.min(blockSize, pos);
        pos -= size;
        const chunk = Buffer.allocUnsafe(size);
        fs.readSync(fd, chunk, 0, size, pos);
        for (let i = 0; i < chunk.length; i++) {
          if (chunk[i] === 10) newlineCount++;
        }
        chunks.unshift(chunk);
        totalBytes += chunk.length;
      }
      const data = Buffer.concat(chunks, totalBytes);

      const lines: Array<{ start: number; text: string }> = [];
      let startsAtLineBoundary = pos === 0;
      if (!startsAtLineBoundary && pos > 0) {
        const previous = Buffer.allocUnsafe(1);
        fs.readSync(fd, previous, 0, 1, pos - 1);
        startsAtLineBoundary = previous[0] === 10;
      }
      let lineStart = 0;
      for (let i = 0; i <= data.length; i++) {
        const atEnd = i === data.length;
        if (!atEnd && data[i] !== 10) continue;
        // If the buffer starts in the middle of a line, discard that fragment.
        const partialAtStart = !startsAtLineBoundary && lineStart === 0;
        const hasBytes = i > lineStart;
        if (!partialAtStart && hasBytes) {
          const text = data.subarray(lineStart, i).toString("utf8").replace(/\r$/, "");
          if (text.trim()) lines.push({ start: pos + lineStart, text });
        }
        lineStart = i + 1;
      }

      const selected = lines.slice(-limit);
      entries = [];
      const refBase = `dir=${encodeURIComponent(dirName)}&file=${encodeURIComponent(file)}`;
      for (const line of selected) {
        try {
          const entry = JSON.parse(line.text);
          if (onPath && typeof entry?.id === "string" && !onPath.has(entry.id)) continue;
          entries.push(slimEntry(entry, `${refBase}&offset=${line.start}&entry=${encodeURIComponent(String(entry?.id || ""))}`, false));
        } catch {}
      }
      cursor = selected.length > 0 ? selected[0].start : 0;
      if (!onPath || entries.length > 0 || cursor === 0) break;
      end = cursor;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({
        entries,
        cursor,
        hasMore: cursor > 0,
        fileSize: stat.size,
        // At the start of a file that continues another one, say where the
        // earlier history is so the reader can keep scrolling back into it.
        ...(cursor === 0 ? { continuation: sessionContinuation(filePath, dirName) } : {}),
      }));
    } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e?.message || "history_read_failed" }));
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  // ═══════════════════════════════════════
  // File browser
  // ═══════════════════════════════════════

  const IGNORED_NAMES = new Set([
    "node_modules", ".git", "__pycache__", ".DS_Store", ".Trash",
    ".next", ".nuxt", "dist", "build", ".cache", ".turbo",
    "venv", ".venv", "env", ".env.local",
    ".pi", "coverage", ".nyc_output", ".parcel-cache",
  ]);

  // ── Provider accounts and model tests ─────────────────────────────────
  // Pi 1.9 keeps sign-in in its model runtime: login(provider, type,
  // interaction), where the interaction asks questions (a key, a pasted
  // code, a choice) and reports events (a URL to open, a device code). The
  // extension API only hands out a facade over that runtime, so it is reached
  // through the facade; when a Pi version has no such runtime the page says
  // that sign-in has to be done in Pi itself.
  function modelRuntime(): any | null {
    const runtime = (latestCtx?.modelRegistry as any)?.runtime;
    return runtime && typeof runtime.login === "function" && typeof runtime.getProviders === "function" ? runtime : null;
  }

  // The installation's device ID, which sign-in with ChatGPT sends along.
  // Pi keeps it in settings.json and creates it on first need; its own
  // settings manager is used for that, so the page and the terminal count as
  // one installation and the file is written under Pi's lock.
  let deviceIdSettings: any = null;
  let fallbackDeviceId = "";
  async function prepareDeviceId(): Promise<void> {
    deviceIdSettings = (await piPackageTools())?.settingsManager ?? null;
  }
  function piDeviceId(): string {
    try {
      const id = deviceIdSettings?.getOrCreateDeviceId?.();
      if (typeof id === "string" && id) return id;
    } catch {}
    try {
      const stored = JSON.parse(fs.readFileSync(agentSettingsPath(), "utf8")).deviceId;
      if (typeof stored === "string" && stored) return stored;
    } catch {}
    return fallbackDeviceId || (fallbackDeviceId = randomUUID());
  }

  // The sign-in conversation itself (questions, events, cancel, time-out)
  // lives in lib/provider-login.mjs.
  const loginSessions = createLoginSessions({
    loginOptions: () => ({ getDeviceId: piDeviceId }),
    onDone: (session: any) => broadcast({ type: "event", event: { type: "provider_accounts_changed", provider: session.provider } }),
  });

  async function providerAccounts() {
    const runtime = modelRuntime();
    if (!runtime) return { supported: false, providers: [] };
    let stored: readonly any[] = [];
    try { stored = await runtime.listCredentials(); } catch {}
    const custom = new Set(Object.keys(readModelsFile().providers || {}));
    const providers = runtime.getProviders().map((provider: any) => {
      const status = runtime.getProviderAuthStatus(provider.id) || { configured: false };
      const apiKey = provider.auth?.apiKey;
      const oauth = provider.auth?.oauth;
      let models = 0;
      try { models = provider.getModels().length; } catch {}
      return {
        id: provider.id,
        name: provider.name || provider.id,
        models,
        custom: custom.has(provider.id),
        configured: !!status.configured,
        source: status.source || null,
        sourceLabel: status.label || null,
        stored: stored.find((item) => item.providerId === provider.id)?.type || null,
        apiKey: apiKey ? { name: apiKey.name, canSet: typeof apiKey.login === "function" } : null,
        oauth: oauth ? { name: oauth.name, subscription: !!oauth.isSubscription, loginLabel: oauth.loginLabel || null } : null,
      };
    }).sort((a: any, b: any) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name));
    return { supported: true, providers };
  }

  function startProviderLogin(providerId: string, type: "api_key" | "oauth") {
    const runtime = modelRuntime();
    if (!runtime) throw Object.assign(new Error("This version of Pi does not offer sign-in to extensions"), { statusCode: 501 });
    const provider = runtime.getProvider(providerId);
    const method = type === "oauth" ? provider?.auth?.oauth : provider?.auth?.apiKey;
    if (!provider || typeof method?.login !== "function") throw Object.assign(new Error("That provider cannot be signed in to this way"), { statusCode: 400 });
    return loginSessions.start(runtime, providerId, type);
  }

  /** A real request with a few tokens: does this model answer, and how fast? */
  async function testModel(providerId: string, modelId: string) {
    const registry: any = latestCtx?.modelRegistry;
    const model = registry?.find?.(providerId, modelId);
    if (!model) return { ok: false, error: "No such model" };
    const started = Date.now();
    try {
      const context = { messages: [{ role: "user", content: [{ type: "text", text: "Reply with the single word: ok" }], timestamp: Date.now() }] };
      const options = { maxTokens: 64, signal: AbortSignal.timeout(45_000) };
      const runtime = modelRuntime();
      const message: any = runtime?.completeSimple ? await runtime.completeSimple(model, context, options) : await registry.complete(model, context, options);
      const ms = Date.now() - started;
      if (message?.stopReason === "error" || message?.stopReason === "aborted") return { ok: false, ms, error: String(message.errorMessage || "The model returned an error") };
      const text = (Array.isArray(message?.content) ? message.content : []).filter((block: any) => block.type === "text").map((block: any) => block.text).join("").trim();
      return { ok: true, ms, reply: text.slice(0, 120), usage: message?.usage ? { input: message.usage.input, output: message.usage.output } : null };
    } catch (e: any) {
      return { ok: false, ms: Date.now() - started, error: e?.name === "TimeoutError" ? "No answer within 45 seconds" : String(e?.message || e) };
    }
  }

  async function handleProviderRequest(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string): Promise<void> {
    try {
      const route = urlPath.split("?")[0];
      if (route === "/api/providers/accounts" && req.method === "GET") return sendJson(res, 200, await providerAccounts());
      if (route === "/api/providers/models" && req.method === "GET") {
        const providerId = new URL(`http://localhost${req.url}`).searchParams.get("provider") || "";
        const runtime = modelRuntime();
        const current: any = latestCtx?.model;
        const models = (runtime ? runtime.getModels(providerId) : []).map((model: any) => ({
          id: model.id,
          // Image and classifier models are listed but cannot hold a conversation.
          chat: !model.type || model.type === "chat",
          name: model.name || model.id,
          contextWindow: model.contextWindow || null,
          reasoning: !!model.reasoning,
          images: Array.isArray(model.input) && model.input.includes("image"),
          current: !!current && current.provider === providerId && current.id === model.id,
        }));
        return sendJson(res, 200, { provider: providerId, models });
      }
      const sessionMatch = /^\/api\/providers\/login\/([0-9a-f]{24})(\/answer|\/cancel)?$/.exec(route);
      if (sessionMatch) {
        const gone = { error: "That sign-in is no longer running" };
        if (!sessionMatch[2] && req.method === "GET") {
          const session = loginSessions.get(sessionMatch[1]);
          return session ? sendJson(res, 200, session) : sendJson(res, 404, gone);
        }
        if (sessionMatch[2] === "/cancel" && req.method === "POST") {
          req.resume();
          const session = loginSessions.cancel(sessionMatch[1]);
          return session ? sendJson(res, 200, session) : sendJson(res, 404, gone);
        }
        if (sessionMatch[2] === "/answer" && req.method === "POST") {
          const body = await readJsonBody(req, 64 * 1024);
          const session = loginSessions.answer(sessionMatch[1], body.promptId, body.value);
          if (session === null) return sendJson(res, 404, gone);
          if (session === false) return sendJson(res, 409, { error: "Nothing is waiting for that answer" });
          return sendJson(res, 200, session);
        }
      }
      if (req.method !== "POST") return sendJson(res, 404, { error: "Not found" });
      const body = await readJsonBody(req, 64 * 1024);
      if (route === "/api/providers/login") {
        const type = body.type === "oauth" ? "oauth" : "api_key";
        await prepareDeviceId();
        return sendJson(res, 200, startProviderLogin(String(body.provider || ""), type));
      }
      if (route === "/api/providers/logout") {
        const runtime = modelRuntime();
        if (!runtime) return sendJson(res, 501, { error: "This version of Pi does not offer sign-out to extensions" });
        await runtime.logout(String(body.provider || ""));
        broadcast({ type: "event", event: { type: "provider_accounts_changed", provider: String(body.provider || "") } });
        return sendJson(res, 200, { ok: true });
      }
      if (route === "/api/models/test") return sendJson(res, 200, await testModel(String(body.provider || ""), String(body.model || "")));
      sendJson(res, 404, { error: "Not found" });
    } catch (e: any) {
      sendJson(res, e?.statusCode || 500, { error: e?.message || "provider_request_failed" });
    }
  }

  // ── Pi settings edited from the page ──────────────────────────────────
  // How queued messages are delivered (Pi's steeringMode / followUpMode) and
  // the network proxy (httpProxy). The queue modes go through Pi's settings
  // manager and reach a running session when it reloads; the proxy is read
  // when Pi starts, so it applies to Pi processes started afterwards.
  async function piSettingsOverview() {
    const tools = await piPackageTools();
    if (!tools) return { supported: false };
    let global: any = {};
    try { global = tools.settingsManager.getGlobalSettings() || {}; } catch {}
    return {
      supported: true,
      steeringMode: tools.settingsManager.getSteeringMode?.() || "one-at-a-time",
      followUpMode: tools.settingsManager.getFollowUpMode?.() || "one-at-a-time",
      httpProxy: maskProxy(typeof global.httpProxy === "string" ? global.httpProxy : ""),
      // What a proxy in the environment would be, so an empty field is not
      // mistaken for "no proxy in use".
      envProxy: maskProxy(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ""),
      needsReload: packagesNeedReload,
    };
  }

  async function handlePiSettingsRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (req.method === "GET") return sendJson(res, 200, await piSettingsOverview());
      if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
      const body = await readJsonBody(req, 16 * 1024);
      const tools = await piPackageTools();
      if (!tools) return sendJson(res, 501, { error: "This version of Pi does not offer its settings to extensions" });
      let restartNeeded = false;
      for (const key of ["steeringMode", "followUpMode"] as const) {
        if (body[key] === undefined) continue;
        if (!QUEUE_MODES.includes(body[key])) return sendJson(res, 400, { error: "Unknown mode", code: "bad_mode" });
        if (key === "steeringMode") tools.settingsManager.setSteeringMode(body[key]);
        else tools.settingsManager.setFollowUpMode(body[key]);
        packagesNeedReload = true;
      }
      await tools.settingsManager.flush?.();
      if (body.httpProxy !== undefined) {
        let current = "";
        try { current = String(tools.settingsManager.getGlobalSettings()?.httpProxy || ""); } catch {}
        const checked = checkProxy(body.httpProxy, current);
        if (!checked.ok) return sendJson(res, 400, { error: "That is not a proxy address Pi can use", code: checked.error });
        if (!checked.unchanged && (checked.value || "") !== current) {
          // Pi has no setter for this one; it is a key of the global settings file.
          writeJsonKey(agentSettingsPath(), "httpProxy", checked.value);
          restartNeeded = true;
        }
      }
      // Read again: this picks the file up as it now is.
      const overview = await piSettingsOverview();
      sendJson(res, 200, { ...overview, restartNeeded });
    } catch (e: any) {
      sendJson(res, e?.statusCode || 500, { error: e?.message || "settings_request_failed" });
    }
  }

  // ── Packages and skills ───────────────────────────────────────────────
  // Pi's own package manager does the work (the same one behind `pi install`,
  // `pi remove` and `pi update`), so what is installed here is what Pi sees in
  // the terminal and the other way round. A running session picks changes up
  // on reload, which the page offers after each change.
  async function piPackageTools(): Promise<{ mod: any; agentDir: string; cwd: string; settingsManager: any; manager: any } | null> {
    try {
      const mod: any = await import("@earendil-works/pi-coding-agent");
      if (typeof mod.DefaultPackageManager !== "function" || typeof mod.SettingsManager?.create !== "function" || typeof mod.getAgentDir !== "function") return null;
      const agentDir = mod.getAgentDir();
      const cwd = workspaceRoot();
      const trust: any = (latestCtx as any)?.isProjectTrusted;
      const projectTrusted = typeof trust === "function" ? !!trust.call(latestCtx) : trust === undefined ? true : !!trust;
      const settingsManager = mod.SettingsManager.create(cwd, agentDir, { projectTrusted });
      const manager = new mod.DefaultPackageManager({ cwd, agentDir, settingsManager, commandOutput: "capture" });
      return { mod, agentDir, cwd, settingsManager, manager };
    } catch {
      return null;
    }
  }

  type PackageJob = { id: string; action: "install" | "remove" | "update"; source: string; state: "running" | "done" | "error"; log: string[]; error: string | null; startedAt: number; finishedAt: number | null };
  let packageJob: PackageJob | null = null;
  // Set once something changed that a running session only sees after reload.
  let packagesNeedReload = false;

  function startPackageJob(action: PackageJob["action"], source: string, run: (tools: NonNullable<Awaited<ReturnType<typeof piPackageTools>>>) => Promise<void>): PackageJob {
    if (packageJob?.state === "running") throw Object.assign(new Error("Another package change is still running"), { statusCode: 409, code: "busy" });
    const job: PackageJob = { id: randomBytes(8).toString("hex"), action, source, state: "running", log: [], error: null, startedAt: Date.now(), finishedAt: null };
    packageJob = job;
    const note = (line: string) => { if (!line) return; job.log.push(line); if (job.log.length > 200) job.log.shift(); };
    (async () => {
      const tools = await piPackageTools();
      if (!tools) throw new Error("This version of Pi does not offer its package manager to extensions");
      tools.manager.setProgressCallback((event: any) => {
        if (event?.type === "error") note(`${event.source}: ${event.message || "failed"}`);
        else if (event?.message) note(String(event.message));
        else if (event?.type === "start") note(`${event.action} ${event.source}`);
      });
      await run(tools);
      await tools.settingsManager.flush?.();
    })().then(() => {
      job.state = "done";
      packagesNeedReload = true;
    }).catch((e: any) => {
      job.state = "error";
      job.error = String(e?.message || e || "failed").slice(0, 2000);
    }).finally(() => {
      job.finishedAt = Date.now();
      broadcast({ type: "event", event: { type: "packages_changed" } });
    });
    return job;
  }

  function readPackageManifest(dir: string | undefined): { name?: string; version?: string; description?: string } {
    if (!dir) return {};
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      return { name: typeof manifest.name === "string" ? manifest.name : undefined, version: typeof manifest.version === "string" ? manifest.version : undefined, description: typeof manifest.description === "string" ? manifest.description.slice(0, 400) : undefined };
    } catch { return {}; }
  }

  /**
   * What to hand Pi to name a listed package. Settings keep a local package
   * as a path relative to the settings file, while Pi reads what it is given
   * relative to the working folder, so a local one is named by its full path.
   */
  function packageInput(entry: { source: string; installedPath?: string }): string {
    const check = checkPackageSource(entry.source);
    return check.ok && check.kind === "local" && entry.installedPath ? entry.installedPath : entry.source;
  }

  /** The folders whose skills are the user's own files, and may be created in or deleted from here. */
  function ownSkillRoots(tools: { agentDir: string; cwd: string }) {
    return { user: path.join(tools.agentDir, "skills"), project: path.join(tools.cwd, ".pi", "skills") };
  }

  function realOrSelf(target: string): string {
    try { return fs.realpathSync(target); } catch { return path.resolve(target); }
  }

  async function packagesOverview() {
    const tools = await piPackageTools();
    if (!tools) return { supported: false, packages: [], skills: [], job: packageJob, needsReload: packagesNeedReload };
    const resolved = await tools.manager.resolve(async () => "skip");
    const configured = tools.manager.listConfiguredPackages();
    const count = (source: string, scope: string) => {
      const result: Record<string, number> = {};
      for (const kind of ["extensions", "skills", "prompts", "themes"]) {
        result[kind] = (resolved[kind] || []).filter((item: any) => item.metadata?.origin === "package" && item.metadata.source === source && item.metadata.scope === scope).length;
      }
      return result;
    };
    const packages = configured.map((entry: any) => {
      const check = checkPackageSource(entry.source);
      const manifest = readPackageManifest(entry.installedPath);
      return {
        source: entry.source,
        scope: entry.scope,
        kind: check.ok ? check.kind : "local",
        name: manifest.name || (check.ok ? check.name : entry.source),
        version: manifest.version || null,
        description: manifest.description || null,
        // A local package is kept as a path relative to the settings file;
        // show where that really is.
        path: check.ok && check.kind === "local" ? entry.installedPath || null : null,
        installed: !!entry.installedPath && fs.existsSync(entry.installedPath),
        filtered: !!entry.filtered,
        resources: count(entry.source, entry.scope),
      };
    });
    const failures = (resolved.installFailures || []).map((failure: any) => ({ source: failure.source, scope: failure.scope, message: String(failure.message || "").slice(0, 400) }));
    const roots = ownSkillRoots(tools);
    const realRoots = { user: realOrSelf(roots.user), project: realOrSelf(roots.project) };
    const skills = (resolved.skills || []).map((item: any) => {
      let parsed = { name: "", description: "", disableModelInvocation: false };
      try { parsed = parseSkillFile(fs.readFileSync(item.path, "utf8").slice(0, 64 * 1024)); } catch {}
      const real = realOrSelf(item.path);
      const fromPackage = item.metadata?.origin === "package";
      const fallbackName = path.basename(item.path).toLowerCase() === "skill.md" ? path.basename(path.dirname(item.path)) : path.basename(item.path, path.extname(item.path));
      return {
        path: item.path,
        name: parsed.name || fallbackName,
        description: parsed.description,
        enabled: !!item.enabled,
        manualOnly: parsed.disableModelInvocation,
        scope: item.metadata?.scope || "user",
        package: fromPackage ? item.metadata.source : null,
        packageName: fromPackage ? packages.find((entry: any) => entry.source === item.metadata.source && entry.scope === item.metadata.scope)?.name || item.metadata.source : null,
        own: !fromPackage && (isInside(realRoots.user, real) || isInside(realRoots.project, real)),
      };
    }).sort((a: any, b: any) => a.name.localeCompare(b.name));
    return { supported: true, packages, failures, skills, job: packageJob, needsReload: packagesNeedReload, projectTrusted: tools.settingsManager.isProjectTrusted?.() !== false, cwd: tools.cwd };
  }

  async function findResolvedSkill(tools: NonNullable<Awaited<ReturnType<typeof piPackageTools>>>, skillPath: string): Promise<any | null> {
    const resolved = await tools.manager.resolve(async () => "skip");
    return (resolved.skills || []).find((item: any) => item.path === skillPath) || null;
  }

  async function handlePackagesRequest(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string): Promise<void> {
    try {
      const route = urlPath.split("?")[0];
      const query = new URL(`http://localhost${req.url}`).searchParams;
      if (req.method === "GET") {
        if (route === "/api/packages") return sendJson(res, 200, await packagesOverview());
        if (route === "/api/packages/job") return sendJson(res, 200, { job: packageJob, needsReload: packagesNeedReload });
        if (route === "/api/skills/read") {
          const tools = await piPackageTools();
          const skill = tools ? await findResolvedSkill(tools, query.get("path") || "") : null;
          if (!skill) return sendJson(res, 404, { error: "No such skill" });
          const preview = await readTextPreview(skill.path, 256 * 1024);
          return sendJson(res, 200, { path: skill.path, content: preview.binary ? "" : preview.content, truncated: !!preview.truncated });
        }
        return sendJson(res, 404, { error: "Not found" });
      }
      if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
      const body = await readJsonBody(req, 256 * 1024);
      const local = body.scope === "project";

      if (route === "/api/packages/install") {
        const check = checkPackageSource(body.source);
        if (!check.ok) return sendJson(res, 400, { error: "That is not a package source Pi can install", code: check.error });
        return sendJson(res, 200, { job: startPackageJob("install", check.source, (tools) => tools.manager.installAndPersist(check.source, { local })) });
      }
      if (route === "/api/packages/remove") {
        const source = String(body.source || "");
        const tools = await piPackageTools();
        // Only what is listed can be removed: the source is taken from Pi's own list.
        const listed = tools?.manager.listConfiguredPackages().find((entry: any) => entry.source === source && entry.scope === (local ? "project" : "user"));
        if (!listed) return sendJson(res, 404, { error: "That package is not installed" });
        return sendJson(res, 200, { job: startPackageJob("remove", source, async (jobTools) => {
          const removed = await jobTools.manager.removeAndPersist(packageInput(listed), { local });
          if (!removed) throw new Error("Pi did not find that package in its settings");
        }) });
      }
      if (route === "/api/packages/update") {
        const source = body.source ? String(body.source) : "";
        let input: string | undefined;
        if (source) {
          const tools = await piPackageTools();
          const listed = tools?.manager.listConfiguredPackages().find((entry: any) => entry.source === source);
          if (!listed) return sendJson(res, 404, { error: "That package is not installed" });
          input = packageInput(listed);
        }
        return sendJson(res, 200, { job: startPackageJob("update", source || "*", (tools) => tools.manager.update(input)) });
      }

      const tools = await piPackageTools();
      if (!tools) return sendJson(res, 501, { error: "This version of Pi does not offer its package manager to extensions" });

      if (route === "/api/skills/toggle") {
        const skill = await findResolvedSkill(tools, String(body.path || ""));
        if (!skill) return sendJson(res, 404, { error: "No such skill" });
        const enabled = body.enabled !== false;
        const project = skill.metadata?.scope === "project";
        if (skill.metadata?.origin === "package") {
          const settings = project ? tools.settingsManager.getProjectSettings() : tools.settingsManager.getGlobalSettings();
          const pattern = resourcePattern(skill.path, skill.metadata.baseDir || path.dirname(skill.path));
          const updated = togglePackageSkill(settings.packages, skill.metadata.source, pattern, enabled);
          if (!updated) return sendJson(res, 409, { error: "The package that provides this skill is not in settings" });
          if (project) tools.settingsManager.setProjectPackages(updated); else tools.settingsManager.setPackages(updated);
        } else {
          const settings = project ? tools.settingsManager.getProjectSettings() : tools.settingsManager.getGlobalSettings();
          const baseDir = skill.metadata?.baseDir || (project ? path.join(tools.cwd, ".pi") : tools.agentDir);
          const updated = toggleEntries(Array.isArray(settings.skills) ? settings.skills : [], resourcePattern(skill.path, baseDir), enabled);
          if (project) tools.settingsManager.setProjectSkillPaths(updated); else tools.settingsManager.setSkillPaths(updated);
        }
        await tools.settingsManager.flush?.();
        packagesNeedReload = true;
        return sendJson(res, 200, { ok: true, enabled, needsReload: true });
      }

      if (route === "/api/skills/create") {
        const name = String(body.name || "").trim();
        const description = String(body.description || "").trim();
        if (!validSkillName(name)) return sendJson(res, 400, { error: "Use lowercase letters, digits and single hyphens (at most 64 characters)", code: "bad_name" });
        if (!description || description.length > 1024) return sendJson(res, 400, { error: "A description of at most 1024 characters is required", code: "bad_description" });
        const root = ownSkillRoots(tools)[local ? "project" : "user"];
        const dir = path.join(root, name);
        const file = path.join(dir, "SKILL.md");
        if (fs.existsSync(dir)) return sendJson(res, 409, { error: "A skill with that name already exists", code: "exists" });
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(file, skillFileContent({ name, description, body: String(body.body || "").slice(0, 200_000) }), { flag: "wx" });
        packagesNeedReload = true;
        return sendJson(res, 200, { ok: true, path: file, needsReload: true });
      }

      if (route === "/api/skills/delete") {
        const skill = await findResolvedSkill(tools, String(body.path || ""));
        if (!skill || skill.metadata?.origin === "package") return sendJson(res, 404, { error: "No such skill of your own" });
        const roots = ownSkillRoots(tools);
        const real = realOrSelf(skill.path);
        const root = [roots.user, roots.project].map(realOrSelf).find((candidate) => isInside(candidate, real) && candidate !== real);
        if (!root) return sendJson(res, 403, { error: "Only skills in your own skills folders can be deleted here", code: "not_own" });
        // A skill is its folder (SKILL.md plus what it bundles); a lone
        // Markdown file directly in the skills folder is just that file.
        const isSkillFolder = path.basename(real).toLowerCase() === "skill.md" && path.dirname(real) !== root;
        const target = isSkillFolder ? path.dirname(real) : real;
        if (!isInside(root, target) || target === root) return sendJson(res, 403, { error: "Only skills in your own skills folders can be deleted here", code: "not_own" });
        await fs.promises.rm(target, { recursive: isSkillFolder, force: false });
        packagesNeedReload = true;
        return sendJson(res, 200, { ok: true, needsReload: true });
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (e: any) {
      sendJson(res, e?.statusCode || 500, { error: e?.message || "packages_request_failed", code: e?.code });
    }
  }

  // ── File viewer and uploads ───────────────────────────────────────────
  const MAX_DOCX_BYTES = 40 * 1024 * 1024;
  const MAX_UPLOAD_BYTES = Math.max(1, Number(process.env.TAU_UPLOAD_MAX_MB) || 200) * 1024 * 1024;

  function sendJson(res: http.ServerResponse, status: number, body: any): void {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  /** A path as the model writes it ("src/app.ts", "./a/b.md", "app.ts") to a file in the workspace. */
  async function resolveFileReference(reference: string): Promise<{ path: string; matches: number } | null> {
    const cleaned = String(reference || "").trim().replace(/^file:\/\//, "").replace(/^\.\//, "");
    if (!cleaned || cleaned.length > 1024) return null;
    const root = workspaceRoot();
    const direct = resolveAllowedWorkspacePath(path.isAbsolute(cleaned) ? cleaned : path.join(root, cleaned), "file");
    if (direct) return { path: direct, matches: 1 };
    if (path.isAbsolute(cleaned)) return null;
    // Not at that exact place: look for files whose path ends with it.
    const wanted = cleaned.replace(/\\/g, "/").toLowerCase();
    const { files } = await findWorkspaceFiles(path.basename(cleaned), 200);
    const hits = files.filter((file) => { const lower = file.toLowerCase(); return lower === wanted || lower.endsWith(`/${wanted}`); })
      .sort((a, b) => a.length - b.length);
    if (hits.length === 0) return null;
    const found = resolveAllowedWorkspacePath(path.join(root, hits[0]), "file");
    return found ? { path: found, matches: hits.length } : null;
  }

  async function handleFileRequest(req: http.IncomingMessage, res: http.ServerResponse, action: string): Promise<void> {
    try {
      const query = new URL(`http://localhost${req.url}`).searchParams;
      if (action === "resolve") {
        const found = await resolveFileReference(query.get("ref") || "");
        return found ? sendJson(res, 200, found) : sendJson(res, 404, { error: "No such file in the workspace" });
      }
      const filePath = resolveAllowedWorkspacePath(query.get("path") || "", "file");
      if (!filePath) return sendJson(res, 404, { error: "No such file in the workspace" });
      const stat = fs.statSync(filePath);
      const name = path.basename(filePath);

      if (action === "info") {
        return sendJson(res, 200, {
          path: filePath,
          name,
          relative: path.relative(workspaceRoot(), filePath).replace(/\\/g, "/"),
          size: stat.size,
          mtime: stat.mtimeMs,
          kind: fileKind(name),
          language: languageFor(name),
        });
      }

      if (action === "text") {
        const preview = await readTextPreview(filePath);
        return sendJson(res, 200, { ...preview, mtime: preview.mtimeMs, language: languageFor(name) });
      }

      if (action === "docx") {
        if (stat.size > MAX_DOCX_BYTES) return sendJson(res, 413, { error: "The document is too large to preview" });
        try {
          return sendJson(res, 200, { ...docxPreview(await fs.promises.readFile(filePath)), size: stat.size, mtime: stat.mtimeMs });
        } catch (e: any) {
          return sendJson(res, 422, { error: e?.message || "This document could not be read" });
        }
      }

      // raw: the file's bytes. Only types a browser displays on its own are
      // served inline, each as exactly its own type; everything else is a
      // download. A workspace can hold anything, including HTML and SVG with
      // scripts, and nothing from it may run as part of this page.
      const extension = path.extname(name).slice(1).toLowerCase();
      const type = query.get("download") === "1" ? undefined : (RAW_TYPES as Record<string, string>)[extension];
      const headers: Record<string, string | number> = {
        "Content-Type": type || "application/octet-stream",
        "Content-Disposition": `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "Last-Modified": stat.mtime.toUTCString(),
      };
      // The built-in PDF viewer does not start inside a sandbox; a PDF cannot
      // script this page. Everything else is shown without any privileges.
      headers["Content-Security-Policy"] = type === "application/pdf" ? "default-src 'none'; style-src 'unsafe-inline'; object-src 'self'; plugin-types application/pdf" : "sandbox; default-src 'none'; style-src 'unsafe-inline'";
      const range = parseRange(String(req.headers.range || ""), stat.size);
      if (range === "unsatisfiable") {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}`, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      const start = range ? range.start : 0;
      const end = range ? range.end : stat.size - 1;
      if (range) headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
      headers["Content-Length"] = stat.size === 0 ? 0 : end - start + 1;
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === "HEAD" || stat.size === 0) { res.end(); return; }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } catch (e: any) {
      if (!res.headersSent) sendJson(res, 500, { error: e?.message || "file_request_failed" });
      else res.destroy();
    }
  }

  /** One file per request, as the raw body: POST /api/files/upload?dir=…&name=…[&overwrite=1] */
  async function handleFileUpload(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const query = new URL(`http://localhost${req.url}`).searchParams;
    const dir = resolveAllowedWorkspacePath(query.get("dir") || workspaceRoot(), "directory");
    const name = safeUploadName(query.get("name"));
    if (!dir) { req.resume(); return sendJson(res, 403, { error: "That folder is outside the workspace", code: "outside" }); }
    if (!name) { req.resume(); return sendJson(res, 400, { error: "That file name cannot be used", code: "bad_name" }); }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      req.resume();
      return sendJson(res, 413, { error: "The file is too large", code: "too_large", limit: MAX_UPLOAD_BYTES });
    }
    const target = path.join(dir, name);
    let exists = false;
    try { exists = !!fs.lstatSync(target); } catch {}
    if (exists && query.get("overwrite") !== "1") { req.resume(); return sendJson(res, 409, { error: "A file with that name already exists", code: "exists" }); }
    if (exists && fs.lstatSync(target).isDirectory()) { req.resume(); return sendJson(res, 409, { error: "A folder with that name already exists", code: "is_folder" }); }

    // Written next to the destination and moved into place when complete, so
    // a failed upload never leaves half a file under the real name.
    const temporary = path.join(dir, `.${name}.${randomBytes(4).toString("hex")}.uploading`);
    let received = 0;
    let failed: { status: number; body: any } | null = null;
    const out = fs.createWriteStream(temporary, { flags: "wx" });
    const cleanup = () => { try { fs.unlinkSync(temporary); } catch {} };
    await new Promise<void>((resolve) => {
      req.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_UPLOAD_BYTES && !failed) {
          failed = { status: 413, body: { error: "The file is too large", code: "too_large", limit: MAX_UPLOAD_BYTES } };
          req.unpipe(out);
          out.destroy();
          req.resume();
        }
      });
      req.on("aborted", () => { failed ||= { status: 400, body: { error: "The upload was interrupted", code: "aborted" } }; out.destroy(); resolve(); });
      out.on("error", (error: any) => { failed ||= { status: 500, body: { error: error?.message || "write_failed" } }; resolve(); });
      out.on("close", () => resolve());
      req.pipe(out);
    });
    if (failed) {
      cleanup();
      if (!res.headersSent && !res.destroyed) sendJson(res, (failed as any).status, (failed as any).body);
      return;
    }
    try {
      fs.renameSync(temporary, target);
    } catch (e: any) {
      cleanup();
      return sendJson(res, 500, { error: e?.message || "rename_failed" });
    }
    fileIndexCache = null;
    sendJson(res, 200, { path: target, name, size: received, replaced: exists });
  }

  // ── Git worktrees ─────────────────────────────────────────────────────
  // Folders that have sessions; a worktree request must name a repository
  // one of them (or the current workspace) belongs to.
  const knownProjectDirs = new Set<string>();

  /** Which repository and checkout a project folder is, for grouping the session list. */
  function projectRepo(dir: string): { id: string; name: string; root: string; branch: string | null; main: boolean } | null {
    const repo = findRepo(dir);
    return repo ? { id: repo.commonDir, name: repoName(repo.commonDir), root: repo.root, branch: repo.branch, main: !repo.linked } : null;
  }

  function knownRepoDir(requested: string | null | undefined): string | null {
    const fallback = workspaceRoot();
    if (!requested) return findRepo(fallback) ? fallback : null;
    const repo = findRepo(String(requested));
    if (!repo) return null;
    for (const dir of [fallback, ...knownProjectDirs]) {
      const known = findRepo(dir);
      if (known && sameFolder(known.commonDir, repo.commonDir)) return repo.root;
    }
    return null;
  }

  function piSessionDirFor(cwd: string): string {
    // Same naming as Pi's getDefaultSessionDir().
    return path.join(SESSIONS_DIR, `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
  }

  async function worktreeOverview(dir: string) {
    const worktrees = await listWorktrees(dir);
    if (worktrees.length === 0) return null;
    const here = findRepo(workspaceRoot());
    const running = getRunningInstances();
    const main = worktrees[0].path;
    return {
      repo: { id: findRepo(main)?.commonDir || main, name: path.basename(main), root: main },
      // Where a new worktree goes unless a path is given: this prefix plus the branch name.
      pathPrefix: suggestWorktreePath(main, "x").slice(0, -1),
      branches: await listBranches(main),
      worktrees: worktrees.filter((worktree) => !worktree.bare).map((worktree) => ({
        ...worktree,
        current: !!here && sameFolder(here.root, worktree.path),
        live: running.filter((instance) => instance.cwd && sameFolder(findRepo(instance.cwd)?.root || instance.cwd, worktree.path)).length,
        sessions: countSessionFiles(piSessionDirFor(worktree.path)),
      })),
    };
  }

  function countSessionFiles(dir: string): number {
    try { return fs.readdirSync(dir).filter((file) => file.endsWith(".jsonl")).length; } catch { return 0; }
  }

  /** The newest session recorded in `cwd`, or a fresh, empty one when asked. */
  function worktreeSession(cwd: string, create: boolean): { sessionFile: string | null; created: boolean } {
    const dir = piSessionDirFor(cwd);
    let newest: { file: string; mtime: number } | null = null;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".jsonl")) continue;
        const file = path.join(dir, name);
        const mtime = fs.statSync(file).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { file, mtime };
      }
    } catch {}
    if (newest) return { sessionFile: newest.file, created: false };
    if (!create) return { sessionFile: null, created: false };
    // Pi has no "new session in another folder" for extensions, but it opens
    // a session in the folder its header names. An empty session is a header.
    const now = new Date();
    const id = randomUUID();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${now.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: now.toISOString(), cwd: path.resolve(cwd) })}\n`, { flag: "wx" });
    return { sessionFile: file, created: true };
  }

  async function handleWorktreeRequest(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string): Promise<void> {
    const send = (status: number, body: any) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET") {
        const dir = knownRepoDir(new URL(`http://localhost${req.url}`).searchParams.get("root"));
        const overview = dir ? await worktreeOverview(dir) : null;
        return send(200, overview || { repo: null, worktrees: [], branches: [] });
      }
      const body = await readJsonBody(req, 64 * 1024);
      const dir = knownRepoDir(body.root);
      if (!dir) return send(400, { error: "That folder is not a git repository known to Tau", code: "unknown_repo" });

      if (urlPath === "/api/git/worktrees") {
        const result: any = await addWorktree(dir, { branch: body.branch, createBranch: !!body.createBranch, base: body.base, path: body.path });
        if (!result.ok) return send(400, { error: result.message, code: result.code });
        knownProjectDirs.add(result.worktree.path);
        return send(200, { worktree: result.worktree });
      }

      const target = String(body.path || "");
      const worktree = (await listWorktrees(dir)).find((item) => sameFolder(item.path, target));
      if (!worktree) return send(400, { error: "That folder is not a worktree of this repository", code: "not_a_worktree" });

      if (urlPath === "/api/git/worktrees/remove") {
        // Never pull the folder out from under a running Pi.
        const busy = getRunningInstances().some((instance) => instance.cwd && sameFolder(findRepo(instance.cwd)?.root || instance.cwd, worktree.path));
        if (busy) return send(409, { error: "A session is running in that worktree", code: "in_use" });
        const result: any = await removeWorktree(dir, { path: worktree.path, force: !!body.force });
        if (!result.ok) return send(result.code === "dirty" ? 409 : 400, { error: result.message, code: result.code });
        return send(200, { removed: result.path, branch: result.branch });
      }

      if (urlPath === "/api/git/worktrees/session") {
        return send(200, worktreeSession(worktree.path, !!body.create));
      }
      send(404, { error: "Not found" });
    } catch (e: any) {
      send(e?.statusCode || 500, { error: e?.message || "worktree_request_failed" });
    }
  }

  // ── Git status and diff (Changes panel) ───────────────────────────────
  // Read-only: only `status`, `rev-parse` and `diff` are ever invoked, with
  // an argument vector (no shell) and `--` before any path.
  function runGit(args: string[], cwd: string, maxBuffer = 4 * 1024 * 1024, okCodes: number[] = [0]): Promise<{ ok: boolean; stdout: string; truncated: boolean }> {
    return new Promise((resolve) => {
      const { execFile } = require("node:child_process");
      execFile("git", args, {
        cwd,
        timeout: 8000,
        maxBuffer,
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      }, (error: any, stdout: string) => {
        const truncated = error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        resolve({ ok: truncated || okCodes.includes(code), stdout: String(stdout || ""), truncated });
      });
    });
  }

  async function gitTopLevel(): Promise<string | null> {
    const result = await runGit(["rev-parse", "--show-toplevel"], workspaceRoot());
    const top = result.stdout.trim();
    return result.ok && top ? path.resolve(top) : null;
  }

  async function gitStatus() {
    const top = await gitTopLevel();
    if (!top) return { repo: false };
    const result = await runGit(["status", "--porcelain=v1", "-b", "-z"], top);
    if (!result.ok) return { repo: false };
    const tokens = result.stdout.split("\0");
    let branch = "";
    let upstream = "";
    let ahead = 0;
    let behind = 0;
    const files: Array<{ path: string; origPath?: string; index: string; worktree: string }> = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) continue;
      if (token.startsWith("## ")) {
        const head = token.slice(3);
        const match = /^(?:No commits yet on )?(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(head);
        branch = match?.[1] || head;
        upstream = match?.[2] || "";
        ahead = Number(/ahead (\d+)/.exec(match?.[3] || "")?.[1] || 0);
        behind = Number(/behind (\d+)/.exec(match?.[3] || "")?.[1] || 0);
        continue;
      }
      const index = token[0];
      const worktree = token[1];
      const file: { path: string; origPath?: string; index: string; worktree: string } = { path: token.slice(3), index, worktree };
      // Renames and copies carry the original path as the next field.
      if (index === "R" || index === "C" || worktree === "R" || worktree === "C") file.origPath = tokens[++i];
      files.push(file);
      if (files.length >= 2000) break;
    }
    return { repo: true, root: top, branch, upstream, ahead, behind, files, truncated: files.length >= 2000 };
  }

  async function gitDiff(relPath: string) {
    const top = await gitTopLevel();
    if (!top) return null;
    const normalized = String(relPath || "").replace(/\\/g, "/");
    if (!normalized || path.isAbsolute(normalized) || normalized.split("/").includes("..")) return null;
    const absolute = path.resolve(top, normalized);
    const relative = path.relative(top, absolute);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    const MAX_DIFF = 600 * 1024;
    const common = ["--no-color", "--no-ext-diff", "-M"];

    const tracked = await runGit(["ls-files", "--error-unmatch", "--", normalized], top);
    if (!tracked.ok) {
      // Untracked: show the whole file as added.
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(absolute); } catch { return null; }
      if (!stat.isFile()) return { path: normalized, diff: "", note: "directory" };
      // `git diff --no-index` exits 1 when the files differ; that is a result.
      const result = await runGit(["diff", ...common, "--no-index", "--", process.platform === "win32" ? "NUL" : "/dev/null", normalized], top, MAX_DIFF, [0, 1]);
      return { path: normalized, diff: result.stdout.slice(0, MAX_DIFF), truncated: result.truncated || result.stdout.length > MAX_DIFF, untracked: true };
    }
    // Staged and unstaged changes together, relative to the last commit.
    let result = await runGit(["diff", ...common, "HEAD", "--", normalized], top, MAX_DIFF);
    if (!result.ok || !result.stdout) {
      // No commits yet: everything staged is new.
      const staged = await runGit(["diff", ...common, "--cached", "--", normalized], top, MAX_DIFF);
      if (staged.ok && staged.stdout) result = staged;
    }
    return { path: normalized, diff: result.stdout.slice(0, MAX_DIFF), truncated: result.truncated || result.stdout.length > MAX_DIFF };
  }

  // ── Workspace file finder (@-mentions) ────────────────────────────────
  // One bounded walk of the workspace, reused for a few seconds so typing a
  // query does not rescan the tree on every keystroke.
  const FILE_INDEX_TTL_MS = 15000;
  const FILE_INDEX_MAX = 20000;
  let fileIndexCache: { root: string; at: number; files: string[]; truncated: boolean } | null = null;
  let fileIndexPending: Promise<{ files: string[]; truncated: boolean }> | null = null;

  async function buildFileIndex(root: string): Promise<{ files: string[]; truncated: boolean }> {
    const files: string[] = [];
    let truncated = false;
    const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];
    while (queue.length > 0) {
      const { dir, rel, depth } = queue.shift()!;
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (IGNORED_NAMES.has(entry.name)) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (depth < 12 && !entry.name.startsWith(".")) queue.push({ dir: path.join(dir, entry.name), rel: childRel, depth: depth + 1 });
        } else if (entry.isFile()) {
          files.push(childRel);
          if (files.length >= FILE_INDEX_MAX) { truncated = true; queue.length = 0; break; }
        }
      }
    }
    return { files, truncated };
  }

  async function findWorkspaceFiles(query: string, limit = 30): Promise<{ files: string[]; truncated: boolean }> {
    const root = workspaceRoot();
    const now = Date.now();
    if (!fileIndexCache || fileIndexCache.root !== root || now - fileIndexCache.at > FILE_INDEX_TTL_MS) {
      if (!fileIndexPending) {
        fileIndexPending = buildFileIndex(root).finally(() => { fileIndexPending = null; });
      }
      const built = await fileIndexPending;
      fileIndexCache = { root, at: Date.now(), files: built.files, truncated: built.truncated };
    }
    const needle = query.toLowerCase();
    const scored: Array<{ file: string; score: number }> = [];
    for (const file of fileIndexCache.files) {
      const lower = file.toLowerCase();
      const base = lower.slice(lower.lastIndexOf("/") + 1);
      let score: number;
      if (!needle) score = 3;
      else if (base.startsWith(needle)) score = 0;
      else if (base.includes(needle)) score = 1;
      else if (lower.includes(needle)) score = 2;
      else continue;
      scored.push({ file, score });
    }
    scored.sort((a, b) => a.score - b.score || a.file.length - b.file.length || a.file.localeCompare(b.file));
    return { files: scored.slice(0, limit).map((item) => item.file), truncated: fileIndexCache.truncated };
  }

  function serveFileList(res: http.ServerResponse, dirPath: string) {
    try {
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not a directory" }));
        return;
      }

      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const items: any[] = [];

      for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".env") continue;
        if (IGNORED_NAMES.has(entry.name)) continue;

        try {
          const fullPath = path.join(dirPath, entry.name);
          const stat = fs.statSync(fullPath);

          items.push({
            name: entry.name,
            path: fullPath,
            isDirectory: entry.isDirectory(),
            size: entry.isDirectory() ? null : stat.size,
            mtime: stat.mtimeMs,
          });
        } catch { /* skip inaccessible */ }
      }

      // Directories first, then files, both alphabetical
      items.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: dirPath, root: workspaceRoot(), items }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ═══════════════════════════════════════
  // Full-text search
  // ═══════════════════════════════════════

  async function serveSearch(res: http.ServerResponse, query: string, req?: http.IncomingMessage) {
    try {
      const MAX_RESULTS = 30;
      const compiled = compileSearchQuery(query);
      const respond = (results: any[]) => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ results }));
      };
      if (!compiled.needle) return respond([]);

      let dirEntries: fs.Dirent[];
      try {
        dirEntries = await fs.promises.readdir(SESSIONS_DIR, { withFileTypes: true });
      } catch {
        return respond([]);
      }

      // Collect every session file, newest first, so the result cap keeps the
      // most recent conversations instead of whatever directory came first.
      const candidates: Array<{ filePath: string; project: string; mtimeMs: number }> = [];
      await mapLimit(dirEntries.filter((dir) => dir.isDirectory()), 4, async (dir) => {
        const projectDir = path.join(SESSIONS_DIR, dir.name);
        const project = dir.name.replace(/^--/, "/").replace(/--$/, "").replace(/-/g, "/");
        let files: string[] = [];
        try { files = (await fs.promises.readdir(projectDir)).filter((f) => f.endsWith(".jsonl")); } catch {}
        await mapLimit(files, 8, async (file) => {
          const filePath = path.join(projectDir, file);
          try {
            const stat = await fs.promises.stat(filePath);
            candidates.push({ filePath, project, mtimeMs: stat.mtimeMs });
          } catch {}
        });
      });
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

      const abort = new AbortController();
      // res "close" fires when the client goes away before the answer.
      const onClose = () => abort.abort();
      res.on("close", onClose);

      const results: any[] = [];
      const BATCH = 8;
      try {
        for (let offset = 0; offset < candidates.length && results.length < MAX_RESULTS; offset += BATCH) {
          if (abort.signal.aborted || req?.destroyed || res.destroyed) return;
          const batch = candidates.slice(offset, offset + BATCH);
          const found = await Promise.all(batch.map(async (candidate) => {
            try {
              const hit = await searchSessionFile(candidate.filePath, compiled, { maxMatches: 3, signal: abort.signal });
              if (!hit) return null;
              const latestName = await readLatestSessionNameForList(candidate.filePath);
              return {
                filePath: candidate.filePath,
                project: candidate.project,
                sessionId: hit.sessionId,
                sessionName: latestName !== null ? latestName : hit.sessionName,
                sessionTimestamp: hit.sessionTimestamp,
                firstMessage: hit.firstMessage,
                matches: hit.matches,
              };
            } catch {
              return null;
            }
          }));
          for (const item of found) {
            if (item && results.length < MAX_RESULTS) results.push(item);
          }
        }
      } finally {
        res.off("close", onClose);
      }
      respond(results);
    } catch (err: any) {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ═══════════════════════════════════════
  // Start server function (reusable)
  // ═══════════════════════════════════════
  function startServer(ctx: ExtensionContext) {
    if (server) return; // Already running

    // Clean up zombie instances from killed tmux panes etc.
    cleanupZombieInstances();

    server = http.createServer({
      maxHeaderSize: 16 * 1024,
      requestTimeout: 30000,
      headersTimeout: 15000,
    }, serveStaticFile);
    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE, perMessageDeflate: false });

    server.on("upgrade", (request, socket, head) => {
      if (!hostIsExpected(request) || !requestHasSameOrigin(request)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (HUB_WORKER && !hasHubSecret(request)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (authEnabled && !checkBasicAuth(request)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"Tau\"\r\n\r\n");
        socket.destroy();
        return;
      }
      if (request.url === "/ws") {
        wss!.handleUpgrade(request, socket, head, (ws) => {
          wss!.emit("connection", ws, request);
        });
      } else {
        socket.destroy();
      }
    });

    wss.on("connection", (ws) => {
      console.log("[Mirror] Browser client connected");
      clients.add(ws);
      publishPlanClientCount();
      requestPlanMode("get_state").then((state) => {
        planModeState = state;
        sendTo(ws, { type: "plan_mode_state", data: state });
      });
      (ws as any).isAlive = true;

      ws.on("pong", () => {
        (ws as any).isAlive = true;
      });

      // Send an immediate authoritative busy/idle hint while the fuller
      // mirror snapshot is being prepared.
      sendTo(ws, {
        type: "state",
        isStreaming: compactionState.active || (!!latestCtx && !latestCtx.isIdle()),
        workState: getAuthoritativeWorkState(latestCtx),
        compactionState: publicCompactionState(),
        mode: "mirror",
      });

      // Give a returning tab a moment to send mirror_hello. If the session
      // tail is unchanged we skip shipping the full history again.
      (ws as any).helloWait = setTimeout(() => {
        (ws as any).helloWait = null;
        if ((ws as any).helloHandled || !latestCtx) return;
        buildStateSnapshot(latestCtx).then((snapshot) => {
          if ((ws as any).helloHandled) return;
          sendTo(ws, snapshot);
        });
      }, 80);

      ws.on("message", (data) => {
        try {
          const command = JSON.parse(data.toString());
          if (!command || typeof command !== "object" || typeof command.type !== "string") {
            throw new Error("Invalid command envelope");
          }
          void handleCommand(ws, command);
        } catch (e) {
          console.error("[Mirror] Failed to parse client message:", e);
          try { ws.close(1008, "Invalid message"); } catch {}
        }
      });

      ws.on("close", () => {
        console.log("[Mirror] Browser client disconnected");
        if ((ws as any).helloWait) {
          clearTimeout((ws as any).helloWait);
          (ws as any).helloWait = null;
        }
        clients.delete(ws);
        publishPlanClientCount();
      });

      ws.on("error", (e) => {
        console.error("[Mirror] Client error:", e);
        clients.delete(ws);
        publishPlanClientCount();
      });
    });

    // Heartbeat keeps mobile/Tailscale sessions alive and removes stale clients.
    heartbeatTimer = setInterval(() => {
      for (const client of clients) {
        if (client.readyState !== WebSocket.OPEN) {
          clients.delete(client);
          publishPlanClientCount();
          continue;
        }

        if (!(client as any).isAlive) {
          try { client.terminate(); } catch {}
          clients.delete(client);
          publishPlanClientCount();
          continue;
        }

        (client as any).isAlive = false;
        try { client.ping(); } catch {}
      }
    }, 20000);

    const tryListen = (port: number, maxAttempts = 10, samePortRetries = 5) => {
      server!.listen(port, HOST, () => {
        onListening(port);
      });
      server!.once("error", (err: any) => {
        if (err.code !== "EADDRINUSE") {
          console.error(`[Mirror] Failed to start server:`, err.message);
          return;
        }
        // Check if a stale Tau instance owns this port and kill it
        const instances = getRunningInstances();
        const stale = instances.find(i => i.port === port && i.pid !== process.pid);
        if (stale && isZombieProcess(stale.pid)) {
          console.log(`[Mirror] Port ${port} in use by stale Tau instance (PID ${stale.pid}), killing...`);
          try { process.kill(stale.pid, "SIGTERM"); } catch {}
          // Wait briefly then retry the same port
          setTimeout(() => {
            server!.removeAllListeners("error");
            tryListen(port, maxAttempts, samePortRetries);
          }, 500);
          return;
        }
        // A Tau server in this same process may still be releasing the port
        // after a session switch. Retry the original port before drifting to
        // a new one; the browser reconnects to the original port.
        if (port === PORT && samePortRetries > 0) {
          console.log(`[Mirror] Port ${port} busy, retrying same port (${samePortRetries} attempts left)...`);
          setTimeout(() => {
            server!.removeAllListeners("error");
            tryListen(port, maxAttempts, samePortRetries - 1);
          }, 150);
          return;
        }
        if (port < PORT + maxAttempts) {
          console.log(`[Mirror] Port ${port} in use, trying ${port + 1}...`);
          server!.removeAllListeners("error");
          tryListen(port + 1, maxAttempts, samePortRetries);
        } else {
          console.error(`[Mirror] Failed to start server: ${err.message} (port ${port})`);
        }
      });
    };

    const onListening = (port: number) => {
      const isLoopback = HOST === "127.0.0.1" || HOST === "::1" || HOST === "localhost";

      let localIp = "localhost";
      let tailscaleIp = "";

      if (!isLoopback) {
        // Get local IP for display — prefer en0/en1 (WiFi/Ethernet) over bridges/VPNs
        const nets = require("node:os").networkInterfaces();
        let fallbackIp = "";
        const preferred = ["en0", "en1"];
        for (const name of preferred) {
          for (const net of nets[name] || []) {
            if (net.family === "IPv4" && !net.internal) {
              localIp = net.address;
              break;
            }
          }
          if (localIp !== "localhost") break;
        }
        if (localIp === "localhost") {
          for (const name of Object.keys(nets)) {
            if (name.startsWith("bridge") || name.startsWith("utun") || name.startsWith("lo")) continue;
            for (const net of nets[name] || []) {
              if (net.family === "IPv4" && !net.internal && (net.address.startsWith("192.168.") || net.address.startsWith("10."))) {
                localIp = net.address;
                break;
              }
            }
            if (localIp !== "localhost") break;
          }
        }
        if (localIp === "localhost" && fallbackIp) localIp = fallbackIp;

        // Detect Tailscale IP (100.x.x.x CGNAT range)
        for (const name of Object.keys(nets)) {
          for (const net of nets[name] || []) {
            if (net.family === "IPv4" && !net.internal && net.address.startsWith("100.")) {
              tailscaleIp = net.address;
              break;
            }
          }
          if (tailscaleIp) break;
        }
      }

      mirrorUrl = `http://${localIp}:${port}`;
      tailscaleUrl = tailscaleIp ? `http://${tailscaleIp}:${port}` : "";
      console.log(`[Mirror] Tau mirror server running on ${mirrorUrl}${tailscaleUrl ? `  •  Tailscale: ${tailscaleUrl}` : ""}`);
      // A line for the terminal's status bar. Under the hub there is no
      // terminal, and the page would only be shown its own address.
      if (!HUB_WORKER) ctx.ui.setStatus("mirror", `Mirror: ${localIp}:${port}${tailscaleIp ? ` • TS: ${tailscaleIp}:${port}` : ""}`);

      // Register this instance
      const sessionFile = ctx.sessionManager.getSessionFile() || "";
      registerInstance(port, sessionFile, ctx.cwd || process.cwd());

      ctx.ui.notify(`Tau mirror: ${mirrorUrl}${tailscaleUrl ? `  •  Tailscale: ${tailscaleUrl}` : ""}  •  /qr for QR code`, "info");
    };

    tryListen(PORT);
  }

  // ═══════════════════════════════════════
  // Auto-start on session begin
  // ═══════════════════════════════════════
  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;

    // Skip mirror startup in subagent child processes
    // (pi-subagents sets PI_SUBAGENT_CHILD=1; child processes loading Tau
    // should not attempt to start their own mirror server)
    if (process.env.PI_SUBAGENT_CHILD === "1") {
      console.log("[Mirror] Subagent child process detected (PI_SUBAGENT_CHILD=1), skipping auto-start.");
      return;
    }

    if (!TAU_AUTO_START) {
      console.log("[Mirror] Tau auto-start disabled (TAU_DISABLED=1). Use /tau-start to start manually.");
      return;
    }

    startServer(ctx);
  });

  // ═══════════════════════════════════════
  // Cleanup on shutdown
  // ═══════════════════════════════════════
  pi.on("session_shutdown", async () => {
    // Never carry queued Web prompts into a replacement session. They are tied
    // to the sessionFile captured when the browser submitted them.
    compactionPromptQueue = [];
    pendingPromptConfirmations = [];
    for (const timer of promptConfirmationTimers.values()) clearTimeout(timer);
    promptConfirmationTimers.clear();
    compactionState.active = false;
    compactionState.awaitingFreshUsage = false;
    continuityAnchor = null;
    compactionState.estimatedTokensAfter = null;
    compactionFinalizeDetails = null;
    if (contextUsageProbeTimer) {
      clearTimeout(contextUsageProbeTimer);
      contextUsageProbeTimer = null;
    }
    if (compactionFinalizeTimer) {
      clearTimeout(compactionFinalizeTimer);
      compactionFinalizeTimer = null;
    }
    // Invalidate first: terminate()/close() schedules WebSocket callbacks, and
    // none of those callbacks may touch the old pi API after this hook returns.
    runtimeActive = false;
    runtimeGeneration++;
    latestCtx = null;
    if (pendingDeltaTimer) clearTimeout(pendingDeltaTimer);
    pendingDeltaTimer = null;
    pendingDelta = null;
    if ((globalThis as any).__tauMirrorOwner === __filename) delete (globalThis as any).__tauMirrorOwner;
    persistSessionNameCache();
    sessionMetaCache.flush();
    stopServer();
    console.log("[Mirror] Server shut down");
  });
}
