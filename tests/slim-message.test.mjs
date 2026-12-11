import test from 'node:test';
import assert from 'node:assert/strict';
import { leanMessage, leanAssistantEvent } from '../lib/slim-message.mjs';

test('leanMessage drops provider-only fields and keeps what is shown', () => {
  const message = {
    role: 'assistant',
    stopReason: 'stop',
    content: [
      { type: 'thinking', thinking: 'plan', thinkingSignature: 'x'.repeat(5000) },
      { type: 'thinking', thinking: '', thinkingSignature: 'encrypted', redacted: true },
      { type: 'text', text: 'answer', textSignature: 'sig' },
      { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'a' }, thoughtSignature: 'sig' },
    ],
  };
  const before = JSON.stringify(message);
  const lean = leanMessage(message);
  assert.deepEqual(lean.content, [
    { type: 'thinking', thinking: 'plan' },
    { type: 'thinking', thinking: '', redacted: true },
    { type: 'text', text: 'answer' },
    { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'a' } },
  ]);
  assert.equal(lean.stopReason, 'stop');
  assert.equal(JSON.stringify(message), before, 'the original message is not modified');
});

test('leanMessage returns the same object when nothing needs removing', () => {
  const plain = { role: 'assistant', content: [{ type: 'text', text: 'hi' }] };
  assert.equal(leanMessage(plain), plain);
  const user = { role: 'user', content: [{ type: 'text', text: 'hi', textSignature: 'kept' }] };
  assert.equal(leanMessage(user), user);
  const text = { role: 'assistant', content: 'plain string' };
  assert.equal(leanMessage(text), text);
  assert.equal(leanMessage(null), null);
});

test('leanAssistantEvent keeps deltas and drops repeated payloads', () => {
  const partial = { role: 'assistant', content: [{ type: 'text', text: 'long' }] };
  assert.deepEqual(leanAssistantEvent({ type: 'text_delta', contentIndex: 1, delta: 'ab', partial }), { type: 'text_delta', contentIndex: 1, delta: 'ab' });
  assert.deepEqual(leanAssistantEvent({ type: 'thinking_start', contentIndex: 0, partial }), { type: 'thinking_start', contentIndex: 0 });
  assert.deepEqual(leanAssistantEvent({ type: 'thinking_end', contentIndex: 0, content: 'all of it', partial }), { type: 'thinking_end', contentIndex: 0 });
  assert.deepEqual(leanAssistantEvent({ type: 'text_end', contentIndex: 1, content: 'all of it', partial }), { type: 'text_end', contentIndex: 1 });
  assert.deepEqual(leanAssistantEvent({ type: 'done', reason: 'stop', message: partial }), { type: 'done', reason: 'stop' });
  assert.deepEqual(
    leanAssistantEvent({ type: 'toolcall_end', contentIndex: 2, toolCall: { type: 'toolCall', id: 't', name: 'bash', arguments: {}, thoughtSignature: 's' }, partial }),
    { type: 'toolcall_end', contentIndex: 2, toolCall: { type: 'toolCall', id: 't', name: 'bash', arguments: {} } },
  );
  assert.deepEqual(
    leanAssistantEvent({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'boom' } }),
    { type: 'error', reason: 'error', error: { stopReason: 'error', errorMessage: 'boom' } },
  );
});
