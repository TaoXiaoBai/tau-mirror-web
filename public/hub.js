/**
 * Hub dashboard: running sessions, new session, and history to resume.
 * Served at the hub root; each session's own UI lives under /w/<port>/.
 */
import { t, applyDomTranslations } from './i18n.js';

applyDomTranslations(document);
document.title = `Tau · ${t('hubTitle')}`;

const runningEl = document.getElementById('hub-running');
const historyEl = document.getElementById('hub-history');
const recentEl = document.getElementById('hub-recent');
const noticeEl = document.getElementById('hub-notice');
const folderInput = document.getElementById('hub-folder');
const startBtn = document.getElementById('hub-start');
const browseBtn = document.getElementById('hub-browse');
const browserEl = document.getElementById('hub-browser');
const filterInput = document.getElementById('hub-filter');
const form = document.getElementById('hub-new-form');

let workers = [];
let projects = [];
let workersSignature = '';
const expandedProjects = new Set();
const HISTORY_PAGE = 6;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function showNotice(message, kind = 'info') {
  noticeEl.textContent = message;
  noticeEl.className = `hub-notice ${kind}`;
}

function clearNotice() {
  noticeEl.className = 'hub-notice hidden';
  noticeEl.textContent = '';
}

async function api(path, options) {
  const res = await fetch(path, options);
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

function shortPath(value, home) {
  if (!value) return '';
  if (home && (value === home || value.startsWith(`${home}/`) || value.startsWith(`${home}\\`))) return `~${value.slice(home.length)}`;
  return value;
}

function baseName(value) {
  const parts = String(value || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || value || '';
}

function relativeTime(ms) {
  if (!ms) return '';
  const locale = document.documentElement.lang || undefined;
  const seconds = Math.round((ms - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const steps = [[60, 'second'], [60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];
  let value = seconds;
  for (const [size, unit] of steps) {
    if (Math.abs(value) < size) return formatter.format(Math.round(value), unit);
    value /= size;
  }
  return '';
}

let home = '';

// ── Running sessions ──────────────────────────────────────────────────────
function stateLabel(worker) {
  if (worker.state === 'working') return t('hubStateWorking');
  if (worker.state === 'idle') return t('hubStateIdle');
  if (worker.state === 'starting') return t('hubStateStarting');
  return t('hubStateUnknown');
}

function renderRunning() {
  runningEl.replaceChildren();
  if (workers.length === 0) {
    runningEl.appendChild(el('p', 'hub-empty', t('hubNoRunning')));
    return;
  }
  for (const worker of workers) {
    const row = el('article', `hub-row state-${worker.state}`);
    const dot = el('span', 'hub-dot');
    dot.setAttribute('aria-hidden', 'true');
    const main = el('a', 'hub-row-main');
    main.href = worker.url;
    const title = el('span', 'hub-row-title', worker.sessionName || baseName(worker.cwd) || t('hubUntitled'));
    const meta = el('span', 'hub-row-meta');
    meta.appendChild(el('span', 'hub-state', stateLabel(worker)));
    meta.appendChild(el('span', 'hub-path', shortPath(worker.cwd, home)));
    if (!worker.owned) {
      const tag = el('span', 'hub-tag', t('hubExternal'));
      tag.title = t('hubExternalHint');
      meta.appendChild(tag);
    }
    if (worker.dialogs > 0) meta.appendChild(el('span', 'hub-tag attention', t('hubNeedsAnswer')));
    else if (worker.clients > 0) meta.appendChild(el('span', 'hub-viewers', t('hubViewers', { n: worker.clients })));
    main.append(title, meta);

    const actions = el('div', 'hub-row-actions');
    const open = el('a', 'hub-btn primary', t('hubOpen'));
    open.href = worker.url;
    actions.appendChild(open);
    if (worker.owned) {
      const stop = el('button', 'hub-btn', t('hubStop'));
      stop.type = 'button';
      stop.addEventListener('click', async () => {
        if (!window.confirm(t('hubStopConfirm'))) return;
        stop.disabled = true;
        try {
          await api(`/hub/workers/${worker.port}/stop`, { method: 'POST' });
        } catch (error) {
          showNotice(error.message, 'error');
        }
        setTimeout(refreshWorkers, 600);
      });
      actions.appendChild(stop);
    }
    row.append(dot, main, actions);
    runningEl.appendChild(row);
  }
}

async function refreshWorkers() {
  try {
    const data = await api('/hub/workers');
    const next = data.workers || [];
    const signature = JSON.stringify(next.map((w) => [w.port, w.state, w.sessionName, w.clients, w.dialogs, w.cwd]));
    workers = next;
    if (signature !== workersSignature) {
      workersSignature = signature;
      renderRunning();
      renderHistory();
    }
  } catch { /* transient; the next poll retries */ }
}

// ── Start / resume ────────────────────────────────────────────────────────
async function startSession(payload, button) {
  clearNotice();
  const label = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = t('hubStarting');
  }
  try {
    const data = await api('/hub/workers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    window.location.assign(data.url);
  } catch (error) {
    if (error.data?.code === 'large_session') askLargeSession(error.data, payload, button);
    else showNotice(`${t('hubStartFailed')}: ${error.message}`, 'error');
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

const gigabytes = (bytes) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;

// A very large session file: say what opening it costs and offer to continue
// in a fresh file instead.
function askLargeSession(info, payload, button) {
  noticeEl.replaceChildren();
  noticeEl.className = 'hub-notice hub-choice';
  noticeEl.appendChild(el('p', 'hub-choice-text', t('hubLargeSession', {
    size: gigabytes(info.sizeBytes),
    need: gigabytes(info.estimatedMemoryBytes),
    total: gigabytes(info.totalMemoryBytes),
  })));
  if (!info.canContinue) noticeEl.appendChild(el('p', 'hub-choice-text', t(info.reason === 'no-compaction' ? 'hubLargeNoCompaction' : 'hubLargeCannotContinue')));
  const actions = el('div', 'hub-choice-actions');
  const choose = (label, largeSession, primary) => {
    const action = el('button', primary ? 'hub-btn primary' : 'hub-btn', label);
    action.type = 'button';
    action.addEventListener('click', () => {
      clearNotice();
      if (largeSession) startSession({ ...payload, largeSession }, button);
    });
    actions.appendChild(action);
    return action;
  };
  if (info.canContinue) choose(t('hubLargeContinue'), 'continue', true);
  choose(t('hubLargeOpen'), 'open', false);
  choose(t('hubLargeCancel'), null, false);
  noticeEl.appendChild(actions);
  actions.firstChild.focus();
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const cwd = folderInput.value.trim();
  startSession(cwd ? { cwd } : {}, startBtn);
});

// ── Folder browser ────────────────────────────────────────────────────────
async function browse(target) {
  try {
    const data = await api(`/hub/dirs${target ? `?path=${encodeURIComponent(target)}` : ''}`);
    browserEl.replaceChildren();
    const head = el('div', 'hub-browser-head');
    head.appendChild(el('code', 'hub-browser-path', shortPath(data.path, data.home)));
    const use = el('button', 'hub-btn', t('hubUseFolder'));
    use.type = 'button';
    use.addEventListener('click', () => {
      folderInput.value = data.path;
      browserEl.classList.add('hidden');
      folderInput.focus();
    });
    head.appendChild(use);
    browserEl.appendChild(head);
    const list = el('div', 'hub-browser-list');
    if (data.parent) {
      const up = el('button', 'hub-dir up', `↑ ${t('hubParentFolder')}`);
      up.type = 'button';
      up.addEventListener('click', () => browse(data.parent));
      list.appendChild(up);
    }
    const separator = data.path.includes('\\') ? '\\' : '/';
    for (const name of data.directories) {
      const item = el('button', 'hub-dir', name);
      item.type = 'button';
      item.addEventListener('click', () => browse(`${data.path.replace(/[\\/]$/, '')}${separator}${name}`));
      list.appendChild(item);
    }
    browserEl.appendChild(list);
    browserEl.classList.remove('hidden');
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

browseBtn.addEventListener('click', () => {
  if (!browserEl.classList.contains('hidden')) {
    browserEl.classList.add('hidden');
    return;
  }
  browse(folderInput.value.trim() || '');
});

// ── History ───────────────────────────────────────────────────────────────
function renderRecentFolders() {
  recentEl.replaceChildren();
  const seen = new Set();
  for (const project of projects) {
    if (!project.path || seen.has(project.path)) continue;
    seen.add(project.path);
    const chip = el('button', 'hub-chip', shortPath(project.path, home));
    chip.type = 'button';
    chip.title = project.path;
    chip.addEventListener('click', () => {
      folderInput.value = project.path;
      folderInput.focus();
    });
    recentEl.appendChild(chip);
    if (seen.size >= 8) break;
  }
}

// Folders of one git repository next to each other, at the place of the most
// recently used one, main checkout first.
function byRepository(list) {
  const groups = new Map();
  for (const project of list) {
    const key = project.repo?.id ? `repo:${project.repo.id}` : `dir:${project.dirName}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(project);
  }
  return [...groups.values()].flatMap((group) => group.sort((a, b) => Number(!!b.repo?.main) - Number(!!a.repo?.main)));
}

function renderHistory() {
  historyEl.replaceChildren();
  if (projects.length === 0) {
    historyEl.appendChild(el('p', 'hub-empty', t('hubNoHistory')));
    return;
  }
  const query = filterInput.value.trim().toLowerCase();
  const liveByFile = new Map(workers.filter((w) => w.sessionFile).map((w) => [w.sessionFile, w]));
  let shown = 0;
  for (const project of byRepository(projects)) {
    const sessions = project.sessions.filter((session) => {
      if (!query) return true;
      return `${session.name || ''} ${session.firstMessage || ''} ${project.path}`.toLowerCase().includes(query);
    });
    if (sessions.length === 0) continue;
    shown += sessions.length;
    const group = el('div', 'hub-group');
    const head = el('div', 'hub-group-head');
    head.appendChild(el('span', 'hub-group-name', project.repo?.name || baseName(project.path)));
    // Checkouts of one repository sit together; the branch tells them apart.
    if (project.repo?.branch) head.appendChild(el('span', 'hub-tag branch', project.repo.branch));
    head.appendChild(el('span', 'hub-path', shortPath(project.path, home)));
    group.appendChild(head);

    const expanded = query || expandedProjects.has(project.dirName);
    const visible = expanded ? sessions : sessions.slice(0, HISTORY_PAGE);
    for (const session of visible) {
      const live = liveByFile.get(session.filePath);
      const row = el('div', 'hub-row compact');
      const main = el('div', 'hub-row-main');
      main.appendChild(el('span', 'hub-row-title', session.name || session.firstMessage || t('hubUntitled')));
      const meta = el('span', 'hub-row-meta');
      meta.appendChild(el('span', '', relativeTime(session.mtime)));
      if (live) meta.appendChild(el('span', 'hub-tag live', t('hubLive')));
      main.appendChild(meta);
      row.appendChild(main);
      const actions = el('div', 'hub-row-actions');
      if (live) {
        const open = el('a', 'hub-btn', t('hubOpen'));
        open.href = live.url;
        actions.appendChild(open);
      } else {
        const resume = el('button', 'hub-btn', t('hubResume'));
        resume.type = 'button';
        resume.addEventListener('click', () => startSession({ sessionFile: session.filePath }, resume));
        actions.appendChild(resume);
      }
      row.appendChild(actions);
      group.appendChild(row);
    }
    if (!expanded && sessions.length > visible.length) {
      const more = el('button', 'hub-more', t('hubShowMore', { n: sessions.length - visible.length }));
      more.type = 'button';
      more.addEventListener('click', () => {
        expandedProjects.add(project.dirName);
        renderHistory();
      });
      group.appendChild(more);
    }
    historyEl.appendChild(group);
  }
  if (shown === 0) historyEl.appendChild(el('p', 'hub-empty', t('hubNoMatch')));
}

filterInput.addEventListener('input', renderHistory);

async function refreshHistory() {
  try {
    const data = await api('/hub/sessions');
    projects = data.projects || [];
    renderRecentFolders();
    renderHistory();
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

// ── Boot ──────────────────────────────────────────────────────────────────
const params = new URLSearchParams(window.location.search);
if (params.has('gone')) {
  showNotice(t('hubGone'), 'info');
  window.history.replaceState(null, '', '/');
}

try {
  const info = await api('/hub/info');
  home = info.home || '';
  // The hub looked for a newer version when it started.
  if (info.update?.latest) showNotice(t('hubUpdate', { latest: info.update.latest, current: info.update.current || info.version }), 'info');
} catch { /* dashboard still works without the home shortcut */ }

renderRunning();
await Promise.all([refreshWorkers(), refreshHistory()]);

let pollTimer = null;
function schedulePoll() {
  clearTimeout(pollTimer);
  if (document.visibilityState === 'hidden') return;
  pollTimer = setTimeout(async () => {
    await refreshWorkers();
    schedulePoll();
  }, 3000);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refreshWorkers();
    refreshHistory();
  }
  schedulePoll();
});
schedulePoll();
