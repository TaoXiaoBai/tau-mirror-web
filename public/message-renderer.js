/**
 * Message Renderer - Renders chat messages with markdown support
 */

import { renderMarkdown, renderUserMarkdown } from './markdown.js';
import { StreamingMarkdown, ChunkedText } from './stream-markdown.js';
import { splitInlineThinking } from './thinking.js';
import { t } from './i18n.js';

function hasMathDelimiters(text) {
  const src = String(text || '');
  return /\$\$[\s\S]+?\$\$|\$(?!\s)(?:\\.|[^$\n])+\$/.test(src);
}

let katexLoader = null;
function loadKatex() {
  if (typeof renderMathInElement === 'function') return Promise.resolve();
  if (katexLoader) return katexLoader;
  katexLoader = new Promise((resolve) => {
    const done = () => resolve();
    if (!document.querySelector('link[data-katex]')) {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'vendor/katex/katex.min.css';
      css.dataset.katex = '1';
      document.head.appendChild(css);
    }
    const finish = () => {
      if (typeof renderMathInElement === 'function') {
        done();
        return;
      }
      const auto = document.createElement('script');
      auto.src = 'vendor/katex/contrib/auto-render.min.js';
      auto.onload = done;
      auto.onerror = done;
      document.head.appendChild(auto);
    };
    if (typeof katex !== 'undefined') {
      finish();
      return;
    }
    const js = document.createElement('script');
    js.src = 'vendor/katex/katex.min.js';
    js.onload = finish;
    js.onerror = done;
    document.head.appendChild(js);
  });
  return katexLoader;
}

export class MessageRenderer {
  constructor(container) {
    this.container = container;
    this.isNearBottom = true;
    this._thinkingTimers = new Map();
    this._lazyThinking = new Map();
    this._bottomScrollFrame = null;
    this._scrollEpoch = 0;
    this._streamingPaintTimers = new Map();
    // Incremental render state per streaming text element.
    this._streams = new WeakMap();
    this._mountTarget = null;
    this._visibilityHandler = () => {
      if (document.visibilityState === 'hidden') {
        for (const timer of this._thinkingTimers.values()) clearTimeout(timer);
        for (const thinkingDiv of this._thinkingTimers.keys()) this._thinkingTimers.set(thinkingDiv, null);
      } else {
        for (const thinkingDiv of this._thinkingTimers.keys()) this._startThinkingClock(thinkingDiv);
      }
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);

    this.container.addEventListener('click', (event) => {
      const toggle = event.target.closest?.('.thinking-toggle[data-lazy-thinking]');
      if (!toggle) return;
      const id = toggle.dataset.lazyThinking;
      const content = id ? document.getElementById(id) : null;
      if (!content) return;
      const expanded = !content.classList.contains('expanded');
      if (expanded && this._lazyThinking.has(id)) {
        // Reasoning is rendered (as Markdown) only when someone opens it.
        this._fillThinking(content, this._lazyThinking.get(id) || '');
        this._lazyThinking.delete(id);
      }
      content.classList.toggle('expanded', expanded);
      toggle.classList.toggle('expanded', expanded);
      toggle.setAttribute('aria-expanded', String(expanded));
    });
  }

  clear() {
    for (const timer of this._thinkingTimers.values()) clearTimeout(timer);
    this._thinkingTimers.clear();
    this._lazyThinking.clear();
    if (this._bottomScrollFrame !== null) cancelAnimationFrame(this._bottomScrollFrame);
    this._bottomScrollFrame = null;
    for (const timer of this._streamingPaintTimers.values()) clearTimeout(timer);
    this._streamingPaintTimers.clear();
    this._mountTarget = null;
    this.container.replaceChildren();
    this.onClear?.();
  }

  setMountTarget(target = null) {
    this._mountTarget = target;
  }

  _append(node) {
    (this._mountTarget || this.container).appendChild(node);
  }

  /** Mount an element built elsewhere in the place history is being rendered to. */
  mountHistoryNode(node) {
    this._append(node);
    return node;
  }

  /**
   * Render KaTeX math in the given element if the library is loaded.
   * Safe to call on streaming/escaped content — KaTeX only processes $...$ patterns.
   */
  _renderMath(element) {
    const paint = () => {
      if (typeof renderMathInElement !== 'function') return;
      try {
        renderMathInElement(element, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
          ],
          throwOnError: false,
        });
      } catch {}
    };
    if (typeof renderMathInElement === 'function') {
      paint();
      return;
    }
    loadKatex().then(paint);
  }

  renderWelcome() {
    this.container.innerHTML = `
      <div class="welcome">
        <div class="welcome-icon"><img src="icons/tau-192.png" alt="Tau" class="tau-icon-welcome"></div>
        <p>${t('welcomeHi')}</p>
        <p class="hint">${t('welcomeHint')}</p>
        <div class="shortcuts-hint">
          <span><kbd>/</kbd> ${t('shortcutFocus')}</span>
          <span><kbd>Esc</kbd> ${t('shortcutStop')}</span>
        </div>
      </div>
    `;
  }

  renderUserMessage(message, isHistory = false) {
    // Remove welcome message if present
    const welcome = this.container.querySelector('.welcome');
    if (welcome) welcome.remove();

    const div = document.createElement('div');
    div.className = `message user${isHistory ? ' history' : ''}`;

    const contentEl = document.createElement('div');
    contentEl.className = 'message-content';
    if (Array.isArray(message.images) && message.images.length > 0) {
      const imagesEl = document.createElement('div');
      imagesEl.className = 'message-images';
      const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
      for (const image of message.images) {
        const data = String(image?.data || '');
        const mime = allowedMimes.has(image?.mimeType) ? image.mimeType : 'image/png';
        // History entries reference images instead of inlining base64; only
        // same-origin blob references issued by the server are accepted.
        const url = typeof image?.url === 'string' && /^(?:\/w\/\d+)?\/api\/session-blob\?/.test(image.url) ? image.url : '';
        const src = url || (data.startsWith('data:')
          ? (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(data) ? data : '')
          : (/^[a-z0-9+/=]+$/i.test(data) ? `data:${mime};base64,${data}` : ''));
        if (!src) continue;
        const img = document.createElement('img');
        img.className = 'message-image';
        img.src = src;
        img.alt = t('addedImage');
        img.loading = 'lazy';
        imagesEl.appendChild(img);
      }
      if (imagesEl.childElementCount > 0) contentEl.appendChild(imagesEl);
    }
    const markdownEl = document.createElement('div');
    markdownEl.className = 'user-markdown';
    markdownEl.innerHTML = renderUserMarkdown(message.content);
    contentEl.appendChild(markdownEl);

    div.appendChild(contentEl);
    const copyBtn = document.createElement('button');
    copyBtn.className = 'message-copy-btn';
    copyBtn.setAttribute('aria-label', t('copyMessage'));
    copyBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    div.appendChild(copyBtn);
    // Edit this message in place: the page listens for the event and asks Pi
    // to branch the session from just before it.
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'message-edit-btn';
    editBtn.title = t('editFromHere');
    editBtn.setAttribute('aria-label', t('editFromHere'));
    editBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    editBtn.addEventListener('click', () => div.dispatchEvent(new CustomEvent('tau:edit-from-here', { bubbles: true })));
    div.appendChild(editBtn);
    this._setupCopyBtn(div);
    this._append(div);
    if (isHistory) {
      if (hasMathDelimiters(message.content)) div.dataset.pendingMath = '1';
    } else {
      this._renderMath(div);
      this.scrollToBottom();
    }
    return div;
  }

  renderAssistantMessage(message, isStreaming = false, isHistory = false) {
    // Remove welcome message if present
    const welcome = this.container.querySelector('.welcome');
    if (welcome) welcome.remove();

    const div = document.createElement('div');
    div.className = `message assistant${isHistory ? ' history' : ''}`;
    div.dataset.messageId = message.id || message.responseId || 'streaming';

    let contentHtml = '';
    let usageHtml = '';
    let hasMath = false;

    if (typeof message.content === 'string') {
      const inline = isStreaming ? { thinking: '', text: message.content } : splitInlineThinking(message.content);
      hasMath = hasMathDelimiters(inline.text);
      if (inline.thinking) contentHtml += this.renderThinkingBlock(inline.thinking, isHistory);
      contentHtml += isStreaming ? this.escapeHtml(inline.text) : renderMarkdown(inline.text);
    } else if (Array.isArray(message.content)) {
      // Providers may split one Markdown document into several adjacent text
      // blocks. Render adjacent text as one document so fences/tables/emphasis
      // can span block boundaries without disappearing or being malformed.
      let textRun = '';
      let sawThinking = false;
      const flushTextRun = () => {
        if (!textRun) return;
        // Some servers put reasoning at the start of the text as <think>…</think>.
        if (!sawThinking && !isStreaming) {
          const inline = splitInlineThinking(textRun);
          if (inline.thinking) {
            sawThinking = true;
            contentHtml += this.renderThinkingBlock(inline.thinking, isHistory);
            textRun = inline.text;
          }
        }
        hasMath ||= hasMathDelimiters(textRun);
        contentHtml += isStreaming ? this.escapeHtml(textRun) : renderMarkdown(textRun);
        textRun = '';
      };
      for (const block of message.content) {
        if (!block) continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textRun += block.text;
        } else if (block.type === 'thinking') {
          flushTextRun();
          sawThinking = true;
          contentHtml += this.renderThinkingBlock(block.thinking, isHistory, { redacted: !!block.redacted });
        }
      }
      flushTextRun();
    }

    // Usage/cost info
    if (message.usage && message.usage.cost) {
      const cost = message.usage.cost.total;
      if (cost > 0) {
        usageHtml = `<span class="message-usage">$${cost.toFixed(4)}</span>`;
      }
    }

    const streamingClass = isStreaming ? ' streaming' : '';

    div.innerHTML = `
      <div class="message-content${streamingClass}">${contentHtml}</div>
      ${usageHtml}
      ${!isStreaming ? `<button class="message-copy-btn" aria-label="${this.escapeHtml(t('copyMessage'))}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>` : ''}
    `;

    if (!isStreaming) {
      this._setupCopyBtn(div);
    }
    this._append(div);
    // Defer KaTeX for history, and only mark messages that actually contain
    // math delimiters. Scanning every message in a long session is expensive.
    if (!isStreaming) {
      if (isHistory) {
        if (hasMath) div.dataset.pendingMath = '1';
      } else {
        this._renderMath(div);
      }
    }
    if (!isHistory) this.scrollToBottom();

    return div;
  }

  /** Put reasoning text into a thinking body, formatted. */
  _fillThinking(contentEl, text) {
    contentEl.classList.add('rendered');
    contentEl.innerHTML = renderMarkdown(String(text || '').trim());
    // The live view follows the newest line; a reader opening it starts at the top.
    contentEl.scrollTop = 0;
    this._renderMath(contentEl);
  }

  /**
   * A finished thinking block (history, or a message that arrived whole).
   * `options.redacted` marks reasoning the provider withheld.
   */
  renderThinkingBlock(thinking, lazy = false, options = {}) {
    const text = String(thinking || '').trim();
    const brain = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px" aria-hidden="true"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/></svg>';
    if (!text) {
      // Nothing to open: say so instead of offering an empty panel.
      const label = this.escapeHtml(t(options.redacted ? 'thinkingRedacted' : 'thinkingHidden'));
      return `<div class="thinking-block is-empty"><div class="thinking-toggle"><span class="thinking-label">${brain} ${label}</span></div></div>`;
    }
    const id = 'thinking-' + Math.random().toString(36).slice(2, 10);
    // Always lazy: the body is built when the block is first opened.
    this._lazyThinking.set(id, text);
    return `<div class="thinking-block">
<button type="button" class="thinking-toggle" aria-expanded="false" aria-controls="${id}" data-lazy-thinking="${id}">
<span class="chevron"><svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor" aria-hidden="true"><path d="M2 1l4 3-4 3z"/></svg></span>
<span class="thinking-label">${brain} ${this.escapeHtml(t('thinkingLabel'))}</span>
</button>
<div class="thinking-content" id="${id}"></div>
</div>`;
  }

  /** The thinking block that is receiving deltas, creating it when needed. */
  _ensureStreamingThinking(messageElement) {
    const contentDiv = messageElement.querySelector('.message-content');
    if (!contentDiv) return null;
    const last = contentDiv.lastElementChild;
    if (last?.classList.contains('streaming-thinking') && last.classList.contains('is-active')) return last;

    // Reasoning that starts after some answer text gets its own block, in
    // order, so close the text part that came before it.
    if (last?.classList.contains('streaming-text')) this._finishStreamingText(last);

    const thinkingDiv = document.createElement('div');
    thinkingDiv.className = 'thinking-block streaming-thinking is-active';
    thinkingDiv.dataset.startedAt = String(performance.now());
    const id = 'thinking-' + Math.random().toString(36).slice(2, 10);
    thinkingDiv.innerHTML = `
      <button type="button" class="thinking-toggle expanded" aria-expanded="true" aria-controls="${id}">
        <span class="chevron"><svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor" aria-hidden="true"><path d="M2 1l4 3-4 3z"/></svg></span>
        <span class="thinking-live-dot" aria-hidden="true"></span>
        <span class="thinking-label"><span class="thinking-label-text">${this.escapeHtml(t('thinkingActive'))}</span><span class="thinking-duration"></span></span>
      </button>
      <div class="thinking-content expanded" id="${id}" role="status" aria-live="off"></div>`;

    const toggle = thinkingDiv.querySelector('.thinking-toggle');
    const content = thinkingDiv.querySelector('.thinking-content');
    // Appending costs the same however long the reasoning already is.
    thinkingDiv._live = new ChunkedText(content, { lines: 12, chars: 1500 });
    thinkingDiv._raw = '';
    toggle.addEventListener('click', () => {
      if (thinkingDiv.classList.contains('is-empty')) return;
      const expanded = !content.classList.contains('expanded');
      // A finished block is formatted the first time it is opened.
      if (expanded && !thinkingDiv.classList.contains('is-active') && !content.classList.contains('rendered')) {
        this._fillThinking(content, thinkingDiv._raw);
      }
      content.classList.toggle('expanded', expanded);
      toggle.classList.toggle('expanded', expanded);
      toggle.setAttribute('aria-expanded', String(expanded));
      thinkingDiv.dataset.userToggled = 'true';
    });

    contentDiv.appendChild(thinkingDiv);
    this._thinkingTimers.set(thinkingDiv, null);
    this._startThinkingClock(thinkingDiv);
    return thinkingDiv;
  }

  _startThinkingClock(thinkingDiv) {
    const existing = this._thinkingTimers.get(thinkingDiv);
    if (existing) clearTimeout(existing);
    if (!thinkingDiv?.isConnected || document.visibilityState === 'hidden' || !thinkingDiv.classList.contains('is-active')) {
      if (!thinkingDiv?.isConnected) this._thinkingTimers.delete(thinkingDiv);
      else this._thinkingTimers.set(thinkingDiv, null);
      return;
    }
    const elapsed = Math.max(0, performance.now() - Number(thinkingDiv.dataset.startedAt || performance.now()));
    const duration = thinkingDiv.querySelector('.thinking-duration');
    const next = t('thinkingSeconds', { n: (elapsed / 1000).toFixed(1) });
    if (duration && duration.textContent !== next) duration.textContent = next;
    const timer = setTimeout(() => this._startThinkingClock(thinkingDiv), 250);
    this._thinkingTimers.set(thinkingDiv, timer);
  }

  /** Show a running thinking block before (or without) any reasoning text. */
  startStreamingThinking(messageElement) {
    this._ensureStreamingThinking(messageElement);
  }

  appendStreamingThinking(messageElement, delta) {
    if (!delta) return;
    const thinkingDiv = this._ensureStreamingThinking(messageElement);
    const contentEl = thinkingDiv?.querySelector('.thinking-content');
    if (!contentEl) return;
    thinkingDiv._raw += delta;
    thinkingDiv._live.append(delta);
    // Reading scrollHeight forces layout. Follow live reasoning at a natural
    // cadence instead of forcing a synchronous layout on every transport frame.
    const now = performance.now();
    if (contentEl.classList.contains('expanded') && now - Number(contentEl.dataset.lastFollowAt || 0) >= 80) {
      contentEl.dataset.lastFollowAt = String(now);
      contentEl.scrollTop = contentEl.scrollHeight;
    }
  }

  finishStreamingThinking(messageElement) {
    const active = messageElement?.querySelectorAll('.streaming-thinking.is-active') || [];
    for (const thinkingDiv of active) this._finishThinkingBlock(thinkingDiv);
  }

  _finishThinkingBlock(thinkingDiv) {
    thinkingDiv.classList.remove('is-active');
    const timer = this._thinkingTimers.get(thinkingDiv);
    if (timer) clearTimeout(timer);
    this._thinkingTimers.delete(thinkingDiv);

    const toggle = thinkingDiv.querySelector('.thinking-toggle');
    const content = thinkingDiv.querySelector('.thinking-content');
    const label = thinkingDiv.querySelector('.thinking-label-text');
    const duration = thinkingDiv.querySelector('.thinking-duration');
    const startedAt = Number(thinkingDiv.dataset.startedAt || performance.now());
    const seconds = Math.max(0, performance.now() - startedAt) / 1000;
    if (duration) duration.textContent = t('thinkingSeconds', { n: seconds.toFixed(1) });

    if (!String(thinkingDiv._raw || '').trim()) {
      // The model reasoned but sent no readable text (withheld or encrypted).
      thinkingDiv.classList.add('is-empty');
      if (label) label.textContent = t('thinkingHidden');
      toggle?.classList.remove('expanded');
      toggle?.removeAttribute('aria-expanded');
      content?.classList.remove('expanded');
      return;
    }
    if (label) label.textContent = t('thinkingDone');

    // Collapse automatically when the answer starts, unless the user already
    // chose an expansion state while watching the live reasoning.
    if (thinkingDiv.dataset.userToggled !== 'true') {
      toggle?.classList.remove('expanded');
      toggle?.setAttribute('aria-expanded', 'false');
      content?.classList.remove('expanded');
    } else if (content?.classList.contains('expanded')) {
      // Kept open by the user: swap the raw stream for the formatted text.
      this._fillThinking(content, thinkingDiv._raw);
    }
  }

  /** The text part that is receiving deltas, creating it when needed. */
  _ensureStreamingText(contentDiv) {
    const last = contentDiv.lastElementChild;
    if (last?.classList.contains('streaming-text') && this._streams.has(last)) return last;
    const textNode = document.createElement('div');
    textNode.className = 'streaming-text';
    contentDiv.appendChild(textNode);
    this._streams.set(textNode, new StreamingMarkdown(textNode, {
      render: renderMarkdown,
      renderMath: (el) => this._renderMath(el),
      hasMath: hasMathDelimiters,
    }));
    return textNode;
  }

  appendStreamingMessage(messageElement, delta) {
    if (!delta) return;
    const contentDiv = messageElement.querySelector('.message-content');
    if (!contentDiv) return;
    const textNode = this._ensureStreamingText(contentDiv);
    const stream = this._streams.get(textNode);
    stream.append(delta);

    // Painting is incremental (settled blocks are never rendered twice), so
    // the cadence no longer has to slow down as the answer grows. A hidden
    // tab still paints rarely; nothing is lost, the text is kept in memory.
    const minInterval = document.visibilityState === 'hidden' ? 240 : 24;
    const wait = minInterval - (performance.now() - (stream.lastPaintAt || 0));
    if (wait > 0) {
      if (!this._streamingPaintTimers.has(textNode)) {
        const timer = setTimeout(() => {
          this._streamingPaintTimers.delete(textNode);
          if (textNode.isConnected) this._paintStreamingMarkdown(textNode);
        }, wait);
        this._streamingPaintTimers.set(textNode, timer);
      }
      return;
    }
    this._paintStreamingMarkdown(textNode);
  }

  _paintStreamingMarkdown(textNode) {
    const timer = this._streamingPaintTimers.get(textNode);
    if (timer) {
      clearTimeout(timer);
      this._streamingPaintTimers.delete(textNode);
    }
    const stream = this._streams.get(textNode);
    if (!stream) return;
    stream.lastPaintAt = performance.now();
    stream.paint();
  }

  /** Turn a streaming text part into its final DOM. Returns its source. */
  _finishStreamingText(textNode) {
    const timer = this._streamingPaintTimers.get(textNode);
    if (timer) clearTimeout(timer);
    this._streamingPaintTimers.delete(textNode);
    const stream = this._streams.get(textNode);
    if (!stream) return textNode.textContent || '';
    this._streams.delete(textNode);
    stream.finish();
    return stream.raw;
  }

  finalizeStreamingMessage(messageElement, usage = null, thinking = '') {
    this.finishStreamingThinking(messageElement);
    const contentDiv = messageElement.querySelector('.message-content');
    if (contentDiv) {
      contentDiv.classList.remove('streaming');
      const streamed = [...contentDiv.querySelectorAll(':scope > .streaming-text')];
      const liveThinking = [...contentDiv.querySelectorAll(':scope > .streaming-thinking')];
      if (streamed.length > 0 || liveThinking.length > 0) {
        // Everything on screen was rendered incrementally and is already
        // final except the last unfinished block: finish that, keep the rest.
        // Thinking blocks stay as they are, with their measured duration and
        // whatever open/closed state the reader left them in.
        for (const textNode of streamed) this._finishStreamingText(textNode);
        // Reasoning that only arrived with the final message (no deltas seen).
        if (thinking && liveThinking.length === 0) {
          contentDiv.insertAdjacentHTML('afterbegin', this.renderThinkingBlock(thinking));
        } else if (thinking && liveThinking.length === 1 && String(liveThinking[0]._raw || '').length < thinking.length) {
          const block = liveThinking[0];
          block._raw = thinking;
          block.classList.remove('is-empty');
          const content = block.querySelector('.thinking-content');
          if (content?.classList.contains('expanded')) this._fillThinking(content, thinking);
          else content?.classList.remove('rendered');
        }
      } else {
        // Nothing was streamed into this element: render it in one go.
        const rawText = contentDiv.textContent;
        let html = '';
        if (thinking) html += this.renderThinkingBlock(thinking);
        html += renderMarkdown(rawText);
        contentDiv.innerHTML = html;
        this._renderMath(contentDiv);
      }
    }

    // Add copy button after streaming finishes
    if (!messageElement.querySelector('.message-copy-btn')) {
      const btn = document.createElement('button');
      btn.className = 'message-copy-btn';
      btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
      messageElement.appendChild(btn);
      this._setupCopyBtn(messageElement);
    }

    // Add usage info if available
    if (usage && usage.cost && usage.cost.total > 0) {
      if (!messageElement.querySelector('.message-usage')) {
        const span = document.createElement('span');
        span.className = 'message-usage';
        span.textContent = `$${usage.cost.total.toFixed(4)}`;
        messageElement.appendChild(span);
      }
    }
  }

  renderSystemMessage(text) {
    const div = document.createElement('div');
    div.className = 'system-message';
    div.textContent = text;
    this._append(div);
    this.scrollToBottom();
  }

  renderError(errorMessage, isHistory = false) {
    const welcome = this.container.querySelector('.welcome');
    if (welcome) welcome.remove();
    const div = document.createElement('div');
    div.className = 'error-message';
    div.setAttribute('role', 'alert');
    const title = document.createElement('div');
    title.className = 'error-message-title';
    title.textContent = t('errTitle');
    const body = document.createElement('div');
    body.className = 'error-message-body';
    body.textContent = errorMessage;
    const hint = document.createElement('div');
    hint.className = 'error-message-hint';
    hint.textContent = t('errHint');
    div.append(title, body, hint);
    this._append(div);
    if (!isHistory) this.scrollToBottom();
  }

  // The answer as text: blocks separated by blank lines, without reasoning
  // panels or code block toolbars.
  _copyableText(content) {
    const parts = [];
    for (const child of content.children) {
      if (child.classList.contains('thinking-block')) continue;
      const code = child.classList.contains('code-block-wrapper') ? child.querySelector('pre code') : null;
      const text = (code ? code.textContent : child.innerText || child.textContent || '').replace(/\s+$/, '');
      if (text) parts.push(text);
    }
    return parts.join('\n\n');
  }

  _setupCopyBtn(messageEl) {
    const btn = messageEl.querySelector('.message-copy-btn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const content = messageEl.querySelector('.message-content');
      if (!content) return;
      const text = this._copyableText(content);
      // Fallback for non-HTTPS (LAN access)
      const copyText = (t) => {
        if (navigator.clipboard) return navigator.clipboard.writeText(t);
        const ta = document.createElement('textarea');
        ta.value = t;
        ta.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        return Promise.resolve();
      };
      copyText(text).then(() => {
        btn.classList.add('copied');
        setTimeout(() => {
          btn.classList.remove('copied');
        }, 1500);
      });
    });
  }

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  cancelAutoScroll() {
    this.isNearBottom = false;
    this._scrollEpoch++;
    if (this._bottomScrollFrame !== null) {
      cancelAnimationFrame(this._bottomScrollFrame);
      this._bottomScrollFrame = null;
    }
  }

  scrollToBottom() {
    if (!this.isNearBottom || this._bottomScrollFrame !== null) return;
    const epoch = this._scrollEpoch;
    this._bottomScrollFrame = requestAnimationFrame(() => {
      this._bottomScrollFrame = null;
      // A user scroll invalidates every previously queued follow operation.
      if (!this.isNearBottom || epoch !== this._scrollEpoch) return;
      // Programmatic follow must never use the page's smooth scrolling. A
      // smooth animation can survive completion and pull the viewport down
      // after the user starts scrolling upward.
      const previousBehavior = this.container.style.scrollBehavior;
      this.container.style.scrollBehavior = 'auto';
      this.container.scrollTop = this.container.scrollHeight;
      this.container.style.scrollBehavior = previousBehavior;
    });
  }

  /**
   * Batch-render deferred KaTeX math for history messages.
   * Called once after the full session history is built into the DOM.
   * Uses setTimeout(0) chunks so the UI thread stays responsive while math
   * is processed across many messages.
   */
  flushPendingMath(root = this.container) {
    const pending = root.querySelectorAll('[data-pending-math="1"]');
    if (pending.length === 0) return;
    loadKatex().then(() => {
      let i = 0;
      const step = () => {
        const deadline = performance.now() + 8;
        while (i < pending.length && performance.now() < deadline) {
          const el = pending[i];
          el.removeAttribute('data-pending-math');
          this._renderMath(el);
          i++;
        }
        if (i < pending.length) schedule(step);
      };
      const schedule = (callback) => {
        if ('requestIdleCallback' in window) requestIdleCallback(callback, { timeout: 120 });
        else setTimeout(callback, 16);
      };
      schedule(step);
    });
  }
}
