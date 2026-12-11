import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileKind, languageFor, looksBinary, parseRange, readTextPreview, safeUploadName } from "../lib/file-preview.mjs";
import { docxPreview, readZipEntry } from "../lib/docx-preview.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tau-preview-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

test("kinds and languages come from the name", () => {
  const kinds = { "a.ts": "text", "README.md": "markdown", "x.PNG": "image", "logo.svg": "image", "song.mp3": "audio", "clip.webm": "video", "paper.pdf": "pdf", "notes.docx": "docx", "old.doc": "binary", "a.zip": "binary", Makefile: "text", ".env": "text", "noext": "text" };
  for (const [name, kind] of Object.entries(kinds)) assert.equal(fileKind(name), kind, name);
  assert.equal(languageFor("src/app.TSX"), "tsx");
  assert.equal(languageFor("Dockerfile"), "dockerfile");
  assert.equal(languageFor("/x/Makefile"), "makefile");
  assert.equal(languageFor("noext"), "");
});

test("text is read up to a limit and never cut inside a line", async () => {
  const file = path.join(dir, "long.txt");
  const line = "héllo wörld ✓\n";
  fs.writeFileSync(file, "﻿" + line.repeat(1000));
  const full = await readTextPreview(file);
  assert.equal(full.binary, false);
  assert.equal(full.truncated, false);
  assert.equal(full.content, line.repeat(1000), "the byte order mark is dropped");

  const cut = await readTextPreview(file, 1000);
  assert.equal(cut.truncated, true);
  assert.ok(cut.content.endsWith("\n"));
  assert.ok(cut.content.length > 0 && cut.content.length <= 1000);
  assert.ok(line.repeat(1000).startsWith(cut.content));
  assert.equal(cut.size, fs.statSync(file).size);

  const binary = path.join(dir, "blob.bin");
  fs.writeFileSync(binary, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0]));
  assert.equal((await readTextPreview(binary)).binary, true);
  assert.equal(looksBinary(Buffer.from("plain text\twith tabs\r\n")), false);
  assert.equal(looksBinary(Buffer.alloc(0)), false);
});

test("byte ranges", () => {
  assert.deepEqual(parseRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=500-", 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange("bytes=-200", 1000), { start: 800, end: 999 });
  assert.deepEqual(parseRange("bytes=900-5000", 1000), { start: 900, end: 999 });
  assert.equal(parseRange("bytes=1000-", 1000), "unsatisfiable");
  assert.equal(parseRange("bytes=5-2", 1000), "unsatisfiable");
  assert.equal(parseRange("bytes=-0", 1000), "unsatisfiable");
  assert.equal(parseRange("", 1000), null);
  assert.equal(parseRange("bytes=0-1,5-6", 1000), null, "several ranges are not supported: the whole file is sent");
  assert.equal(parseRange("items=0-1", 1000), null);
});

test("upload names are names, nothing else", () => {
  for (const good of ["notes.txt", "报告 v2.docx", ".gitignore", "a b (1).png"]) assert.equal(safeUploadName(good), good);
  assert.equal(safeUploadName("  spaced.txt "), "spaced.txt", "surrounding spaces are dropped");
  for (const bad of ["", " ", ".", "..", "../x", "a/b", "a\\b", "x\0y", "con", "NUL.txt", "trailing.", "a:b", "what?.txt", "x".repeat(300)]) assert.equal(safeUploadName(bad), null, JSON.stringify(bad));
});

// ── A tiny zip writer, enough to build a .docx for the tests ────────────
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buffer) => { let c = 0xffffffff; for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files, { store = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    const body = store ? data : zlib.deflateRawSync(data);
    const nameBytes = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const p = (inner, props = "") => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}${inner}</w:p>`;
const r = (text, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const documentXml = `<?xml version="1.0"?><w:document ${W}><w:body>
${p(r("Quarterly report"), '<w:pStyle w:val="Heading1"/>')}
${p(r("Plain, ") + r("bold", "<w:b/>") + r(" and ") + r("italic &amp; &lt;tags&gt;", '<w:i/><w:b w:val="0"/>') + r(" &#x4e2d;&#25991;"))}
${p("")}
${p(r("first item"), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>')}
${p(r("nested item"), '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="3"/></w:numPr>')}
${p(r("Details"), '<w:pStyle w:val="2"/>')}
<w:tbl><w:tr><w:tc>${p(r("Name"))}</w:tc><w:tc>${p(r("Value"))}</w:tc></w:tr><w:tr><w:tc>${p(r("a"))}${p(r("second line"))}</w:tc><w:tc>${p(r("1"))}</w:tc></w:tr></w:tbl>
${p('<w:r><w:t>line one</w:t><w:br/><w:t>line two</w:t><w:tab/><w:t>tabbed</w:t></w:r>')}
</w:body></w:document>`;
const stylesXml = `<w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/></w:style><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;

test("reads entries out of a zip archive, stored or deflated", () => {
  for (const store of [false, true]) {
    const archive = zip({ "a.txt": "alpha", "dir/b.txt": "beta ".repeat(500) }, { store });
    assert.equal(readZipEntry(archive, "a.txt").toString(), "alpha");
    assert.equal(readZipEntry(archive, "dir/b.txt").toString(), "beta ".repeat(500));
    assert.equal(readZipEntry(archive, "missing"), null);
  }
  assert.equal(readZipEntry(Buffer.from("not a zip at all, just some text"), "a.txt"), null);
});

test("turns a Word document into headings, paragraphs, lists and tables", () => {
  const { blocks, truncated } = docxPreview(zip({ "[Content_Types].xml": "<Types/>", "word/styles.xml": stylesXml, "word/document.xml": documentXml }));
  assert.equal(truncated, false);
  assert.deepEqual(blocks, [
    { type: "heading", level: 1, runs: [{ text: "Quarterly report" }] },
    { type: "paragraph", runs: [{ text: "Plain, " }, { text: "bold", bold: true }, { text: " and " }, { text: "italic & <tags>", italic: true }, { text: " 中文" }] },
    { type: "paragraph", runs: [{ text: "first item" }], list: { level: 0 } },
    { type: "paragraph", runs: [{ text: "nested item" }], list: { level: 1 } },
    { type: "heading", level: 2, runs: [{ text: "Details" }] },
    { type: "table", rows: [[[[{ text: "Name" }]], [[{ text: "Value" }]]], [[[{ text: "a" }], [{ text: "second line" }]], [[{ text: "1" }]]]] },
    { type: "paragraph", runs: [{ text: "line one\nline two\ttabbed" }] },
  ]);
});

test("a file that is not a Word document says so", () => {
  assert.throws(() => docxPreview(Buffer.from("plain text, not a zip")), /not a Word document/);
  assert.throws(() => docxPreview(zip({ "other.xml": "<x/>" })), /not a Word document/);
});
