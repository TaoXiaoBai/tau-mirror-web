#!/usr/bin/env node
// Minimal OpenAI-compatible provider for local development and end-to-end
// tests. It streams a canned Markdown answer so Tau can be exercised without
// a real API key:
//
//   node scripts/mock-provider.mjs --port 4010
//
// Prompts containing "TOOL" answer with a bash tool call first.
import http from "node:http";

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]) || 4010;
const delayMs = Number(process.env.MOCK_DELAY_MS ?? 15);

const ANSWER = [
  "## Mock answer\n\n",
  "This reply is streamed by `scripts/mock-provider.mjs`.\n\n",
  "```ts\n",
  "export function add(a: number, b: number): number {\n",
  "  // strings, numbers and keywords should be highlighted\n",
  "  const label = \"sum\";\n",
  "  return a + b + 0x10;\n",
  "}\n",
  "```\n\n",
  "- first item\n- second item with **bold** text\n\n",
  "Inline math $e^{i\\pi}+1=0$ and a [link](https://example.com).\n",
];

function sse(res, payload) {
  res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`);
}

function chunk(id, model, delta, finish = null, usage) {
  return {
    id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model", owned_by: "mock" }] }));
    return;
  }
  if (!url.pathname.endsWith("/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const part of req) body += part;
  let parsed = {};
  try { parsed = JSON.parse(body); } catch {}
  const model = parsed.model || "mock-model";
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const last = messages[messages.length - 1] || {};
  const lastText = typeof last.content === "string"
    ? last.content
    : Array.isArray(last.content) ? last.content.map((b) => b.text || "").join(" ") : "";
  const id = `chatcmpl-mock-${Date.now()}`;
  const wantsTool = last.role === "user" && /\bTOOL\b/.test(lastText) && Array.isArray(parsed.tools)
    && parsed.tools.some((t) => t.function?.name === "bash");

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  sse(res, chunk(id, model, { role: "assistant", content: "" }));
  if (wantsTool) {
    sse(res, chunk(id, model, { tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: "bash", arguments: "" } }] }));
    sse(res, chunk(id, model, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: "echo tau-mock-tool && ls" }) } }] }));
    sse(res, chunk(id, model, {}, "tool_calls", { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 }));
  } else {
    const repeat = Number(/REPEAT(\d+)/.exec(lastText)?.[1] || 1);
    for (let r = 0; r < repeat; r++) {
      for (const piece of ANSWER) {
        // Split into small token-like fragments to mimic real streaming.
        for (const token of piece.match(/.{1,6}/gs) || []) {
          sse(res, chunk(id, model, { content: token }));
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }
    sse(res, chunk(id, model, {}, "stop", { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 }));
  }
  sse(res, "[DONE]");
  res.end();
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[mock-provider] OpenAI-compatible mock on http://127.0.0.1:${port}/v1`);
});
