#!/usr/bin/env node
// Tau benchmark. Two subcommands:
//
//   node scripts/bench.mjs gen --dir <sessionsDir> [--sessions 300] [--projects 12] [--root <dir>]
//       Writes synthetic Pi session files (Pi session format v3) so list and
//       search timings are measured against a realistically large history.
//
//   node scripts/bench.mjs run --url http://127.0.0.1:3001 [--json]
//       Measures first-load transfer size, session list latency, search
//       latency and the size of the WebSocket state snapshot.
//
// The script only reads from the server under test; it never sends prompts.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

const [, , command, ...rest] = process.argv;
const flag = (name, fallback) => {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 && rest[index + 1] !== undefined ? rest[index + 1] : fallback;
};

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

// ─────────────────────────────────────────────────────────────
// gen
// ─────────────────────────────────────────────────────────────
function generate() {
  const dir = flag("dir");
  if (!dir) throw new Error("gen requires --dir <sessionsDir>");
  const sessionCount = Number(flag("sessions", 300));
  const projectCount = Number(flag("projects", 12));
  const projectRoot = path.resolve(flag("root", "/home/dev"));
  const random = seeded(42);
  const words = ("refactor module function async handler stream buffer render cache index token session "
    + "provider model context compaction websocket latency parser markdown component layout theme").split(" ");
  const sentence = (count) => Array.from({ length: count }, () => words[Math.floor(random() * words.length)]).join(" ");
  const id = () => crypto.randomBytes(4).toString("hex");
  const fakeImage = (bytes) => crypto.randomBytes(bytes).toString("base64");
  let totalBytes = 0;

  for (let s = 0; s < sessionCount; s++) {
    const project = path.join(projectRoot, `project-${s % projectCount}`);
    // Pi refuses to open a session whose stored cwd is missing.
    if (flag("root")) fs.mkdirSync(project, { recursive: true });
    const projectDir = path.join(dir, `--${project.slice(1).replace(/\//g, "-")}--`);
    fs.mkdirSync(projectDir, { recursive: true });
    const started = new Date(Date.UTC(2026, 0, 1) + s * 3600_000);
    const sessionId = crypto.randomUUID();
    const file = path.join(projectDir, `${started.toISOString().replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
    const lines = [];
    let parentId = null;
    const push = (entry) => {
      const entryId = id();
      lines.push(JSON.stringify({ ...entry, id: entryId, parentId, timestamp: started.toISOString() }));
      parentId = entryId;
    };
    lines.push(JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: started.toISOString(), cwd: project }));
    push({ type: "model_change", provider: "mock", modelId: "mock-model" });
    const turns = 20 + Math.floor(random() * 40);
    for (let t = 0; t < turns; t++) {
      const needle = s % 97 === 0 && t === 3 ? " tau-bench-needle " : " ";
      const userContent = [{ type: "text", text: `${sentence(12)}${needle}${sentence(6)}` }];
      if (s % 10 === 0 && t === turns - 2) {
        userContent.push({ type: "image", data: fakeImage(300 * 1024), mimeType: "image/png" });
      }
      push({ type: "message", message: { role: "user", content: userContent, timestamp: started.getTime() } });
      const callId = `call_${id()}`;
      push({ type: "message", message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `grep -rn ${words[t % words.length]} src` } }],
        api: "openai-completions", provider: "mock", model: "mock-model",
        usage: { input: 1200, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 1280 }, stopReason: "toolUse",
      } });
      push({ type: "message", message: {
        role: "toolResult", toolCallId: callId, toolName: "bash", isError: false,
        content: [{ type: "text", text: Array.from({ length: 30 + Math.floor(random() * 120) }, (_, i) => `src/file-${i}.ts:${i * 7}: ${sentence(9)}`).join("\n") }],
      } });
      push({ type: "message", message: {
        role: "assistant",
        content: [{ type: "text", text: `## ${sentence(4)}\n\n${sentence(60)}\n\n\`\`\`ts\nexport const value = "${sentence(3)}";\n\`\`\`\n\n${sentence(40)}` }],
        api: "openai-completions", provider: "mock", model: "mock-model",
        usage: { input: 2400, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 2700 }, stopReason: "stop",
      } });
    }
    if (s % 3 === 0) push({ type: "session_info", name: `Session ${s}: ${sentence(3)}` });
    const body = `${lines.join("\n")}\n`;
    fs.writeFileSync(file, body);
    fs.utimesSync(file, started, started);
    totalBytes += Buffer.byteLength(body);
  }
  console.log(`Generated ${sessionCount} sessions in ${projectCount} projects, ${(totalBytes / 1048576).toFixed(1)} MB → ${dir}`);
}

// ─────────────────────────────────────────────────────────────
// run
// ─────────────────────────────────────────────────────────────
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = http.get(url, { headers }, (res) => {
      let bytes = 0;
      const chunks = [];
      res.on("data", (chunk) => { bytes += chunk.length; chunks.push(chunk); });
      res.on("end", () => resolve({
        status: res.statusCode, headers: res.headers, bytes,
        body: Buffer.concat(chunks), ms: performance.now() - started,
      }));
    });
    req.on("error", reject);
    req.setTimeout(120000, () => req.destroy(new Error("timeout")));
  });
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function measureStatic(base) {
  const seen = new Map();
  const queue = ["/"];
  const encodings = { "Accept-Encoding": "br, gzip" };
  while (queue.length) {
    const resource = queue.shift();
    if (seen.has(resource)) continue;
    const res = await get(new URL(resource, base), encodings);
    if (res.status !== 200) { seen.set(resource, { bytes: 0, raw: 0 }); continue; }
    seen.set(resource, { bytes: res.bytes, encoding: res.headers["content-encoding"] || "identity" });
    const type = String(res.headers["content-type"] || "");
    if (!/html|javascript|css/.test(type)) continue;
    // Decode only to discover dependencies; sizes above are on-the-wire bytes.
    const zlib = await import("node:zlib");
    let text = res.body;
    if (res.headers["content-encoding"] === "br") text = zlib.brotliDecompressSync(text);
    else if (res.headers["content-encoding"] === "gzip") text = zlib.gunzipSync(text);
    text = text.toString("utf8");
    const dir = resource.replace(/[^/]*$/, "");
    const refs = [];
    if (/html/.test(type)) {
      for (const match of text.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"#?]+\.(?:js|css))(?:\?[^"]*)?"/g)) refs.push(match[1]);
    } else if (/javascript/.test(type)) {
      for (const match of text.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+\.js)['"]/g)) refs.push(match[1]);
    }
    for (const ref of refs) {
      const resolved = new URL(ref, new URL(dir, "http://x")).pathname;
      if (!seen.has(resolved)) queue.push(resolved);
    }
  }
  const total = [...seen.values()].reduce((sum, item) => sum + item.bytes, 0);
  const encodingsUsed = [...new Set([...seen.values()].map((item) => item.encoding))].join(",");
  return { requests: seen.size, bytes: total, encodings: encodingsUsed };
}

async function measureSnapshot(base) {
  const { WebSocket } = await import("ws");
  const url = new URL("/ws", base);
  url.protocol = "ws:";
  return new Promise((resolve) => {
    const started = performance.now();
    const ws = new WebSocket(url, { origin: new URL(base).origin });
    const timer = setTimeout(() => { ws.terminate(); resolve({ bytes: 0, ms: -1 }); }, 15000);
    ws.on("message", (data) => {
      const text = data.toString();
      if (!text.includes('"mirror_sync"')) return;
      clearTimeout(timer);
      let entries = 0;
      try { entries = JSON.parse(text).entries?.length || 0; } catch {}
      ws.close();
      resolve({ bytes: Buffer.byteLength(text), ms: performance.now() - started, entries });
    });
    ws.on("error", () => { clearTimeout(timer); resolve({ bytes: 0, ms: -1 }); });
  });
}

async function run() {
  const base = flag("url", "http://127.0.0.1:3001");
  const result = {};

  result.static = await measureStatic(base);

  const listRuns = [];
  for (let i = 0; i < 5; i++) listRuns.push((await get(new URL("/api/sessions", base))).ms);
  const listBody = JSON.parse((await get(new URL("/api/sessions", base))).body.toString("utf8"));
  result.sessionList = {
    sessions: (listBody.projects || []).reduce((sum, project) => sum + project.sessions.length, 0),
    coldMs: Math.round(listRuns[0]),
    warmMs: Math.round(median(listRuns.slice(1))),
  };

  result.search = {};
  for (const query of ["tau-bench-needle", "websocket", "zzz-no-such-term"]) {
    const runs = [];
    let hits = 0;
    for (let i = 0; i < 3; i++) {
      const res = await get(new URL(`/api/search?q=${encodeURIComponent(query)}`, base));
      runs.push(res.ms);
      try { hits = JSON.parse(res.body.toString("utf8")).results.length; } catch {}
    }
    result.search[query] = { hits, ms: Math.round(median(runs)) };
  }

  result.snapshot = await measureSnapshot(base);
  result.snapshot.ms = Math.round(result.snapshot.ms);

  if (rest.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
  console.log(`Static first load : ${result.static.requests} requests, ${kb(result.static.bytes)} on the wire (${result.static.encodings})`);
  console.log(`Session list      : ${result.sessionList.sessions} sessions, cold ${result.sessionList.coldMs} ms, warm ${result.sessionList.warmMs} ms`);
  for (const [query, data] of Object.entries(result.search)) {
    console.log(`Search "${query}"`.padEnd(34) + `: ${data.hits} hits, ${data.ms} ms`);
  }
  console.log(`State snapshot    : ${kb(result.snapshot.bytes)}, ${result.snapshot.entries ?? 0} entries, ${result.snapshot.ms} ms`);
}

if (command === "gen") generate();
else if (command === "run") await run();
else {
  console.log("Usage: bench.mjs gen --dir <sessionsDir> [--sessions N] [--projects N]\n       bench.mjs run --url http://127.0.0.1:3001 [--json]");
  process.exit(command ? 1 : 0);
}
