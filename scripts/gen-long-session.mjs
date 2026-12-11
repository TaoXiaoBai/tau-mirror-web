#!/usr/bin/env node
// Writes a synthetic Pi session file (JSONL, format v3) of any length, for
// measuring how tau behaves on long conversations.
//
//   node scripts/gen-long-session.mjs --turns 20000 --out /tmp/long.jsonl
//
//   --turns <n>          user turns (each: prompt, reasoning, 1–3 tool calls
//                        with results, an answer)            default 1000
//   --compact-every <n>  a compaction entry every n turns    default 60
//   --cwd <path>         working directory in the header     default /tmp/tau-long
//   --seed <n>           same seed, same file                default 1
//
// A turn is about 12 KB (≈3,000 tokens), so 1,000 turns ≈ 12 MB ≈ 3M tokens
// written, and 650,000 turns ≈ 8 GB ≈ 2,000M tokens.
import fs from "node:fs";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };
const turns = Number(opt("turns", 1000));
const compactEvery = Number(opt("compact-every", 60));
const out = opt("out");
const cwd = opt("cwd", "/tmp/tau-long");
if (!out) { console.error("--out <file> is required"); process.exit(1); }

let seed = Number(opt("seed", 1)) >>> 0;
const rand = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (list) => list[Math.floor(rand() * list.length)];
const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

const WORDS = "session render stream block layout cache index token buffer worker socket proxy theme parser fence table cursor scroll frame paint queue delta entry branch summary compaction context window model provider tool result error retry timeout header footer sidebar search filter".split(" ");
const sentence = () => { const n = between(6, 16); let s = ""; for (let i = 0; i < n; i++) s += (i ? " " : "") + pick(WORDS); return s[0].toUpperCase() + s.slice(1) + "."; };
const paragraph = (n = between(2, 5)) => Array.from({ length: n }, sentence).join(" ");
const codeLines = (n) => Array.from({ length: n }, (_, i) => `  const ${pick(WORDS)}${i} = ${pick(WORDS)}(${between(0, 999)}); // ${pick(WORDS)}`).join("\n");

function answer(turn) {
  const parts = [`## Step ${turn}`, paragraph()];
  if (rand() < 0.6) parts.push(`- ${sentence()}\n- ${sentence()}\n  - ${sentence()}\n- ${sentence()}`);
  if (rand() < 0.5) parts.push("```js\nfunction step" + turn + "() {\n" + codeLines(between(4, 18)) + "\n}\n```");
  if (rand() < 0.15) parts.push("| file | lines | status |\n|---|---:|---|\n" + Array.from({ length: between(2, 6) }, () => `| src/${pick(WORDS)}.ts | ${between(10, 900)} | ${pick(["ok", "changed", "new"])} |`).join("\n"));
  parts.push(paragraph(between(1, 3)));
  return parts.join("\n\n");
}

function toolOutput() {
  const roll = rand();
  const lines = roll < 0.6 ? between(5, 40) : roll < 0.95 ? between(60, 250) : between(600, 1200);
  return codeLines(lines);
}

let counter = 0;
const nextId = () => (++counter).toString(16).padStart(8, "0");
let clock = Date.parse("2026-01-01T00:00:00Z");
const tick = () => { clock += between(200, 9000); return clock; };

const stream = fs.createWriteStream(out, { highWaterMark: 4 * 1024 * 1024 });
let parentId = null;
let bytes = 0;
let entries = 0;
const recent = [];
async function write(entry) {
  const ms = tick();
  const line = JSON.stringify({ ...entry, id: entry.id ?? nextId(), parentId, timestamp: new Date(ms).toISOString() }) + "\n";
  bytes += Buffer.byteLength(line);
  entries++;
  if (!stream.write(line)) await new Promise((resolve) => stream.once("drain", resolve));
}
async function append(entry) {
  const id = nextId();
  await write({ ...entry, id });
  parentId = id;
  recent.push(id);
  if (recent.length > 40) recent.shift();
  return id;
}
const usage = (input, output) => ({ input, output, cacheRead: Math.floor(input * 0.8), cacheWrite: 0, reasoning: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false } });
const assistant = (content, stopReason, contextTokens) => ({ type: "message", message: { role: "assistant", content, api: "openai-completions", provider: "mock", model: "mock-model", usage: usage(contextTokens, between(50, 900)), stopReason, timestamp: clock } });

stream.write(JSON.stringify({ type: "session", version: 3, id: `0000long-${String(turns).padStart(8, "0")}-7000-8000-000000000001`, timestamp: new Date(clock).toISOString(), cwd }) + "\n");
await append({ type: "model_change", provider: "mock", modelId: "mock-model" });
await append({ type: "thinking_level_change", thinkingLevel: "medium" });
await append({ type: "session_info", name: `Long session, ${turns} turns` });

let contextTokens = 4000;
let compactions = 0;
for (let turn = 1; turn <= turns; turn++) {
  await append({ type: "message", message: { role: "user", content: [{ type: "text", text: `Turn ${turn}: ${sentence()} ${rand() < 0.3 ? paragraph(2) : ""}`.trim() }], timestamp: clock } });
  const calls = between(1, 3);
  for (let call = 0; call < calls; call++) {
    const callId = `call_${turn}_${call}`;
    const name = pick(["read", "bash", "edit", "grep"]);
    const content = [];
    if (rand() < 0.5) content.push({ type: "thinking", thinking: paragraph(between(2, 6)), thinkingSignature: "sig" + "A".repeat(between(200, 1200)) });
    if (rand() < 0.4) content.push({ type: "text", text: sentence() });
    content.push({ type: "toolCall", id: callId, name, arguments: name === "bash" ? { command: `npm run ${pick(WORDS)} -- --${pick(WORDS)}` } : { path: `src/${pick(WORDS)}/${pick(WORDS)}.ts` } });
    await append(assistant(content, "toolUse", contextTokens));
    const output = toolOutput();
    contextTokens += Math.ceil(output.length / 4);
    await append({ type: "message", message: { role: "toolResult", toolCallId: callId, toolName: name, content: [{ type: "text", text: output }], isError: rand() < 0.04, durationMs: between(3, 4000), timestamp: clock } });
  }
  const text = answer(turn);
  contextTokens += Math.ceil(text.length / 4);
  await append(assistant([{ type: "text", text }], "stop", contextTokens));

  if (compactEvery > 0 && turn % compactEvery === 0 && turn < turns) {
    compactions++;
    await append({ type: "compaction", summary: `## Goal\n${paragraph(3)}\n\n## Progress\n${Array.from({ length: between(6, 14) }, () => `- ${sentence()}`).join("\n")}\n\n## Next steps\n${paragraph(3)}`, firstKeptEntryId: recent[Math.max(0, recent.length - 12)], tokensBefore: contextTokens });
    contextTokens = between(15000, 30000);
  }
}
await new Promise((resolve) => stream.end(resolve));
console.log(JSON.stringify({ out, turns, entries, compactions, megabytes: +(bytes / 1048576).toFixed(1), approxTokensMillions: +(bytes / 4 / 1e6).toFixed(1) }));
