#!/usr/bin/env node
// Minimal OpenAI-compatible provider for local development and end-to-end
// tests. It streams a canned Markdown answer so Tau can be exercised without
// a real API key:
//
//   node scripts/mock-provider.mjs --port 4010
//
// Prompt keywords select what is streamed:
//   TOOL          a bash tool call first, then the canned answer
//   TOOLS<n>      n tool calls one after another (each its own model call,
//                 with a line of text before every second one), then the answer
//   REPEAT<n>     the canned answer n times (prose, list, code, math)
//   PROSE<n>      n paragraphs with lists and no code fences
//   CODE<n>       one fenced code block with n lines
//   THINK<n>      n chunks of reasoning (reasoning_content) before the answer
//   INLINETHINK   reasoning inline as <think>…</think> at the start of the text
//   INTERLEAVE    reasoning, text, reasoning again, then the answer
//   FILEREF       an answer that refers to files: `src/app.ts:42`, README.md:3
//   CONTEXT       an answer that lists the user messages the request contained,
//                 so a test can see exactly what context the model was given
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
  const hasBash = Array.isArray(parsed.tools) && parsed.tools.some((t) => t.function?.name === "bash");
  // TOOLS<n>: keep calling the tool until n results have come back since the
  // user's message.
  const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
  const lastUser = messages[lastUserIndex] || {};
  const lastUserText = typeof lastUser.content === "string" ? lastUser.content : Array.isArray(lastUser.content) ? lastUser.content.map((b) => b.text || "").join(" ") : "";
  const wantedSteps = Number(/\bTOOLS(\d+)\b/.exec(lastUserText)?.[1] || 0);
  const doneSteps = messages.slice(lastUserIndex + 1).filter((message) => message.role === "tool").length;
  const wantsTool = hasBash && ((last.role === "user" && /\bTOOL\b/.test(lastText)) || (wantedSteps > 0 && doneSteps < wantedSteps));

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  sse(res, chunk(id, model, { role: "assistant", content: "" }));
  // Split into small token-like fragments to mimic real streaming.
  const stream = async (text, field = "content") => {
    for (const token of text.match(/.{1,6}/gs) || []) {
      sse(res, chunk(id, model, { [field]: token }));
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  };
  const count = (name, fallback = 0) => Number(new RegExp(`${name}(\\d+)`).exec(lastText)?.[1] || fallback);
  const REASONING = "**Reading the request**\n\nThe user wants an overview. I should check:\n\n1. what the entry point is\n2. how `render()` is called\n\n```js\nrender(state);\n```\n\n";

  if (wantsTool) {
    for (let i = 0; i < count("THINK"); i++) await stream(REASONING, "reasoning_content");
    if (wantedSteps > 0 && doneSteps % 2 === 1) await stream(`Step ${doneSteps + 1}: checking the next thing.\n`);
    const callId = wantedSteps > 0 ? `call_mock_${Date.now()}_${doneSteps + 1}` : "call_mock_1";
    sse(res, chunk(id, model, { tool_calls: [{ index: 0, id: callId, type: "function", function: { name: "bash", arguments: "" } }] }));
    sse(res, chunk(id, model, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: wantedSteps > 0 ? `echo step-${doneSteps + 1}` : "echo tau-mock-tool && ls" }) } }] }));
    sse(res, chunk(id, model, {}, "tool_calls", { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 }));
  } else {
    if (count("THINK") > 0) {
      for (let i = 0; i < count("THINK"); i++) await stream(REASONING, "reasoning_content");
    }
    if (/\bCONTEXT\b/.test(lastText)) {
      const text = (message) => (typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map((b) => b.text || "").join(" ") : "");
      const users = messages.filter((message) => message.role === "user").map((message) => text(message).replace(/\s+/g, " ").trim());
      await stream(`Context: ${users.length} user messages, ${users.reduce((sum, item) => sum + item.length, 0)} characters.\n\n${users.map((item, index) => `${index + 1}. ${item.slice(0, 160)}`).join("\n")}\n`);
      sse(res, chunk(id, model, {}, "stop", { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 }));
      sse(res, "[DONE]");
      res.end();
      return;
    }
    if (/\bFILEREF\b/.test(lastText)) {
      await stream("The handler is in `src/app.ts:42`, and the range `src/app.ts:10-14` sets it up.\n\nSee also README.md:3 and `docs/missing.md`.\n\n");
    }
    if (/\bINTERLEAVE\b/.test(lastText)) {
      await stream(REASONING, "reasoning_content");
      await stream("First I will look at the entry point.\n\n");
      await stream("That settles the first question. Now the second one.\n\n", "reasoning_content");
    }
    if (/\bINLINETHINK\b/.test(lastText)) {
      await stream(`<think>\n${REASONING}Then answer briefly.\n</think>\n\n`);
    }
    if (count("PROSE") > 0) {
      for (let i = 0; i < count("PROSE"); i++) {
        await stream(`Paragraph ${i + 1} explains one idea in a few plain sentences so the renderer has ordinary prose to lay out, with **bold**, \`inline code\` and a [link](https://example.com/${i}).\n\n`);
        if (i % 4 === 3) await stream(`1. first step of group ${i}\n2. second step\n\n3. a third step after a blank line\n\n- a bullet\n  - a nested bullet\n\n`);
      }
    } else if (count("CODE") > 0) {
      await stream("Here is the file:\n\n```js\n");
      for (let i = 0; i < count("CODE"); i++) await stream(`const value${i} = compute(${i}, "item-${i}"); // line ${i}\n`);
      await stream("```\n\nDone.\n");
    } else {
      const repeat = count("REPEAT", 1);
      for (let r = 0; r < repeat; r++) {
        for (const piece of ANSWER) await stream(piece);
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
