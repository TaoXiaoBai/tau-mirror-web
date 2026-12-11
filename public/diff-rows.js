// A unified diff laid out in two columns: the old file on the left, the new
// one on the right. Lines that were replaced sit side by side; a line only
// removed or only added faces an empty cell.

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * @param {string} diff unified diff text of one file
 * @param {{ maxRows?: number }} [options]
 * @returns {{ rows: Array<{ type: 'hunk', text: string } | { type: 'line', left: Cell | null, right: Cell | null }>, truncated: boolean }}
 * @typedef {{ n: number, text: string, kind: 'ctx' | 'del' | 'add' }} Cell
 */
export function splitDiffRows(diff, { maxRows = 4000 } = {}) {
  const rows = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let removed = [];
  let added = [];
  let truncated = false;

  const flush = () => {
    const count = Math.max(removed.length, added.length);
    for (let index = 0; index < count; index++) {
      rows.push({ type: 'line', left: removed[index] || null, right: added[index] || null });
    }
    removed = [];
    added = [];
  };

  for (const line of String(diff ?? '').split('\n')) {
    if (rows.length >= maxRows) { truncated = true; break; }
    const hunk = HUNK.exec(line);
    if (hunk) {
      flush();
      inHunk = true;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      rows.push({ type: 'hunk', text: line });
      continue;
    }
    // The file header (diff --git, index, ---, +++) comes before the first hunk.
    if (!inHunk) continue;
    if (line.startsWith('-')) removed.push({ n: oldLine++, text: line.slice(1), kind: 'del' });
    else if (line.startsWith('+')) added.push({ n: newLine++, text: line.slice(1), kind: 'add' });
    else if (line.startsWith('\\')) continue;   // "\ No newline at end of file"
    else {
      flush();
      // A context line; the last, empty piece after the final newline is not one.
      if (line === '' ) continue;
      const text = line.slice(1);
      rows.push({ type: 'line', left: { n: oldLine++, text, kind: 'ctx' }, right: { n: newLine++, text, kind: 'ctx' } });
    }
  }
  flush();
  if (rows.length > maxRows) { rows.length = maxRows; truncated = true; }
  return { rows, truncated };
}
