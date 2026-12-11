/**
 * Changes panel: the working tree's changed files and a per-file diff.
 * Read-only. Opened from the header button, which also carries a count.
 */
import { t } from './i18n.js';

// The two-column layout is fetched the first time that view is used.
let splitDiffRows = null;

const MAX_RENDER_LINES = 4000;
const DIFF_VIEW_KEY = 'tau-diff-view';

function statusOf(file) {
  const code = `${file.index}${file.worktree}`;
  if (code === '??') return { key: 'gitStatusUntracked', letter: 'U', kind: 'add' };
  if (file.index === 'U' || file.worktree === 'U' || code === 'AA' || code === 'DD') return { key: 'gitStatusConflict', letter: '!', kind: 'conflict' };
  if (file.index === 'R' || file.worktree === 'R') return { key: 'gitStatusRenamed', letter: 'R', kind: 'mod' };
  if (file.index === 'A' || file.worktree === 'A') return { key: 'gitStatusAdded', letter: 'A', kind: 'add' };
  if (file.index === 'D' || file.worktree === 'D') return { key: 'gitStatusDeleted', letter: 'D', kind: 'del' };
  return { key: 'gitStatusModified', letter: 'M', kind: 'mod' };
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createGitPanel({ button, badge }) {
  let overlay = null;
  let listEl = null;
  let diffEl = null;
  let summaryEl = null;
  let viewBtn = null;
  let lastDiff = null;
  // One column (the diff as git prints it) or two (old beside new).
  let diffView = 'unified';
  try { if (localStorage.getItem(DIFF_VIEW_KEY) === 'split') diffView = 'split'; } catch { /* private mode */ }
  // Two columns need room: on a narrow window the diff is one column and the
  // button is not shown, whatever was chosen on a wide one.
  const wideEnough = window.matchMedia('(min-width: 901px)');
  const splitNow = () => diffView === 'split' && wideEnough.matches;
  wideEnough.addEventListener?.('change', () => { if (lastDiff) renderDiff(lastDiff, { keepScroll: true }); });
  const syncViewBtn = () => {
    if (!viewBtn) return;
    viewBtn.textContent = t(diffView === 'split' ? 'gitViewUnified' : 'gitViewSplit');
    viewBtn.setAttribute('aria-pressed', String(diffView === 'split'));
  };
  let status = null;
  let selected = null;
  let lastFocus = null;
  let diffSeq = 0;

  async function fetchStatus() {
    const res = await fetch('/api/git/status');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function updateBadge() {
    if (!badge || !button) return;
    const count = status?.repo ? status.files.length : 0;
    button.hidden = !status?.repo;
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = count === 0;
    const label = count > 0 ? `${t('gitOpen')} · ${t('gitFilesCount', { n: count })}` : t('gitOpen');
    button.title = label;
    button.setAttribute('aria-label', label);
  }

  /** Refresh the header badge (and the open panel). Safe to call often. */
  async function refresh() {
    try {
      status = await fetchStatus();
    } catch {
      return;
    }
    updateBadge();
    if (overlay) renderList();
  }

  function build() {
    overlay = el('div', 'git-overlay');
    const dialog = el('div', 'git-panel');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'git-panel-title');

    const header = el('div', 'git-panel-header');
    const title = el('h2', 'git-panel-title', t('gitChanges'));
    title.id = 'git-panel-title';
    summaryEl = el('span', 'git-panel-summary');
    const refreshBtn = el('button', 'git-panel-btn', t('gitRefresh'));
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true;
      await refresh();
      if (selected) showDiff(selected);
      refreshBtn.disabled = false;
    });
    const closeBtn = el('button', 'git-panel-btn git-panel-close', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('gitClose'));
    closeBtn.title = t('gitClose');
    closeBtn.addEventListener('click', close);
    viewBtn = el('button', 'git-panel-btn git-view-btn');
    viewBtn.type = 'button';
    viewBtn.addEventListener('click', () => {
      diffView = diffView === 'split' ? 'unified' : 'split';
      try { localStorage.setItem(DIFF_VIEW_KEY, diffView); } catch { /* private mode */ }
      syncViewBtn();
      if (lastDiff) renderDiff(lastDiff, { keepScroll: true });
    });
    syncViewBtn();
    header.append(title, summaryEl, viewBtn, refreshBtn, closeBtn);

    const body = el('div', 'git-panel-body');
    listEl = el('div', 'git-file-list');
    listEl.setAttribute('role', 'listbox');
    listEl.setAttribute('aria-label', t('gitChanges'));
    diffEl = el('div', 'git-diff');
    diffEl.tabIndex = 0;
    body.append(listEl, diffEl);

    dialog.append(header, body);
    overlay.appendChild(dialog);
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) close();
    });
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== 'Tab') return;
      // Keep focus inside the dialog.
      const focusable = [...dialog.querySelectorAll('button:not([disabled]), [tabindex="0"]')];
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    document.body.appendChild(overlay);
    closeBtn.focus();
  }

  function renderList() {
    listEl.replaceChildren();
    summaryEl.replaceChildren();
    if (!status?.repo) {
      diffEl.replaceChildren(el('p', 'git-empty', t('gitNoRepo')));
      return;
    }
    summaryEl.appendChild(el('code', 'git-branch', status.branch || '—'));
    if (status.ahead) summaryEl.appendChild(el('span', 'git-sync', `↑ ${t('gitAhead', { n: status.ahead })}`));
    if (status.behind) summaryEl.appendChild(el('span', 'git-sync', `↓ ${t('gitBehind', { n: status.behind })}`));

    if (status.files.length === 0) {
      selected = null;
      diffEl.replaceChildren(el('p', 'git-empty', t('gitClean')));
      return;
    }
    if (selected && !status.files.some((file) => file.path === selected)) selected = null;
    for (const file of status.files) {
      const info = statusOf(file);
      const row = el('button', `git-file ${info.kind}`);
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', file.path === selected ? 'true' : 'false');
      if (file.path === selected) row.classList.add('active');
      const mark = el('span', 'git-file-status', info.letter);
      mark.title = t(info.key);
      mark.setAttribute('aria-label', t(info.key));
      const slash = file.path.replace(/\/$/, '').lastIndexOf('/');
      const name = el('span', 'git-file-name', slash >= 0 ? file.path.slice(slash + 1) : file.path);
      const dir = el('span', 'git-file-dir', slash >= 0 ? file.path.slice(0, slash + 1) : '');
      row.append(mark, name, dir);
      row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
      row.addEventListener('click', () => showDiff(file.path));
      listEl.appendChild(row);
    }
    if (!selected) diffEl.replaceChildren(el('p', 'git-empty', t('gitSelectFile')));
  }

  function renderSplit(data) {
    const { rows, truncated } = splitDiffRows(data.diff, { maxRows: MAX_RENDER_LINES });
    const table = el('div', 'git-split');
    table.setAttribute('role', 'table');
    const fragment = document.createDocumentFragment();
    const cell = (side, which) => {
      const number = el('span', `git-split-n ${side ? side.kind : 'none'}`, side ? String(side.n) : '');
      number.setAttribute('aria-hidden', 'true');
      const text = el('span', `git-split-text ${which} ${side ? side.kind : 'none'}`, side ? (side.text === '' ? ' ' : side.text) : '');
      return [number, text];
    };
    for (const row of rows) {
      if (row.type === 'hunk') {
        fragment.appendChild(el('div', 'git-split-hunk', row.text));
        continue;
      }
      fragment.append(...cell(row.left, 'left'), ...cell(row.right, 'right'));
    }
    table.appendChild(fragment);
    diffEl.appendChild(table);
    if (data.truncated || truncated) diffEl.appendChild(el('p', 'git-note', t('gitTruncated')));
  }

  function renderDiff(data, { keepScroll = false } = {}) {
    lastDiff = data;
    const scrollTop = diffEl.scrollTop;
    diffEl.replaceChildren();
    const head = el('div', 'git-diff-path', data.path);
    diffEl.appendChild(head);
    if (!data.diff) {
      diffEl.appendChild(el('p', 'git-empty', t('gitNoDiff')));
      return;
    }
    if (splitNow()) {
      if (!splitDiffRows) {
        void import('./diff-rows.js').then((module) => {
          splitDiffRows = module.splitDiffRows;
          if (lastDiff === data && splitNow()) renderDiff(data, { keepScroll });
        });
        return;
      }
      renderSplit(data);
      diffEl.scrollTop = keepScroll ? scrollTop : 0;
      return;
    }
    const pre = el('div', 'git-diff-lines');
    const lines = data.diff.split('\n');
    let inHeader = true;
    let shown = 0;
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      if (line.startsWith('@@')) inHeader = false;
      // The file header repeats the path shown above.
      if (inHeader) continue;
      if (shown >= MAX_RENDER_LINES) break;
      let kind = 'ctx';
      if (line.startsWith('@@')) kind = 'hunk';
      else if (line.startsWith('+')) kind = 'add';
      else if (line.startsWith('-')) kind = 'del';
      else if (line.startsWith('\\')) kind = 'meta';
      const row = el('div', `git-line ${kind}`);
      row.textContent = line === '' ? ' ' : line;
      fragment.appendChild(row);
      shown++;
    }
    pre.appendChild(fragment);
    diffEl.appendChild(pre);
    if (data.truncated || shown >= MAX_RENDER_LINES) diffEl.appendChild(el('p', 'git-note', t('gitTruncated')));
    diffEl.scrollTop = keepScroll ? scrollTop : 0;
  }

  async function showDiff(filePath) {
    selected = filePath;
    listEl.querySelectorAll('.git-file').forEach((row) => {
      const active = row.title === filePath || row.title.endsWith(` → ${filePath}`);
      row.classList.toggle('active', active);
      row.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const seq = ++diffSeq;
    try {
      const res = await fetch(`/api/git/diff?path=${encodeURIComponent(filePath)}`);
      const data = await res.json();
      if (seq !== diffSeq || !overlay) return;
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      renderDiff(data);
    } catch (error) {
      if (seq !== diffSeq || !overlay) return;
      diffEl.replaceChildren(el('p', 'git-empty', `${t('gitLoadFailed')}: ${error.message}`));
    }
  }

  async function open() {
    if (overlay) return;
    lastFocus = document.activeElement;
    build();
    diffEl.replaceChildren(el('p', 'git-empty', '…'));
    await refresh();
    if (!overlay) return;
    if (!status) {
      diffEl.replaceChildren(el('p', 'git-empty', t('gitLoadFailed')));
      return;
    }
    renderList();
    if (status.repo && status.files.length > 0) showDiff(status.files[0].path);
  }

  function close() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    selected = null;
    diffSeq++;
    if (lastFocus?.focus) lastFocus.focus();
  }

  button?.addEventListener('click', () => (overlay ? close() : open()));
  return { open, close, refresh };
}
