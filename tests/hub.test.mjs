import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createHub } from "../hub/hub.mjs";

const FAKE_PI = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.mjs");

function request(port, urlPath, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

const get = (port, urlPath) => request(port, urlPath);

const post = (port, urlPath, body, headers = {}) =>
  request(port, urlPath, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });

function openSocket(port, urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${urlPath}`, options);
    const messages = [];
    const waiters = [];
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      const index = waiters.findIndex((waiter) => waiter.match(message));
      if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
      else messages.push(message);
    });
    ws.next = (match, timeoutMs = 4000) => new Promise((res, rej) => {
      const index = messages.findIndex(match);
      if (index >= 0) return res(messages.splice(index, 1)[0]);
      const timer = setTimeout(() => rej(new Error("timed out waiting for message")), timeoutMs);
      waiters.push({ match, resolve: (message) => { clearTimeout(timer); res(message); } });
    });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

async function withHub(options, run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tau-hub-"));
  const sessions = path.join(home, ".pi", "agent", "sessions");
  const project = path.join(home, "project");
  fs.mkdirSync(path.join(sessions, "--project--"), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const sessionFile = path.join(sessions, "--project--", "one.jsonl");
  const lines = [{ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: project }];
  for (let i = 0; i < 6; i++) lines.push({ type: "message", id: `m${i}`, message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `message ${i}` }] } });
  fs.writeFileSync(sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, agent: process.env.PI_CODING_AGENT_DIR, sess: process.env.PI_CODING_AGENT_SESSION_DIR };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  const hub = createHub({ port: 0, piBin: FAKE_PI, log: () => {}, ...options });
  const { port } = await hub.start();
  try {
    await run({ hub, port, home, project, sessionFile });
  } finally {
    await hub.stop();
    process.env.HOME = saved.HOME;
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    if (saved.agent !== undefined) process.env.PI_CODING_AGENT_DIR = saved.agent;
    if (saved.sess !== undefined) process.env.PI_CODING_AGENT_SESSION_DIR = saved.sess;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("starts sessions, lists them and proxies HTTP under /w/<port>/", async () => {
  await withHub({}, async ({ port, project }) => {
    assert.deepEqual((await request(port, "/hub/workers")).json, { workers: [] });

    const started = await post(port, "/hub/workers", { cwd: project });
    assert.equal(started.status, 200);
    const workerPort = started.json.port;
    assert.equal(started.json.url, `/w/${workerPort}/`);

    const list = (await request(port, "/hub/workers")).json.workers;
    assert.equal(list.length, 1);
    assert.equal(list[0].owned, true);
    assert.equal(list[0].state, "idle");
    assert.equal(fs.realpathSync(list[0].cwd), fs.realpathSync(project));

    // The worker itself refuses callers without the hub secret…
    assert.equal((await request(workerPort, "/api/health")).status, 403);
    // …while the hub adds it and strips its own credentials.
    const echoed = await post(port, `/w/${workerPort}/api/echo?x=1`, { hello: "world" }, { Cookie: "tau_hub=abc", Authorization: "Bearer zzz" });
    assert.equal(echoed.json.method, "POST");
    assert.equal(echoed.json.url, "/api/echo?x=1");
    assert.equal(echoed.json.body, '{"hello":"world"}');
    assert.equal(echoed.json.cookie, null);
    assert.equal(echoed.json.authorization, null);

    const page = await request(port, `/w/${workerPort}/`);
    assert.match(page.text, /fake tau \//);
    const bare = await request(port, `/w/${workerPort}`);
    assert.equal(bare.status, 302);
    assert.equal(bare.headers.location, `/w/${workerPort}/`);
  });
});

test("runs two sessions side by side and stops one", async () => {
  await withHub({}, async ({ port, project }) => {
    const a = (await post(port, "/hub/workers", { cwd: project })).json.port;
    const b = (await post(port, "/hub/workers", { like: a })).json.port;
    assert.notEqual(a, b);
    assert.equal((await request(port, "/hub/workers")).json.workers.length, 2);

    assert.equal((await post(port, `/hub/workers/${a}/stop`, {})).status, 200);
    const deadline = Date.now() + 5000;
    let remaining = [];
    while (Date.now() < deadline) {
      remaining = (await request(port, "/hub/workers")).json.workers;
      if (remaining.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(remaining.map((worker) => worker.port), [b]);
    assert.equal((await request(port, `/w/${a}/api/health`)).status, 502);
    const gone = await request(port, `/w/${a}/`, { headers: { Accept: "text/html" } });
    assert.equal(gone.status, 302);
    assert.equal(gone.headers.location, `/?gone=${a}`);
  });
});

test("resuming a session reuses the process that already has it open", async () => {
  await withHub({}, async ({ port, sessionFile, home }) => {
    const first = await post(port, "/hub/workers", { sessionFile });
    assert.equal(first.status, 200);
    const second = await post(port, "/hub/workers", { sessionFile });
    assert.equal(second.json.port, first.json.port);

    const outside = await post(port, "/hub/workers", { sessionFile: path.join(home, "elsewhere.jsonl") });
    assert.equal(outside.status, 400);
    const missingFolder = await post(port, "/hub/workers", { cwd: path.join(home, "no-such-folder") });
    assert.equal(missingFolder.status, 400);

    const projects = (await request(port, "/hub/sessions")).json.projects;
    assert.equal(projects.length, 1);
    assert.equal(projects[0].sessions[0].id, "s1");
    assert.equal(projects[0].sessions[0].firstMessage, "message 0");
  });
});

test("asks before opening a very large session and can continue it in a fresh file", async () => {
  await withHub({ largeSessionBytes: 2000 }, async ({ port, home, project }) => {
    const dir = path.join(home, ".pi", "agent", "sessions", "--project--");
    const entry = (id, parentId, extra) => JSON.stringify({ id, parentId, timestamp: "2026-01-01T00:00:01.000Z", ...extra });
    const message = (id, parentId, text) => entry(id, parentId, { type: "message", message: { role: "user", content: [{ type: "text", text }] } });
    const lines = [JSON.stringify({ type: "session", version: 3, id: "big", timestamp: "2026-01-01T00:00:00.000Z", cwd: project })];
    let parent = null;
    for (let i = 0; i < 30; i++) { lines.push(message(`a${i}`, parent, `early ${i} ${"x".repeat(80)}`)); parent = `a${i}`; }
    lines.push(entry("c1", parent, { type: "compaction", summary: "so far", firstKeptEntryId: "a28", tokensBefore: 9 }));
    lines.push(message("z1", "c1", "after"));
    const big = path.join(dir, "big.jsonl");
    fs.writeFileSync(big, lines.join("\n") + "\n");
    const original = fs.readFileSync(big);

    const asked = await post(port, "/hub/workers", { sessionFile: big });
    assert.equal(asked.status, 409);
    assert.equal(asked.json.code, "large_session");
    assert.equal(asked.json.sizeBytes, original.length);
    assert.equal(asked.json.canContinue, true);
    assert.ok(asked.json.keptBytes < original.length / 4);
    assert.equal((await get(port, "/hub/workers")).json.workers.length, 0, "nothing was started");

    const continued = await post(port, "/hub/workers", { sessionFile: big, largeSession: "continue" });
    assert.equal(continued.status, 200);
    const started = (await get(port, "/hub/workers")).json.workers[0];
    assert.notEqual(started.sessionFile, big);
    assert.equal(path.dirname(started.sessionFile), dir);
    const header = JSON.parse(fs.readFileSync(started.sessionFile, "utf8").split("\n")[0]);
    assert.equal(header.parentSession, big);
    assert.deepEqual(fs.readFileSync(big), original, "the large file is untouched");

    // Opening the original anyway is still possible, and a session without a
    // compaction says so instead of offering to continue.
    const forced = await post(port, "/hub/workers", { sessionFile: big, largeSession: "open" });
    assert.equal(forced.status, 200);
    assert.notEqual(forced.json.port, continued.json.port);
    const plain = path.join(dir, "plain.jsonl");
    fs.writeFileSync(plain, [lines[0], ...lines.slice(1, 31)].join("\n") + "\n");
    const noCompaction = await post(port, "/hub/workers", { sessionFile: plain });
    assert.equal(noCompaction.status, 409);
    assert.equal(noCompaction.json.canContinue, false);
    assert.equal(noCompaction.json.reason, "no-compaction");
    const refused = await post(port, "/hub/workers", { sessionFile: plain, largeSession: "continue" });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, "rollover_failed");
  });
});

test("relays WebSocket traffic and tracks working state", async () => {
  await withHub({}, async ({ port, project }) => {
    const workerPort = (await post(port, "/hub/workers", { cwd: project })).json.port;
    const ws = await openSocket(port, `/w/${workerPort}/ws`);
    assert.equal((await ws.next((m) => m.type === "state")).mode, "mirror");

    ws.send(JSON.stringify({ type: "ping-test", value: 7 }));
    assert.equal((await ws.next((m) => m.type === "echo")).message.value, 7);

    ws.send(JSON.stringify({ type: "prompt", id: "p1" }));
    await ws.next((m) => m.type === "response");
    await new Promise((resolve) => setTimeout(resolve, 150));
    let view = (await request(port, "/hub/workers")).json.workers[0];
    assert.equal(view.state, "working");
    assert.equal(view.clients, 1);

    ws.send(JSON.stringify({ type: "finish" }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    view = (await request(port, "/hub/workers")).json.workers[0];
    assert.equal(view.state, "idle");
    ws.close();
  });
});

test("extension dialogs reach the browser and answers go back to Pi", async () => {
  await withHub({}, async ({ port, project }) => {
    const workerPort = (await post(port, "/hub/workers", { cwd: project })).json.port;
    const ws = await openSocket(port, `/w/${workerPort}/ws`);
    ws.send(JSON.stringify({ type: "ask" }));
    const dialog = await ws.next((m) => m.type === "event" && m.event?.type === "extension_ui_request");
    assert.equal(dialog.event.method, "confirm");
    assert.equal((await request(port, "/hub/workers")).json.workers[0].dialogs, 1);

    // A tab that connects later still sees the pending dialog.
    const late = await openSocket(port, `/w/${workerPort}/ws`);
    assert.equal((await late.next((m) => m.type === "event")).event.id, "dialog-1");

    ws.send(JSON.stringify({ type: "extension_ui_response", id: "dialog-1", confirmed: true }));
    const answered = await ws.next((m) => m.type === "dialog_answered");
    assert.equal(answered.record.confirmed, true);
    assert.equal((await request(port, "/hub/workers")).json.workers[0].dialogs, 0);
    // The other tab is told, so it stops showing the question.
    const resolved = await late.next((m) => m.type === "event" && m.event?.type === "extension_ui_resolved");
    assert.deepEqual([resolved.event.id, resolved.event.confirmed], ["dialog-1", true]);
    ws.close();
    late.close();
  });
});

test("widgets, statuses and the title an extension sets are relayed, and remembered for tabs that open later", async () => {
  await withHub({}, async ({ port, project }) => {
    const workerPort = (await post(port, "/hub/workers", { cwd: project })).json.port;
    const ws = await openSocket(port, `/w/${workerPort}/ws`);
    const surface = (record) => ws.send(JSON.stringify({ type: "surface", record }));
    const seen = (method, key) => ws.next((m) => m.type === "event" && m.event?.method === method && (key === undefined || m.event.widgetKey === key || m.event.statusKey === key));

    surface({ method: "setWidget", widgetKey: "todo", widgetLines: ["1. first", "2. second"], widgetPlacement: "aboveEditor" });
    assert.deepEqual((await seen("setWidget", "todo")).event.widgetLines, ["1. first", "2. second"]);
    surface({ method: "setStatus", statusKey: "build", statusText: "building…" });
    await seen("setStatus", "build");
    surface({ method: "setStatus", statusKey: "gone", statusText: "soon cleared" });
    await seen("setStatus", "gone");
    surface({ method: "setStatus", statusKey: "gone" });
    await seen("setStatus", "gone");
    surface({ method: "setWidget", widgetKey: "todo", widgetLines: ["1. first (done)"] });
    await seen("setWidget", "todo");
    surface({ method: "setTitle", title: "pi - project" });
    await seen("setTitle");
    surface({ method: "set_editor_text", text: "prefilled" });
    assert.equal((await seen("set_editor_text")).event.text, "prefilled");

    // A new tab gets the latest of each kept thing, once; not what was
    // cleared, and not the one-off editor text.
    const late = await openSocket(port, `/w/${workerPort}/ws`);
    const replayed = [];
    for (let i = 0; i < 3; i++) replayed.push((await late.next((m) => m.type === "event" && m.event?.type === "extension_ui_request")).event);
    assert.deepEqual(replayed.map((event) => [event.method, event.widgetKey || event.statusKey || event.title, event.widgetLines?.[0] || event.statusText || ""]).sort(), [
      ["setStatus", "build", "building…"],
      ["setTitle", "pi - project", ""],
      ["setWidget", "todo", "1. first (done)"],
    ]);
    ws.close();
    late.close();
  });
});

test("reports a Pi process that fails to start", async () => {
  await withHub({ piArgs: ["--crash"] }, async ({ port, project }) => {
    const failed = await post(port, "/hub/workers", { cwd: project });
    assert.equal(failed.status, 502);
    assert.match(failed.json.error, /Pi exited while starting/);
    assert.deepEqual((await request(port, "/hub/workers")).json.workers, []);
  });
});

test("token auth guards pages, API and WebSockets", async () => {
  await withHub({ token: "s3cret-token" }, async ({ port, project }) => {
    assert.equal((await request(port, "/hub/health")).status, 200);
    assert.equal((await request(port, "/hub/workers")).status, 401);
    const loginPage = await request(port, "/", { headers: { Accept: "text/html" } });
    assert.equal(loginPage.status, 401);
    assert.match(loginPage.text, /name="token"/);

    const bearer = { Authorization: "Bearer s3cret-token" };
    assert.equal((await request(port, "/hub/workers", { headers: bearer })).status, 200);
    assert.equal((await request(port, "/hub/workers", { headers: { Authorization: "Bearer wrong" } })).status, 401);

    const link = await request(port, "/?token=s3cret-token");
    assert.equal(link.status, 302);
    assert.equal(link.headers.location, "/");
    const cookie = String(link.headers["set-cookie"]).split(";")[0];
    assert.match(String(link.headers["set-cookie"]), /HttpOnly/);
    assert.equal((await request(port, "/hub/workers", { headers: { Cookie: cookie } })).status, 200);

    const wrongForm = await request(port, "/hub/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "token=nope" });
    assert.equal(wrongForm.status, 401);
    const goodForm = await request(port, "/hub/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "token=s3cret-token" });
    assert.equal(goodForm.status, 303);

    // Cross-site requests are refused even with a valid cookie.
    const crossSite = await post(port, "/hub/workers", { cwd: project }, { Cookie: cookie, Origin: "http://evil.example" });
    assert.equal(crossSite.status, 403);

    const workerPort = (await post(port, "/hub/workers", { cwd: project }, { Cookie: cookie })).json.port;
    await assert.rejects(openSocket(port, `/w/${workerPort}/ws`), /401/);
    await assert.rejects(openSocket(port, `/w/${workerPort}/ws`, { headers: { Cookie: cookie }, origin: "http://evil.example" }), /403/);
    const ws = await openSocket(port, `/w/${workerPort}/ws`, { headers: { Cookie: cookie } });
    await ws.next((m) => m.type === "state");
    ws.close();
  });
});

test("lists folders for the new-session picker", async () => {
  await withHub({}, async ({ port, home }) => {
    fs.mkdirSync(path.join(home, "alpha"));
    fs.mkdirSync(path.join(home, ".hidden"));
    const listing = (await request(port, `/hub/dirs?path=${encodeURIComponent(home)}`)).json;
    assert.ok(listing.directories.includes("alpha"));
    assert.ok(listing.directories.includes("project"));
    assert.ok(!listing.directories.includes(".hidden"));
    assert.equal((await request(port, `/hub/dirs?path=${encodeURIComponent(path.join(home, "nope"))}`)).status, 400);
  });
});

test("requests under a name the hub does not expect are refused, with or without a token", async () => {
  const rebound = { headers: { Host: "evil.example:3000", Origin: "http://evil.example:3000" } };
  await withHub({}, async ({ port, project }) => {
    // The same origin as its Host, as a rebinding page would be: still refused.
    for (const route of ["/", "/hub/health", "/hub/workers", "/app.js"]) {
      const refused = await request(port, route, rebound);
      assert.equal(refused.status, 403, route);
      assert.match(refused.text, /opened as "evil\.example"/);
      assert.match(refused.headers["content-type"], /^text\/plain/);
    }
    assert.equal((await request(port, "/hub/workers", { method: "POST", headers: { ...rebound.headers, "Content-Type": "application/json" }, body: { cwd: project } })).status, 403);
    assert.equal((await request(port, "/hub/workers")).json.workers.length, 0, "nothing was started");
    // What a browser on this machine sends keeps working.
    for (const host of ["localhost:3000", `127.0.0.1:${port}`, "[::1]:3000"]) assert.equal((await request(port, "/hub/health", { headers: { Host: host } })).status, 200, host);
    assert.equal((await request(port, "/hub/health", { headers: { Host: "192.168.1.50" } })).status, 403, "another machine's address is not this hub's when it listens on loopback");

    const workerPort = (await post(port, "/hub/workers", { cwd: project })).json.port;
    await assert.rejects(openSocket(port, `/w/${workerPort}/ws`, { headers: { Host: "evil.example" }, origin: "http://evil.example" }), /403/);
    assert.equal((await request(port, `/w/${workerPort}/api/health`, rebound)).status, 403);
    (await openSocket(port, `/w/${workerPort}/ws`)).close();
  });
  await withHub({ token: "secret-token" }, async ({ port }) => {
    assert.equal((await request(port, "/hub/health", rebound)).status, 403);
    assert.equal((await request(port, "/?token=secret-token", rebound)).status, 403, "the token does not make another name acceptable");
  });
  // A name the user listed is accepted, as are its subdomains when written with a wildcard.
  await withHub({ allowedHosts: ["tau.example.com", "*.ts.net"] }, async ({ port }) => {
    assert.equal((await request(port, "/hub/health", { headers: { Host: "tau.example.com" } })).status, 200);
    assert.equal((await request(port, "/hub/health", { headers: { Host: "box.tailnet.ts.net:443" } })).status, 200);
    assert.equal((await request(port, "/hub/health", { headers: { Host: "other.example.com" } })).status, 403);
  });
});
