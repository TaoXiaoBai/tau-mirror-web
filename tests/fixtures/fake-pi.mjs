#!/usr/bin/env node
// Stand-in for `pi --mode rpc` with the Tau extension loaded, used by the hub
// tests. It serves the worker-side contract the hub relies on: a loopback
// HTTP + WebSocket server guarded by the hub secret, RPC records on stdout,
// and a clean exit when stdin closes.
import http from "node:http";
import { WebSocketServer } from "ws";

const port = Number(process.env.TAU_MIRROR_PORT);
const secret = process.env.TAU_HUB_SECRET;
const sessionArg = process.argv.indexOf("--session");
const sessionFile = sessionArg >= 0 ? process.argv[sessionArg + 1] : null;
if (process.argv.includes("--crash")) process.exit(3);

const authorised = (req) => req.headers["x-tau-hub-secret"] === secret;
const emit = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
let streaming = false;

const server = http.createServer((req, res) => {
  if (!authorised(req)) { res.writeHead(403).end("no secret"); return; }
  if (req.url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", hubWorker: true, sessionFile, sessionName: "fake", cwd: process.cwd(), isStreaming: streaming, clients: wss.clients.size }));
    return;
  }
  if (req.url.startsWith("/api/echo")) {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ method: req.method, url: req.url, body, cookie: req.headers.cookie || null, authorization: req.headers.authorization || null }));
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(`<h1>fake tau ${req.url}</h1>`);
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  if (!authorised(req) || req.url !== "/ws") { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.send(JSON.stringify({ type: "state", mode: "mirror" }));
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === "prompt") {
        streaming = true;
        emit({ type: "agent_start" });
        ws.send(JSON.stringify({ type: "response", command: "prompt", success: true, id: message.id }));
      } else if (message.type === "finish") {
        streaming = false;
        emit({ type: "agent_settled" });
      } else if (message.type === "ask") {
        emit({ type: "extension_ui_request", id: "dialog-1", method: "confirm", title: "Proceed?" });
      } else if (message.type === "surface") {
        emit({ type: "extension_ui_request", id: `s-${Date.now()}-${Math.random()}`, ...message.record });
      } else {
        ws.send(JSON.stringify({ type: "echo", message }));
      }
    });
  });
});
server.listen(port, "127.0.0.1");

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let newline;
  while ((newline = buffered.indexOf("\n")) >= 0) {
    const record = JSON.parse(buffered.slice(0, newline));
    buffered = buffered.slice(newline + 1);
    if (record.type === "extension_ui_response") {
      for (const ws of wss.clients) ws.send(JSON.stringify({ type: "dialog_answered", record }));
    }
  }
});
process.stdin.on("end", () => process.exit(0));
