/**
 * Reasoning that arrives inside the answer text.
 *
 * Most providers deliver reasoning as separate "thinking" blocks. Some
 * OpenAI-compatible servers (local models in particular) instead put it at
 * the start of the text as <think>…</think>. These helpers move that part
 * into the thinking display. Only a tag at the very start of the text is
 * treated as reasoning, so an answer that merely mentions "<think>" is left
 * alone.
 */

const TAGS = ['think', 'thinking', 'reasoning'];
const OPEN_TAGS = TAGS.map((name) => `<${name}>`);
const START = new RegExp(`^\\s*<(${TAGS.join('|')})>`, 'i');

/** Split a complete text into its leading inline reasoning and the answer. */
export function splitInlineThinking(text) {
  const source = String(text || '');
  const open = START.exec(source);
  if (!open) return { thinking: '', text: source };
  const closeTag = `</${open[1].toLowerCase()}>`;
  const close = source.toLowerCase().indexOf(closeTag, open[0].length);
  if (close < 0) {
    // Never closed (cut off mid-reasoning): everything after the tag is reasoning.
    return { thinking: source.slice(open[0].length).trim(), text: '' };
  }
  return {
    thinking: source.slice(open[0].length, close).trim(),
    text: source.slice(close + closeTag.length).replace(/^\s+/, ''),
  };
}

/**
 * Streaming version: feed text deltas, get back what belongs to the thinking
 * display and what belongs to the answer.
 */
export function createInlineThinkFilter() {
  let mode = 'start';   // start → (thinking → after) | text
  let buffer = '';
  let closeTag = '';

  return {
    /** @returns {{ thinking: string, text: string }} */
    push(delta) {
      const out = { thinking: '', text: '' };
      if (!delta) return out;
      if (mode === 'text') {
        out.text = delta;
        return out;
      }
      buffer += delta;
      if (mode === 'start') {
        const lead = buffer.replace(/^\s+/, '');
        const open = START.exec(buffer);
        if (open) {
          mode = 'thinking';
          closeTag = `</${open[1].toLowerCase()}>`;
          buffer = buffer.slice(open[0].length).replace(/^\n/, '');
        } else if (lead === '' || OPEN_TAGS.some((tag) => tag.startsWith(lead.toLowerCase()))) {
          return out; // could still become an opening tag; wait for more
        } else {
          mode = 'text';
          out.text = buffer;
          buffer = '';
          return out;
        }
      }
      if (mode === 'thinking') {
        const close = buffer.toLowerCase().indexOf(closeTag);
        if (close >= 0) {
          out.thinking = buffer.slice(0, close);
          buffer = buffer.slice(close + closeTag.length);
          mode = 'after';
        } else {
          // Keep back anything that could be the start of the closing tag.
          let keep = 0;
          for (let n = Math.min(closeTag.length - 1, buffer.length); n > 0; n--) {
            if (closeTag.startsWith(buffer.slice(-n).toLowerCase())) { keep = n; break; }
          }
          out.thinking = buffer.slice(0, buffer.length - keep);
          buffer = buffer.slice(buffer.length - keep);
          return out;
        }
      }
      if (mode === 'after') {
        // Drop the blank lines between the reasoning and the answer.
        const rest = buffer.replace(/^\s+/, '');
        if (rest) {
          mode = 'text';
          out.text = rest;
          buffer = '';
        } else {
          buffer = '';
        }
      }
      return out;
    },
    /** True once reasoning was seen and has ended. */
    get finishedThinking() {
      return mode === 'after' || (mode === 'text' && closeTag !== '');
    },
    get inThinking() {
      return mode === 'thinking';
    },
    /** Text that was held back and never resolved (stream ended early). */
    flush() {
      const rest = buffer;
      buffer = '';
      if (mode === 'start') { mode = 'text'; return { thinking: '', text: rest }; }
      if (mode === 'thinking') return { thinking: rest, text: '' };
      return { thinking: '', text: '' };
    },
  };
}
