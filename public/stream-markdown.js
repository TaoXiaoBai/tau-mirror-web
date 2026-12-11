/**
 * Incremental Markdown rendering for a message that is still streaming.
 *
 * Re-rendering the whole answer on every frame costs time proportional to
 * its length, every frame. Instead the source is cut into blocks that cannot
 * change any more, each of which is rendered once and appended; only the
 * unfinished tail is repainted. A code block that is still open is not
 * re-rendered at all: new text is appended to its text node.
 *
 * The cut points are chosen so that rendering the pieces one by one gives
 * exactly the HTML of rendering the whole text at once (tests check this):
 *   • after a blank line,
 *   • before the line that opens a code fence,
 *   • after the line that closes one,
 * and never inside a fence or a $$ … $$ display-math block.
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** Finds the settled prefix of a growing Markdown source. No DOM involved. */
export class BlockScanner {
  constructor() {
    this.pos = 0;        // start of the first line not yet examined
    this.commit = 0;     // source[0, commit) is settled
    this.fence = null;   // { marker, start, codeStart } while a fence is open
    this.math = false;   // inside $$ … $$
  }

  /** Examine the lines completed since the last call. Returns `commit`. */
  advance(src) {
    let lineStart = this.pos;
    for (;;) {
      const newline = src.indexOf('\n', lineStart);
      if (newline < 0) break;
      const line = src.slice(lineStart, newline);
      const next = newline + 1;
      const trimmed = line.trim();
      if (this.fence) {
        // Same rule as the renderer: the identical fence string on its own line.
        if (trimmed === this.fence.marker) {
          this.fence = null;
          if (!this.math) this.commit = next;
        }
      } else {
        // Fences win over math, as they do in the renderer.
        const open = FENCE_OPEN.exec(line);
        if (open) {
          if (!this.math) this.commit = lineStart;
          this.fence = { marker: open[1], start: lineStart, codeStart: next };
        } else if (trimmed === '$$') {
          this.math = !this.math;
        } else if (trimmed === '' && !this.math) {
          this.commit = next;
        }
      }
      lineStart = next;
    }
    this.pos = lineStart;
    return this.commit;
  }
}

/** Split a complete source at the same points the scanner settles on. */
export function splitSettledBlocks(src) {
  const scanner = new BlockScanner();
  const pieces = [];
  let from = 0;
  let lineStart = 0;
  // Feed line by line so every intermediate commit point is observed.
  for (;;) {
    const newline = src.indexOf('\n', lineStart);
    if (newline < 0) break;
    lineStart = newline + 1;
    const commit = scanner.advance(src.slice(0, lineStart));
    if (commit > from) {
      pieces.push(src.slice(from, commit));
      from = commit;
    }
  }
  if (from < src.length) pieces.push(src.slice(from));
  return pieces;
}

/**
 * Paints a streaming Markdown source incrementally: finished blocks are
 * inserted in front of `root`, the unfinished one lives inside it.
 */
/**
 * Plain text that only ever grows (a code block being written, live
 * reasoning), kept cheap to append to.
 *
 * One long run of text is a single unit for the layout engine: every append
 * lays all of it out again. Finished lines are therefore sealed into
 * block-level chunks, and an append only touches the last one. Each chunk
 * ends with its own line break, so the text reads exactly as one run would.
 */
export class ChunkedText {
  constructor(parent, { lines = 40, chars = 4000 } = {}) {
    this.parent = parent;
    this.maxLines = lines;
    this.maxChars = chars;
    this._open();
  }

  _open() {
    const chunk = document.createElement('span');
    chunk.className = 'stream-chunk';
    this.text = document.createTextNode('');
    chunk.appendChild(this.text);
    this.parent.appendChild(chunk);
    this.lines = 0;
    this.chars = 0;
  }

  append(text) {
    let from = 0;
    while (from < text.length) {
      let cut = -1;
      for (let at = from; ;) {
        const newline = text.indexOf('\n', at);
        if (newline === -1) break;
        at = newline + 1;
        this.lines++;
        if (this.lines >= this.maxLines || this.chars + (at - from) >= this.maxChars) {
          cut = at;
          break;
        }
      }
      const end = cut === -1 ? text.length : cut;
      this.text.appendData(text.slice(from, end));
      this.chars += end - from;
      from = end;
      if (cut !== -1) this._open();
    }
  }
}

export class StreamingMarkdown {
  /**
   * @param {HTMLElement} root
   * @param {{ render: (src: string) => string, renderMath?: (el: Element) => void, hasMath?: (src: string) => boolean }} hooks
   */
  constructor(root, hooks) {
    this.root = root;
    this.hooks = hooks;
    this.raw = '';
    this.scanner = new BlockScanner();
    this.committed = 0;
    this.liveSource = null;
    this.liveCode = null;
    // Finished blocks go straight into the message, in front of `root`;
    // `root` only ever holds the block that is still being written.
    this.live = document.createElement('div');
    this.live.className = 'stream-live';
    root.replaceChildren(this.live);
  }

  append(delta) {
    this.raw += delta;
  }

  _commit(upTo) {
    const slice = this.raw.slice(this.committed, upTo);
    this.committed = upTo;
    if (!slice) return;
    const before = this.root.previousSibling;
    this.root.insertAdjacentHTML('beforebegin', this.hooks.render(slice));
    const added = [];
    for (let node = before ? before.nextSibling : this.root.parentNode.firstChild; node && node !== this.root; node = node.nextSibling) {
      if (node.nodeType === 1) added.push(node);
    }
    if (this.hooks.renderMath && (!this.hooks.hasMath || this.hooks.hasMath(slice))) {
      // Typeset only what was just added.
      for (const node of added) this.hooks.renderMath(node);
    }
    this._settleLater(added);
  }

  // Blocks that have left the viewport are skipped by layout and paint (see
  // `.stream-block.is-settled` in the stylesheet). A block only opts in once
  // the browser has drawn it and knows its height; opting in straight away
  // would make it measure as a short placeholder for a moment, which throws
  // off anything that reads the scroll height in between.
  _settleLater(blocks) {
    if (!blocks.length) return;
    for (const block of blocks) block.classList.add('stream-block');
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      for (const block of blocks) block.classList.add('is-settled');
    }));
  }

  _clearLive() {
    if (this.liveSource !== '' || this.liveCode) this.live.replaceChildren();
    this.liveSource = '';
    this.liveCode = null;
  }

  _paintLiveCode(fence) {
    if (!this.liveCode || this.liveCode.start !== fence.start) {
      // Render the (still empty) block once, then only append to its text.
      this.live.innerHTML = this.hooks.render(this.raw.slice(fence.start, fence.codeStart));
      const code = this.live.querySelector('pre > code');
      if (!code) {
        this.liveCode = null;
        return false;
      }
      code.replaceChildren();
      this.liveCode = { start: fence.start, chunks: new ChunkedText(code), shown: fence.codeStart };
      this.liveSource = null;
    }
    const live = this.liveCode;
    // Hold back a trailing newline: the finished block does not show one.
    let end = this.raw.length;
    if (end > live.shown && this.raw.charCodeAt(end - 1) === 10) end--;
    if (end > live.shown) {
      live.chunks.append(this.raw.slice(live.shown, end));
      live.shown = end;
    }
    return true;
  }

  /** Bring the DOM up to date with everything appended so far. */
  paint() {
    const commit = this.scanner.advance(this.raw);
    if (commit > this.committed) {
      this._clearLive();
      this._commit(commit);
    }
    const fence = this.scanner.fence;
    if (fence && fence.start === this.committed && this._paintLiveCode(fence)) return;
    const tail = this.raw.slice(this.committed);
    if (tail !== this.liveSource) {
      this.liveCode = null;
      this.liveSource = tail;
      if (tail) this.live.innerHTML = this.hooks.render(tail);
      else this.live.replaceChildren();
    }
  }

  /**
   * The message is complete: render what is left as final blocks and drop
   * the live container. The blocks already on the page are not touched.
   */
  finish() {
    this.scanner.advance(this.raw);
    this._clearLive();
    this._commit(this.raw.length);
    this.root.remove();
  }
}
