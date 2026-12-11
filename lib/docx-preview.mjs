// A readable preview of a .docx file: headings, paragraphs with bold and
// italic, lists and tables. Not a renderer of Word's layout.
//
// A .docx is a zip archive; the text lives in word/document.xml. Both are
// read here with Node's zlib and a small tag scanner, and the result is plain
// data (no HTML), so the browser builds the preview with text nodes only.

import zlib from "node:zlib";

const MAX_XML_BYTES = 32 * 1024 * 1024;
const MAX_BLOCKS = 5000;

/** The uncompressed bytes of one entry of a zip archive, or null. */
export function readZipEntry(buffer, wanted) {
  // End of central directory: signature 0x06054b50, within the last 64 KB.
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) return null;
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (name === wanted) {
      if (uncompressedSize > MAX_XML_BYTES) throw new Error("The document is too large to preview");
      if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
      const data = buffer.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_XML_BYTES });
      return null;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text) => text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (match, code) => {
  if (code[0] === "#") {
    const point = code[1] === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
  }
  return ENTITIES[code] ?? match;
});
const attribute = (attributes, name) => new RegExp(`${name}="([^"]*)"`).exec(attributes)?.[1];
const switchedOn = (attributes) => { const value = attribute(attributes, "w:val"); return value === undefined || (value !== "0" && value !== "false" && value !== "none"); };

/** Which style ids are headings, from word/styles.xml. */
function headingStyles(xml) {
  const levels = new Map();
  if (!xml) return levels;
  for (const match of xml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const id = attribute(match[1], "w:styleId");
    const name = attribute(/<w:name\b([^>]*)\/>/.exec(match[2])?.[1] || "", "w:val") || "";
    const heading = /^heading (\d)$/i.exec(name);
    if (id && heading) levels.set(id, Number(heading[1]));
    else if (id && /^title$/i.test(name)) levels.set(id, 1);
  }
  return levels;
}

/**
 * @param {Buffer} buffer the .docx file
 * @returns {{ blocks: Array<object>, truncated: boolean }}
 *   Blocks are `{ type: "heading", level, runs }`, `{ type: "paragraph", runs, list? }`
 *   with `list: { level }`, and `{ type: "table", rows }` where a row is a list of
 *   cells and a cell a list of paragraphs' runs. A run is `{ text, bold?, italic?, underline?, strike? }`.
 */
export function docxPreview(buffer) {
  const documentXml = readZipEntry(buffer, "word/document.xml");
  if (!documentXml) throw new Error("This file is not a Word document");
  const stylesXml = readZipEntry(buffer, "word/styles.xml");
  const headings = headingStyles(stylesXml ? stylesXml.toString("utf8") : "");
  const xml = documentXml.toString("utf8");

  const blocks = [];
  const tables = [];          // open tables, innermost last
  let paragraph = null;
  let run = null;
  let inRunProperties = false;
  let inText = false;
  let truncated = false;

  const finishParagraph = () => {
    const runs = paragraph.runs.filter((item) => item.text !== "");
    const done = { runs };
    if (paragraph.style && headings.has(paragraph.style)) Object.assign(done, { type: "heading", level: headings.get(paragraph.style) });
    else Object.assign(done, { type: "paragraph" }, paragraph.list ? { list: paragraph.list } : {});
    paragraph = null;
    const table = tables[tables.length - 1];
    if (table?.cell) { if (runs.length) table.cell.push(runs); return; }
    if (runs.length === 0 && done.type === "paragraph") return;
    if (blocks.length >= MAX_BLOCKS) { truncated = true; return; }
    blocks.push(done);
  };

  const tags = /<(\/?)([\w:]+)((?:\s[^<>]*?)?)(\/?)>|([^<]+)/g;
  for (let match = tags.exec(xml); match && !truncated; match = tags.exec(xml)) {
    if (match[5] !== undefined) {
      if (inText && run) run.text += decode(match[5]);
      continue;
    }
    const closing = match[1] === "/";
    const name = match[2];
    const attributes = match[3] || "";
    if (name === "w:tbl") {
      if (!closing) tables.push({ rows: [], row: null, cell: null });
      else {
        const table = tables.pop();
        // A table inside a table is shown after the cell text, not nested.
        if (table && table.rows.length && blocks.length < MAX_BLOCKS) blocks.push({ type: "table", rows: table.rows });
      }
    } else if (name === "w:tr") {
      const table = tables[tables.length - 1];
      if (table) { if (!closing) table.row = []; else if (table.row) { table.rows.push(table.row); table.row = null; } }
    } else if (name === "w:tc") {
      const table = tables[tables.length - 1];
      if (table) { if (!closing) table.cell = []; else if (table.cell && table.row) { table.row.push(table.cell); table.cell = null; } }
    } else if (name === "w:p") {
      if (!closing && match[4] !== "/") paragraph = { runs: [], style: null, list: null };
      else if (closing && paragraph) finishParagraph();
    } else if (!paragraph) {
      continue;
    } else if (name === "w:pStyle") {
      paragraph.style = attribute(attributes, "w:val") || null;
    } else if (name === "w:ilvl") {
      paragraph.list = { level: Math.min(8, Number(attribute(attributes, "w:val")) || 0) };
    } else if (name === "w:numId") {
      if (attribute(attributes, "w:val") === "0") paragraph.list = null;
      else paragraph.list ||= { level: 0 };
    } else if (name === "w:r") {
      if (!closing && match[4] !== "/") { run = { text: "" }; paragraph.runs.push(run); }
      else run = null;
    } else if (name === "w:rPr") {
      inRunProperties = !closing && match[4] !== "/";
    } else if (inRunProperties && run && !closing) {
      if (name === "w:b" && switchedOn(attributes)) run.bold = true;
      else if (name === "w:i" && switchedOn(attributes)) run.italic = true;
      else if (name === "w:u" && switchedOn(attributes)) run.underline = true;
      else if (name === "w:strike" && switchedOn(attributes)) run.strike = true;
    } else if (name === "w:t") {
      inText = !closing && match[4] !== "/";
    } else if (run && !closing) {
      if (name === "w:tab") run.text += "\t";
      else if (name === "w:br" || name === "w:cr") run.text += "\n";
    }
  }
  return { blocks, truncated };
}
