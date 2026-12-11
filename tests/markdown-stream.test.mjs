import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Browser modules: provide the few globals they read, and import .mjs copies
// (Node 20 would treat the .js files as CommonJS).
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
globalThis.window ??= globalThis;
globalThis.document ??= { documentElement: { lang: "en" }, title: "" };
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
if (!globalThis.navigator?.languages) Object.defineProperty(globalThis, "navigator", { value: { languages: ["en"], language: "en" }, configurable: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tau-md-"));
for (const name of ["i18n", "markdown", "stream-markdown", "thinking", "file-refs"]) {
  const source = fs.readFileSync(path.join(publicDir, `${name}.js`), "utf8").replace(/from '\.\/([\w-]+)\.js'/g, "from './$1.mjs'");
  fs.writeFileSync(path.join(tmp, `${name}.mjs`), source);
}
const load = (name) => import(pathToFileURL(path.join(tmp, `${name}.mjs`)).href);
const { renderMarkdown } = await load("markdown");
const { BlockScanner, ChunkedText, splitSettledBlocks } = await load("stream-markdown");
const { splitInlineThinking, createInlineThinkFilter } = await load("thinking");
const { parseFileRef } = await load("file-refs");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// ── Lists ─────────────────────────────────────────────────────────────────
test("flat lists render as before", () => {
  assert.equal(renderMarkdown("- a\n- b"), "<ul><li>a</li><li>b</li></ul>");
  assert.equal(renderMarkdown("1. a\n2. b"), "<ol><li>a</li><li>b</li></ol>");
  assert.equal(renderMarkdown("- [x] done\n- [ ] todo"),
    '<ul class="task-list"><li class="task-list-item"><input type="checkbox" disabled checked> done</li><li class="task-list-item"><input type="checkbox" disabled > todo</li></ul>');
  assert.equal(renderMarkdown("- a\n1. b"), "<ul><li>a</li></ul><ol><li>b</li></ol>");
});

test("indented items nest inside the item above", () => {
  assert.equal(renderMarkdown("- a\n  - b\n  - c\n- d"), "<ul><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ul>");
  assert.equal(renderMarkdown("1. a\n   - b\n2. c"), "<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>");
  assert.equal(renderMarkdown("- a\n    - b\n        - c\n- d"), "<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>");
  assert.equal(renderMarkdown("- a\n\t- b"), "<ul><li>a<ul><li>b</li></ul></li></ul>");
});

test("an ordered list that resumes keeps counting", () => {
  assert.equal(renderMarkdown("1. a\n\n2. b\n\n3. c"), '<ol><li>a</li></ol><ol start="2"><li>b</li></ol><ol start="3"><li>c</li></ol>');
  assert.equal(renderMarkdown("5. e\n6. f"), '<ol start="5"><li>e</li><li>f</li></ol>');
});

// ── Incremental rendering is equivalent to rendering everything at once ──
const CORPUS = [
  "Just one paragraph.",
  "# Title\n\nFirst paragraph\nsecond line\n\n- a\n- b\n\n1. one\n\n2. two\n\nEnd",
  "Intro\n```js\nconst a = 1;\n\nconst b = 2;\n```\nright after\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\ndone",
  "```\nunclosed fence\n\nwith blank line",
  "````md\n```js\ninner\n```\n\nstill inside\n````\n\noutside",
  "~~~\n```\nnot a close\n~~~\nafter",
  "Math:\n\n$$\na = b\n\nc = d\n$$\n\nafter math with $x$ inline",
  "> quote line 1\n> quote line 2\n\n> second quote\ntext\n\n---\n\n**bold** and `code`",
  "- item\n  - nested\n\n  continuation?\n\n- [ ] task\n- [x] done\n\n```py\nprint(1)\n```\n1. after code\n2. more",
  "Line one\n\n\n\nLine two after many blanks\n\n   \n\nLine three",
  "text\n   ```js\nindented fence\n   ```\ntail",
  "$$\nx\n```\ncode with $$\n\n$$ inside\n```\n$$\n\nend",
  "a\n\n$$\nunclosed math\n\nmore\n",
  "1. a\n   ```sh\n   ls\n   ```\n2. b\n\n3. c\n",
  "| h |\n|---|\n| 1 |\n| 2 |\nnot a row\n\n| x |\n|---|\n",
  "\n\nleading blanks\n\n",
  "windows\r\n\r\n```js\r\ncode\r\n```\r\n\r\nend\r\n",
];

test("rendering settled blocks one by one equals rendering the whole text", () => {
  for (const source of CORPUS) {
    const pieces = splitSettledBlocks(source);
    assert.equal(pieces.join(""), source, "pieces cover the source");
    assert.equal(pieces.map((piece) => renderMarkdown(piece)).join(""), renderMarkdown(source), JSON.stringify(source));
  }
});

test("the same holds for every prefix (any moment during streaming)", () => {
  for (const source of CORPUS) {
    for (let cut = 1; cut <= source.length; cut += 3) {
      const prefix = source.slice(0, cut);
      const pieces = splitSettledBlocks(prefix);
      assert.equal(pieces.map((piece) => renderMarkdown(piece)).join(""), renderMarkdown(prefix), JSON.stringify(prefix));
    }
  }
});

test("the scanner reads each line once and never moves a commit backwards", () => {
  const source = CORPUS.join("\n\n");
  const scanner = new BlockScanner();
  let previous = 0;
  let text = "";
  for (let i = 0; i < source.length; i += 7) {
    text += source.slice(i, i + 7);
    const commit = scanner.advance(text);
    assert.ok(commit >= previous && commit <= text.length);
    assert.ok(scanner.pos <= text.length && scanner.pos >= commit - 0);
    previous = commit;
  }
  // Chunked scanning reaches the same state as scanning in one go.
  const whole = new BlockScanner();
  whole.advance(source);
  assert.equal(scanner.commit, whole.commit);
  assert.deepEqual(scanner.fence, whole.fence);
});

test("an open code fence is reported so its text can be appended in place", () => {
  const scanner = new BlockScanner();
  const source = "Intro\n\n```js\nconst a = 1;\n";
  assert.equal(scanner.advance(source), "Intro\n\n".length);
  assert.deepEqual(scanner.fence, { marker: "```", start: 7, codeStart: 13 });
  scanner.advance(`${source}\`\`\`\n`);
  assert.equal(scanner.fence, null);
  assert.equal(scanner.commit, source.length + 4);
});

// ── Inline reasoning ──────────────────────────────────────────────────────
test("leading <think> blocks are separated from the answer", () => {
  assert.deepEqual(splitInlineThinking("<think>\nplan it\n</think>\n\nThe answer."), { thinking: "plan it", text: "The answer." });
  assert.deepEqual(splitInlineThinking("  <THINKING>a</THINKING>b"), { thinking: "a", text: "b" });
  assert.deepEqual(splitInlineThinking("<think>cut off"), { thinking: "cut off", text: "" });
  // Mentioning the tag later is not reasoning.
  assert.deepEqual(splitInlineThinking("Use <think> tags.\n<think>x</think>"), { thinking: "", text: "Use <think> tags.\n<think>x</think>" });
  assert.deepEqual(splitInlineThinking(""), { thinking: "", text: "" });
});

test("the streaming filter gives the same split for any chunking", () => {
  const cases = [
    "<think>\nstep one\nstep two\n</think>\n\nFinal answer with </think> mentioned.",
    "No reasoning here, just <b>text</b>.",
    "<thinking>short</thinking>Answer",
    "<thin air is not a tag",
    "  \n<think>padded</think>  \n\n  Answer",
    "<",
  ];
  for (const source of cases) {
    const expected = splitInlineThinking(source);
    for (const size of [1, 2, 3, 5, 8, 1000]) {
      const filter = createInlineThinkFilter();
      let thinking = "";
      let text = "";
      for (let i = 0; i < source.length; i += size) {
        const out = filter.push(source.slice(i, i + size));
        thinking += out.thinking;
        text += out.text;
      }
      const rest = filter.flush();
      thinking += rest.thinking;
      text += rest.text;
      assert.equal(thinking.trim(), expected.thinking, `thinking of ${JSON.stringify(source)} in chunks of ${size}`);
      assert.equal(text, expected.text, `text of ${JSON.stringify(source)} in chunks of ${size}`);
    }
  }
});

test("chunked text keeps the exact text and seals chunks at line ends", () => {
  // The smallest DOM the class touches.
  const makeParent = () => ({ children: [], appendChild(node) { this.children.push(node); } });
  const previous = globalThis.document;
  globalThis.document = {
    createElement: () => ({ className: "", node: null, appendChild(node) { this.node = node; } }),
    createTextNode: (data) => ({ data, appendData(more) { this.data += more; } }),
  };
  try {
    const source = Array.from({ length: 57 }, (_, i) => (i % 7 === 3 ? "" : `line ${i} ${"x".repeat(i % 11)}`)).join("\n") + "\ntail without newline";
    for (const size of [1, 2, 3, 7, 50, 100000]) {
      const parent = makeParent();
      const chunked = new ChunkedText(parent, { lines: 5, chars: 60 });
      for (let i = 0; i < source.length; i += size) chunked.append(source.slice(i, i + size));
      const texts = parent.children.map((chunk) => chunk.node.data);
      assert.equal(texts.join(""), source, `text in pieces of ${size}`);
      assert.ok(texts.length > 5, "long text is split");
      for (const text of texts.slice(0, -1)) {
        assert.ok(text.endsWith("\n"), "a sealed chunk ends with its line break");
        assert.ok(text.split("\n").length - 1 <= 5, "a chunk holds at most the line budget");
      }
    }
  } finally {
    globalThis.document = previous;
  }
});

// ── File references ─────────────────────────────────────────────────────
test("recognises references to files", () => {
  const ref = (path, line = null, endLine = null) => ({ path, line, endLine });
  const yes = {
    "src/app.ts": ref("src/app.ts"),
    "src/app.ts:42": ref("src/app.ts", 42),
    "src/app.ts:10-20": ref("src/app.ts", 10, 20),
    "src/app.ts:42:7": ref("src/app.ts", 42),
    "lib/util.py#L12-L30": ref("lib/util.py", 12, 30),
    "package.json": ref("package.json"),
    "README.md:3": ref("README.md", 3),
    "./docs/notes.adoc": ref("./docs/notes.adoc"),
    "/abs/path/to/file.rs:9": ref("/abs/path/to/file.rs", 9),
    "C:\\work\\a.cs:5": ref("C:\\work\\a.cs", 5),
    "packages/@scope/x/index.d.ts": ref("packages/@scope/x/index.d.ts"),
    "Dockerfile": ref("Dockerfile"),
    "docker/Dockerfile:12": ref("docker/Dockerfile", 12),
    "中文目录/说明.md": ref("中文目录/说明.md"),
    "笔记.md:8": ref("笔记.md", 8),
  };
  for (const [text, expected] of Object.entries(yes)) {
    if (expected) assert.deepEqual(parseFileRef(text), expected, text);
  }
  for (const no of ["", "window.location", "obj.method()", "v1.2.3", "1.5", "e.g.", "https://example.com/a.js", "example.com:8080", "foo bar.ts", "a.b.c.d", "@scope/pkg", "npm", "--flag", "x => y", "0.5.1:3", "Math.max"]) {
    assert.equal(parseFileRef(no), null, JSON.stringify(no));
  }
});

test("file references become links, in code spans and with a line in text", () => {
  assert.equal(
    renderMarkdown("Look at `src/app.ts:42` first."),
    '<p>Look at <code><a class="file-ref" href="#" role="button" data-file-ref="src/app.ts" data-line="42">src/app.ts:42</a></code> first.</p>',
  );
  assert.equal(
    renderMarkdown("The bug is in lib/parse.py:10-12, not in utils.py."),
    '<p>The bug is in <a class="file-ref" href="#" role="button" data-file-ref="lib/parse.py" data-line="10" data-end-line="12">lib/parse.py:10-12</a>, not in utils.py.</p>',
  );
  // Text without spaces around the reference.
  assert.equal(
    renderMarkdown("修改了src/app.ts:42这个文件。"),
    '<p>修改了<a class="file-ref" href="#" role="button" data-file-ref="src/app.ts" data-line="42">src/app.ts:42</a>这个文件。</p>',
  );
  // Not references: ordinary code, versions, addresses.
  for (const plain of ["Use `window.location` here.", "Upgrade to `v1.2.3`.", "Listening on example.com:8080 now.", "See https://example.com/a.js:5 for it."]) {
    assert.ok(!renderMarkdown(plain).includes("file-ref"), plain);
  }
  // Nothing in the reference can break out of the attribute.
  assert.ok(!renderMarkdown('`a/b".ts`').includes("file-ref"));
  assert.ok(!/data-file-ref="[^"]*</.test(renderMarkdown("`a/<b>.ts`")));
});
