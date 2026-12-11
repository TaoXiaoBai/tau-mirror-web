// Trims what the server sends to browsers about assistant messages.
//
// Providers attach opaque data to content blocks so a conversation can be
// continued: encrypted reasoning, signatures, tool-call tokens. Pi needs it
// when it talks to the model again; the browser never reads it, and it can be
// many times larger than the visible text. Session files are not touched —
// this only shapes copies on their way to a browser.

const OPAQUE_FIELDS = ['thinkingSignature', 'textSignature', 'thoughtSignature'];

function leanBlock(block) {
  if (!block || typeof block !== 'object') return block;
  let lean = null;
  for (const field of OPAQUE_FIELDS) {
    if (block[field] === undefined) continue;
    lean ||= { ...block };
    delete lean[field];
  }
  return lean || block;
}

/**
 * A copy of `message` without provider-only fields, or `message` itself when
 * there is nothing to remove. `redacted: true` on a thinking block is kept so
 * the interface can say that reasoning was withheld.
 */
export function leanMessage(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block) => {
    const lean = leanBlock(block);
    if (lean !== block) changed = true;
    return lean;
  });
  return changed ? { ...message, content } : message;
}

/**
 * The part of a streaming event (`message_update`) a browser needs.
 *
 * `partial` repeats the whole message so far on every token; `content` on
 * `text_end` / `thinking_end` and `message` on `done` repeat what the deltas
 * and `message_end` already delivered.
 */
export function leanAssistantEvent(event) {
  if (!event || typeof event !== 'object') return event;
  const { partial: _partial, ...lean } = event;
  if (lean.type === 'text_end' || lean.type === 'thinking_end') {
    delete lean.content;
  } else if (lean.type === 'toolcall_end') {
    lean.toolCall = leanBlock(lean.toolCall);
  } else if (lean.type === 'done') {
    delete lean.message;
  } else if (lean.type === 'error' && lean.error && typeof lean.error === 'object') {
    lean.error = { stopReason: lean.error.stopReason, errorMessage: lean.error.errorMessage };
  }
  return lean;
}
