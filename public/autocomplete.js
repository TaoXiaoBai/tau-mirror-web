/**
 * Composer autocomplete.
 *
 *   /name   at the start of the message → slash commands of the session
 *           (extension commands, skills, prompt templates)
 *   @path   anywhere                    → files in the workspace
 *   #text   anywhere                    → another session to attach as
 *           context (the page supplies the list and takes the choice)
 *
 * The popup is a listbox controlled from the textarea: arrow keys move,
 * Enter or Tab accepts, Escape closes. Key handling runs in the capture
 * phase so an open popup wins over "Enter sends the message".
 */
import { t } from './i18n.js';

const COMMAND_TTL_MS = 30000;

export function attachComposerAutocomplete(textarea, { anchor, sessions } = {}) {
  const popup = document.createElement('div');
  popup.className = 'composer-autocomplete hidden';
  popup.setAttribute('role', 'listbox');
  popup.id = 'composer-autocomplete';
  // The composer dock clips its children, so the popup lives on <body> and
  // is positioned above the anchor on every open/resize.
  document.body.appendChild(popup);
  const anchorEl = anchor || textarea.parentElement;

  function place() {
    const rect = anchorEl.getBoundingClientRect();
    popup.style.left = `${Math.round(rect.left)}px`;
    popup.style.width = `${Math.round(rect.width)}px`;
    popup.style.bottom = `${Math.round(window.innerHeight - rect.top + 8)}px`;
    popup.style.maxHeight = `${Math.max(120, Math.min(320, Math.round(rect.top - 24)))}px`;
  }
  window.addEventListener('resize', () => { if (!popup.classList.contains('hidden')) place(); });
  textarea.setAttribute('aria-autocomplete', 'list');
  textarea.setAttribute('aria-controls', popup.id);

  let items = [];
  let activeIndex = 0;
  let context = null;       // { kind, start, end, query }
  let requestSeq = 0;
  let commandCache = { at: 0, list: [] };
  let dismissedFor = null;  // text for which the user pressed Escape

  const isOpen = () => !popup.classList.contains('hidden');

  function close() {
    popup.classList.add('hidden');
    popup.replaceChildren();
    textarea.removeAttribute('aria-activedescendant');
    items = [];
    context = null;
  }

  function detect() {
    const caret = textarea.selectionStart;
    if (caret !== textarea.selectionEnd) return null;
    const before = textarea.value.slice(0, caret);
    const command = /^\/([^\s/]*)$/.exec(before);
    if (command) return { kind: 'command', start: 0, end: caret, query: command[1] };
    const file = /(^|\s)@([^\s@]*)$/.exec(before);
    if (file) return { kind: 'file', start: caret - file[2].length - 1, end: caret, query: file[2] };
    const session = sessions ? /(^|\s)#([^\s#]*)$/.exec(before) : null;
    if (session) return { kind: 'session', start: caret - session[2].length - 1, end: caret, query: session[2] };
    return null;
  }

  async function loadCommands() {
    if (Date.now() - commandCache.at < COMMAND_TTL_MS) return commandCache.list;
    try {
      const res = await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'get_commands' }),
      });
      const data = await res.json();
      commandCache = { at: Date.now(), list: data?.data?.commands || [] };
    } catch {
      commandCache = { at: Date.now() - COMMAND_TTL_MS + 3000, list: commandCache.list };
    }
    return commandCache.list;
  }

  async function loadItems(ctx) {
    if (ctx.kind === 'command') {
      const query = ctx.query.toLowerCase();
      const all = await loadCommands();
      const starts = all.filter((item) => item.name.toLowerCase().startsWith(query));
      const contains = all.filter((item) => !item.name.toLowerCase().startsWith(query) && item.name.toLowerCase().includes(query));
      return [...starts, ...contains].slice(0, 30).map((item) => ({
        label: `/${item.name}`,
        detail: item.description,
        insert: `/${item.name} `,
      }));
    }
    if (ctx.kind === 'session') {
      try {
        // Choosing one removes the "#…" that was typed; the page shows the
        // attached session as a chip instead.
        return (await sessions.search(ctx.query)).map((item) => ({ label: item.label, detail: item.detail, insert: '', onAccept: () => sessions.pick(item) }));
      } catch {
        return [];
      }
    }
    try {
      const res = await fetch(`/api/files/find?q=${encodeURIComponent(ctx.query)}`);
      const data = await res.json();
      return (data.files || []).map((file) => {
        const slash = file.lastIndexOf('/');
        return {
          label: slash >= 0 ? file.slice(slash + 1) : file,
          detail: slash >= 0 ? file.slice(0, slash + 1) : '',
          insert: `@${file} `,
        };
      });
    } catch {
      return [];
    }
  }

  function setActive(index) {
    if (items.length === 0) return;
    activeIndex = (index + items.length) % items.length;
    popup.querySelectorAll('.composer-ac-item').forEach((node, i) => {
      const selected = i === activeIndex;
      node.classList.toggle('active', selected);
      node.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        textarea.setAttribute('aria-activedescendant', node.id);
        node.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function render(ctx) {
    popup.replaceChildren();
    const heading = document.createElement('div');
    heading.className = 'composer-ac-heading';
    heading.textContent = ctx.kind === 'command' ? t('acCommands') : ctx.kind === 'session' ? t('acSessions') : t('acFiles');
    popup.appendChild(heading);
    items.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'composer-ac-item';
      row.id = `composer-ac-${index}`;
      row.setAttribute('role', 'option');
      const label = document.createElement('span');
      label.className = 'composer-ac-label';
      label.textContent = item.label;
      row.appendChild(label);
      if (item.detail) {
        const detail = document.createElement('span');
        detail.className = 'composer-ac-detail';
        detail.textContent = item.detail;
        row.appendChild(detail);
      }
      // mousedown keeps focus in the textarea.
      row.addEventListener('mousedown', (event) => {
        event.preventDefault();
        accept(index);
      });
      popup.appendChild(row);
    });
    place();
    popup.classList.remove('hidden');
    setActive(0);
  }

  function accept(index = activeIndex) {
    const item = items[index];
    if (!item || !context) return;
    const value = textarea.value;
    textarea.value = value.slice(0, context.start) + item.insert + value.slice(context.end);
    const caret = context.start + item.insert.length;
    textarea.setSelectionRange(caret, caret);
    close();
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    item.onAccept?.();
  }

  async function update() {
    const ctx = detect();
    if (!ctx) {
      dismissedFor = null;
      close();
      return;
    }
    if (dismissedFor === textarea.value) return;
    dismissedFor = null;
    const seq = ++requestSeq;
    const next = await loadItems(ctx);
    if (seq !== requestSeq) return;
    // The caret may have moved while results were loading.
    const current = detect();
    if (!current || current.kind !== ctx.kind || current.query !== ctx.query) return;
    if (next.length === 0) {
      close();
      return;
    }
    context = current;
    items = next;
    render(current);
  }

  textarea.addEventListener('input', update);
  textarea.addEventListener('click', update);
  textarea.addEventListener('blur', () => setTimeout(close, 120));
  textarea.addEventListener('keydown', (event) => {
    if (!isOpen() || event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopImmediatePropagation();
      setActive(activeIndex + (event.key === 'ArrowDown' ? 1 : -1));
    } else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      event.stopImmediatePropagation();
      accept();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      dismissedFor = textarea.value;
      close();
    }
  }, true);

  return { close, refreshCommands: () => { commandCache.at = 0; } };
}
