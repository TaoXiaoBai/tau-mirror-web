/**
 * Main App - Ties everything together
 */

import { withBase, BASE, IN_HUB, wsUrl as buildWsUrl } from './base.js';
import { watchCodeBlocks } from './highlight.js';
import { attachComposerAutocomplete } from './autocomplete.js';
import { createGitPanel } from './git-panel.js';
import { createInlineThinkFilter } from './thinking.js';
import { renderMarkdown } from './markdown.js';
import { announce, notificationsEnabled, notificationsSupported, notifyKinds, setNotificationsEnabled, setNotifyKind } from './notifications.js';
import { WebSocketClient } from './websocket-client.js';
import { StateManager } from './state.js';
import { MessageRenderer } from './message-renderer.js';
import { ToolCardRenderer } from './tool-card.js';
import { DialogHandler } from './dialogs.js';
import { SessionSidebar } from './session-sidebar.js';
import {
  allThemes,
  getCurrentTheme,
  getAppearanceMode,
  setAppearanceMode,
  selectTheme,
  refreshAutomaticTheme,
} from './themes.js';
import { FileBrowser, getFileIcon } from './file-browser.js';
import { Launcher } from './launcher.js';
import { t, applyDomTranslations, getLocalePreference, setLocalePreference, onLocaleChange, thinkingLevels } from './i18n.js';


// Initialize components
const wsUrl = buildWsUrl();
const wsClient = new WebSocketClient(wsUrl);
const state = new StateManager();
const messageRenderer = new MessageRenderer(document.getElementById('messages'));
const toolCardRenderer = new ToolCardRenderer(document.getElementById('messages'));
toolCardRenderer.setScrollCallback(() => messageRenderer.scrollToBottom());
watchCodeBlocks(document.getElementById('messages'));
const dialogContainerEl = document.getElementById('dialog-container');
const dialogHandler = new DialogHandler(dialogContainerEl, wsClient, {
  onLayoutChange: () => scheduleObstructionLayoutUpdate(),
});

// Session sidebar
const sidebar = new SessionSidebar(
  document.getElementById('session-list'),
  handleSessionSelect,
  {
    onSessionDeleted: handleSessionDeleted,
    onSessionRenamed: handleSessionRenamed,
    onWorktrees: (root) => { void openWorktreeManager(root); },
    confirmAction: async (title, message) => {
      const result = await requestInlineDialog('confirm', { title, message });
      return result.confirmed === true;
    },
  }
);

// UI elements
const messageInput = document.getElementById('message-input');
// Touch devices get the short placeholder; translation passes pick it up too.
if (window.matchMedia?.('(pointer: coarse)').matches) {
  messageInput.dataset.i18nPlaceholder = 'inputPlaceholderTouch';
}
const chatForm = document.getElementById('chat-form');
const sendBtn = document.getElementById('send-btn');
const abortBtn = document.getElementById('abort-btn');
const statusIndicator = document.getElementById('status-indicator');
const statusText = document.getElementById('status-text');
const sidebarEl = document.getElementById('sidebar');
// The session list: by project folder, or by date.
const sessionSortButtons = [...document.querySelectorAll('.session-sort-btn')];
function syncSessionSort() {
  for (const button of sessionSortButtons) button.setAttribute('aria-pressed', String(button.dataset.sort === sidebar.sortMode));
}
for (const button of sessionSortButtons) {
  button.addEventListener('click', () => { sidebar.setSortMode(button.dataset.sort); syncSessionSort(); });
}
syncSessionSort();
const sidebarToggle = document.getElementById('sidebar-toggle');
const sidebarOverlay = document.getElementById('sidebar-overlay');

const refreshSessionsBtn = document.getElementById('refresh-sessions-btn');
const sessionSearchInput = document.getElementById('session-search-input');
const statusEl = document.getElementById('status');
const statusElapsed = document.getElementById('status-elapsed');
let workPhase = 'idle';
let workStartedAt = 0;
let workElapsedTimer = null;
let activeToolName = '';
let compactionState = { active: false, operationId: 0, reason: 'manual', stage: 'completed', willRetry: false, queuedPrompts: 0, error: '' };
let compactionVisualTimer = null;
let contextRefreshSequence = 0;
let clientMessageSequence = 0;

const sessionCostEl = document.getElementById('session-cost');
const tokenUsageEl = document.getElementById('token-usage');
const scrollBottomBtn = document.getElementById('scroll-bottom-btn');
const scrollBottomBadge = document.getElementById('scroll-bottom-badge');
const messagesContainer = document.getElementById('messages');
const mainContainer = messagesContainer?.closest('.main');
const inputAreaEl = document.querySelector('.input-area');
const toastRegion = document.getElementById('toast-region');
const contentWidthRange = document.getElementById('content-width-range');
const contentWidthValue = document.getElementById('content-width-value');
const contentWidthAuto = document.getElementById('content-width-auto');
const conversationResizeHandles = [
  document.getElementById('conversation-resize-left'),
  document.getElementById('conversation-resize-right'),
].filter(Boolean);
applyDomTranslations();
const langSelect = document.getElementById('lang-select');
function refreshLangSelectLabels() {
  if (!langSelect) return;
  for (const opt of langSelect.options) {
    if (opt.value === 'auto') opt.textContent = t('langAuto');
    if (opt.value === 'en') opt.textContent = t('langEn');
    if (opt.value === 'zh') opt.textContent = t('langZh');
  }
}
refreshLangSelectLabels();
if (langSelect) {
  langSelect.value = getLocalePreference();
  langSelect.addEventListener('change', () => {
    setLocalePreference(langSelect.value);
    updateThinkingBtn();
    updateModelLabel();
    updatePlanModeBtn();
    if (messageInput && !historyResumeBar?.classList.contains('hidden')) {
      messageInput.placeholder = t('inputHistoryPlaceholder');
    } else if (messageInput) {
      messageInput.placeholder = composerPlaceholder();
    }
  });
}
onLocaleChange(() => {
  applyDomTranslations();
  originalTitle = t('title');
  refreshLangSelectLabels();
  refreshAppearanceControls();
  if (langSelect) langSelect.value = getLocalePreference();
  updateModelLabel();
  updateThinkingBtn();
  updatePlanModeBtn();
  refreshStatusPresentation();
  updateTabTitle();
  // What is already on screen: the session list, tool cards, folded steps.
  sidebar.render();
  toolCardRenderer.relabelStatuses();
  for (const button of document.querySelectorAll('.message-copy-btn')) button.setAttribute('aria-label', t('copyMessage'));
  if (document.querySelector('.tool-steps')) {
    void import('./tool-steps.js').then(({ refreshGroup }) => document.querySelectorAll('.tool-steps').forEach(refreshGroup));
  }
});
const historyResumeBar = document.getElementById('history-resume-bar');
const historyResumeBtn = document.getElementById('history-resume-btn');
const historyDeleteBtn = document.getElementById('history-delete-btn');

// Unified responsive + manual conversation width. The saved value is a target
// width; CSS clamps it to the currently available viewport, so a desktop
// preference remains safe when the same browser window becomes narrow.
const CONTENT_WIDTH_KEY = 'tau-content-width';
const CONTENT_WIDTH_MIN = 640;
const CONTENT_WIDTH_MAX = 2000;
let manualContentWidth = Number.parseInt(localStorage.getItem(CONTENT_WIDTH_KEY) || '', 10);
if (!Number.isFinite(manualContentWidth)) manualContentWidth = null;

function maxAvailableContentWidth() {
  if (!mainContainer) return CONTENT_WIDTH_MAX;
  // Read resolved layout padding, not the raw `clamp(...)` custom property.
  // parseFloat('--tau-page-gutter') silently fell back to 16px and made the
  // drag target wider than the actual message/composer content box.
  const layoutStyle = getComputedStyle(messagesContainer || mainContainer);
  const left = Number.parseFloat(layoutStyle.paddingLeft) || 0;
  const right = Number.parseFloat(layoutStyle.paddingRight) || 0;
  return Math.max(320, Math.floor(mainContainer.clientWidth - left - right));
}

function updateContentWidthControls() {
  const max = Math.max(CONTENT_WIDTH_MIN, Math.min(CONTENT_WIDTH_MAX, maxAvailableContentWidth()));
  if (contentWidthRange) {
    contentWidthRange.max = String(max);
    contentWidthRange.disabled = window.matchMedia('(max-width: 768px)').matches;
    contentWidthRange.value = String(Math.min(max, manualContentWidth || Math.min(1180, max)));
  }
  if (contentWidthValue) contentWidthValue.textContent = manualContentWidth ? `${Math.min(max, manualContentWidth)} px` : t('contentWidthAuto');
  contentWidthAuto?.classList.toggle('active', manualContentWidth === null);
  document.body.classList.toggle('content-width-manual', manualContentWidth !== null);
  document.documentElement.classList.toggle('content-width-manual', manualContentWidth !== null);
}

function applyContentWidth(width, persist = true, interactive = false) {
  if (width === null || !Number.isFinite(Number(width))) {
    manualContentWidth = null;
    document.documentElement.style.removeProperty('--tau-content-width-manual');
    if (persist) localStorage.removeItem(CONTENT_WIDTH_KEY);
  } else {
    const available = Math.min(CONTENT_WIDTH_MAX, maxAvailableContentWidth());
    manualContentWidth = Math.round(Math.max(CONTENT_WIDTH_MIN, Math.min(available, Number(width))));
    document.documentElement.style.setProperty('--tau-content-width-manual', `${manualContentWidth}px`);
    if (persist) localStorage.setItem(CONTENT_WIDTH_KEY, String(manualContentWidth));
  }
  if (!interactive) {
    updateContentWidthControls();
    scheduleObstructionLayoutUpdate();
  }
}

requestAnimationFrame(() => applyContentWidth(manualContentWidth, false));
contentWidthRange?.addEventListener('input', () => applyContentWidth(Number(contentWidthRange.value)));
contentWidthAuto?.addEventListener('click', () => applyContentWidth(null));
conversationResizeHandles.forEach((handle) => {
  handle.addEventListener('dblclick', () => applyContentWidth(null));
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || window.matchMedia('(max-width: 1024px)').matches) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const isLeftEdge = handle.classList.contains('conversation-resize-handle-left');
    const rect = mainContainer.getBoundingClientRect();
    const center = rect.left + rect.width / 2;
    const dragMaximum = Math.min(CONTENT_WIDTH_MAX, maxAvailableContentWidth());
    let pendingX = event.clientX;
    let dragFrame = 0;
    document.body.classList.add('resizing-conversation');

    const paintDrag = () => {
      dragFrame = 0;
      const requested = isLeftEdge ? (center - pendingX) * 2 : (pendingX - center) * 2;
      // The drag loop performs one style write only. Re-reading computed style
      // and synchronizing settings controls on every pointer frame caused the
      // composer to trail behind the handle.
      manualContentWidth = Math.round(Math.max(CONTENT_WIDTH_MIN, Math.min(dragMaximum, requested)));
      document.documentElement.style.setProperty('--tau-content-width-manual', `${manualContentWidth}px`);
      document.body.classList.add('content-width-manual');
      document.documentElement.classList.add('content-width-manual');
    };
    const move = (moveEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      pendingX = moveEvent.clientX;
      if (!dragFrame) dragFrame = requestAnimationFrame(paintDrag);
    };
    const finish = (finishEvent) => {
      if (finishEvent.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (dragFrame) {
        cancelAnimationFrame(dragFrame);
        paintDrag();
      }
      document.body.classList.remove('resizing-conversation');
      applyContentWidth(manualContentWidth, true);
    };
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    paintDrag();
  });
});
window.addEventListener('resize', updateContentWidthControls, { passive: true });

// State tracking
let currentStreamingElement = null;
let currentStreamingText = '';
let sessionTotalCost = 0;
let lastInputTokens = 0;
let contextWindowSize = 0;  // effective value, provider metadata takes priority
let contextWindowSource = 'pi-registry';
let originalTitle = t('title');
let hasFocus = document.visibilityState === 'visible' && document.hasFocus();
let unreadCount = 0;
let isScrolledUp = false;
let hasNewWhileScrolled = false;
let lastSentMessage = null; // Track to avoid duplicate rendering in mirror mode
let lastUsage = null; // Full provider usage object for context visualiser
let currentContextUsage = null; // Pi's authoritative current context estimate
let mirrorActiveSessionFile = null; // The live session file path from the TUI
let viewingActiveSession = true; // Whether we're viewing the live session or a historical one
let historyPreviewSessionFile = null;
let historyPageState = null;
// Ids of the session entries already on the page (see renderSessionHistory).
const renderedEntryIds = new Set();
messageRenderer.onClear = () => renderedEntryIds.clear();
let historyPageAbort = null;
let historyBufferedEntries = [];
let historyBufferedLoading = false;
let isMirrorMode = false; // Set when mirror_sync received
let liveInstances = []; // All running Tau instances [{port, sessionFile, cwd}]
let connectionState = 'connecting';

let obstructionLayoutFrame = null;
let obstructionFollowPending = false;
let obstructionFollowFrame = null;
let lastObstructionGeometry = '';

function messagesBottomDistance() {
  if (!messagesContainer) return 0;
  return Math.max(0, messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight);
}

function updateInputDockHeight() {
  if (!mainContainer || !inputAreaEl) return;
  const shouldFollow = messageRenderer.isNearBottom && messagesBottomDistance() < 180;
  if (inputAreaEl.scrollHeight > inputAreaEl.clientHeight + 2) {
    // In the extreme case (many queued messages plus attachments), keep the
    // actual composer visible and let the auxiliary rows scroll inside the dock.
    inputAreaEl.scrollTop = inputAreaEl.scrollHeight;
  }
  const inputHeight = inputAreaEl.offsetParent === null
    ? 0
    : Math.ceil(inputAreaEl.getBoundingClientRect().height);
  const dialogHeight = !dialogContainerEl || dialogContainerEl.classList.contains('hidden')
    ? 0
    : Math.ceil(dialogContainerEl.getBoundingClientRect().height);
  const toastHeight = !toastRegion
    ? 0
    : Math.min(Math.ceil(toastRegion.getBoundingClientRect().height), Math.floor(window.innerHeight * 0.34));
  const overlayHeight = Math.max(dialogHeight, toastHeight);
  const root = document.documentElement;
  // Avoid invalidating style for the entire app when ResizeObserver reports
  // the same rounded geometry (common while text and icons settle).
  const geometry = `${inputHeight}|${dialogHeight}|${toastHeight}|${overlayHeight}`;
  if (geometry !== lastObstructionGeometry) {
    lastObstructionGeometry = geometry;
    root.style.setProperty('--input-dock-height', `${Math.max(0, inputHeight)}px`);
    root.style.setProperty('--dialog-tray-height', `${Math.max(0, dialogHeight)}px`);
    root.style.setProperty('--toast-stack-height', `${Math.max(0, toastHeight)}px`);
    root.style.setProperty('--overlay-stack-height', `${Math.max(0, overlayHeight)}px`);
  }

  if (shouldFollow) obstructionFollowPending = true;
  if (obstructionFollowFrame === null) {
    obstructionFollowFrame = requestAnimationFrame(() => {
      obstructionFollowFrame = null;
      if (obstructionFollowPending && messageRenderer.isNearBottom) {
        obstructionFollowPending = false;
        const previous = messagesContainer.style.scrollBehavior;
        messagesContainer.style.scrollBehavior = 'auto';
        messagesContainer.scrollTop = messagesContainer.scrollHeight;
        messagesContainer.style.scrollBehavior = previous;
        previousMessagesScrollTop = messagesContainer.scrollTop;
      }
      updateScrollBottomButton(messagesBottomDistance() < 12);
    });
  }
}

function scheduleObstructionLayoutUpdate() {
  if (obstructionLayoutFrame !== null) return;
  obstructionLayoutFrame = requestAnimationFrame(() => {
    obstructionLayoutFrame = null;
    updateInputDockHeight();
  });
}

if (typeof ResizeObserver === 'function') {
  const obstructionObserver = new ResizeObserver(scheduleObstructionLayoutUpdate);
  if (inputAreaEl) obstructionObserver.observe(inputAreaEl);
  if (dialogContainerEl) obstructionObserver.observe(dialogContainerEl);
  if (toastRegion) obstructionObserver.observe(toastRegion);
}
window.addEventListener('resize', scheduleObstructionLayoutUpdate, { passive: true });
window.visualViewport?.addEventListener('resize', scheduleObstructionLayoutUpdate, { passive: true });
requestAnimationFrame(updateInputDockHeight);

function sessionPageLocation(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return { dirName: parts[parts.length - 2], file: parts[parts.length - 1] };
}

function showToast(message, type = 'info', duration = 2600) {
  if (!toastRegion || !message) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  toast.innerHTML = `<span class="toast-dot"></span><span class="toast-message"></span>`;
  toast.querySelector('.toast-message').textContent = message;
  toastRegion.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('visible'));
  const remove = () => {
    toast.classList.remove('visible');
    setTimeout(() => toast.remove(), 180);
  };
  toast.addEventListener('click', remove);
  setTimeout(remove, duration);
}

function humanizeError(error) {
  const message = String(error?.message || error || t('opFailed'));
  if (/No API key/i.test(message)) return t('errNoKey');
  if (/Model not found|没有找到模型/i.test(message)) return message.includes('::') ? message : t('errNoModel');
  if (/Pi is busy/i.test(message)) return t('errBusy');
  if (/Failed to fetch|NetworkError|ECONNRESET|ETIMEDOUT/i.test(message)) return t('errNetwork');
  if (/Connection lost|disconnected/i.test(message)) return t('errDisconnected');
  if (/Session file is invalid|outside the Pi session directory/i.test(message)) return t('errBadSession');
  if (/No context available/i.test(message)) return t('errNoContext');
  if (/Plan Mode extension did not respond|Plan Mode extension is not available/i.test(message)) return t('planUnavailableHint');
  if (/There is no plan to execute yet/i.test(message)) return t('planNoPlanExecute');
  if (/There is no plan to refine yet/i.test(message)) return t('planNoPlanRefine');
  if (/Unknown command:\s*(get_providers|save_provider|delete_provider|test_provider|save_model_context)/i.test(message)) return t('errNeedRestart');
  if (/Unknown command/i.test(message)) return t('errNeedRestart');
  return message;
}

function humanizeModelError(error) {
  const message = String(error?.message || error || t('errModelFail'));
  if (/abort/i.test(message) && /user|signal/i.test(message)) return '';
  if (/401|unauthorized|invalid api key|incorrect api key|invalid.?key/i.test(message)) return t('errUnauthorized');
  if (/403|forbidden/i.test(message)) return t('errForbidden');
  if (/unknown route\s*\/?v1\/responses|\/v1\/responses/i.test(message)) return t('errResponsesRoute');
  if (/developer is not one of|messages\.\[.?0.?\]\.role|invalid_request_error/i.test(message) && /developer/i.test(message)) return t('errDeveloperRole');
  if (/404|model.?not.?found|does not exist|unknown model/i.test(message)) return t('errModelUnavailable', { msg: message });
  if (/429|rate limit|too many requests/i.test(message)) return t('errRateLimit');
  if (/402|insufficient|quota|balance|余额不足/i.test(message)) return t('errQuota');
  if (/context.?length|too many tokens|maximum context/i.test(message)) return t('errContext');
  if (/Failed to fetch|NetworkError|ECONNRESET|ETIMEDOUT/i.test(message)) return t('errRelayDown');
  return message;
}

let lastShownErrorKey = '';
function showChatError(raw, options = {}) {
  const text = humanizeModelError(raw);
  if (!text) return;
  if (text === lastShownErrorKey) return;
  lastShownErrorKey = text;
  messageRenderer.renderError(text);
  if (options.toast !== false) showToast(text, 'error', 7000);
  showNewMessageBadge();
}

// Git changes panel. The badge is refreshed when a run finishes, because
// that is when the working tree is most likely to have changed.
const gitPanel = createGitPanel({
  button: document.getElementById('git-btn'),
  badge: document.getElementById('git-badge'),
});
gitPanel.refresh();

// File browser
const fileSidebar = document.getElementById('file-sidebar');
const fileSidebarToggle = document.getElementById('file-sidebar-toggle');
const fileSidebarClose = document.getElementById('file-sidebar-close');
const fileSidebarUp = document.getElementById('file-sidebar-up');
const fileList = document.getElementById('file-list');
const fileSidebarPath = document.getElementById('file-sidebar-path');
const fileBrowser = new FileBrowser(fileList, fileSidebarPath, messageInput, (filePath) => {
  const name = filePath.split(/[/\\]/).pop() || filePath;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  pendingFilePaths.push({ path: filePath, name, ext });
  renderAttachmentPreviews();
}, {
  onOpenFile: (filePath) => { void openFileViewer(filePath); },
  onUploadFiles: (files, dir) => { void uploadFiles(files, dir); },
  insertLabel: t('fileInsertPath'),
});

// ── File viewer ───────────────────────────────────────────────────────
// Loaded on first use.
let fileViewer = null;
async function openFileViewer(filePath, where = {}) {
  if (!fileViewer) {
    const { createFileViewer } = await import('./file-viewer.js');
    fileViewer = createFileViewer({
      host: document.getElementById('file-viewer'),
      notify: (message, kind = 'info') => showToast(message, kind, kind === 'error' ? 4200 : 1800),
      insertPath: (target) => fileBrowser.insertPath(target),
    });
  }
  await fileViewer.open(filePath, where);
}

// A reference such as `src/app.ts:42` in the conversation.
document.addEventListener('click', async (event) => {
  const link = event.target.closest?.('a.file-ref');
  if (!link) return;
  event.preventDefault();
  try {
    const res = await fetch(`/api/file/resolve?ref=${encodeURIComponent(link.dataset.fileRef || '')}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('not found');
    const found = await res.json();
    await openFileViewer(found.path, { line: Number(link.dataset.line) || null, endLine: Number(link.dataset.endLine) || null });
  } catch {
    showToast(t('fileRefNotFound', { path: link.dataset.fileRef || '' }), 'error', 3600);
  }
});

// ── Uploads ───────────────────────────────────────────────────────────
// One request per file, into the folder the file list shows.
// The question sits in the file list itself: on a phone the list covers the
// conversation, where the usual confirmation would be out of sight.
function askReplaceUpload(name) {
  return new Promise((resolve) => {
    const bar = document.createElement('div');
    bar.className = 'file-replace';
    bar.setAttribute('role', 'alertdialog');
    bar.setAttribute('aria-label', t('fileReplaceTitle', { name }));
    const text = document.createElement('p');
    const title = document.createElement('strong');
    title.textContent = t('fileReplaceTitle', { name });
    text.append(title, document.createTextNode(` ${t('fileReplaceMessage')}`));
    const actions = document.createElement('div');
    actions.className = 'file-replace-actions';
    const finish = (value) => { bar.remove(); resolve(value); };
    const replace = document.createElement('button');
    replace.type = 'button';
    replace.className = 'danger';
    replace.textContent = t('fileReplace');
    replace.addEventListener('click', () => finish(true));
    const keep = document.createElement('button');
    keep.type = 'button';
    keep.textContent = t('cancel');
    keep.addEventListener('click', () => finish(false));
    bar.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); finish(false); } });
    actions.append(replace, keep);
    bar.append(text, actions);
    fileSidebar.querySelector('.file-replace')?.remove();
    fileList.before(bar);
    keep.focus();
  });
}

async function uploadFiles(files, dir) {
  const target = dir || fileBrowser.currentPath || '';
  let done = 0;
  for (const file of files) {
    const send = (overwrite) => fetch(`/api/files/upload?dir=${encodeURIComponent(target)}&name=${encodeURIComponent(file.name)}${overwrite ? '&overwrite=1' : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    try {
      showToast(t('fileUploading', { name: file.name }), 'loading', 60000);
      let res = await send(false);
      let data = await res.json().catch(() => null);
      if (res.status === 409 && data?.code === 'exists') {
        if (!(await askReplaceUpload(file.name))) continue;
        res = await send(true);
        data = await res.json().catch(() => null);
      }
      if (!res.ok) {
        const reason = data?.code === 'too_large' ? t('fileTooLarge', { limit: Math.round((data.limit || 0) / 1048576) })
          : data?.code === 'bad_name' ? t('fileBadName')
          : data?.error || `HTTP ${res.status}`;
        showToast(`${t('fileUploadFailed', { name: file.name })}: ${reason}`, 'error', 5200);
        continue;
      }
      done++;
    } catch (error) {
      showToast(`${t('fileUploadFailed', { name: file.name })}: ${error.message}`, 'error', 5200);
    }
  }
  if (done > 0) {
    showToast(t('fileUploaded', { n: done }), 'success', 2400);
    await fileBrowser.load(fileBrowser.currentPath);
  }
}

const fileUploadInput = document.getElementById('file-upload-input');
document.getElementById('file-sidebar-upload')?.addEventListener('click', () => fileUploadInput?.click());
fileUploadInput?.addEventListener('change', () => {
  const files = [...fileUploadInput.files];
  fileUploadInput.value = '';
  if (files.length) void uploadFiles(files, fileBrowser.currentPath);
});

fileSidebarToggle.addEventListener('click', () => {
  const isCollapsed = fileSidebar.classList.toggle('collapsed');
  if (!isCollapsed && !fileBrowser.currentPath) {
    fileBrowser.load(); // Load session cwd
  }
  localStorage.setItem('tau-file-sidebar', isCollapsed ? 'closed' : 'open');
});

fileSidebarClose.addEventListener('click', () => {
  fileSidebar.classList.add('collapsed');
  localStorage.setItem('tau-file-sidebar', 'closed');
});

fileSidebarUp.addEventListener('click', () => {
  const parent = fileBrowser.getParentPath();
  if (parent) fileBrowser.load(parent);
});

fetch('/api/health').then(r => r.json()).then(data => {
  const names = { win32: t('explorer'), darwin: t('finder') };
  document.getElementById('file-sidebar-finder').title = t('openIn', { name: names[data.platform] || t('fileManager') });
}).catch(() => {});

document.getElementById('file-sidebar-finder').addEventListener('click', () => {
  if (fileBrowser.currentPath) {
    fetch('/api/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: fileBrowser.currentPath }),
    });
  }
});

// Restore file sidebar state
if (localStorage.getItem('tau-file-sidebar') === 'open') {
  fileSidebar.classList.remove('collapsed');
  fileBrowser.load();
}


// ═══════════════════════════════════════
// Focus tracking for tab title notifications
// ═══════════════════════════════════════

function pageIsActive() {
  return hasFocus && document.visibilityState === 'visible';
}

function updateTabTitle() {
  const working = state.isStreaming || workPhase !== 'idle';
  if (!pageIsActive() && working) {
    document.title = `● ${workStatusCopy(workPhase) || t('piWorking')} · ${originalTitle}`;
  } else if (!pageIsActive() && unreadCount > 0) {
    document.title = `(${unreadCount}) ● ${originalTitle}`;
  } else {
    document.title = originalTitle;
  }
}

window.addEventListener('focus', () => {
  hasFocus = true;
  unreadCount = 0;
  updateTabTitle();
});

window.addEventListener('blur', () => {
  hasFocus = false;
  updateTabTitle();
});

// Sleep / lock / tab-hide all leave the socket looking OPEN. Probe it instead
// of waiting for TCP timeout, and skip a full history redraw when nothing changed.
let _resumeTimer = null;
let _lastWakeCheck = Date.now();
const WAKE_GAP_MS = 25000;

async function resumeAfterSleep(reason = 'resume') {
  if (document.visibilityState === 'hidden') return;
  if (_resumeTimer) {
    clearTimeout(_resumeTimer);
    _resumeTimer = null;
  }
  _lastWakeCheck = Date.now();
  const state = wsClient.ws?.readyState;
  if (state !== WebSocket.OPEN) {
    console.log(`[App] ${reason}: socket not open, reconnecting`);
    wsClient.forceReconnect();
    return;
  }
  const alive = await wsClient.probe(900);
  if (alive) {
    pollInstances();
    return;
  }
  if (document.visibilityState === 'hidden') return;
  console.log(`[App] ${reason}: stale socket, reconnecting`);
  wsClient.forceReconnect();
}

function scheduleResumeCheck(reason, delay = 80) {
  if (_resumeTimer) clearTimeout(_resumeTimer);
  _resumeTimer = setTimeout(() => {
    _resumeTimer = null;
    resumeAfterSleep(reason);
  }, delay);
}

document.addEventListener('visibilitychange', () => {
  hasFocus = document.visibilityState === 'visible' && document.hasFocus();
  document.documentElement.classList.toggle('page-hidden', document.visibilityState === 'hidden');
  if (hasFocus) unreadCount = 0;
  refreshAutomaticTheme();
  refreshThemeGridSelection();
  updateTabTitle();
  if (document.visibilityState === 'visible') {
    scheduleResumeCheck('visible');
    scheduleWakeClockCheck();
    scheduleInstancePoll(250);
    refreshElapsedClock();
    refreshCompactionVisualization();
  } else {
    stopWakeClockCheck();
    stopInstancePoll();
    stopElapsedClock();
    stopCompactionVisualClock();
  }
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted || Date.now() - _lastWakeCheck > WAKE_GAP_MS) {
    scheduleResumeCheck('pageshow');
  }
});
window.addEventListener('online', () => scheduleResumeCheck('online', 0));
let wakeClockTimer = null;
function stopWakeClockCheck() {
  if (wakeClockTimer) clearTimeout(wakeClockTimer);
  wakeClockTimer = null;
}
function scheduleWakeClockCheck() {
  stopWakeClockCheck();
  if (document.visibilityState === 'hidden') return;
  wakeClockTimer = setTimeout(() => {
    wakeClockTimer = null;
    const now = Date.now();
    const gap = now - _lastWakeCheck;
    _lastWakeCheck = now;
    if (gap > WAKE_GAP_MS) scheduleResumeCheck('clock-jump', 0);
    scheduleWakeClockCheck();
  }, 4000);
}
scheduleWakeClockCheck();

// ═══════════════════════════════════════
// Scroll-to-bottom button + new message indicator
// ═══════════════════════════════════════

let scrollBtnPending = false;
let previousMessagesScrollTop = 0;
let historyPrependInProgress = false;
let userScrollLock = false;
let olderHistoryRequest = null;

function updateScrollBottomButton(atBottom = null) {
  const isAtBottom = atBottom ?? (
    messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight < 12
  );
  const shouldShow = !isAtBottom;
  scrollBottomBtn.classList.toggle('hidden', !shouldShow);
  if (isAtBottom) {
    scrollBottomBadge.classList.add('hidden');
    hasNewWhileScrolled = false;
  }
}

// Telling the reader's scrolling apart from the page's own.
//
// The position also moves up when content above it shrinks, and by the time
// the scroll event is handled new output may have arrived underneath, so "is
// it at the very end" is not a reliable test. An upward move counts as the
// reader's when they are visibly driving it (wheel and touch are handled
// directly; here: a pointer held on the list, or a scroll key just pressed)
// or when it ends well away from the end of the conversation.
const FOLLOW_SLACK_PX = 150;
let scrollIntentUntil = 0;
let listPointerDown = false;
const noteScrollIntent = () => { scrollIntentUntil = performance.now() + 1000; };
messagesContainer.addEventListener('pointerdown', () => { listPointerDown = true; noteScrollIntent(); });
for (const type of ['pointerup', 'pointercancel']) {
  window.addEventListener(type, () => { if (listPointerDown) { listPointerDown = false; noteScrollIntent(); } });
}
// A scrollbar drag can end without a pointerup; the next plain move shows it.
window.addEventListener('pointermove', (event) => { if (listPointerDown && event.buttons === 0) listPointerDown = false; }, { passive: true });
window.addEventListener('keydown', (event) => {
  if (event.key === 'PageUp' || event.key === 'Home' || event.key === 'ArrowUp' || (event.key === ' ' && event.shiftKey)) noteScrollIntent();
}, true);

function movedByReader() {
  if (listPointerDown || performance.now() < scrollIntentUntil) return true;
  return messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight >= FOLLOW_SLACK_PX;
}

function suspendMessageAutoScroll() {
  userScrollLock = true;
  previousMessagesScrollTop = messagesContainer.scrollTop;
  messageRenderer.cancelAutoScroll();
  isScrolledUp = true;
}
async function loadOlderHistoryPage() {
  if (historyBufferedLoading || historyPageState?.loading) return;
  if (historyBufferedEntries.length > 0) {
    historyBufferedLoading = true;
    const start = Math.max(0, historyBufferedEntries.length - 60);
    const chunk = historyBufferedEntries.splice(start);
    renderSessionHistory(chunk, {
      prepend: true,
      known: true,
      deferOlder: false,
      accountMetrics: false,
      onDone: () => { historyBufferedLoading = false; },
    });
    return;
  }

  const page = historyPageState;
  if (!page?.hasMore || page.loading || page.generation !== renderGeneration) return;
  page.loading = true;
  let renderOwnsLoading = false;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort('timeout'), 5000);
  olderHistoryRequest?.abort('superseded');
  olderHistoryRequest = controller;
  try {
    const before = page.bootstrap ? '' : `&before=${page.cursor}`;
    const limit = page.bootstrap ? (page.bootstrapLimit || 200) : 120;
    const url = `/api/sessions/${encodeURIComponent(page.dirName)}/${encodeURIComponent(page.file)}?limit=${limit}${before}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (page !== historyPageState || page.generation !== renderGeneration) return;
    page.cursor = Number(data.cursor) || 0;
    page.hasMore = !!data.hasMore;
    const continuesInto = adoptContinuation(page, data);
    if (page.bootstrap) {
      page.bootstrap = false;
      page.loading = false;
      if (page.hasMore) queueMicrotask(() => loadOlderHistoryPage());
      return;
    }
    if (data.entries?.length) {
      renderOwnsLoading = true;
      renderSessionHistory(data.entries, {
        prepend: true,
        leader: page.pendingDivider,
        onDone: () => {
          if (page === historyPageState) page.loading = false;
        },
      });
      page.pendingDivider = null;
    }
    if (continuesInto) page.pendingDivider = continuesInto;
  } catch (error) {
    if (error?.name !== 'AbortError') {
      console.warn('[History] Could not load older page:', error);
    }
  } finally {
    clearTimeout(timeoutId);
    if (olderHistoryRequest === controller) olderHistoryRequest = null;
    if (!renderOwnsLoading && page === historyPageState) page.loading = false;
  }
}

messagesContainer.addEventListener('scroll', () => {
  const currentTop = messagesContainer.scrollTop;
  const movingUpNow = currentTop + 8 < previousMessagesScrollTop;
  if (movingUpNow && !historyPrependInProgress) {
    if (movedByReader()) {
      suspendMessageAutoScroll();
    } else {
      // The content above got shorter (a reasoning block or tool card folding
      // away, a streaming cursor going) and the browser moved the position
      // with it. The reader did not scroll: keep following.
      previousMessagesScrollTop = currentTop;
      if (!userScrollLock && messageRenderer.isNearBottom) messageRenderer.scrollToBottom();
    }
  }
  if (scrollBtnPending) return;
  scrollBtnPending = true;
  requestAnimationFrame(() => {
    scrollBtnPending = false;
    const threshold = 150;
    const currentTop = messagesContainer.scrollTop;
    const movingUp = currentTop + 8 < previousMessagesScrollTop && movedByReader();
    const movingDown = currentTop > previousMessagesScrollTop + 2;
    if (movingUp && !historyPrependInProgress) suspendMessageAutoScroll();
    previousMessagesScrollTop = currentTop;
    if (movingUp && currentTop < 500) loadOlderHistoryPage();
    const bottomDistance = Math.max(0, messagesContainer.scrollHeight - currentTop - messagesContainer.clientHeight);
    const atBottom = bottomDistance < threshold;
    const atActualBottom = bottomDistance < 12;
    if (userScrollLock && atActualBottom && movingDown && !historyPrependInProgress) {
      // Reaching the real bottom through a downward user scroll resumes follow.
      userScrollLock = false;
    }
    if (userScrollLock) {
      // Do not release the lock merely because the user is still within the
      // bottom threshold. A completion/layout event can otherwise look like
      // "at bottom" and let a queued auto-scroll pull the viewport down.
      messageRenderer.isNearBottom = false;
      isScrolledUp = true;
    } else if (atBottom) {
      messageRenderer.isNearBottom = true;
      isScrolledUp = false;
    } else if (messageRenderer.isNearBottom && !movingUp && state.isStreaming) {
      // Output arrived faster than one follow step covers (a large block in
      // a single frame). That is not the reader leaving the end: catch up.
      messageRenderer.scrollToBottom();
    } else {
      messageRenderer.isNearBottom = false;
      isScrolledUp = true;
    }
    updateScrollBottomButton(atActualBottom);
  });
}, { passive: true });

messagesContainer.addEventListener('wheel', (event) => {
  // Wheel is a reliable user-intent signal and fires before the scroll event.
  // Keep the lock until an intentional downward wheel reaches the bottom.
  if (event.deltaY < 0) suspendMessageAutoScroll();
  if (event.deltaY > 0 && userScrollLock) {
    requestAnimationFrame(() => {
      const atBottom = messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight < 150;
      if (atBottom) {
        userScrollLock = false;
        messageRenderer.isNearBottom = true;
        isScrolledUp = false;
        updateScrollBottomButton(true);
      }
    });
  }
  if (event.deltaY < 0 && messagesContainer.scrollTop < 500) loadOlderHistoryPage();
}, { passive: true });

messagesContainer.addEventListener('touchmove', (event) => {
  if (event.touches?.length) suspendMessageAutoScroll();
}, { passive: true });

function jumpMessagesToBottom() {
  userScrollLock = false;
  messageRenderer.isNearBottom = true;
  const previous = messagesContainer.style.scrollBehavior;
  messagesContainer.style.scrollBehavior = 'auto';
  messagesContainer.scrollTop = messagesContainer.scrollHeight;
  previousMessagesScrollTop = messagesContainer.scrollTop;
  messageRenderer.isNearBottom = true;
  requestAnimationFrame(() => {
    messagesContainer.style.scrollBehavior = previous;
    updateScrollBottomButton(true);
  });
}

scrollBottomBtn.addEventListener('click', () => {
  jumpMessagesToBottom();
  updateScrollBottomButton(true);
  isScrolledUp = false;
  scrollBottomBadge.classList.add('hidden');
  hasNewWhileScrolled = false;
});

function showNewMessageBadge() {
  if (isScrolledUp) {
    hasNewWhileScrolled = true;
    scrollBottomBadge.classList.remove('hidden');
  }
}

// ═══════════════════════════════════════
// WebSocket event handlers
// ═══════════════════════════════════════

wsClient.addEventListener('connected', () => {
  updateConnectionStatus('connected');
  // Re-read the Pi registry after every connection. The terminal may have been
  // restarted or reloaded while this tab was asleep; keeping the old non-empty
  // array would otherwise hide newly added/removed model options forever.
  setTimeout(() => fetchModelInfo(), 80);
});

wsClient.addEventListener('planModeState', (event) => {
  applyPlanModeState(event.detail);
});

wsClient.addEventListener('tokenSaverState', (event) => {
  const data = event.detail || {};
  tokenSaverEnabled = !!data.enabled;
  if (data.thinkingLevel) currentThinkingLevel = data.thinkingLevel;
  if (typeof updateTokenSaverBtn === 'function') updateTokenSaverBtn();
  updateThinkingBtn();
});

wsClient.addEventListener('disconnected', () => {
  updateConnectionStatus('disconnected');
});

wsClient.addEventListener('stateUpdate', (event) => {
  applyAuthoritativeWorkState(event.detail);
});

wsClient.addEventListener('workState', (event) => {
  applyAuthoritativeWorkState({
    isStreaming: event.detail?.active,
    workState: event.detail,
  });
});

wsClient.addEventListener('compactionState', (event) => {
  applyCompactionState(event.detail);
});

wsClient.addEventListener('contextUsage', (event) => {
  applyContextUsage(event.detail);
});

wsClient.addEventListener('autoCompactionSetting', (event) => {
  toggleAutoCompact?.classList.toggle('on', event.detail?.enabled !== false);
});

wsClient.addEventListener('queuedPromptState', (event) => {
  const data = event.detail || {};
  if (data.type === 'queued_prompt_delivered') {
    markQueuedMessageDelivered(data.id);
  } else if (data.type === 'queued_prompt_failed') {
    markQueuedMessageFailed(data.id, data.error);
  }
});

// Heartbeat replies also reconcile status. This repairs a background tab that
// was throttled long enough to miss a lifecycle frame without redrawing chat.
wsClient.addEventListener('pong', (event) => {
  const data = event.detail || {};
  if (data.compactionState) applyCompactionState(data.compactionState, false);
  if (data.contextUsage) applyContextUsage(data.contextUsage);
  if (typeof data.isStreaming === 'boolean' || data.workState) {
    applyAuthoritativeWorkState(data);
  }
});

wsClient.addEventListener('reconnectFailed', () => {
  updateConnectionStatus('disconnected');
  showToast(t('errConnectPi'), 'error', 5000);
});

wsClient.addEventListener('rpcEvent', (e) => {
  handleRPCEvent(e.detail);
});

dialogContainerEl?.addEventListener('tau-local-dialog-response', (event) => {
  const { id, response } = event.detail || {};
  const resolve = localDialogResolvers.get(id);
  if (!resolve) return;
  localDialogResolvers.delete(id);
  resolve(response || { cancelled: true });
});

wsClient.addEventListener('serverError', (e) => {
  showToast(humanizeError(e.detail.message), 'error', 5000);
});

// Mirror mode: receive full state snapshot on connect
wsClient.addEventListener('mirrorSync', (e) => {
  handleMirrorSync(e.detail);
});

// ═══════════════════════════════════════
// RPC event handlers
// ═══════════════════════════════════════

function handleRPCEvent(event) {
  switch (event.type) {
    case 'agent_start':
      handleAgentStart();
      break;
    case 'agent_end':
      handleAgentEnd(event);
      // In a session that has branches, the message just sent may be where
      // one starts: learn its id and redraw the switches.
      if (branchPoints.length > 0) setTimeout(() => void syncBranchInfo(), 250);
      scheduleStepFolding({ live: true });
      break;
    case 'branch_failed':
      showToast(`${t('branchFailed')}: ${humanizeError(event.error)}`, 'error', 5200);
      break;
    case 'message_start':
      handleMessageStart(event.message);
      break;
    case 'message_update':
      handleMessageUpdate(event);
      break;
    case 'message_end':
      handleMessageEnd(event.message);
      if (event.contextUsage) applyContextUsage(event.contextUsage);
      break;
    case 'model_select':
      handleModelSelect(event);
      break;
    case 'thinking_level_select':
      if (event.level) {
        currentThinkingLevel = event.level;
        updateThinkingBtn();
      }
      if (event.contextUsage) applyContextUsage(event.contextUsage);
      break;
    case 'turn_end':
      if (event.contextUsage) applyContextUsage(event.contextUsage);
      break;
    case 'tool_execution_start':
      handleToolExecutionStart(event);
      break;
    case 'tool_execution_update':
      handleToolExecutionUpdate(event);
      break;
    case 'tool_execution_end':
      handleToolExecutionEnd(event);
      break;
    case 'auto_compaction_start':
      applyCompactionState({ ...event, active: true });
      break;
    case 'auto_compaction_end':
      applyCompactionState({ ...event, active: false });
      break;
    case 'extension_ui_request':
      handleExtensionUIRequest(event);
      break;
    case 'extension_ui_resolved':
      if (extensionSurfaceLoading) void extensionSurfaceLoading.then((surface) => surface.questionResolved(event));
      break;
    case 'tau_card':
      if (event.card) void extensionSurface().then((surface) => surface.putCard(event.card));
      break;
    case 'tau_card_closed':
      if (extensionSurfaceLoading) void extensionSurfaceLoading.then((surface) => surface.closeCard(event.id));
      break;
    case 'extension_error':
      showToast(t('errExtension', { msg: humanizeError(event.error) }), 'error', 5000);
      break;
    case 'auto_retry_start':
      showToast(t('retrying'), 'info', 3000);
      break;
    // Sign-in state or packages changed, here or in another tab.
    case 'provider_accounts_changed':
      void fetchModelInfo({ showStatus: false, refreshProviderMetadata: false });
      settingsPanes.accounts?.then((pane) => pane?.refresh?.());
      break;
    case 'packages_changed':
      settingsPanes.packages?.then((pane) => pane?.refresh?.());
      break;

    case 'auto_retry_end':
      if (event.success) showToast(t('retryOk'), 'success', 2000);
      else if (event.error || event.errorMessage) showChatError(event.error || event.errorMessage);
      break;
    case 'plan_mode_state':
      applyPlanModeState(event.data || event);
      break;
    case 'session_name':
      // Auto-title: update sidebar with new session name
      if (event.name) {
        const activeItem = document.querySelector('.session-item.active .session-title');
        if (activeItem) activeItem.textContent = event.name;
      }
      break;
  }
}

function normalizeCompactionStage(value = {}) {
  const allowed = new Set(['starting', 'summarizing', 'finalizing', 'awaiting_usage', 'completed', 'failed', 'cancelled']);
  if (allowed.has(value.stage)) return value.stage;
  if (value.active) return 'summarizing';
  if (value.error) return value.aborted ? 'cancelled' : 'failed';
  if (value.awaitingFreshUsage) return 'awaiting_usage';
  return 'completed';
}

function compactionStageCopy(stage = compactionState.stage) {
  const keys = {
    starting: 'compactStageStarting',
    summarizing: 'compactStageSummarizing',
    finalizing: 'compactStageFinalizing',
    awaiting_usage: 'compactStageAwaitingUsage',
    completed: 'compactStageCompleted',
    failed: 'compactStageFailed',
    cancelled: 'compactStageCancelled',
  };
  return t(keys[stage] || keys.summarizing);
}

function compactionElapsed() {
  const startedAt = Number(compactionState.startedAt) || 0;
  return startedAt > 0 ? formatElapsed(Date.now() - startedAt) : '';
}

function stopCompactionVisualClock() {
  if (compactionVisualTimer) clearTimeout(compactionVisualTimer);
  compactionVisualTimer = null;
}

function refreshCompactionVisualization() {
  stopCompactionVisualClock();
  if (!compactionState.active || document.visibilityState === 'hidden') return;
  const indicator = document.getElementById('compaction-indicator');
  if (indicator) renderCompactionIndicator(indicator, compactionState);
  const viz = document.getElementById('context-viz');
  if (viz && !viz.classList.contains('hidden')) updateContextViz();
  compactionVisualTimer = setTimeout(refreshCompactionVisualization, 1000 - (Date.now() % 1000) + 12);
}

function applyCompactionState(value = {}, renderLifecycle = true) {
  const incomingOperationId = Math.max(0, Number(value.operationId) || 0);
  const currentOperationId = Math.max(0, Number(compactionState.operationId) || 0);
  // WebSocket frames are ordered, but a delayed HTTP state response can arrive
  // after a newer compaction has started. Never let an older operation roll the
  // lifecycle or context display backwards.
  if (incomingOperationId && currentOperationId && incomingOperationId < currentOperationId) return;

  const wasActive = compactionState.active;
  const operationChanged = incomingOperationId > currentOperationId;
  compactionState = {
    ...compactionState,
    ...value,
    operationId: incomingOperationId || currentOperationId,
    active: value.active === true,
    stage: normalizeCompactionStage(value),
    queuedPrompts: Math.max(0, Number(value.queuedPrompts) || 0),
    error: String(value.error || ''),
  };
  if (compactionState.active) hideCompactButton();
  if (compactionState.active) {
    // Also repaint an existing lifecycle row: queue length and retry state can
    // change several times during one compaction operation.
    if (renderLifecycle && (!wasActive || operationChanged || document.getElementById('compaction-indicator'))) {
      handleCompactionStart(compactionState);
    }
    state.setStreaming(true);
    setWorkPhase('compacting', { startedAt: compactionState.startedAt });
    refreshCompactionVisualization();
    updateUI();
  } else {
    if (renderLifecycle && wasActive) handleCompactionEnd(compactionState);
    else if (renderLifecycle) {
      const indicator = document.getElementById('compaction-indicator');
      if (indicator && (compactionState.awaitingFreshUsage || compactionState.stage === 'completed')) {
        renderCompactionIndicator(indicator, compactionState);
      }
    }
    if (value.contextUsage) applyContextUsage(value.contextUsage);
    if (wasActive) void refreshContextUsageAfterCompaction(compactionState.operationId);
    // The authoritative work-state event/snapshot decides whether an automatic
    // retry or a queued prompt keeps Pi busy after compaction.
    if (compactionState.awaitingFreshUsage) refreshCompactionVisualization();
    else stopCompactionVisualClock();
  }
  updateTokenUsage();
}

function renderCompactionIndicator(el, event) {
  const reasonMap = { overflow: t('compactOverflow'), threshold: t('compactThreshold'), manual: t('compactManual') };
  const reason = reasonMap[event?.reason] || t('compactAuto');
  const retry = event?.willRetry ? t('compactRetry') : '';
  const queued = event?.queuedPrompts ? t('compactionQueuedCount', { n: event.queuedPrompts }) : '';
  const before = Number(event?.tokensBefore);
  const estimate = Number(event?.estimatedTokensAfter);
  const tokenProgress = Number.isFinite(before) && before >= 0
    ? (Number.isFinite(estimate) && estimate >= 0
        ? t('compactTokenChange', { before: formatTokens(before), after: formatTokens(estimate) })
        : t('compactTokenBefore', { before: formatTokens(before) }))
    : '';
  const anchors = Number(event?.continuityAnchors) > 0
    ? t('compactContinuityAnchors', { n: Number(event.continuityAnchors) })
    : '';
  const retryState = event?.retry;
  const retryCopy = retryState?.state === 'waiting'
    ? t('compactRetryWaiting', {
        attempt: retryState.attempt || 1,
        max: retryState.maxAttempts || '?',
        delay: formatElapsed(retryState.delayMs || 0),
      })
    : '';
  const isActive = event?.active === true;
  const isWaiting = !isActive && event?.awaitingFreshUsage === true;
  const elapsed = isActive ? compactionElapsed() : '';
  const primary = isActive
    ? t('compactWorking', { reason, retry, queued })
    : (isWaiting ? compactionStageCopy('awaiting_usage') : compactionStageCopy(event?.stage));
  const detail = isActive
    ? [compactionStageCopy(event?.stage), elapsed && t('compactElapsed', { elapsed }), tokenProgress, anchors, retryCopy]
    : [tokenProgress, anchors, queued];
  el.classList.toggle('compaction-awaiting', isWaiting);
  el.classList.toggle('compaction-done', !isActive && !isWaiting && !event?.error);
  el.classList.toggle('compaction-error', !isActive && !!event?.error);
  el.innerHTML = `
    <span class="${isActive ? 'compaction-spinner' : 'compaction-state-icon'}" aria-hidden="true">${isActive ? '⟳' : (event?.error ? '!' : '✓')}</span>
    <span class="compaction-copy">
      <span class="compaction-primary">${escapeHtml(primary)}</span>
      <span class="compaction-detail">${escapeHtml(detail.filter(Boolean).join(' · '))}</span>
    </span>`;
}

function handleCompactionStart(event) {
  let el = document.getElementById('compaction-indicator');
  if (!el) {
    el = document.createElement('div');
    el.className = 'system-message compaction-message';
    el.id = 'compaction-indicator';
    messagesContainer.appendChild(el);
  }
  el.classList.remove('compaction-done', 'compaction-error', 'compaction-awaiting');
  renderCompactionIndicator(el, event);
  messageRenderer.scrollToBottom();
}

function handleCompactionEnd(event) {
  const indicator = document.getElementById('compaction-indicator');
  if (indicator) {
    if (event?.error) {
      indicator.textContent = t('compactionFailed', { error: humanizeError(event.error) });
      indicator.classList.remove('compaction-done', 'compaction-awaiting');
      indicator.classList.add('compaction-error');
    } else {
      renderCompactionIndicator(indicator, event);
    }
  }
  stopCompactionVisualClock();
  lastInputTokens = 0;
  currentContextUsage = null;
  updateTokenUsage();
  hideCompactButton();
}

function closeTransientOverlaysForOutput() {
  closeCommandPalette();
  closeModelDropdown();
  closeThinkingMenu();
  closePlanModeMenu();
  if (contextViz) contextViz.classList.add('hidden');
  if (isMobile() && !sidebarEl.classList.contains('collapsed')) {
    sidebarEl.classList.add('collapsed');
    sidebarOverlay.classList.remove('visible');
  }
}

function handleAgentStart() {
  lastShownErrorKey = '';
  closeTransientOverlaysForOutput();
  state.setStreaming(true);
  setWorkPhase('starting');
  updateUI();
}

function handleAgentEnd(event) {
  const msgs = event?.messages || [];
  const last = [...msgs].reverse().find(m => m.role === 'assistant');
  if (last && last.stopReason !== 'aborted') {
    const failed = last.stopReason === 'error';
    announce({
      title: t(failed ? 'notifyErrorTitle' : 'notifyFinishedTitle'),
      body: failed ? String(last.errorMessage || '') : getMessageText(last).replace(/\s+/g, ' ').trim(),
      tag: 'tau-finished',
      kind: failed ? 'error' : 'finished',
    });
  }
  // The agent is idle: a good moment to tidy long-lived lists.
  setTimeout(sealOldMessages, 600);
  // message_end should arrive first, but agent_end is a final safety net after
  // reconnects or extension event loss.
  if (currentStreamingElement && last) handleMessageEnd(last);
  if (last && last.stopReason === 'error' && last.errorMessage) {
    discardEmptyStreamingBubble();
    showChatError(last.errorMessage);
  }
  if (event?.contextUsage) applyContextUsage(event.contextUsage);
  gitPanel.refresh();
  // Automatic compaction begins after agent_end. Keep the backend-authoritative
  // compaction phase if it has already arrived instead of flushing Web input.
  state.setStreaming(compactionState.active);
  setWorkPhase(compactionState.active ? 'compacting' : 'idle');
  currentStreamingElement = null;
  currentStreamingText = '';
  if (compactionState.active) updateUI();
  else {
    // Automatic compaction can be announced immediately after agent_end. Give
    // that lifecycle frame one task before releasing browser-only follow-ups.
    setTimeout(() => {
      if (!compactionState.active && !state.isStreaming) updateUI();
    }, 0);
  }

  // Notify via tab title if this page is not the active visible tab.
  if (!pageIsActive()) {
    unreadCount++;
    updateTabTitle();
  }
}

let currentStreamingThinking = '';
// Output waiting for the next animation frame, in arrival order, so reasoning
// that comes after some answer text is shown after it. Adjacent pieces of the
// same kind are merged.
let pendingSegments = [];
let streamingFrame = null;
// Separates reasoning that a server sends inline as <think>…</think>.
let inlineThink = null;
let inlineThinkClosed = false;

function queueSegment(kind, text = '') {
  const last = pendingSegments[pendingSegments.length - 1];
  if (text && last && last.kind === kind) last.text += text;
  else pendingSegments.push({ kind, text });
}
const pendingToolUpdates = new Map();
let toolUpdateFrame = null;

function flushStreamingDeltas() {
  if (streamingFrame !== null) {
    cancelAnimationFrame(streamingFrame);
    streamingFrame = null;
  }
  const segments = pendingSegments;
  pendingSegments = [];
  if (!currentStreamingElement || segments.length === 0) return;

  closeTransientOverlaysForOutput();
  for (const segment of segments) {
    if (segment.kind === 'thinking') {
      messageRenderer.appendStreamingThinking(currentStreamingElement, segment.text);
    } else if (segment.kind === 'thinking_start') {
      messageRenderer.startStreamingThinking(currentStreamingElement);
    } else if (segment.kind === 'thinking_end') {
      messageRenderer.finishStreamingThinking(currentStreamingElement);
    } else {
      // Answer text closes any reasoning block that is still running.
      messageRenderer.finishStreamingThinking(currentStreamingElement);
      messageRenderer.appendStreamingMessage(currentStreamingElement, segment.text);
    }
  }
  // One scroll calculation per animation frame instead of one per token.
  messageRenderer.scrollToBottom();
}

function scheduleStreamingFlush() {
  if (streamingFrame !== null) return;
  streamingFrame = requestAnimationFrame(flushStreamingDeltas);
}

function resetStreamingDeltas() {
  if (streamingFrame !== null) cancelAnimationFrame(streamingFrame);
  streamingFrame = null;
  pendingSegments = [];
  inlineThink = null;
  inlineThinkClosed = false;
}

function ensureStreamingMessage() {
  if (currentStreamingElement?.isConnected) return currentStreamingElement;
  resetStreamingDeltas();
  currentStreamingText = '';
  currentStreamingThinking = '';
  currentStreamingElement = messageRenderer.renderAssistantMessage({ content: '' }, true);
  return currentStreamingElement;
}

function handleMessageStart(message) {
  if (!message) return;
  if (message.role === 'assistant') {
    // A duplicate start can arrive around reconnect/snapshot recovery. Reuse an
    // active empty bubble rather than creating two copies of the same answer.
    ensureStreamingMessage();
  } else if (message.role === 'user') {
    // In mirror mode, user messages from TUI appear via events
    // Only render if we didn't just send this message ourselves
    if (!lastSentMessage || getMessageText(message) !== lastSentMessage) {
      const content = getMessageText(message);
      if (content) {
        messageRenderer.renderUserMessage({ content });
      }
    }
    lastSentMessage = null;
  }
}

function getMessageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    // Preserve every textual answer block in order. Thinking is rendered by
    // the dedicated thinking UI, while text blocks (including empty/late
    // blocks around tool calls) must never be silently replaced by a truthy
    // single-block shortcut.
    return message.content
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('');
  }
  return '';
}

function discardEmptyStreamingBubble() {
  if (!currentStreamingElement) return false;
  const hasContent = !!(currentStreamingText || currentStreamingThinking);
  if (!hasContent) {
    currentStreamingElement.remove();
    currentStreamingElement = null;
    resetStreamingDeltas();
    currentStreamingThinking = '';
    return true;
  }
  return false;
}

function handleMessageUpdate(event) {
  const { assistantMessageEvent } = event;
  if (!assistantMessageEvent) return;

  if (['thinking_start', 'thinking_delta', 'text_delta'].includes(assistantMessageEvent.type)) {
    // Reconnects can occur after message_start. Never discard later deltas just
    // because this tab did not observe the beginning of the response.
    ensureStreamingMessage();
    state.setStreaming(true);
  }

  if (assistantMessageEvent.type === 'error') {
    const err = assistantMessageEvent.error || {};
    if (err.stopReason === 'aborted') return;
    discardEmptyStreamingBubble();
    showChatError(err.errorMessage || err.message || t('errModelFail'));
    return;
  }

  if (assistantMessageEvent.type === 'thinking_start') {
    // Shown even when no readable reasoning follows (withheld or encrypted).
    queueSegment('thinking_start');
    setWorkPhase('thinking');
    scheduleStreamingFlush();
  } else if (assistantMessageEvent.type === 'thinking_delta') {
    const delta = assistantMessageEvent.delta || '';
    currentStreamingThinking += delta;
    queueSegment('thinking', delta);
    setWorkPhase('thinking');
    scheduleStreamingFlush();
  } else if (assistantMessageEvent.type === 'thinking_end') {
    // The timer stops when the reasoning stops, not when the answer starts.
    if (currentStreamingElement) {
      queueSegment('thinking_end');
      scheduleStreamingFlush();
    }
  } else if (assistantMessageEvent.type === 'text_delta') {
    const delta = assistantMessageEvent.delta || '';
    currentStreamingText += delta;
    inlineThink ||= createInlineThinkFilter();
    queueInlineThinkOutput(inlineThink.push(delta));
    scheduleStreamingFlush();
  }
}

function queueInlineThinkOutput(output) {
  if (output.thinking) {
    currentStreamingThinking += output.thinking;
    queueSegment('thinking', output.thinking);
    setWorkPhase('thinking');
  }
  if (inlineThink?.finishedThinking && !inlineThinkClosed) {
    inlineThinkClosed = true;
    queueSegment('thinking_end');
  }
  if (output.text) {
    queueSegment('text', output.text);
    setWorkPhase('writing');
  }
}

// Text the inline-reasoning filter was still holding when the message ended.
function settleInlineThink() {
  if (inlineThink) queueInlineThinkOutput(inlineThink.flush());
}

function handleMessageEnd(message) {
  if (message?.role === 'assistant' && message.stopReason === 'error' && message.errorMessage) {
    if (!discardEmptyStreamingBubble() && currentStreamingElement) {
      settleInlineThink();
      flushStreamingDeltas();
      messageRenderer.finalizeStreamingMessage(currentStreamingElement, message.usage || null, currentStreamingThinking);
      currentStreamingElement = null;
      currentStreamingThinking = '';
      resetStreamingDeltas();
    }
    showChatError(message.errorMessage);
    return;
  }

  const usage = message?.usage || null;
  if (message?.role === 'assistant') noteStepCost(message);
  if (currentStreamingElement) {
    settleInlineThink();
    flushStreamingDeltas();
    const finalText = getMessageText(message);
    if (finalText && finalText !== currentStreamingText) {
      // Some deltas may have been missed while the socket was reconnecting.
      // Replace the partial bubble with message_end's authoritative content.
      currentStreamingElement.remove();
      messageRenderer.renderAssistantMessage(message, false);
    } else {
      // Pass thinking content so finalize can render the thinking block.
      messageRenderer.finalizeStreamingMessage(currentStreamingElement, usage, currentStreamingThinking);
    }
    currentStreamingElement = null;
    currentStreamingThinking = '';
    resetStreamingDeltas();
  } else if (message?.role === 'assistant') {
    // Final events are authoritative. If this tab missed message_start and all
    // deltas while reconnecting, render the complete final message once.
    messageRenderer.renderAssistantMessage(message, false);
  } else {
    return;
  }

  // Track session cost and tokens.
  if (usage?.cost?.total) {
    sessionTotalCost += usage.cost.total;
  }
  if (usage?.input) {
    lastUsage = usage;
    if (!currentContextUsage) lastInputTokens = usage.input + (usage.cacheRead || 0);
  }
  updateCostDisplay();
  updateTokenUsage();
  showNewMessageBadge();
}

function handleToolExecutionStart(event) {
  const { toolCallId, toolName, args } = event;

  state.addToolExecution(toolCallId, {
    toolName,
    args,
    status: 'pending',
  });

  activeToolName = toolName || '';
  setWorkPhase('tool');
  toolCardRenderer.createToolCard(state.getToolExecution(toolCallId));
  applyStepCost(toolCallId);
}

function applyToolExecutionUpdate(toolCallId, partialResult) {
  if (!toolCallId) return;
  const output = formatToolOutput(partialResult);
  let tool = state.getToolExecution(toolCallId);
  // A slow/background tab may legitimately miss the start frame, or reconnect
  // while a tool is already streaming. Reconstruct a minimal card instead of
  // throwing and breaking all subsequent live updates.
  if (!tool) {
    state.addToolExecution(toolCallId, {
      toolName: 'tool',
      args: {},
      status: 'streaming',
      output,
    });
    tool = state.getToolExecution(toolCallId);
  } else {
    state.updateToolExecution(toolCallId, { status: 'streaming', output });
    tool = state.getToolExecution(toolCallId);
  }
  if (tool) toolCardRenderer.updateToolCard(tool);
}

function flushToolExecutionUpdates() {
  toolUpdateFrame = null;
  const updates = [...pendingToolUpdates.entries()];
  pendingToolUpdates.clear();
  for (const [toolCallId, partialResult] of updates) {
    applyToolExecutionUpdate(toolCallId, partialResult);
  }
}

function handleToolExecutionUpdate(event) {
  const { toolCallId, partialResult } = event;
  if (!toolCallId) return;
  pendingToolUpdates.set(toolCallId, partialResult);
  if (toolUpdateFrame === null) {
    toolUpdateFrame = requestAnimationFrame(flushToolExecutionUpdates);
  }
}

function handleToolExecutionEnd(event) {
  const { toolCallId, result, isError } = event;
  if (!toolCallId) return;
  if (!state.getToolExecution(toolCallId)) {
    // End events are authoritative; reconstruct a card if this tab connected
    // after the corresponding start/update frames.
    state.addToolExecution(toolCallId, {
      toolName: event.toolName || 'tool',
      args: event.args || {},
      status: 'pending',
    });
    toolCardRenderer.createToolCard(state.getToolExecution(toolCallId));
  applyStepCost(toolCallId);
  }
  if (pendingToolUpdates.has(toolCallId)) {
    const partial = pendingToolUpdates.get(toolCallId);
    pendingToolUpdates.delete(toolCallId);
    applyToolExecutionUpdate(toolCallId, partial);
  }
  const output = formatToolOutput(result);

  state.updateToolExecution(toolCallId, {
    status: isError ? 'error' : 'complete',
    output,
    isError,
  });

  toolCardRenderer.finalizeToolCard(toolCallId, result, isError);
  if (state.isStreaming) setWorkPhase(currentStreamingText ? 'writing' : 'starting');
}

let localDialogSequence = 0;
const localDialogResolvers = new Map();

function requestInlineDialog(method, options = {}) {
  const id = `tau-local-dialog-${++localDialogSequence}`;
  return new Promise((resolve) => {
    localDialogResolvers.set(id, resolve);
    const request = { id, method, ...options };
    if (method === 'confirm') dialogHandler.showConfirm(request);
    else if (method === 'input') dialogHandler.showInput(request);
    else if (method === 'editor') dialogHandler.showEditor(request);
    else if (method === 'select') dialogHandler.showSelect(request);
    else {
      localDialogResolvers.delete(id);
      resolve({ cancelled: true });
    }
  });
}

// What extensions show: their questions and cards go into the conversation,
// widgets, statuses and side cards into a panel. The module loads with the
// first of them.
let extensionSurfaceLoading = null;
function extensionSurface() {
  if (!extensionSurfaceLoading) {
    extensionSurfaceLoading = import('./extension-cards.js').then(({ createExtensionSurface }) => createExtensionSurface({
      mount: (node) => { messageRenderer.mountHistoryNode(node); },
      respond: (id, answer) => wsClient.send({ type: 'extension_ui_response', id, ...answer }),
      answerCard: async (cardId, value) => !!(await rpcCommand({ type: 'card_response', cardId, value }))?.success,
      panel: document.getElementById('ext-panel'),
      toggle: document.getElementById('ext-panel-toggle'),
      badge: document.getElementById('ext-panel-badge'),
      // A question needs to be seen: bring it into view.
      onAttention: (node) => { messageRenderer.container.querySelector('.welcome')?.remove(); node.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); },
    }));
  }
  return extensionSurfaceLoading;
}

// After a snapshot: the cards extensions have open (none, nearly always),
// and those that sit in the conversation go back in once it is redrawn.
function syncExtensionCards(cards) {
  if (!Array.isArray(cards)) return;
  if (cards.length === 0 && !extensionSurfaceLoading) return;
  void extensionSurface().then((surface) => { surface.syncCards(cards); surface.remount(); });
}

function handleExtensionUIRequest(event) {
  const isQuestion = event.method === 'select' || event.method === 'confirm' || event.method === 'input' || event.method === 'editor';
  if (isQuestion) announce({ title: t('notifyDialogTitle'), body: String(event.title || event.message || ''), tag: 'tau-dialog', kind: 'question' });
  switch (event.method) {
    case 'select':
    case 'confirm':
    case 'input':
    case 'editor':
      void extensionSurface().then((surface) => surface.question(event));
      break;
    case 'notify':
      dialogHandler.showNotification(event);
      break;
    case 'setWidget':
      void extensionSurface().then((surface) => surface.widget(event));
      break;
    case 'setStatus':
      void extensionSurface().then((surface) => surface.status(event));
      break;
    case 'setTitle':
      // The terminal title an extension asks for becomes the tab's.
      originalTitle = String(event.title || '').trim() || t('title');
      updateTabTitle();
      break;
    case 'set_editor_text':
      if (typeof event.text === 'string') fillComposer(event.text);
      break;
    default:
      console.warn('[App] Unknown extension UI method:', event.method);
  }
}

function formatToolOutput(result) {
  if (!result) return '';

  if (result.content && Array.isArray(result.content)) {
    return result.content
      .map((block) => {
        if (block.type === 'text') return block.text;
        return JSON.stringify(block);
      })
      .join('\n');
  }

  return JSON.stringify(result, null, 2);
}

// ═══════════════════════════════════════
// Input handling — textarea with auto-resize
// ═══════════════════════════════════════

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage();
});

// "/" commands and "@" file mentions. Registered before the Enter handler so
// an open suggestion list takes the key.
const composerAutocomplete = attachComposerAutocomplete(messageInput, {
  anchor: chatForm,
  // "#": attach another session as context for the message being written.
  sessions: {
    search: async (query) => {
      const needle = query.toLowerCase();
      const found = [];
      for (const project of sidebar?.projects || []) {
        for (const session of project.sessions || []) {
          if (!session.filePath || session.filePath === mirrorActiveSessionFile) continue;
          const title = session.name || session.firstMessage || '';
          if (!title || (needle && !title.toLowerCase().includes(needle))) continue;
          found.push({ label: title.replace(/\s+/g, ' ').slice(0, 90), detail: [projectLabel(project), sidebar.formatTime(session.timestamp)].filter(Boolean).join(' · '), filePath: session.filePath, time: Date.parse(session.timestamp) || 0 });
        }
      }
      return found.sort((a, b) => b.time - a.time).slice(0, 30);
    },
    pick: (item) => addSessionReference({ filePath: item.filePath, name: item.label }),
  },
});

function projectLabel(project) {
  const full = String(project?.path || project?.dirName || '');
  return full.split(/[\\/]/).filter(Boolean).pop() || '';
}

messageInput.addEventListener('keydown', (e) => {
  // Enter sends, Shift+Enter inserts newline
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
});

// Auto-resize textarea
messageInput.addEventListener('input', () => {
  messageInput.style.height = 'auto';
  messageInput.style.height = Math.min(messageInput.scrollHeight, 200) + 'px';
});

// ═══════════════════════════════════════
// Attachments (images + file browser paths)
// ═══════════════════════════════════════

const attachBtn = document.getElementById('attach-btn');
const imageInput = document.getElementById('image-input');
const imagePreviews = document.getElementById('image-previews');

let pendingImages = [];     // { data: base64, mimeType }
let pendingSessionRefs = []; // { filePath, name } — other sessions attached with "#"
const MAX_SESSION_REFS = 5;

function addSessionReference(reference) {
  if (pendingSessionRefs.some((item) => item.filePath === reference.filePath)) return;
  if (pendingSessionRefs.length >= MAX_SESSION_REFS) { showToast(t('refTooMany', { n: MAX_SESSION_REFS }), 'info', 3200); return; }
  pendingSessionRefs.push(reference);
  renderAttachmentPreviews();
}
let pendingFilePaths = [];  // { path, name, ext } — from file browser (populated by callback above)

const MAX_IMAGE_DIM = 2048;
const VALID_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico']);

function getFileChipIcon(name) {
  return getFileIcon(name || 'file', false);
}

function processImageFile(file) {
  return new Promise((resolve, reject) => {
    const mimeType = VALID_MIME_TYPES.includes(file.type) ? file.type : 'image/png';

    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM) {
          const scale = MAX_IMAGE_DIM / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);

        const outputMime = (mimeType === 'image/jpeg') ? 'image/jpeg' : 'image/png';
        const quality = (outputMime === 'image/jpeg') ? 0.85 : undefined;
        const dataUrl = canvas.toDataURL(outputMime, quality);
        const base64 = dataUrl.split(',')[1];
        if (!base64) { reject(new Error('Failed to encode image')); return; }
        resolve({ data: base64, mimeType: outputMime });
      };
      img.onerror = () => reject(new Error('Failed to decode image'));
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function addAttachments(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      pendingImages.push(await processImageFile(file));
    } catch (e) {
      console.error('[Tau] Image processing failed:', e);
    }
  }
  renderAttachmentPreviews();
}

attachBtn.addEventListener('click', () => imageInput.click());

imageInput.addEventListener('change', () => {
  addAttachments(imageInput.files);
  imageInput.value = '';
});

// Drag & drop on input
messageInput.addEventListener('dragover', (e) => { e.preventDefault(); });
messageInput.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files.length > 0) addAttachments(e.dataTransfer.files);
});

// Paste images
messageInput.addEventListener('paste', (e) => {
  const files = [];
  for (const item of e.clipboardData.items) {
    if (!item.type.startsWith('image/')) continue;
    files.push(item.getAsFile());
  }
  if (files.length) addAttachments(files);
});

function makeRemoveBtn(onClick) {
  const btn = document.createElement('button');
  btn.className = 'image-preview-remove';
  btn.setAttribute('aria-label', 'Remove');
  btn.textContent = '✕';
  btn.addEventListener('click', onClick);
  return btn;
}

function renderAttachmentPreviews() {
  imagePreviews.innerHTML = '';
  const hasAny = pendingImages.length > 0 || pendingFilePaths.length > 0 || pendingSessionRefs.length > 0;
  if (!hasAny) { imagePreviews.classList.add('hidden'); return; }
  imagePreviews.classList.remove('hidden');

  // Sessions attached with "#"
  pendingSessionRefs.forEach((reference, i) => {
    const el = document.createElement('div');
    el.className = 'image-preview file-chip session-chip';
    el.title = t('refChipTitle', { name: reference.name });
    const icon = document.createElement('span');
    icon.className = 'file-chip-icon';
    icon.textContent = '#';
    const label = document.createElement('span');
    label.className = 'file-chip-name';
    label.textContent = reference.name;
    el.append(icon, label, makeRemoveBtn(() => { pendingSessionRefs.splice(i, 1); renderAttachmentPreviews(); }));
    imagePreviews.appendChild(el);
  });

  // Binary image chips
  pendingImages.forEach((img, i) => {
    const el = document.createElement('div');
    el.className = 'image-preview';
    const thumb = document.createElement('img');
    thumb.src = `data:${img.mimeType};base64,${img.data}`;
    el.appendChild(thumb);
    el.appendChild(makeRemoveBtn(() => { pendingImages.splice(i, 1); renderAttachmentPreviews(); }));
    imagePreviews.appendChild(el);
  });

  // File browser path chips
  pendingFilePaths.forEach((fp, i) => {
    const el = document.createElement('div');
    const removeBtn = makeRemoveBtn(() => {
      const withSpace = fp.path + ' ';
      messageInput.value = messageInput.value.includes(withSpace)
        ? messageInput.value.replace(withSpace, '')
        : messageInput.value.replace(fp.path, '');
      messageInput.dispatchEvent(new Event('input'));
      pendingFilePaths.splice(i, 1);
      renderAttachmentPreviews();
    });

    if (IMAGE_EXTS.has(fp.ext)) {
      el.className = 'image-preview';
      el.title = fp.path;
      const thumb = document.createElement('img');
      thumb.style.cssText = 'width:100%;height:100%;object-fit:cover';
      thumb.src = withBase(`/api/file/preview?path=${encodeURIComponent(fp.path)}`);
      thumb.onerror = () => {
        el.classList.add('file-chip');
        thumb.remove();
        const icon = document.createElement('span');
        icon.className = 'file-chip-icon';
        icon.textContent = getFileChipIcon(fp.name);
        const label = document.createElement('span');
        label.className = 'file-chip-name';
        label.textContent = fp.name;
        el.insertBefore(label, removeBtn);
        el.insertBefore(icon, label);
      };
      el.appendChild(thumb);
    } else {
      el.className = 'image-preview file-chip';
      el.title = fp.path;
      const icon = document.createElement('span');
      icon.className = 'file-chip-icon';
      icon.textContent = getFileChipIcon(fp.ext);
      const label = document.createElement('span');
      label.className = 'file-chip-name';
      label.textContent = fp.name;
      el.appendChild(icon);
      el.appendChild(label);
    }

    el.appendChild(removeBtn);
    imagePreviews.appendChild(el);
  });
}

// ═══════════════════════════════════════
// Send message (with images)
// ═══════════════════════════════════════

let messageQueue = [];

function nextClientMessageId() {
  clientMessageSequence += 1;
  return `web-${Date.now().toString(36)}-${clientMessageSequence.toString(36)}`;
}

function queueLocalMessage(cmd, queue = 'stream') {
  if (!messageQueue.some(item => item.clientMessageId === cmd.clientMessageId)) {
    messageQueue.push({ ...cmd, queue, status: 'queued' });
  }
  renderQueuedMessages();
}

async function submitPrompt(cmd, { render = true } = {}) {
  if (render) {
    for (const node of messagesContainer.querySelectorAll('.branch-switch.ahead')) node.remove();
    for (const reference of cmd.references || []) messageRenderer.mountHistoryNode(renderSessionReference({ details: { name: reference.name } }));
    messageRenderer.renderUserMessage({ content: cmd.message, images: cmd.images });
  }
  const data = await rpcCommand(cmd);
  if (!data?.success) {
    if (render) showChatError(data?.error || t('messageSendFailed'));
    return false;
  }
  if (data.data?.queued) {
    queueLocalMessage({ ...cmd, clientMessageId: data.data.messageId || cmd.clientMessageId }, 'compaction');
    showToast(t('messageQueuedForCompaction'), 'info', 2600);
  }
  return true;
}

function sendMessage() {
  const message = messageInput.value.trim();
  if (!message && pendingImages.length === 0) {
    // An attached session is context for a request, not a request.
    if (pendingSessionRefs.length > 0) showToast(t('refNeedsText'), 'info', 3200);
    return;
  }

  messageInput.value = '';
  messageInput.style.height = 'auto';

  const cmd = { type: 'prompt', clientMessageId: nextClientMessageId(), message: message || '(see attached image)' };

  if (pendingImages.length > 0) {
    cmd.images = pendingImages.map(img => {
      console.log(`[Tau] Sending image: mimeType=${img.mimeType}, dataLen=${img.data?.length}`);
      return { type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' };
    });
    pendingImages = [];
  }

  if (pendingSessionRefs.length > 0) {
    cmd.references = pendingSessionRefs.map((reference) => ({ filePath: reference.filePath, name: reference.name }));
    pendingSessionRefs = [];
  }

  pendingFilePaths = [];
  renderAttachmentPreviews();

  if (compactionState.active) {
    // Send immediately to the server-owned compaction queue. Unlike the old
    // browser-only queue, this survives a socket reconnect and is acknowledged.
    lastSentMessage = message;
    void submitPrompt(cmd).then(ok => { if (!ok && lastSentMessage === message) lastSentMessage = null; });
    return;
  }

  if (state.isStreaming) {
    // What happens to a message sent while Pi is answering is a setting:
    // wait here until the answer is done (the default), or hand it to Pi
    // right away, to steer the current turn or to follow it.
    const mode = busySendMode();
    if (mode === 'queue') {
      queueLocalMessage(cmd, 'stream');
      lastSentMessage = message;
      return;
    }
    cmd.streamingBehavior = mode;
  }

  lastSentMessage = message;
  void submitPrompt(cmd).then(ok => { if (!ok && lastSentMessage === message) lastSentMessage = null; });
}

function busySendMode() {
  try {
    const stored = localStorage.getItem('tau-busy-send');
    return stored === 'steer' || stored === 'followUp' ? stored : 'queue';
  } catch { return 'queue'; }
}

const queuedMessagesEl = document.getElementById('queued-messages');

function renderQueuedMessages() {
  queuedMessagesEl.innerHTML = '';
  if (messageQueue.length === 0) {
    queuedMessagesEl.classList.add('hidden');
    requestAnimationFrame(updateInputDockHeight);
    return;
  }
  queuedMessagesEl.classList.remove('hidden');
  messageQueue.forEach((cmd, i) => {
    const el = document.createElement('div');
    el.className = `queued-msg${cmd.status === 'failed' ? ' failed' : ''}`;
    const label = cmd.status === 'failed'
      ? t('queueFailed')
      : cmd.queue === 'compaction' ? t('queueCompaction') : t('queueWaiting');
    el.innerHTML = `
      <span class="queued-msg-label">${escapeHtml(label)}</span>
      <span class="queued-msg-text">${escapeHtml(cmd.message)}</span>
      <button class="queued-msg-cancel" title="${escapeHtml(t('queueRemove'))}">×</button>
    `;
    el.querySelector('.queued-msg-cancel').addEventListener('click', () => {
      // Server-owned compaction messages may already be accepted. Removing the
      // local chip only hides its status; it does not pretend to cancel delivery.
      messageQueue.splice(i, 1);
      renderQueuedMessages();
    });
    queuedMessagesEl.appendChild(el);
  });
  requestAnimationFrame(updateInputDockHeight);
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text == null ? '' : String(text);
  return div.innerHTML;
}

function markQueuedMessageDelivered(id) {
  const index = messageQueue.findIndex(cmd => cmd.clientMessageId === id);
  if (index >= 0) messageQueue.splice(index, 1);
  renderQueuedMessages();
}

function markQueuedMessageFailed(id, error) {
  const item = messageQueue.find(cmd => cmd.clientMessageId === id);
  if (item) {
    item.status = 'failed';
    item.error = error || t('messageSendFailed');
  }
  renderQueuedMessages();
  showChatError(error || t('messageSendFailed'));
}

function flushQueue() {
  if (compactionState.active || state.isStreaming) return;
  const index = messageQueue.findIndex(cmd => cmd.queue !== 'compaction' && cmd.status !== 'failed');
  if (index < 0) return;
  const [cmd] = messageQueue.splice(index, 1);
  renderQueuedMessages();
  lastSentMessage = cmd.message;
  void submitPrompt(cmd).then(ok => { if (!ok && lastSentMessage === cmd.message) lastSentMessage = null; });
}

abortBtn.addEventListener('click', () => {
  wsClient.send({ type: 'abort' });
  showToast(t('stoppedGen'), 'info', 1800);
  // Keep showing busy until Pi confirms agent_end/work_state. Treating the
  // click itself as idle caused a false idle window while cancellation settled.
});

// ═══════════════════════════════════════
// Command Palette
// ═══════════════════════════════════════

const commandBtn = document.getElementById('command-btn');
const commandPalette = document.getElementById('command-palette');
const commandPaletteOverlay = document.getElementById('command-palette-overlay');
const commandList = document.getElementById('command-list');

const commands = [
  { icon: '🗜️', get label() { return t('cmdCompact'); }, get desc() { return t('cmdCompactDesc'); }, action: () => rpcCommand({ type: 'compact' }, t('workCompacting')) },
  { icon: '📋', get label() { return t('cmdExport'); }, get desc() { return t('cmdExportDesc'); }, action: () => rpcExportHtml() },
  { icon: '📊', get label() { return t('cmdStats'); }, get desc() { return t('cmdStatsDesc'); }, action: () => showSessionStats() },
  { icon: '🌿', get label() { return t('forkAction'); }, get desc() { return t('forkActionDesc'); }, action: () => forkSession() },
  { icon: '🔀', get label() { return t('gitChangesAction'); }, get desc() { return t('gitChangesActionDesc'); }, action: () => gitPanel.open() },
  { icon: '⬇️', get label() { return t('cmdExpand'); }, get desc() { return t('cmdExpandDesc'); }, action: () => toolCardRenderer.expandAll() },
  { icon: '⬆️', get label() { return t('cmdCollapse'); }, get desc() { return t('cmdCollapseDesc'); }, action: () => toolCardRenderer.collapseAll() },
];

function openCommandPalette() {
  commandList.innerHTML = '';
  commands.forEach(cmd => {
    const el = document.createElement('div');
    el.className = 'command-item';
    el.innerHTML = `
      <div class="command-icon">${cmd.icon}</div>
      <div>
        <div class="command-label">${cmd.label}</div>
        <div class="command-desc">${cmd.desc}</div>
      </div>
    `;
    el.addEventListener('click', () => {
      closeCommandPalette();
      cmd.action();
    });
    commandList.appendChild(el);
  });
  commandPalette.classList.remove('hidden');
  commandPaletteOverlay.classList.remove('hidden');
}

function closeCommandPalette() {
  commandPalette.classList.add('hidden');
  commandPaletteOverlay.classList.add('hidden');
}

commandBtn.addEventListener('click', openCommandPalette);
commandPaletteOverlay.addEventListener('click', closeCommandPalette);

async function rpcCommand(cmd, statusMsg) {
  try {
    if (statusMsg) showToast(statusMsg, 'loading', 1800);
    const resp = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data.success) showToast(humanizeError(data.error), 'error', 4500);
    return data;
  } catch (error) {
    const message = humanizeError(error);
    showToast(message, 'error', 4500);
    return { success: false, error: message };
  }
}

async function refreshContextUsageAfterCompaction(expectedOperationId) {
  // The completion frame normally carries estimatedTokensAfter. Pull state
  // again after Pi has released the compaction lock so delayed/missed frames
  // cannot leave the browser on the pre-compaction value.
  const requestSequence = ++contextRefreshSequence;
  const expectedSessionFile = mirrorActiveSessionFile;
  await new Promise(resolve => setTimeout(resolve, 120));
  const result = await rpcCommand({ type: 'get_state' });
  if (!result?.success || requestSequence !== contextRefreshSequence) return;
  if (expectedSessionFile !== mirrorActiveSessionFile) return;
  if (expectedOperationId && Number(compactionState.operationId) !== Number(expectedOperationId)) return;
  const data = result.data || {};
  if (data.sessionFile && expectedSessionFile && data.sessionFile !== expectedSessionFile) return;
  if (data.compactionState) applyCompactionState(data.compactionState, false);
  if (data.contextUsage) applyContextUsage(data.contextUsage);
  else if (data.sessionFile) clearContextUsage();
  updateTokenUsage();
}

async function rpcExportHtml() {
  const data = await rpcCommand({ type: 'export_html' }, t('exporting'));
  if (data?.success && data.data?.path) {
    showToast(t('exported'), 'success', 2600);
  }
}

async function showSessionStats() {
  const data = await rpcCommand({ type: 'get_session_stats' }, t('readingStats'));
  if (data?.success && data.data) {
    const s = data.data;
    const lines = [
      `📊 ${t('statsTitle')}`,
      t('statsMessages', { total: s.totalMessages, user: s.userMessages, assistant: s.assistantMessages }),
      t('statsTools', { n: s.toolCalls }),
    ];
    if (s.tokens) {
      lines.push(t('statsContext', { k: (s.tokens.input / 1000).toFixed(1) }));
    }
    messageRenderer.renderSystemMessage(lines.join('\n'));
  }
}

// ═══════════════════════════════════════
// Model Picker
// ═══════════════════════════════════════

const modelDropdown = document.getElementById('model-dropdown');
const modelDropdownBtn = document.getElementById('model-dropdown-btn');
const modelDropdownLabel = document.getElementById('model-dropdown-label');
const modelDropdownKicker = document.getElementById('model-dropdown-kicker');
const modelDropdownMenu = document.getElementById('model-dropdown-menu');
const modelRefreshBtn = document.getElementById('model-refresh-btn');
const thinkingControl = document.getElementById('thinking-control');
const thinkingBtn = document.getElementById('thinking-btn');
const thinkingMenu = document.getElementById('thinking-menu');

let currentModelId = '';
let currentModelProvider = '';
let availableModels = [];
let modelMetadataMode = 'pi-only';
let relayProviders = [];
let relayBackendReady = false;
let modelMenuNotice = null;
let currentThinkingLevel = 'off';
let tokenSaverEnabled = false;
const BUILTIN_MODEL_PROVIDERS = new Set([
  'openai', 'anthropic', 'google', 'google-gemini', 'google-generative-ai',
  'google-vertex', 'amazon-bedrock', 'azure', 'azure-openai', 'groq',
  'mistral', 'openrouter', 'xai', 'grok', 'cerebras', 'github-copilot',
  'opencode', 'cloudflare', 'vercel', 'together', 'fireworks',
]);

function inferRelaysFromModels() {
  const byProvider = new Map();
  for (const model of availableModels) {
    const id = model.provider || '';
    if (!id || BUILTIN_MODEL_PROVIDERS.has(id)) continue;
    if (!byProvider.has(id)) {
      byProvider.set(id, {
        id,
        name: formatProvider(id),
        baseUrl: model.baseUrl || '',
        api: model.api || 'openai-completions',
        apiKeySet: true,
        modelCount: 0,
        sampleModels: [],
        inferred: true,
      });
    }
    const row = byProvider.get(id);
    row.modelCount += 1;
    if (row.sampleModels.length < 4 && model.id) row.sampleModels.push(model.id);
  }
  return [...byProvider.values()];
}

function getManageableRelays() {
  const map = new Map();
  for (const item of inferRelaysFromModels()) map.set(item.id, item);
  for (const item of relayProviders) {
    const prev = map.get(item.id) || {};
    map.set(item.id, {
      ...prev,
      ...item,
      name: item.name || prev.name || item.id,
      modelCount: item.modelCount || prev.modelCount || 0,
      sampleModels: item.sampleModels?.length ? item.sampleModels : prev.sampleModels,
      inferred: false,
    });
  }
  return [...map.values()].sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
}

const THINKING_LEVELS = thinkingLevels;
const THINKING_LEVEL_DISPLAY = {
  off: 'OFF',
  minimal: 'MIN',
  low: 'LOW',
  medium: 'MED',
  high: 'HIGH',
  xhigh: 'XHIGH',
  max: 'MAX',
};

function thinkingLevelDisplay(level) {
  return THINKING_LEVEL_DISPLAY[level] || String(level || 'OFF').toUpperCase();
}

const MODEL_LABELS = {
  'OAI/gpt-5.6-sol-thinking-none': 'GPT-5.6 Sol · 直答',
  'OAI/gpt-5.6-sol': 'GPT-5.6 Sol',
  'OAI/gpt-5.6-sol-wm': 'GPT-5.6 Sol WM',
  'OAI/gpt-5.6-luna': 'GPT-5.6 Luna',
  'ds/deepseek-v4-flash': 'DeepSeek V4 Flash',
  'ds/deepseek-v4-pro': 'DeepSeek V4 Pro',
  'glm-5-2': 'GLM-5.2',
};

const MODEL_HINTS = {
  'OAI/gpt-5.6-sol-thinking-none': '不启用思考，响应更直接',
  'OAI/gpt-5.6-sol': '通用主力模型',
  'OAI/gpt-5.6-sol-wm': 'Sol 的 WM 版本',
  'OAI/gpt-5.6-luna': 'Luna 版本',
  'ds/deepseek-v4-flash': '百万上下文，速度优先',
  'ds/deepseek-v4-pro': '百万上下文，深度任务',
  'glm-5-2': '百万上下文',
};

function getModelKey(model) {
  return `${model?.provider || ''}\x1e${model?.id || ''}`;
}

function getCurrentModelKey() {
  return `${currentModelProvider}\x1e${currentModelId}`;
}

function getCurrentModel() {
  return availableModels.find(model => getModelKey(model) === getCurrentModelKey());
}

function formatProvider(provider) {
  const names = {
    'ccswitch-cl': 'CC Switch · cl',
    'newapi-zhyxulei': 'NewAPI',
    'tavern-openai': 'Tavern',
    'newapi-futureppo': 'FuturePPO',
  };
  const relay = relayProviders.find(item => item.id === provider);
  return names[provider] || relay?.name || provider || t('unknownProvider');
}

function formatModelName(model) {
  if (!model) return t('unknownModel');
  if (MODEL_LABELS[model.id]) return MODEL_LABELS[model.id];
  const name = model.name && model.name !== model.id ? model.name : model.id;
  return String(name || t('unknownModel')).replace(/^CC Switch CL\s*[·•-]\s*/i, '');
}

function formatContextSize(value) {
  if (!value) return '';
  if (value >= 1000000) return `${(value / 1000000).toFixed(value % 1000000 ? 1 : 0)}M`;
  return `${Math.round(value / 1000)}K`;
}

function contextSourceCopy(model) {
  if (model?.contextSource === 'custom') {
    return { short: t('ctxCustom'), detail: t('ctxCustomDetail') };
  }
  if (model?.contextSource === 'provider') {
    return { short: t('ctxProvider'), detail: t('ctxProviderDetail') };
  }
  if (model?.contextSource === 'official') {
    return { short: t('ctxOfficial'), detail: t('ctxOfficialDetail') };
  }
  if (model?.contextSource === 'config') {
    return { short: t('ctxConfig'), detail: t('ctxConfigDetail') };
  }
  if (model?.contextSource === 'runtime') {
    return { short: t('ctxRuntime'), detail: t('ctxRuntimeDetail') };
  }
  if (model?.contextSource === 'unknown-error') {
    return { short: t('ctxUnknown'), detail: t('ctxUnknownErr') };
  }
  if (model?.contextSource === 'unknown') {
    return { short: t('ctxUnknown'), detail: t('ctxUnknownDetail') };
  }
  return { short: t('ctxPi'), detail: t('ctxPiDetail') };
}

function applyContextWindow(model) {
  contextWindowSize = model?.contextWindow || 0;
  contextWindowSource = model?.contextSource || (model?.contextWindow ? 'pi-registry' : 'unknown');
  // A live Pi estimate is authoritative for the active conversation. Model
  // metadata is only the fallback used before Pi sends that estimate.
  if (currentContextUsage && Number(currentContextUsage.contextWindow) > 0) {
    contextWindowSize = Number(currentContextUsage.contextWindow);
  }
  updateTokenUsage();
}

function resetConversationMetrics() {
  sessionTotalCost = 0;
  clearContextUsage();
  contextWindowSize = 0;
  contextWindowSource = 'unknown';
  updateCostDisplay();
  updateTokenUsage();
}

function updateThinkingBtn() {
  const model = getCurrentModel();
  const unsupported = model?.reasoning === false;
  const level = THINKING_LEVELS().find(item => item.id === currentThinkingLevel) || THINKING_LEVELS()[0];
  const levelCode = unsupported ? 'N/A' : thinkingLevelDisplay(level.id);
  thinkingBtn.innerHTML = `<span class="thinking-tag-prefix">THINK</span><strong class="thinking-tag-level">${levelCode}</strong>`;
  thinkingBtn.dataset.level = unsupported ? 'na' : level.id;
  thinkingBtn.classList.toggle('off', currentThinkingLevel === 'off' || unsupported);
  thinkingBtn.classList.toggle('unavailable', unsupported);
  thinkingBtn.title = unsupported ? t('thinkTitleNA') : t('thinkTitle', { label: `${levelCode} · ${level.label}` });
  thinkingBtn.setAttribute('aria-label', unsupported ? t('thinkTitleNA') : t('thinkTitle', { label: levelCode }));
  thinkingBtn.setAttribute('aria-disabled', String(unsupported));
}

let modelInfoInflight = null;
let modelSelectionRevision = 0;
let modelSelectionRequestRevision = 0;

async function fetchModelInfo(options = {}) {
  if (modelInfoInflight && !options.refreshProviderMetadata) return modelInfoInflight;
  const task = loadModelInfo(options);
  modelInfoInflight = task;
  try {
    return await task;
  } finally {
    if (modelInfoInflight === task) modelInfoInflight = null;
  }
}

async function loadModelInfo(options = {}) {
  const selectionRevisionAtStart = modelSelectionRevision;
  try {
    const needProviders = options.refreshProviderMetadata === true || options.includeProviders === true;
    const [modelsResp, stateResp, providersResp] = await Promise.all([
      fetch('/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'get_available_models',
          refreshProviderMetadata: options.refreshProviderMetadata === true,
        }),
      }),
      fetch('/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'get_state' }) }),
      needProviders
        ? fetch('/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'get_providers' }) }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!modelsResp.ok || !stateResp.ok) throw new Error('Failed to fetch models');
    const modelsData = await modelsResp.json();
    const stateData = await stateResp.json();
    if (providersResp && providersResp.ok) {
      try {
        const providersData = await providersResp.json();
        if (providersData?.success && Array.isArray(providersData.data?.providers)) {
          relayProviders = providersData.data.providers;
          relayBackendReady = true;
        } else {
          relayBackendReady = false;
        }
      } catch {}
    }

    if (modelsData.success && Array.isArray(modelsData.data?.models)) {
      availableModels = modelsData.data.models;
      modelMetadataMode = modelsData.data.metadataMode || 'pi-only';
    }
    // A model selection may complete while these parallel requests are in
    // flight. Never let an older state response roll the picker back.
    if (selectionRevisionAtStart === modelSelectionRevision) {
      if (stateData.success && stateData.data?.model) {
        currentModelId = stateData.data.model.id || '';
        currentModelProvider = stateData.data.model.provider || '';
      }
      if (stateData.success && stateData.data?.thinkingLevel) {
        currentThinkingLevel = stateData.data.thinkingLevel;
      }
    }
    if (stateData.success && stateData.data?.planMode) {
      applyPlanModeState(stateData.data.planMode);
    }
    if (stateData.success && stateData.data?.contextUsage) {
      applyContextUsage(stateData.data.contextUsage);
    }

    const model = getCurrentModel();
    applyContextWindow(model);
    updateModelLabel();
    updateThinkingBtn();

    if (options.showStatus) {
      const customCount = availableModels.filter(model => model.contextSource === 'custom').length;
      const liveCount = availableModels.filter(model => model.contextSource === 'provider').length;
      const officialCount = availableModels.filter(model => model.contextSource === 'official').length;
      const unknownCount = availableModels.filter(model => String(model.contextSource || '').startsWith('unknown')).length;
      const detail = customCount || liveCount || officialCount || unknownCount
        ? t('modelsLive', { custom: customCount, live: liveCount, official: officialCount, unknown: unknownCount })
        : '';
      showToast(t('modelsLoaded', { n: availableModels.length, detail }), 'success', 3600);
    }
  } catch (error) {
    if (options.showStatus) showToast(t('modelsLoadFail'), 'error', 4200);
  }
}

function handleModelSelect(event) {
  const model = event?.model;
  if (!model || !model.id) return;
  modelSelectionRevision++;
  const previousKey = getModelKey({ provider: currentModelProvider, id: currentModelId });
  currentModelId = model.id;
  currentModelProvider = model.provider || '';
  if (event.thinkingLevel) currentThinkingLevel = event.thinkingLevel;
  // Keep the browser's model metadata in sync when the TUI changes model.
  const next = availableModels.find(item => getModelKey(item) === getModelKey(model));
  if (next) Object.assign(next, model);
  else availableModels.push(model);
  applyContextWindow(next || model);
  if (event.contextUsage) applyContextUsage(event.contextUsage);
  updateModelLabel();
  updateThinkingBtn();
  // A model_select event can arrive during streaming. Repaint an already-open
  // picker instead of leaving it closed after the state update.
  if (modelDropdownMenu && !modelDropdownMenu.classList.contains('hidden')) {
    openModelDropdown();
  }
  if (thinkingMenu && !thinkingMenu.classList.contains('hidden')) {
    openThinkingMenu();
  }
  if (previousKey !== getModelKey(model) && modelDropdownMenu && !modelDropdownMenu.classList.contains('hidden')) {
    openModelDropdown();
  }
}

function updateModelLabel() {
  const model = getCurrentModel();
  const modelName = model ? formatModelName(model) : (currentModelId || t('pickModel'));
  const provider = currentModelProvider ? formatProvider(currentModelProvider) : t('model');
  if (modelDropdownLabel) modelDropdownLabel.textContent = modelName;
  if (modelDropdownKicker) modelDropdownKicker.textContent = provider;
  if (modelDropdownBtn) {
    modelDropdownBtn.title = model ? t('currentModel', { provider, name: modelName }) : t('switchModel');
  }
  updateThinkingBtn();
}

function toggleModelDropdown() {
  if (modelDropdownMenu.classList.contains('hidden')) openModelDropdown();
  else closeModelDropdown();
}

function openModelDropdown() {
  closeThinkingMenu();
  closePlanModeMenu();
  if (!relayProviders.length) loadRelayProviders();
  modelDropdownMenu.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'model-dropdown-head';
  header.innerHTML = `<strong>${t('chooseModel')}</strong><span>${t('modelsAvailable', { n: availableModels.length })}</span>`;
  modelDropdownMenu.appendChild(header);
  if (modelMenuNotice?.text) {
    const notice = document.createElement('div');
    notice.className = `model-menu-notice ${modelMenuNotice.kind || 'success'}`;
    notice.textContent = modelMenuNotice.text;
    modelDropdownMenu.appendChild(notice);
    modelMenuNotice = null;
  }

  const search = document.createElement('input');
  search.className = 'model-dropdown-search';
  search.placeholder = t('searchModels');
  search.type = 'search';
  search.setAttribute('aria-label', t('searchModels'));
  modelDropdownMenu.appendChild(search);

  const filterBar = document.createElement('div');
  filterBar.className = 'model-dropdown-filterbar';
  const providerNav = document.createElement('div');
  providerNav.className = 'model-provider-nav';
  providerNav.setAttribute('aria-label', t('filterProviders'));
  const providerFilter = document.createElement('select');
  providerFilter.className = 'model-provider-filter';
  providerFilter.setAttribute('aria-label', t('filterProviders'));
  const allProvidersOption = document.createElement('option');
  allProvidersOption.value = '';
  allProvidersOption.textContent = t('allProviders');
  providerFilter.appendChild(allProvidersOption);
  const providerCounts = new Map();
  for (const model of availableModels) {
    const provider = model.provider || 'unknown';
    providerCounts.set(provider, (providerCounts.get(provider) || 0) + 1);
  }
  const providerNames = [...providerCounts.keys()]
    .sort((a, b) => formatProvider(a).localeCompare(formatProvider(b)));
  const addProviderNavItem = (value, label, count) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `model-provider-nav-item${value ? '' : ' active'}`;
    button.dataset.provider = value;
    const name = document.createElement('span');
    name.textContent = label;
    const badge = document.createElement('small');
    badge.textContent = String(count);
    button.append(name, badge);
    providerNav.appendChild(button);
  };
  addProviderNavItem('', t('allProviders'), availableModels.length);
  for (const provider of providerNames) {
    const option = document.createElement('option');
    option.value = provider;
    option.textContent = `${formatProvider(provider)} (${providerCounts.get(provider) || 0})`;
    providerFilter.appendChild(option);
    addProviderNavItem(provider, formatProvider(provider), providerCounts.get(provider) || 0);
  }
  filterBar.append(providerNav, providerFilter);
  modelDropdownMenu.appendChild(filterBar);

  const relayBar = document.createElement('div');
  relayBar.className = 'model-relay-bar';
  modelDropdownMenu.appendChild(relayBar);

  const itemsContainer = document.createElement('div');
  itemsContainer.className = 'model-dropdown-items';
  itemsContainer.setAttribute('role', 'listbox');
  modelDropdownMenu.appendChild(itemsContainer);

  function paintRelayBar() {
    relayBar.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'model-relay-bar-title';
    title.textContent = t('relayBarTitle');
    relayBar.appendChild(title);
    if (!relayBackendReady) {
      const warn = document.createElement('div');
      warn.className = 'model-relay-empty';
      warn.textContent = t('errNeedRestart');
      relayBar.appendChild(warn);
    }

    const relays = getManageableRelays();
    if (!relays.length) {
      const empty = document.createElement('div');
      empty.className = 'model-relay-empty';
      empty.textContent = t('noRelaysHint');
      relayBar.appendChild(empty);
    } else {
      relays.forEach((relay) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'model-relay-row';
        const copy = document.createElement('span');
        copy.className = 'model-relay-row-copy';
        const name = document.createElement('strong');
        name.textContent = relay.name || relay.id;
        const url = document.createElement('small');
        url.textContent = relay.baseUrl || relay.id;
        copy.append(name, url);
        const meta = document.createElement('span');
        meta.className = 'model-relay-row-meta';
        meta.textContent = t('nModels', { n: relay.modelCount || 0 });
        const edit = document.createElement('span');
        edit.className = 'model-relay-row-edit';
        edit.textContent = t('editRelay');
        row.append(copy, meta, edit);
        row.addEventListener('click', (event) => {
          event.stopPropagation();
          showRelayEditor(relay);
        });
        relayBar.appendChild(row);
      });
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'model-relay-add';
    addBtn.textContent = t('addRelay');
    addBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      showRelayEditor(null);
    });
    relayBar.appendChild(addBtn);
  }

  paintRelayBar();
  loadRelayProviders().then(() => {
    if (!modelDropdownMenu.classList.contains('hidden') && !modelDropdownMenu.querySelector('.relay-editor')) {
      relaysById = new Map(getManageableRelays().map(item => [item.id, item]));
      paintRelayBar();
      renderItems(search.value);
    }
  });

  const MODEL_LIST_PREVIEW = 8;
  let relaysById = new Map(getManageableRelays().map(item => [item.id, item]));

  const MODEL_RECENTS_KEY = 'tau-recent-models';
  const getRecentModelKeys = () => {
    try {
      const value = JSON.parse(localStorage.getItem(MODEL_RECENTS_KEY) || '[]');
      return Array.isArray(value) ? value.filter(item => typeof item === 'string').slice(0, 8) : [];
    } catch { return []; }
  };
  const rememberModel = (model) => {
    try {
      const key = getModelKey(model);
      localStorage.setItem(MODEL_RECENTS_KEY, JSON.stringify([key, ...getRecentModelKeys().filter(item => item !== key)].slice(0, 8)));
    } catch { /* private browsing or storage disabled */ }
  };

  function buildModelItem(model, currentKey) {
    const isActive = getModelKey(model) === currentKey;
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `model-dropdown-item${isActive ? ' active' : ''}`;
    el.dataset.modelKey = getModelKey(model);
    el.dataset.provider = model.provider || '';
    el.dataset.modelId = model.id || '';
    el.setAttribute('role', 'option');
    el.setAttribute('aria-selected', String(isActive));

    const copy = document.createElement('span');
    copy.className = 'model-dropdown-item-copy';
    const name = document.createElement('span');
    name.className = 'model-dropdown-item-name';
    name.textContent = formatModelName(model);
    const hint = document.createElement('span');
    hint.className = 'model-dropdown-item-id';
    hint.textContent = MODEL_HINTS[model.id] || model.id || '';
    copy.append(name, hint);

    const meta = document.createElement('span');
    meta.className = 'model-dropdown-item-meta';
    const source = contextSourceCopy(model);
    const contextBadge = document.createElement('span');
    contextBadge.className = `model-context-badge context-${model.contextSource || (model.contextWindow ? 'pi-registry' : 'unknown')}`;
    contextBadge.dataset.action = 'edit-context';
    contextBadge.textContent = model.contextWindow
      ? formatContextSize(model.contextWindow)
      : source.short;
    contextBadge.title = `${source.detail}${t('ctxClickEdit')}`;
    contextBadge.setAttribute('role', 'button');
    meta.appendChild(contextBadge);
    if (model.input?.includes('image')) {
      const badge = document.createElement('span');
      badge.textContent = t('tagImage');
      meta.appendChild(badge);
    }
    if (model.reasoning) {
      const badge = document.createElement('span');
      badge.textContent = t('tagThink');
      meta.appendChild(badge);
    }
    if (isActive) {
      const check = document.createElement('span');
      check.className = 'model-active-check';
      check.textContent = '✓';
      meta.appendChild(check);
    }
    el.append(copy, meta);
    return el;
  }

  function renderItems(filter, providerFilterValue = providerFilter.value) {
    const query = (filter || '').trim().toLowerCase();
    const providerRank = { 'ccswitch-cl': 0, 'newapi-zhyxulei': 1, 'tavern-openai': 2, 'newapi-futureppo': 3 };
    const groups = new Map();
    for (const model of availableModels) {
      const modelProvider = model.provider || 'unknown';
      if (providerFilterValue && modelProvider !== providerFilterValue) continue;
      if (query) {
        const haystack = `${model.id || ''} ${model.name || ''} ${model.provider || ''} ${formatModelName(model)}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      const provider = model.provider || 'unknown';
      if (!groups.has(provider)) groups.set(provider, []);
      groups.get(provider).push(model);
    }
    const providers = [...groups.keys()].sort((a, b) =>
      (providerRank[a] ?? 9) - (providerRank[b] ?? 9)
      || formatProvider(a).localeCompare(formatProvider(b))
    );

    const frag = document.createDocumentFragment();
    if (providers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'model-dropdown-empty';
      empty.textContent = availableModels.length ? t('noMatchModels') : t('noModelsYet');
      frag.appendChild(empty);
      itemsContainer.replaceChildren(frag);
      return;
    }

    const currentKey = getCurrentModelKey();
    for (const provider of providers) {
      const models = groups.get(provider);
      const recentKeys = getRecentModelKeys();
      models.sort((a, b) => {
        const aKey = getModelKey(a);
        const bKey = getModelKey(b);
        if (aKey === currentKey) return -1;
        if (bKey === currentKey) return 1;
        const aRecent = recentKeys.indexOf(aKey);
        const bRecent = recentKeys.indexOf(bKey);
        if (aRecent !== -1 || bRecent !== -1) return (aRecent === -1 ? 99 : aRecent) - (bRecent === -1 ? 99 : bRecent);
        return formatModelName(a).localeCompare(formatModelName(b));
      });
      const providerColumn = document.createElement('div');
      providerColumn.className = 'model-provider-column';
      const heading = document.createElement('button');
      heading.type = 'button';
      heading.className = `model-provider-column-title${provider === (providerFilterValue || '') ? ' active' : ''}`;
      heading.dataset.provider = provider;
      const name = document.createElement('span');
      name.textContent = formatProvider(provider);
      const meta = document.createElement('span');
      meta.className = 'model-dropdown-provider-meta';
      meta.append(document.createTextNode(String(models.length)));
      const relay = relaysById.get(provider);
      if (relay) {
        const edit = document.createElement('span');
        edit.className = 'model-dropdown-provider-edit';
        edit.dataset.relayId = relay.id;
        edit.textContent = t('editRelay');
        meta.appendChild(edit);
      }
      heading.append(name, meta);
      providerColumn.appendChild(heading);

      const modelGrid = document.createElement('div');
      modelGrid.className = 'model-provider-models';
      const limit = query || providerFilterValue ? models.length : Math.min(models.length, MODEL_LIST_PREVIEW);
      for (let i = 0; i < limit; i++) modelGrid.appendChild(buildModelItem(models[i], currentKey));
      providerColumn.appendChild(modelGrid);
      if (!query && !providerFilterValue && models.length > MODEL_LIST_PREVIEW) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'model-dropdown-more';
        more.dataset.provider = provider;
        more.textContent = t('showMoreModels', { n: models.length });
        providerColumn.appendChild(more);
      }
      frag.appendChild(providerColumn);
    }
    itemsContainer.replaceChildren(frag);
  }

  itemsContainer.addEventListener('click', async (event) => {
    const contextBadge = event.target.closest('[data-action="edit-context"]');
    if (contextBadge) {
      event.stopPropagation();
      const item = contextBadge.closest('.model-dropdown-item');
      const model = availableModels.find(entry => getModelKey(entry) === item?.dataset.modelKey);
      if (model) await editModelContext(model);
      return;
    }
    const providerHeading = event.target.closest('.model-provider-column-title');
    if (providerHeading && !event.target.closest('.model-dropdown-provider-edit')) {
      event.stopPropagation();
      selectProvider(providerHeading.dataset.provider || '');
      return;
    }
    const edit = event.target.closest('.model-dropdown-provider-edit');
    if (edit) {
      event.stopPropagation();
      const relay = relaysById.get(edit.dataset.relayId);
      if (relay) showRelayEditor(relay);
      return;
    }
    const more = event.target.closest('.model-dropdown-more');
    if (more) {
      event.stopPropagation();
      const provider = more.dataset.provider;
      const models = availableModels
        .filter(model => (model.provider || 'unknown') === provider)
        .sort((a, b) => formatModelName(a).localeCompare(formatModelName(b)));
      const currentKey = getCurrentModelKey();
      const modelGrid = more.closest('.model-provider-column')?.querySelector('.model-provider-models');
      const frag = document.createDocumentFragment();
      for (const model of models) frag.appendChild(buildModelItem(model, currentKey));
      if (modelGrid) modelGrid.replaceChildren(frag);
      more.remove();
      return;
    }
    const item = event.target.closest('.model-dropdown-item');
    if (!item) return;
    closeModelDropdown();
    const model = availableModels.find(entry => getModelKey(entry) === item.dataset.modelKey)
      || { provider: item.dataset.provider, id: item.dataset.modelId };
    const display = formatModelName(model);
    // Invalidate state fetches that started before this click. The server
    // response below is authoritative for the actual selected model.
    modelSelectionRevision++;
    const requestRevision = ++modelSelectionRequestRevision;
    const result = await rpcCommand(
      { type: 'set_model', provider: model.provider, modelId: model.id },
      t('switchingTo', { name: display })
    );
    if (!result?.success) {
      if (requestRevision === modelSelectionRequestRevision) await fetchModelInfo();
      return;
    }
    // If the user clicked another model while this request was pending, only
    // the newest click is allowed to update the picker.
    if (requestRevision !== modelSelectionRequestRevision) return;
    const selected = result.data?.model || result.data || model;
    currentModelId = selected.id || model.id;
    currentModelProvider = selected.provider || model.provider || '';
    if (result.data?.thinkingLevel) currentThinkingLevel = result.data.thinkingLevel;
    if (result.data?.planMode) applyPlanModeState(result.data.planMode);
    const knownSelected = availableModels.find(entry => getModelKey(entry) === getModelKey(selected));
    if (knownSelected) Object.assign(knownSelected, selected);
    else availableModels.push(selected);
    rememberModel(selected);
    applyContextWindow(knownSelected || selected);
    updateModelLabel();
    const selectedName = formatModelName(knownSelected || selected);
    if (result.data?.resumeWarning) {
      showToast(t('modelSwitchedPlanFailed', { name: selectedName, warning: result.data.resumeWarning }), 'error', 5000);
    } else if (result.data?.resumedPlan) {
      showToast(t('modelSwitchedPlanResumed', { name: selectedName }), 'success', 3600);
    } else {
      showToast(t('switchedTo', { name: selectedName }), 'success', 2600);
    }
  });

  renderItems('');
  let searchTimer = 0;
  function selectProvider(value) {
    providerFilter.value = value;
    providerNav.querySelectorAll('.model-provider-nav-item').forEach(item => {
      item.classList.toggle('active', item.dataset.provider === value);
    });
    renderItems(search.value, value);
  }

  providerNav.addEventListener('click', event => {
    const item = event.target.closest('.model-provider-nav-item');
    if (item) selectProvider(item.dataset.provider || '');
  });
  providerFilter.addEventListener('change', () => selectProvider(providerFilter.value));
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => renderItems(search.value, providerFilter.value), 80);
  });
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      closeModelDropdown();
      event.stopPropagation();
    } else if (event.key === 'Enter') {
      const first = itemsContainer.querySelector('.model-dropdown-item');
      if (first) first.click();
    }
  });

  modelDropdownMenu.classList.remove('hidden');
  modelDropdown.classList.add('open');
  modelPickerOpen = true;
  modelDropdownBtn.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => search.focus());
}

let modelPickerOpen = false;
let thinkingPickerOpen = false;

function closeModelDropdown() {
  modelPickerOpen = false;
  modelDropdownMenu.classList.add('hidden');
  modelDropdown.classList.remove('open');
  modelDropdownBtn.setAttribute('aria-expanded', 'false');
}

modelDropdownBtn.addEventListener('click', event => {
  event.stopPropagation();
  toggleModelDropdown();
});

// Refresh the model list from live relay providers. The server fetches each
// relay's /v1/models and registers discovered models (and drops stale ones),
// so no Pi config reload is needed here.
async function refreshModels() {
  if (!modelRefreshBtn || modelRefreshBtn.disabled) return;
  modelRefreshBtn.disabled = true;
  modelRefreshBtn.classList.add('spinning');
  showToast(t('syncingRelays'), 'loading', 1500);
  await fetchModelInfo({ showStatus: true, refreshProviderMetadata: true });
  modelRefreshBtn.disabled = false;
  modelRefreshBtn.classList.remove('spinning');
}

// Plan Mode is a three-state backend-owned feature: off, read-only planning,
// and plan execution. The browser never flips it optimistically.
let planModeState = { available: false, mode: 'unavailable', enabled: false, executing: false, awaitingAction: false, todos: [] };
let planModeBusy = false;
const planControl = document.getElementById('plan-control');
const planModeBtn = document.getElementById('plan-mode-btn');
const planModeMenu = document.getElementById('plan-mode-menu');

function normalizePlanModeState(value) {
  const state = value && typeof value === 'object' ? value : {};
  const mode = state.mode || (state.executing ? 'executing' : state.enabled ? 'planning' : state.available === false ? 'unavailable' : 'off');
  return {
    available: state.available !== false,
    mode,
    enabled: mode === 'planning',
    executing: mode === 'executing',
    awaitingAction: !!state.awaitingAction,
    paused: !!state.paused,
    pauseReason: state.pauseReason || '',
    compacting: !!state.compacting,
    todos: Array.isArray(state.todos) ? state.todos : [],
    error: state.error || '',
  };
}

function applyPlanModeState(value) {
  planModeState = normalizePlanModeState(value);
  updatePlanModeBtn();
  if (!planModeMenu?.classList.contains('hidden')) renderPlanModeMenu();
}

function planProgress() {
  const total = planModeState.todos.length;
  const done = planModeState.todos.filter(item => item?.completed).length;
  return { done, total };
}

function updatePlanModeBtn() {
  if (!planModeBtn) return;
  const { done, total } = planProgress();
  let label = t('planOff');
  let title = t('planHintOff');
  if (!planModeState.available) {
    label = t('planUnavailable');
    title = t('planUnavailableHint');
  } else if (planModeState.executing) {
    label = planModeState.paused
      ? t('planPaused')
      : total ? t('planExecutingProgress', { done, total }) : t('planExecuting');
    title = planModeState.paused ? t('planPausedHint') : t('planExecutingHint');
  } else if (planModeState.enabled) {
    label = planModeState.awaitingAction ? t('planReady') : t('planOn');
    title = planModeState.awaitingAction ? t('planReadyHint') : t('planHintOn');
  }
  planModeBtn.textContent = planModeBusy ? t('planSwitching') : label;
  planModeBtn.title = title;
  planModeBtn.disabled = planModeBusy;
  planModeBtn.classList.toggle('active', planModeState.enabled);
  planModeBtn.classList.toggle('executing', planModeState.executing && !planModeState.paused);
  planModeBtn.classList.toggle('attention', planModeState.awaitingAction || planModeState.paused);
  planModeBtn.classList.toggle('unavailable', !planModeState.available);
  planModeBtn.setAttribute('aria-pressed', String(planModeState.enabled));
}

function closePlanModeMenu() {
  planModeMenu?.classList.add('hidden');
  planControl?.classList.remove('open');
  planModeBtn?.setAttribute('aria-expanded', 'false');
}

function planMenuAction(action, label, detail, options = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `plan-menu-item${options.primary ? ' primary' : ''}${options.danger ? ' danger' : ''}`;
  button.setAttribute('role', 'menuitem');
  button.innerHTML = `<span><strong>${escapeHtml(label)}</strong><small>${escapeHtml(detail)}</small></span>${options.checked ? '<span class="thinking-check">✓</span>' : ''}`;
  button.addEventListener('click', async event => {
    event.stopPropagation();
    if (action === 'refine') {
      renderPlanRefineForm();
      return;
    }
    closePlanModeMenu();
    await setPlanModeAction(action);
  });
  return button;
}

function renderPlanRefineForm() {
  if (!planModeMenu) return;
  planModeMenu.innerHTML = `
    <div class="plan-menu-head"><strong>${escapeHtml(t('planRefine'))}</strong><small>${escapeHtml(t('planRefineHint'))}</small></div>
    <textarea class="plan-refine-input" id="plan-refine-input" rows="4" placeholder="${escapeHtml(t('planRefinePlaceholder'))}"></textarea>
    <div class="plan-refine-actions">
      <button type="button" class="plan-menu-back">${escapeHtml(t('cancel'))}</button>
      <button type="button" class="plan-menu-submit">${escapeHtml(t('planSendRefine'))}</button>
    </div>`;
  const input = planModeMenu.querySelector('#plan-refine-input');
  planModeMenu.querySelector('.plan-menu-back')?.addEventListener('click', event => {
    event.stopPropagation();
    renderPlanModeMenu();
  });
  planModeMenu.querySelector('.plan-menu-submit')?.addEventListener('click', async event => {
    event.stopPropagation();
    const instruction = input?.value.trim();
    if (!instruction) {
      input?.focus();
      return;
    }
    closePlanModeMenu();
    await setPlanModeAction('refine', { instruction });
  });
  requestAnimationFrame(() => input?.focus());
}

function renderPlanModeMenu() {
  if (!planModeMenu) return;
  planModeMenu.innerHTML = '';
  const { done, total } = planProgress();
  const head = document.createElement('div');
  head.className = 'plan-menu-head';
  head.innerHTML = `<strong>${escapeHtml(t('planMenuTitle'))}</strong><small>${escapeHtml(
    !planModeState.available ? t('planUnavailableHint')
      : planModeState.executing ? t('planProgressDetail', { done, total })
      : planModeState.enabled ? t('planPlanningDetail') : t('planOffDetail')
  )}</small>`;
  planModeMenu.appendChild(head);

  if (!planModeState.available) {
    const retry = planMenuAction('get_state', t('planRetry'), t('planRetryHint'), { primary: true });
    planModeMenu.appendChild(retry);
    return;
  }
  if (planModeState.mode === 'off') {
    planModeMenu.appendChild(planMenuAction('enable', t('planEnter'), t('planEnterHint'), { primary: true }));
    return;
  }
  if (planModeState.executing) {
    if (planModeState.paused) {
      planModeMenu.appendChild(planMenuAction('resume', t('planResume'), t('planResumeHint'), { primary: true }));
    } else {
      planModeMenu.appendChild(planMenuAction('pause', t('planPause'), t('planPauseHint')));
    }
    planModeMenu.appendChild(planMenuAction('enable', t('planBackPlanning'), t('planBackPlanningHint')));
    planModeMenu.appendChild(planMenuAction('disable', t('planStop'), t('planStopHint'), { danger: true }));
    return;
  }
  if (total > 0) {
    planModeMenu.appendChild(planMenuAction('execute', t('planExecute'), t('planExecuteHint', { n: total }), { primary: true }));
    planModeMenu.appendChild(planMenuAction('stay', t('planStay'), t('planStayHint'), { checked: !planModeState.awaitingAction }));
    planModeMenu.appendChild(planMenuAction('refine', t('planRefine'), t('planRefineHint')));
  }
  planModeMenu.appendChild(planMenuAction('disable', t('planExit'), t('planExitHint'), { danger: true }));
}

async function setPlanModeAction(action, extra = {}) {
  if (planModeBusy) return false;
  planModeBusy = true;
  updatePlanModeBtn();
  const data = await rpcCommand({ type: 'set_plan_mode', action, ...extra }, t('togglingPlan'));
  planModeBusy = false;
  if (data?.success && data.data) {
    applyPlanModeState(data.data);
    if (action !== 'get_state') showToast(t('planStateUpdated'), 'success', 2000);
    return true;
  }
  updatePlanModeBtn();
  return false;
}

planModeBtn?.addEventListener('click', event => {
  event.stopPropagation();
  closeModelDropdown();
  closeThinkingMenu();
  if (planModeMenu.classList.contains('hidden')) {
    renderPlanModeMenu();
    planModeMenu.classList.remove('hidden');
    planControl.classList.add('open');
    planModeBtn.setAttribute('aria-expanded', 'true');
  } else {
    closePlanModeMenu();
  }
});
updatePlanModeBtn();

modelRefreshBtn?.addEventListener('click', event => {
  event.stopPropagation();
  closeModelDropdown();
  closeThinkingMenu();
  refreshModels();
});

function openThinkingMenu() {
  closePlanModeMenu();
  const model = getCurrentModel();
  if (model?.reasoning === false) {
    showToast(t('noThinkNeeded'), 'info', 2600);
    return;
  }
  closeModelDropdown();
  thinkingMenu.innerHTML = `<div class="thinking-menu-title">${t('thinkMenuTitle')}</div>`;
  THINKING_LEVELS().forEach(level => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `thinking-menu-item${level.id === currentThinkingLevel ? ' active' : ''}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(level.id === currentThinkingLevel));
    const levelCode = thinkingLevelDisplay(level.id);
    item.dataset.level = level.id;
    item.innerHTML = `<span class="thinking-level-code">${levelCode}</span><span class="thinking-menu-copy"><strong>${level.label}</strong><small>${level.hint}</small></span><span class="thinking-check">${level.id === currentThinkingLevel ? '✓' : ''}</span>`;
    item.addEventListener('click', async () => {
      closeThinkingMenu();
      const data = await rpcCommand({ type: 'set_thinking_level', level: level.id }, t('thinkingSetting', { level: levelCode }));
      if (data?.success) {
        // Pi may clamp unsupported levels for a model. Display the effective
        // level returned by the backend, not merely the requested one.
        currentThinkingLevel = data.data?.level || level.id;
        if (data.data?.planMode) applyPlanModeState(data.data.planMode);
        updateThinkingBtn();
        if (data.data?.resumeWarning) {
          showToast(t('thinkingSetPlanFailed', { level: thinkingLevelDisplay(currentThinkingLevel), warning: data.data.resumeWarning }), 'error', 5000);
        } else if (data.data?.interrupted && data.data?.resumedPlan) {
          showToast(t('thinkingSetPlanResumed'), 'success', 3200);
        } else if (data.data?.interrupted) {
          showToast(t('thinkingSetStopped', { level: thinkingLevelDisplay(currentThinkingLevel) }), 'success', 2800);
        } else {
          showToast(t('thinkingSet', { level: thinkingLevelDisplay(currentThinkingLevel) }), 'success', 2200);
        }
      }
    });
    thinkingMenu.appendChild(item);
  });
  thinkingMenu.classList.remove('hidden');
  thinkingPickerOpen = true;
  thinkingControl.classList.add('open');
  thinkingBtn.setAttribute('aria-expanded', 'true');
}

function closeThinkingMenu() {
  thinkingPickerOpen = false;
  thinkingMenu.classList.add('hidden');
  thinkingControl.classList.remove('open');
  thinkingBtn.setAttribute('aria-expanded', 'false');
}

thinkingBtn.addEventListener('click', event => {
  event.stopPropagation();
  if (thinkingMenu.classList.contains('hidden')) openThinkingMenu();
  else closeThinkingMenu();
});

document.addEventListener('click', event => {
  if (!modelDropdown.contains(event.target)) closeModelDropdown();
  if (!thinkingControl.contains(event.target)) closeThinkingMenu();
  if (planControl && !planControl.contains(event.target)) closePlanModeMenu();
});

// ═══════════════════════════════════════
// Keyboard shortcuts
// ═══════════════════════════════════════

document.addEventListener('keydown', (e) => {
  // Escape — dismiss the top interaction first, then menus, then generation.
  if (e.key === 'Escape') {
    if (dialogHandler.currentDialog) {
      dialogHandler.cancelCurrentDialog();
      return;
    }
    if (planModeMenu && !planModeMenu.classList.contains('hidden')) {
      closePlanModeMenu();
      return;
    }
    // Close palettes/panels first
    if (!settingsPanel.classList.contains('hidden')) {
      closeSettings();
      return;
    }
    if (!commandPalette.classList.contains('hidden')) {
      closeCommandPalette();
      return;
    }
    if (!modelDropdownMenu.classList.contains('hidden')) {
      closeModelDropdown();
      return;
    }
    if (!thinkingMenu.classList.contains('hidden')) {
      closeThinkingMenu();
      return;
    }

    if (state.isStreaming) {
      wsClient.send({ type: 'abort' });
      showToast(t('stoppedGen'), 'info', 1800);
    } else if (!sidebarEl.classList.contains('collapsed') && isMobile()) {
      toggleSidebar();
    }
  }

  // / — Focus message input (when not already in an input)
  if (e.key === '/' && !isInInput()) {
    e.preventDefault();
    messageInput.focus();
  }
});

function isInInput() {
  const tag = document.activeElement?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable;
}

// ═══════════════════════════════════════
// Sidebar
// ═══════════════════════════════════════

const NARROW_LAYOUT_QUERY = '(max-width: 1024px)';
function isMobile() {
  return window.matchMedia?.(NARROW_LAYOUT_QUERY).matches ?? window.innerWidth <= 1024;
}

function updateSidebarToggleIcon() {
  sidebarToggle.textContent = '☰';
}

function toggleSidebar() {
  closeCommandPalette();
  closeModelDropdown();
  closeThinkingMenu();
  closePlanModeMenu();
  sidebarEl.classList.toggle('collapsed');
  sidebarOverlay.classList.toggle('visible', !sidebarEl.classList.contains('collapsed') && isMobile());
  updateSidebarToggleIcon();
}

sidebarToggle.addEventListener('click', toggleSidebar);

sidebarOverlay.addEventListener('click', () => {
  sidebarEl.classList.add('collapsed');
  sidebarOverlay.classList.remove('visible');
  updateSidebarToggleIcon();
});



const newSessionBtn = document.getElementById('new-session-btn');
newSessionBtn.addEventListener('click', newSession);
const hubHomeBtn = document.getElementById('hub-home-btn');
if (hubHomeBtn && IN_HUB) {
  hubHomeBtn.hidden = false;
  // One more button in the sidebar header leaves room for the short label only.
  const search = document.getElementById('session-search-input');
  if (search) {
    search.dataset.i18nPlaceholder = 'searchSessionsAria';
    search.placeholder = t('searchSessionsAria');
  }
}

refreshSessionsBtn.addEventListener('click', () => {
  if (isMobile()) {
    location.reload();
    return;
  }
  refreshSessionsBtn.classList.add('spinning');
  sidebar.loadSessions().then(() => {
    setTimeout(() => refreshSessionsBtn.classList.remove('spinning'), 600);
    if (isMirrorMode) updateMirrorLiveIndicator();
  });
});

// Swipe from left edge to open sidebar on mobile
(function initSwipeGesture() {
  let touchStartX = 0;
  let touchStartY = 0;
  let tracking = false;

  document.addEventListener('touchstart', (e) => {
    const touch = e.touches[0];
    // Only track swipes starting within 20px of left edge
    if (touch.clientX < 20 && isMobile() && sidebarEl.classList.contains('collapsed')) {
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      tracking = true;
    }
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const touch = e.touches[0];
    const dx = touch.clientX - touchStartX;
    const dy = Math.abs(touch.clientY - touchStartY);
    // If vertical movement dominates, cancel
    if (dy > dx) {
      tracking = false;
    }
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - touchStartX;
    if (dx > 60) {
      sidebarEl.classList.remove('collapsed');
      sidebarOverlay.classList.add('visible');
    }
  }, { passive: true });
})();

// Session search
sessionSearchInput.addEventListener('input', () => {
  sidebar.setSearchQuery(sessionSearchInput.value);
});

async function waitForNewSession(previousSessionFile, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let delay = 120;
  while (Date.now() < deadline) {
    try {
      const response = await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'get_state' }),
        cache: 'no-store',
        signal: AbortSignal.timeout(1800),
      });
      if (response.ok) {
        const payload = await response.json();
        const nextSessionFile = payload.data?.sessionFile || '';
        if (payload.success && nextSessionFile && nextSessionFile !== previousSessionFile) {
          handleMirrorSync({ ...payload.data, type: 'mirror_sync', entries: [] });
          await sidebar.loadSessions({ quiet: true });
          sidebar.setActive(nextSessionFile);
          return true;
        }
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(700, Math.round(delay * 1.45));
  }
  return false;
}

// Behind the hub every session is its own Pi process: starting or resuming
// one opens it next to the current session instead of replacing it.
async function hubOpenSession(payload) {
  const res = await fetch('/hub/workers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok || !data?.url) throw new Error(data?.error || `HTTP ${res.status}`);
  window.location.assign(data.url);
}

function currentHubPort() {
  return Number(BASE.split('/').pop()) || 0;
}

async function newSession() {
  if (newSessionBtn.disabled) return;
  newSessionBtn.disabled = true;
  newSessionBtn.setAttribute('aria-busy', 'true');
  const previousSessionFile = mirrorActiveSessionFile || '';
  try {
    if (IN_HUB) {
      showToast(t('newSessionWorking'), 'info', 4000);
      try {
        await hubOpenSession({ like: currentHubPort() });
      } catch (error) {
        showToast(`${t('hubStartFailed')}: ${error.message}`, 'error', 5000);
      }
      return;
    }
    const result = await rpcCommand({ type: 'new_session' }, t('newSessionWorking'));
    if (!result?.success) return;

    prepareForSessionSwitch({ action: 'new', previousSessionFile });
    if (isMobile()) {
      sidebarEl.classList.add('collapsed');
      sidebarOverlay.classList.remove('visible');
    }
    const switched = await waitForNewSession(previousSessionFile);
    if (switched) {
      showToast(t('newSessionOk'), 'success', 2400);
      if (!isMobile()) messageInput.focus();
    } else {
      showToast(t('newSessionSyncFail'), 'error', 5000);
      wsClient.forceReconnect();
    }
  } finally {
    newSessionBtn.disabled = false;
    newSessionBtn.removeAttribute('aria-busy');
  }
}

// Keyboard hints only help where there is a hardware keyboard.
function composerPlaceholder() {
  return t(window.matchMedia?.('(pointer: coarse)').matches ? 'inputPlaceholderTouch' : 'inputPlaceholder');
}

// Fork: branch into a new session that ends just before a chosen message,
// and put that message back in the composer to edit and resend.
async function forkSession() {
  const list = await rpcCommand({ type: 'get_fork_messages' });
  if (!list?.success) return;
  const messages = list.data?.messages || [];
  if (messages.length === 0) {
    showToast(t('forkNone'), 'info', 2600);
    return;
  }
  const labels = messages.map((message, index) => `${index + 1}. ${message.text}`);
  const choice = await requestInlineDialog('select', { title: t('forkTitle'), options: labels });
  const index = choice && !choice.cancelled ? labels.indexOf(choice.value) : -1;
  if (index < 0) return;

  const previousSessionFile = mirrorActiveSessionFile || '';
  const result = await rpcCommand({ type: 'fork', entryId: messages[index].entryId }, t('forkWorking'));
  if (!result?.success) return;
  prepareForSessionSwitch({ action: 'new', previousSessionFile });
  const switched = await waitForNewSession(previousSessionFile);
  if (switched) {
    messageInput.value = result.data?.text || '';
    messageInput.dispatchEvent(new Event('input', { bubbles: true }));
    if (!isMobile()) messageInput.focus();
    showToast(t('forkOk'), 'success', 3200);
  } else {
    showToast(t('forkFail'), 'error', 5000);
    wsClient.forceReconnect();
  }
}

async function handleSessionSelect(session, project) {
  if (!session?.filePath) return;
  sidebar.setActive(session.filePath);
  resetConversationMetrics();
  await switchSession(session.filePath, session, project);

  // Close sidebar on mobile after selecting
  if (isMobile()) {
    sidebarEl.classList.add('collapsed');
    sidebarOverlay.classList.remove('visible');
  }
}

function handleSessionRenamed(ok, _session, message) {
  if (message) showToast(message, ok ? 'success' : 'error', ok ? 2400 : 4200);
}

function handleSessionDeleted(ok, session, message) {
  if (!ok) {
    if (message) showToast(message, 'error', 4200);
    return;
  }
  if (message) showToast(message, 'success', 2400);
  const deletedPath = session?.filePath;
  const viewingDeleted =
    deletedPath &&
    (historyPreviewSessionFile === deletedPath || sidebar.activeSessionFile === deletedPath);
  if (!viewingDeleted) return;

  historyPreviewSessionFile = null;
  viewingActiveSession = true;
  historyResumeBar?.classList.add('hidden');
  if (isMirrorMode && mirrorActiveSessionFile) {
    sidebar.setActive(mirrorActiveSessionFile);
    updateMirrorInputState();
    wsClient.send({ type: 'mirror_sync_request' });
    return;
  }
  messageRenderer.clear();
  toolCardRenderer.clear();
  messageRenderer.renderWelcome();
  updateMirrorInputState();
}

async function switchSession(sessionFile, session = null, project = null) {
  try {
    renderGeneration++;
    const myGeneration = renderGeneration;
    if (historyPageAbort) historyPageAbort.abort();
    historyPageAbort = null;
    olderHistoryRequest?.abort('session-changed');
    olderHistoryRequest = null;
    historyPageState = null;
    historyBufferedEntries = [];
    historyBufferedLoading = false;
    historyPreviewSessionFile = sessionFile || null;
    // Clear any streaming state from previous session to prevent bleed
    currentStreamingElement = null;
    currentStreamingThinking = '';
    currentStreamingText = '';
    resetStreamingDeltas();
    if (toolUpdateFrame !== null) cancelAnimationFrame(toolUpdateFrame);
    toolUpdateFrame = null;
    pendingToolUpdates.clear();
    
    state.reset();
    messageRenderer.clear();
    toolCardRenderer.clear();

    // A running session will immediately provide its mirror snapshot. Do not
    // parse the history file first and then throw that DOM away on mirror_sync.
    if (isMirrorMode && sessionFile) {
      const currentPort = IN_HUB ? currentHubPort() : Number(new URL(wsClient.url).port || location.port || 0);
      const otherInstance = liveInstances.find((item) =>
        item.sessionFile === sessionFile && Number(item.port) !== currentPort
      );
      if (otherInstance) {
        // The session runs in another Pi process. Open that process's own
        // page: through the hub when there is one, otherwise on its port.
        // (Re-pointing only the WebSocket left every API call on the old
        // instance and was refused by the other instance's origin check.)
        window.location.assign(IN_HUB
          ? `/w/${otherInstance.port}/`
          : `${location.protocol}//${location.hostname}:${otherInstance.port}/`);
        return;
      }
      if (sessionFile === mirrorActiveSessionFile) {
        historyPreviewSessionFile = null;
        viewingActiveSession = true;
        updateMirrorInputState();
        wsClient.send({ type: 'mirror_sync_request' });
        return;
      }
    }

    if (sessionFile && session) {
      messageRenderer.renderSystemMessage(t('readingSession'));

      const dirName = project?.dirName;
      const file = session.file;
      console.log('[App] Loading history:', { dirName, file, sessionFile });

      if (dirName && file) {
        let controller = null;
        try {
          controller = new AbortController();
          historyPageAbort = controller;
          const url = `/api/sessions/${encodeURIComponent(dirName)}/${encodeURIComponent(file)}?limit=120`;
          const res = await fetch(url, { signal: controller.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (myGeneration !== renderGeneration) return;
          console.log('[App] History page entries:', data.entries?.length || 0);

          historyPageState = {
            dirName,
            file,
            cursor: Number(data.cursor) || 0,
            hasMore: !!data.hasMore,
            loading: true,
            generation: myGeneration,
          };
          historyPageState.pendingDivider = adoptContinuation(historyPageState, data);
          messageRenderer.clear();
          toolCardRenderer.clear();
          renderSessionHistory(data.entries || [], {
            onDone: () => {
              if (historyPageState?.generation === myGeneration) historyPageState.loading = false;
            },
          });
        } catch (e) {
          if (e?.name !== 'AbortError') {
            console.error('[App] History fetch error:', e);
            showToast(t('historyLoadFail'), 'error', 4200);
          }
        } finally {
          if (historyPageAbort === controller) historyPageAbort = null;
        }
      } else {
        console.log('[App] Skipped history load: dirName or file missing');
      }
    } else {
      messageRenderer.renderWelcome();
    }

    // Historical previews are read-only in mirror mode. Running sessions
    // returned above and never pay for this second session-file render.
    if (isMirrorMode) {
      viewingActiveSession = false;
      updateMirrorInputState();
    } else {
      const res = await fetch('/api/sessions/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionFile }),
      });

      if (!res.ok) {
        const err = await res.json();
        showToast(t('sessionSwitchFail', { msg: humanizeError(err.error) }), 'error', 4500);
      }
    }
  } catch (error) {
    console.error('[App] Failed to switch session:', error);
    showToast(t('sessionSwitchFailShort'), 'error', 4500);
  }
}

// ═══════════════════════════════════════
// Mirror mode sync
// ═══════════════════════════════════════

let lastSyncSessionFile = null;
let lastSyncEntryCount = 0;
let lastSyncEntrySig = '';
let renderGeneration = 0;

function entrySignature(entry) {
  if (!entry) return '';
  const msg = entry.message || {};
  const content = Array.isArray(msg.content) ? msg.content : [];
  const last = content[content.length - 1];
  const text = typeof last?.text === 'string' ? last.text : '';
  return [entry.type || '', msg.role || '', content.length, text.length, text.slice(-24)].join(':');
}

function rememberSyncHint(data, entries = data.entries || []) {
  lastSyncSessionFile = data.sessionFile || null;
  lastSyncEntryCount = entries.length;
  const last = entries[entries.length - 1];
  lastSyncEntrySig = data.entrySig || entrySignature(last);
  wsClient.resumeHint = {
    sessionFile: lastSyncSessionFile,
    entryCount: lastSyncEntryCount,
    entrySig: lastSyncEntrySig,
  };
}

function handleMirrorSync(data) {
  console.log('[Mirror] Received state snapshot:', data.entries?.length, 'entries');
  isMirrorMode = true;
  applyAuthoritativeWorkState(data, false);
  if (data.planMode) applyPlanModeState(data.planMode);

  // Track the active session. A snapshot for a different session must never
  // inherit usage, streaming state, or resume hints from the previous one.
  const previousActiveSessionFile = mirrorActiveSessionFile;
  const sessionChanged = previousActiveSessionFile !== (data.sessionFile || null);
  updateLongSessionNotice(data);
  // A session the list has not seen yet (a new worktree, a continued file).
  if (sessionChanged && data.sessionFile && !sidebar.hasSession(data.sessionFile)) {
    void sidebar.loadSessions({ quiet: true }).then(() => sidebar.setActive(data.sessionFile));
  }
  if (sessionChanged) {
    resetConversationMetrics();
    currentStreamingElement = null;
    currentStreamingThinking = '';
    currentStreamingText = '';
    resetStreamingDeltas();
    // A newly created Pi session may not contain a user message yet. Refresh
    // the sidebar from the authoritative session snapshot instead of waiting
    // for the next manual refresh.
    sidebar?.loadSessions({ quiet: true }).catch(() => {});
    setTimeout(() => sidebar?.loadSessions({ quiet: true }).catch(() => {}), 450);
  }
  mirrorActiveSessionFile = data.sessionFile || null;
  historyPreviewSessionFile = null;
  viewingActiveSession = true;
  if (historyResumeBtn) {
    historyResumeBtn.disabled = false;
    historyResumeBtn.removeAttribute('aria-busy');
    historyResumeBtn.textContent = t('continueChat');
  }
  updateMirrorInputState();
  updateMirrorLiveIndicator();

  // Update model display
  if (data.model) {
    currentModelId = data.model.id || '';
    currentModelProvider = data.model.provider || '';
    updateModelLabel();
    applyContextWindow(getCurrentModel() || data.model);
  }

  // Update thinking level
  if (data.thinkingLevel) {
    currentThinkingLevel = data.thinkingLevel;
    updateThinkingBtn();
  }

  if (data.contextUsage) applyContextUsage(data.contextUsage);
  else if (sessionChanged) clearContextUsage();
  if (data.compactionState) applyCompactionState(data.compactionState);

  if (data.tokenSaverEnabled !== undefined) {
    tokenSaverEnabled = !!data.tokenSaverEnabled;
    if (typeof updateTokenSaverBtn === 'function') updateTokenSaverBtn();
  }
  if (data.autoCompactionEnabled !== undefined) {
    toggleAutoCompact?.classList.toggle('on', !!data.autoCompactionEnabled);
  }

  const entries = data.entries || [];
  const incomingSig = data.entrySig || entrySignature(entries[entries.length - 1]);

  // Fast reconciliation: skip re-render if same session with same tail.
  if (
    lastSyncSessionFile === data.sessionFile &&
    lastSyncEntryCount === entries.length &&
    lastSyncEntrySig === incomingSig &&
    messagesContainer.children.length > 0
  ) {
    console.log('[Mirror] Session unchanged on reconnect, skipping re-render');
    rememberSyncHint(data, entries);
    if (Array.isArray(data.branches)) applyBranchPoints(data.branches);
    syncExtensionCards(data.cards);
    updateCostDisplay();
    updateTokenUsage();
    updateUI();
    return;
  }

  // Cancel any in-flight renderSessionHistory batch loop
  renderGeneration++;

  // Clear and render message history
  historyPageState = null;
  historyBufferedEntries = [];
  historyBufferedLoading = false;
  if (historyPageAbort) historyPageAbort.abort();
  historyPageAbort = null;
  olderHistoryRequest?.abort('session-changed');
  olderHistoryRequest = null;
  state.reset();
  state.setStreaming(data.isStreaming === true);
  messageRenderer.clear();
  toolCardRenderer.clear();
  sessionTotalCost = 0;
  // Keep Pi's authoritative usage applied above. History usage is only a
  // fallback and must not overwrite it after a session switch.
  lastUsage = null;
  if (!currentContextUsage) lastInputTokens = 0;

  const livePage = sessionPageLocation(data.sessionFile);
  if (livePage) {
    historyPageState = {
      ...livePage,
      cursor: 0,
      hasMore: true,
      loading: false,
      bootstrap: true,
      bootstrapLimit: 1,
      generation: renderGeneration,
    };
  }

  if (entries.length > 0) {
    renderSessionHistory(entries);
  } else {
    messageRenderer.renderWelcome();
  }

  rememberSyncHint(data, entries);
  applyBranchPoints(data.branches);
  syncExtensionCards(data.cards);
  scheduleStepFolding();

  updateCostDisplay();
  updateTokenUsage();
  updateUI();
}

wsClient.addEventListener('mirrorHelloOk', (e) => {
  const data = e.detail || {};
  isMirrorMode = true;
  applyAuthoritativeWorkState(data, false);
  const helloSessionFile = data.sessionFile || null;
  const sessionChanged = mirrorActiveSessionFile !== helloSessionFile;
  if (sessionChanged) resetConversationMetrics();
  mirrorActiveSessionFile = helloSessionFile;
  viewingActiveSession = true;
  if (data.model) {
    currentModelId = data.model.id || currentModelId;
    currentModelProvider = data.model.provider || currentModelProvider;
    updateModelLabel();
    applyContextWindow(getCurrentModel() || data.model);
  }
  if (data.thinkingLevel) {
    currentThinkingLevel = data.thinkingLevel;
    updateThinkingBtn();
  }
  if (data.contextUsage) applyContextUsage(data.contextUsage);
  else if (sessionChanged) clearContextUsage();
  if (data.compactionState) applyCompactionState(data.compactionState);
  if (data.autoCompactionEnabled !== undefined) {
    toggleAutoCompact?.classList.toggle('on', !!data.autoCompactionEnabled);
  }
  if (data.planMode) applyPlanModeState(data.planMode);
  else setPlanModeAction('get_state');
  lastSyncSessionFile = data.sessionFile || lastSyncSessionFile;
  lastSyncEntryCount = data.entryCount ?? lastSyncEntryCount;
  lastSyncEntrySig = data.entrySig || lastSyncEntrySig;
  wsClient.resumeHint = {
    sessionFile: lastSyncSessionFile,
    entryCount: lastSyncEntryCount,
    entrySig: lastSyncEntrySig,
  };
  updateMirrorInputState();
  updateMirrorLiveIndicator();
  // A fresh Pi instance can have a different registry even when the mirror
  // snapshot itself is unchanged. Refresh the local model list without probing
  // every provider; explicit Refresh remains the provider-metadata operation.
  setTimeout(() => fetchModelInfo(), 80);
  updateCostDisplay();
  updateTokenUsage();
  updateUI();
});

// Mark all live sessions in the sidebar with a green dot
function updateMirrorLiveIndicator() {
  const liveFiles = new Set(liveInstances.map(i => i.sessionFile));
  // Also include the current mirror session
  if (mirrorActiveSessionFile) liveFiles.add(mirrorActiveSessionFile);

  document.querySelectorAll('.session-item').forEach(el => {
    el.classList.toggle('mirror-live', liveFiles.has(el.dataset.filePath));
  });
}

// Poll for running instances to mark all live sessions
let pollInFlight = false;
let liveInstancesSignature = '';
async function pollInstances() {
  if (document.visibilityState === 'hidden') return;
  if (pollInFlight) return;
  if (!wsClient.ws || wsClient.ws.readyState !== WebSocket.OPEN) return;
  pollInFlight = true;
  try {
    const res = await fetch('/api/instances', { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = await res.json();
      const nextInstances = data.instances || [];
      const signature = nextInstances
        .map((item) => `${item.port || ''}:${item.sessionFile || ''}`)
        .sort()
        .join('|');
      if (signature !== liveInstancesSignature) {
        liveInstancesSignature = signature;
        liveInstances = nextInstances;
        updateMirrorLiveIndicator();
      }
    }
  } catch {} finally {
    pollInFlight = false;
  }
}

// Poll only while visible. A recursive timeout avoids accumulating interval
// callbacks across sleep/wake and guarantees the next poll starts after the
// previous request has settled.
let instancePollTimer = null;
function stopInstancePoll() {
  if (instancePollTimer) clearTimeout(instancePollTimer);
  instancePollTimer = null;
}
function scheduleInstancePoll(delay = 12000) {
  stopInstancePoll();
  if (document.visibilityState === 'hidden') return;
  instancePollTimer = setTimeout(async () => {
    instancePollTimer = null;
    await pollInstances();
    scheduleInstancePoll(12000);
  }, delay);
}
pollInstances().finally(() => scheduleInstancePoll(12000));

// Enable/disable input based on whether we're viewing the live session
function updateMirrorInputState() {
  if (!isMirrorMode) return;

  const inputArea = document.querySelector('.input-area');
  const canResume = !viewingActiveSession && !!historyPreviewSessionFile;
  historyResumeBar?.classList.toggle('hidden', !canResume);

  if (viewingActiveSession) {
    messageInput.disabled = false;
    messageInput.placeholder = composerPlaceholder();
    inputArea?.classList.remove('mirror-readonly');
  } else {
    messageInput.disabled = true;
    messageInput.placeholder = t('inputHistoryPlaceholder');
    inputArea?.classList.add('mirror-readonly');
  }
}

historyDeleteBtn?.addEventListener('click', async () => {
  const sessionFile = historyPreviewSessionFile;
  if (!sessionFile || historyDeleteBtn.disabled) return;
  let session = null;
  for (const project of sidebar.projects || []) {
    session = (project.sessions || []).find((item) => item.filePath === sessionFile);
    if (session) break;
  }
  await sidebar.deleteSession(session || { filePath: sessionFile }, null);
});

historyResumeBtn?.addEventListener('click', async () => {
  const sessionFile = historyPreviewSessionFile;
  if (!sessionFile || historyResumeBtn.disabled) return;

  historyResumeBtn.disabled = true;
  historyResumeBtn.setAttribute('aria-busy', 'true');
  historyResumeBtn.textContent = t('restoring');

  if (IN_HUB) {
    try {
      await hubOpenSession({ sessionFile });
    } catch (error) {
      showToast(`${t('hubStartFailed')}: ${error.message}`, 'error', 5000);
      historyResumeBtn.disabled = false;
      historyResumeBtn.removeAttribute('aria-busy');
      historyResumeBtn.textContent = t('continueChat');
    }
    return;
  }

  const result = await rpcCommand(
    { type: 'resume_session', sessionFile },
    t('restoringContext')
  );
  if (result?.success) {
    historyResumeBtn.textContent = t('switching');
    showToast(t('historyRestored'), 'success', 3200);
  } else {
    historyResumeBtn.disabled = false;
    historyResumeBtn.removeAttribute('aria-busy');
    historyResumeBtn.textContent = t('continueChat');
  }
});

// ═══════════════════════════════════════
// Session history rendering
// ═══════════════════════════════════════

const HISTORY_VISIBLE_TAIL = 36;

// ── History pages ─────────────────────────────────────────────────────────
// Older history is kept in containers of a page each. The browser lays out
// and paints a container only while it is near the viewport, so the cost of a
// frame follows the number of pages on screen, not the number of messages
// ever loaded. Without this, every frame walked every message in the list.
function createHistoryPage() {
  const page = document.createElement('div');
  page.className = 'history-page';
  return page;
}

function mountHistoryPage(page, beforeNode, insert) {
  // A page can end up empty: tool results attach to cards mounted elsewhere.
  if (page.childElementCount === 0) return;
  insert(page, beforeNode);
  settleHistoryPage(page);
  scheduleBranchMarkers();
  scheduleStepFolding();
}

// ── Folding the working steps of finished turns ─────────────────────────
// See tool-steps.js. Runs after history is drawn and when a turn ends; the
// module is fetched once a conversation has steps to fold.
const FOLD_STEPS_KEY = 'tau-fold-steps';
let foldSteps = (() => { try { return localStorage.getItem(FOLD_STEPS_KEY) !== '0'; } catch { return true; } })();
let stepFoldingQueued = false;
const pendingStepCosts = new Map();   // toolCallId → cost of the model call that asked for it

function scheduleStepFolding({ live = false } = {}) {
  if (!foldSteps || stepFoldingQueued) return;
  stepFoldingQueued = true;
  setTimeout(async () => {
    stepFoldingQueued = false;
    if (!foldSteps || messagesContainer.querySelectorAll('.tool-card').length < 2) return;
    const { groupToolSteps } = await import('./tool-steps.js');
    const working = state.isStreaming;
    // History pages are folded shut; what happened in front of the reader
    // stays open, with the summary line added above it.
    for (const page of messagesContainer.querySelectorAll('.history-page')) groupToolSteps(page, { open: false });
    groupToolSteps(messagesContainer, { open: live, working });
  }, live ? 350 : 120);
}

async function setFoldSteps(enabled) {
  foldSteps = enabled;
  try { localStorage.setItem(FOLD_STEPS_KEY, enabled ? '1' : '0'); } catch { /* private mode */ }
  if (enabled) scheduleStepFolding();
  else if (messagesContainer.querySelector('.tool-steps')) (await import('./tool-steps.js')).ungroupToolSteps(messagesContainer);
}

// A model call that asked for tools: remember its cost for the first of them.
function noteStepCost(message) {
  const cost = message?.usage?.cost?.total;
  if (!(cost > 0) || !Array.isArray(message.content)) return;
  const first = message.content.find((block) => block?.type === 'toolCall' && block.id);
  if (!first) return;
  const card = toolCardRenderer.toolCards.get(first.id);
  if (card) card.dataset.stepCost = String(cost);
  else pendingStepCosts.set(first.id, cost);
}
function applyStepCost(toolCallId) {
  if (!pendingStepCosts.has(toolCallId)) return;
  const card = toolCardRenderer.toolCards.get(toolCallId);
  if (card) { card.dataset.stepCost = String(pendingStepCosts.get(toolCallId)); pendingStepCosts.delete(toolCallId); }
}

// ── Branches inside one session ─────────────────────────────────────────
// Editing an earlier message does not start a new session: Pi moves back to
// just before it and the next message becomes another branch of the same
// file. The page shows one branch at a time. Where the conversation splits,
// a small switch sits above the message that differs; when standing at a
// split with nothing sent yet, the branches ahead are listed at the end.
let branchPoints = [];
let branchMarkersQueued = false;

function scheduleBranchMarkers() {
  if (branchMarkersQueued || branchPoints.length === 0) return;
  branchMarkersQueued = true;
  requestAnimationFrame(() => { branchMarkersQueued = false; refreshBranchMarkers(); });
}

function applyBranchPoints(points) {
  branchPoints = Array.isArray(points) ? points : [];
  refreshBranchMarkers();
}

function branchButton(label, title, handler, className = '') {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = `branch-btn ${className}`.trim();
  node.textContent = label;
  if (title) { node.title = title; node.setAttribute('aria-label', title); }
  node.addEventListener('click', handler);
  return node;
}

function buildBranchSwitch(point) {
  const bar = document.createElement('div');
  bar.className = 'branch-switch';
  bar.setAttribute('role', 'group');
  const total = point.options.length;
  if (point.active < 0) {
    // Nothing chosen yet: offer each branch that continues from here.
    bar.classList.add('ahead');
    bar.setAttribute('aria-label', t('branchAhead', { n: total }));
    const label = document.createElement('span');
    label.className = 'branch-label';
    label.textContent = t('branchAhead', { n: total });
    bar.appendChild(label);
    point.options.forEach((option, index) => {
      bar.appendChild(branchButton(`${index + 1}. ${option.preview || t('branchNoText')}`, t('branchOpen', { text: option.preview || t('branchNoText') }), () => switchBranch(option), 'wide'));
    });
    return bar;
  }
  bar.setAttribute('aria-label', t('branchVersions', { n: total }));
  const go = (offset) => {
    const option = point.options[point.active + offset];
    const button = branchButton(offset < 0 ? '\u2039' : '\u203a', option ? `${t(offset < 0 ? 'branchPrev' : 'branchNext')}: ${option.preview || t('branchNoText')}` : t(offset < 0 ? 'branchPrev' : 'branchNext'), () => option && switchBranch(option));
    button.disabled = !option;
    return button;
  };
  const count = document.createElement('span');
  count.className = 'branch-count';
  count.textContent = `${point.active + 1} / ${total}`;
  count.title = t('branchVersions', { n: total });
  bar.append(go(-1), count, go(1));
  return bar;
}

function refreshBranchMarkers() {
  for (const node of messagesContainer.querySelectorAll('.branch-switch')) node.remove();
  if (branchPoints.length === 0 || !viewingActiveSession) return;
  for (const point of branchPoints) {
    if (!point?.options?.length) continue;
    if (point.anchor) {
      const anchor = messagesContainer.querySelector(`.message.user[data-entry-id="${CSS.escape(point.anchor)}"]`);
      if (anchor) anchor.before(buildBranchSwitch(point));
    } else {
      messagesContainer.appendChild(buildBranchSwitch(point));
    }
  }
}

// Messages drawn while they were being sent have no entry id yet. Pi lists
// the user messages of the current path; they line up from the end.
async function syncBranchInfo() {
  const result = await rpcCommand({ type: 'get_branches' });
  if (!result?.success) return false;
  const ids = result.data?.userMessages || [];
  const elements = [...messagesContainer.querySelectorAll('.message.user')];
  for (let e = elements.length - 1, i = ids.length - 1; e >= 0 && i >= 0; e--, i--) {
    if (!elements[e].dataset.entryId) elements[e].dataset.entryId = ids[i];
    else if (elements[e].dataset.entryId !== ids[i]) break;   // out of step: leave the rest alone
  }
  applyBranchPoints(result.data?.points);
  return true;
}

async function switchBranch(option) {
  if (state.isStreaming) { showToast(t('branchBusy'), 'info', 3200); return; }
  const result = await rpcCommand({ type: 'switch_branch', entryId: option.leaf });
  if (!result?.success) return;
  // Pi answers with a fresh snapshot, which redraws the conversation.
  if (result.data?.editing && result.data.text) fillComposer(result.data.text);
}

function fillComposer(text) {
  messageInput.value = text;
  messageInput.dispatchEvent(new Event('input', { bubbles: true }));
  if (!isMobile()) messageInput.focus();
}

async function editFromMessage(messageEl) {
  if (!viewingActiveSession) { showToast(t('branchOnlyActive'), 'info', 3200); return; }
  if (state.isStreaming) { showToast(t('branchBusy'), 'info', 3200); return; }
  if (!messageEl.dataset.entryId) await syncBranchInfo();
  const entryId = messageEl.dataset.entryId;
  if (!entryId) { showToast(t('branchUnknownMessage'), 'error', 4200); return; }
  const result = await rpcCommand({ type: 'branch_from', entryId });
  if (!result?.success) return;
  fillComposer(result.data?.text || '');
  showToast(t('branchEditing'), 'info', 4600);
}

messagesContainer.addEventListener('tau:edit-from-here', (event) => {
  const messageEl = event.target?.closest?.('.message.user');
  if (messageEl) void editFromMessage(messageEl);
});

// Skipping starts once the browser has drawn the page and knows its height;
// see the same note on streamed blocks in stream-markdown.js.
function settleHistoryPage(page) {
  requestAnimationFrame(() => requestAnimationFrame(() => page.classList.add('is-settled')));
}

// Messages that arrive live are direct children of the list. In a tab that
// stays open for a long session they would pile up there, so the oldest are
// moved into pages whenever the agent goes idle. Nothing moves on screen: a
// page lays its children out exactly as the list does.
const LIVE_MESSAGES_MAX = 160;
const LIVE_MESSAGES_KEEP = 80;
const HISTORY_PAGE_SIZE = 80;
function sealOldMessages() {
  if (historyBufferedLoading || historyPageState?.loading) return;
  const isPage = (node) => node.classList.contains('history-page');
  const direct = [...messagesContainer.children].filter((node) => !isPage(node));
  if (direct.length <= LIVE_MESSAGES_MAX) return;
  const firstKept = direct[direct.length - LIVE_MESSAGES_KEEP];
  let run = [];
  const seal = () => {
    for (let i = 0; i < run.length; i += HISTORY_PAGE_SIZE) {
      const group = run.slice(i, i + HISTORY_PAGE_SIZE);
      const page = createHistoryPage();
      messagesContainer.insertBefore(page, group[0]);
      for (const node of group) page.appendChild(node);
      settleHistoryPage(page);
    }
    run = [];
  };
  for (const node of [...messagesContainer.children]) {
    if (node === firstKept) break;
    // Pages, elements the interface finds by id and anything still changing
    // stay where they are; the messages on either side are sealed separately
    // so the order never changes.
    if (isPage(node) || node.id || node.querySelector('.streaming, .is-active')) seal();
    else run.push(node);
  }
  seal();
}

// The file being read has reached its beginning and says which file it
// continues. Paging then carries on in that file, from the byte where its
// part of the history ends. Returns the divider to show at the seam.
function adoptContinuation(page, data) {
  const next = data?.continuation;
  if (page.hasMore || !next || typeof next.file !== 'string' || !(Number(next.before) > 0)) return null;
  page.dirName = next.dirName;
  page.file = next.file;
  page.cursor = Number(next.before);
  page.hasMore = true;
  const divider = document.createElement('div');
  divider.className = 'system-message history-seam history';
  divider.textContent = t('historySeam');
  return divider;
}

// A long session file makes Pi slow to open and slower on every turn. Past a
// size set by the server, offer to continue in a fresh file.
function updateLongSessionNotice(data) {
  const el = document.getElementById('long-session-notice');
  if (!el) return;
  const bytes = Number(data?.sessionBytes) || 0;
  const limit = Number(data?.longSessionBytes) || 0;
  const key = `tau-long-session-dismissed:${data?.sessionFile || ''}`;
  let dismissedAt = 0;
  try { dismissedAt = Number(localStorage.getItem(key)) || 0; } catch {}
  // Dismissed notices come back once the file has doubled again.
  if (!data?.sessionFile || !limit || bytes < limit || (dismissedAt && bytes < dismissedAt * 2)) {
    el.classList.add('hidden');
    el.replaceChildren();
    return;
  }
  const size = bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
  el.innerHTML = `
    <span class="long-session-text">${escapeHtml(t('longSessionNotice', { size }))}</span>
    <button type="button" class="long-session-action">${escapeHtml(t('longSessionContinue'))}</button>
    <button type="button" class="long-session-dismiss">${escapeHtml(t('longSessionLater'))}</button>`;
  el.querySelector('.long-session-action').addEventListener('click', () => {
    el.classList.add('hidden');
    void submitPrompt({ type: 'prompt', clientMessageId: nextClientMessageId(), message: '/tau-rollover' }, { render: false });
  });
  el.querySelector('.long-session-dismiss').addEventListener('click', () => {
    try { localStorage.setItem(key, String(bytes)); } catch {}
    el.classList.add('hidden');
  });
  el.classList.remove('hidden');
}

// A compaction in the session's past: where it happened, how large the
// context was, and the summary the model continued from.
// Another session attached with "#": a card with its name; the transcript
// the model was given opens on demand.
function renderSessionReference(entry) {
  const details = entry.details || {};
  const el = document.createElement('div');
  el.className = 'system-message session-ref history';
  const head = document.createElement('div');
  head.className = 'session-ref-head';
  const icon = document.createElement('span');
  icon.className = 'session-ref-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '#';
  const copy = document.createElement('span');
  copy.className = 'session-ref-copy';
  const title = document.createElement('span');
  title.className = 'session-ref-title';
  title.textContent = t('refAttached', { name: details.name || t('untitledSession') });
  copy.appendChild(title);
  const facts = [Number.isFinite(details.messages) ? t('refMessages', { n: details.messages }) : '', details.truncated ? t('refShortened') : ''].filter(Boolean).join(' · ');
  if (facts) {
    const detail = document.createElement('span');
    detail.className = 'session-ref-detail';
    detail.textContent = facts;
    copy.appendChild(detail);
  }
  head.append(icon, copy);
  el.appendChild(head);
  const text = typeof entry.content === 'string' ? entry.content : '';
  if (text) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'compaction-summary-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = t('refShow');
    const body = document.createElement('pre');
    body.className = 'session-ref-text';
    body.hidden = true;
    body.textContent = text;
    let complete = !(entry.truncated && entry.fullRef);
    toggle.addEventListener('click', async () => {
      const open = body.hidden;
      body.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = t(open ? 'refHide' : 'refShow');
      // The snapshot carries only the beginning; the rest is fetched the
      // first time the card is opened.
      if (!open || complete) return;
      complete = true;
      try {
        const res = await fetch(withBase(entry.fullRef));
        const data = res.ok ? await res.json() : null;
        if (typeof data?.entry?.content !== 'string') throw new Error('missing entry');
        body.textContent = data.entry.content;
      } catch {
        complete = false;
        showToast(t('loadFullFailed'), 'error', 3200);
      }
    });
    head.appendChild(toggle);
    el.appendChild(body);
  }
  return el;
}

function renderCompactionMarker(entry) {
  const el = document.createElement('div');
  el.className = 'system-message compaction-message compaction-done compaction-history history';
  const before = Number(entry.tokensBefore);
  const detail = Number.isFinite(before) && before > 0 ? t('compactTokenBefore', { before: formatTokens(before) }) : '';
  const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
  el.innerHTML = `
    <span class="compaction-state-icon" aria-hidden="true">✓</span>
    <span class="compaction-copy">
      <span class="compaction-primary">${escapeHtml(t('compactedHere'))}</span>
      <span class="compaction-detail">${escapeHtml(detail)}</span>
    </span>`;
  if (summary) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'compaction-summary-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = t('compactSummaryShow');
    const body = document.createElement('div');
    body.className = 'compaction-summary';
    body.hidden = true;
    toggle.addEventListener('click', () => {
      const open = body.hidden;
      // Rendered on first use: a long session can hold thousands of these.
      if (open && !body.dataset.rendered) {
        body.innerHTML = renderMarkdown(summary);
        body.dataset.rendered = '1';
      }
      body.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = t(open ? 'compactSummaryHide' : 'compactSummaryShow');
    });
    el.append(toggle, body);
  }
  return el;
}

function scheduleHistoryWork(callback, background = false) {
  if (background && typeof requestIdleCallback === 'function') {
    requestIdleCallback(() => callback(), { timeout: 120 });
    return;
  }
  requestAnimationFrame(() => setTimeout(callback, background ? 8 : 0));
}

// The live snapshot shortens very long text blocks. Each shortened entry
// carries a reference to its complete form, loaded only when asked for.
function attachFullEntryLoader(entry, anchorEl, apply) {
  if (!entry?.truncated || !entry.fullRef || !anchorEl) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'load-full-btn';
  btn.textContent = t('loadFullContent');
  btn.addEventListener('click', async (event) => {
    event.stopPropagation();
    btn.disabled = true;
    try {
      const res = await fetch(withBase(entry.fullRef));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data.entry) throw new Error('missing entry');
      btn.remove();
      apply(data.entry);
    } catch {
      btn.disabled = false;
      showToast(t('loadFullFailed'), 'error', 3200);
    }
  });
  anchorEl.appendChild(btn);
}

// Render a replacement off-screen, then swap it in where the old one sits.
function replaceRenderedMessage(oldEl, render) {
  if (!oldEl?.isConnected) return;
  const holder = document.createDocumentFragment();
  messageRenderer.setMountTarget(holder);
  let next = null;
  try { next = render(); } finally { messageRenderer.setMountTarget(null); }
  if (!next) return;
  oldEl.replaceWith(next);
  messageRenderer.flushPendingMath(next.parentElement || undefined);
}

function renderSessionHistory(entries, options = {}) {
  const prepend = !!options.prepend;
  const deferOlder = options.deferOlder !== false;
  const accountMetrics = options.accountMetrics !== false;
  const myGeneration = renderGeneration;
  let userCount = 0, assistantCount = 0, toolCardCount = 0, toolResultCount = 0;
  // The live snapshot and the pages read from the file overlap: the snapshot
  // holds the newest entries, and the first page starts a little before the
  // end of the file. Each entry is rendered once.
  const messages = entries.filter((entry) => {
    if (!((entry.type === 'message' && entry.message) || entry.type === 'compaction' || (entry.type === 'custom_message' && entry.customType === 'tau-session-ref'))) return false;
    if (options.known || typeof entry.id !== 'string') return true;
    if (renderedEntryIds.has(entry.id)) return false;
    renderedEntryIds.add(entry.id);
    return true;
  });

  // Metrics are cheap to aggregate from JSON and should not depend on whether
  // a message has been materialized into DOM yet.
  if (accountMetrics) {
    for (const entry of messages) {
      const usage = entry.message?.usage;
      if (usage?.cost?.total) sessionTotalCost += usage.cost.total;
    }
    if (!currentContextUsage && !prepend) {
      const latestUsage = [...messages].reverse().find((entry) => entry.message?.usage?.input)?.message?.usage;
      if (latestUsage?.input) {
        lastInputTokens = latestUsage.input + (latestUsage.cacheRead || 0);
        lastUsage = latestUsage;
      }
    }
  }

  const setMountTarget = (target) => {
    messageRenderer.setMountTarget(target);
    toolCardRenderer.setMountTarget(target);
  };
  const clearMountTarget = () => {
    messageRenderer.setMountTarget(null);
    toolCardRenderer.setMountTarget(null);
  };

  function renderOne(entry, trackLatestUsage) {
    if (entry.type === 'compaction') {
      messageRenderer.mountHistoryNode(renderCompactionMarker(entry));
      return;
    }
    if (entry.type === 'custom_message') {
      messageRenderer.mountHistoryNode(renderSessionReference(entry));
      return;
    }
    const msg = entry.message;
    if (msg.role === 'user') {
      const content = typeof msg.content === 'string'
        ? msg.content
        : (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      const images = Array.isArray(msg.content)
        ? msg.content.filter((b) => b.type === 'image').map((b) => ({
            data: b.source?.data || b.data || '',
            url: b.ref ? withBase(b.ref) : '',
            mimeType: b.mimeType || b.source?.media_type || b.media_type || 'image/png',
          }))
        : [];
      if (content || images.length > 0) {
        userCount++;
        const el = messageRenderer.renderUserMessage({ content: content || '', images: images.length > 0 ? images : undefined }, true);
        if (typeof entry.id === 'string') el.dataset.entryId = entry.id;
        attachFullEntryLoader(entry, el, (full) => {
          const text = (full.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
          replaceRenderedMessage(el, () => {
            const next = messageRenderer.renderUserMessage({ content: text, images: images.length > 0 ? images : undefined }, true);
            if (typeof entry.id === 'string') next.dataset.entryId = entry.id;
            return next;
          });
        });
      }
      return;
    }

    if (msg.role === 'assistant') {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const textBlocks = content.filter((b) => b.type === 'text');
      const thinkingBlocks = content.filter((b) => b.type === 'thinking');
      const toolCalls = content.filter((b) => b.type === 'toolCall');
      const contentBlocks = content.filter((b) => b.type === 'text' || b.type === 'thinking');
      const text = textBlocks.map((b) => b.text).join('');

      if (msg.stopReason === 'error' && msg.errorMessage) {
        assistantCount++;
        if (text || thinkingBlocks.length > 0) {
          messageRenderer.renderAssistantMessage({ content: contentBlocks.length > 0 ? contentBlocks : text, usage: msg.usage }, false, true);
        }
        messageRenderer.renderError(humanizeModelError(msg.errorMessage), true);
      } else if (text || thinkingBlocks.length > 0) {
        assistantCount++;
        const el = messageRenderer.renderAssistantMessage({ content: contentBlocks.length > 0 ? contentBlocks : text, usage: msg.usage }, false, true);
        attachFullEntryLoader(entry, el, (full) => {
          const blocks = (full.message?.content || []).filter((b) => b.type === 'text' || b.type === 'thinking');
          replaceRenderedMessage(el, () => messageRenderer.renderAssistantMessage({ content: blocks, usage: full.message?.usage }, false, true));
        });
      }

      for (const tc of toolCalls) {
        toolCardCount++;
        toolCardRenderer.createHistoryCard({ toolCallId: tc.id, toolName: tc.name, args: tc.arguments || {} });
      }
      // What this model call cost, kept on its first tool step so a folded
      // run of steps can show the total.
      if (toolCalls.length > 0 && msg.usage?.cost?.total > 0) {
        const card = toolCardRenderer.toolCards.get(toolCalls[0].id);
        if (card) card.dataset.stepCost = String(msg.usage.cost.total);
      }
      return;
    }

    if (msg.role === 'toolResult') {
      toolResultCount++;
      toolCardRenderer.addHistoryResult(msg.toolCallId, { content: msg.content || [] }, msg.isError);
      attachFullEntryLoader(entry, toolCardRenderer.toolCards.get(msg.toolCallId), (full) => {
        toolCardRenderer.addHistoryResult(msg.toolCallId, { content: full.message?.content || [] }, full.message?.isError);
      });
    }
  }

  function processRange(start, end, target, config, done) {
    let index = start;
    const background = !!config.background;
    const budget = background ? 5 : 7;
    function batch() {
      if (myGeneration !== renderGeneration) {
        clearMountTarget();
        return;
      }
      const deadline = performance.now() + budget;
      setMountTarget(target);
      while (index < end) {
        renderOne(messages[index], !!config.trackLatestUsage);
        index++;
        if (performance.now() >= deadline) break;
      }
      clearMountTarget();
      if (index < end) scheduleHistoryWork(batch, background);
      else done();
    }
    batch();
  }

  function updateSummary() {
    updateCostDisplay();
    updateTokenUsage();
  }

  function insertBeforePreservingPosition(fragment, beforeNode) {
    let anchor = beforeNode || messagesContainer.firstChild;
    // The anchor may have been moved into a history page since it was chosen.
    while (anchor && anchor.parentNode && anchor.parentNode !== messagesContainer) anchor = anchor.parentNode;
    if (anchor && anchor.parentNode !== messagesContainer) anchor = messagesContainer.firstChild;
    const anchorTop = anchor?.getBoundingClientRect().top;
    const previousAnchorMode = messagesContainer.style.overflowAnchor;
    historyPrependInProgress = true;
    messagesContainer.style.overflowAnchor = 'none';
    messagesContainer.insertBefore(fragment, anchor || null);
    if (anchor && Number.isFinite(anchorTop)) {
      messagesContainer.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
      previousMessagesScrollTop = messagesContainer.scrollTop;
    }
    requestAnimationFrame(() => {
      messagesContainer.style.overflowAnchor = previousAnchorMode;
      historyPrependInProgress = false;
    });
  }

  function complete() {
    updateSummary();
    messageRenderer.flushPendingMath();
    options.onDone?.();
    console.log(`[History] Done: ${userCount} users, ${assistantCount} assistants, ${toolCardCount} tools, ${toolResultCount} results`);
  }

  if (messages.length === 0) {
    options.onReady?.();
    complete();
    return;
  }

  if (prepend) {
    const page = createHistoryPage();
    processRange(0, messages.length, page, { background: true, trackLatestUsage: false }, () => {
      if (myGeneration !== renderGeneration) return;
      // Marks the seam between this (older) file and the one that continues it.
      if (options.leader) page.appendChild(options.leader);
      mountHistoryPage(page, options.beforeNode || messagesContainer.firstChild, insertBeforePreservingPosition);
      options.onReady?.();
      complete();
    });
    return;
  }

  const tailStart = Math.max(0, messages.length - HISTORY_VISIBLE_TAIL);
  if (deferOlder && tailStart > 0) {
    historyBufferedEntries = messages.slice(0, tailStart);
  }
  const tailFragment = document.createDocumentFragment();
  processRange(tailStart, messages.length, tailFragment, { background: false, trackLatestUsage: true }, () => {
    if (myGeneration !== renderGeneration) return;
    const tailAnchor = tailFragment.firstChild;
    messagesContainer.appendChild(tailFragment);
    jumpMessagesToBottom();
    updateSummary();
    options.onReady?.();
    messageRenderer.flushPendingMath();

    if (tailStart === 0 || deferOlder) {
      complete();
      return;
    }

    const olderPage = createHistoryPage();
    processRange(0, tailStart, olderPage, { background: true, trackLatestUsage: false }, () => {
      if (myGeneration !== renderGeneration) return;
      mountHistoryPage(olderPage, tailAnchor, insertBeforePreservingPosition);
      complete();
    });
  });
}

// ═══════════════════════════════════════
// UI helpers
// ═══════════════════════════════════════

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}:${String(rem).padStart(2, '0')}`;
}

function workStatusCopy(phase) {
  if (phase === 'thinking') return t('workThinking');
  if (phase === 'writing') return t('workWriting');
  if (phase === 'tool') return activeToolName ? t('workToolNamed', { name: activeToolName }) : t('workTool');
  if (phase === 'compacting') return t('workCompacting');
  if (phase === 'starting') return t('workStarting');
  return '';
}

function stopElapsedClock() {
  if (workElapsedTimer) clearTimeout(workElapsedTimer);
  workElapsedTimer = null;
}

function refreshElapsedClock() {
  if (!workStartedAt || !statusElapsed || document.visibilityState === 'hidden') return;
  const next = formatElapsed(Date.now() - workStartedAt);
  if (statusElapsed.textContent !== next) statusElapsed.textContent = next;
  stopElapsedClock();
  // Align updates to second boundaries so the clock feels steady and causes
  // one DOM write per visible second, not one per state reconciliation.
  workElapsedTimer = setTimeout(refreshElapsedClock, 1000 - (Date.now() % 1000) + 12);
}

function setWorkPhase(phase, options = {}) {
  const valid = new Set(['idle', 'starting', 'thinking', 'writing', 'tool', 'compacting']);
  const nextPhase = valid.has(phase) ? phase : (state.isStreaming ? 'starting' : 'idle');
  const authoritativeStart = Number(options.startedAt);
  const sameStart = !(authoritativeStart > 0) || authoritativeStart === workStartedAt;
  if (nextPhase === workPhase && sameStart && (nextPhase !== 'tool' || statusText?.dataset.toolName === activeToolName)) return;
  workPhase = nextPhase;
  if (statusText) statusText.dataset.toolName = workPhase === 'tool' ? activeToolName : '';
  const inputArea = inputAreaEl;
  if (workPhase === 'idle') {
    workStartedAt = 0;
    activeToolName = '';
    stopElapsedClock();
    statusEl?.classList.remove('working', 'thinking', 'writing', 'tool', 'starting', 'compacting');
    inputArea?.classList.remove('working');
    statusElapsed?.classList.add('hidden');
    if (statusElapsed) statusElapsed.textContent = '';
    refreshStatusPresentation();
    return;
  }
  if (authoritativeStart > 0) workStartedAt = authoritativeStart;
  else if (!workStartedAt) workStartedAt = Date.now();
  statusEl?.classList.remove('thinking', 'writing', 'tool', 'starting', 'compacting');
  statusEl?.classList.add('working', workPhase);
  inputArea?.classList.add('working');
  if (statusElapsed) statusElapsed.classList.remove('hidden');
  if (!workElapsedTimer) refreshElapsedClock();
  refreshStatusPresentation();
}

function applyAuthoritativeWorkState(data = {}, shouldUpdateUI = true) {
  if (data.compactionState) applyCompactionState(data.compactionState, false);
  const serverState = data.workState || {};
  const busy = compactionState.active || (typeof data.isStreaming === 'boolean'
    ? data.isStreaming
    : serverState.active === true);
  state.setStreaming(busy);
  if (busy && serverState.phase === 'tool') activeToolName = serverState.toolName || '';
  else if (busy && serverState.phase !== 'tool') activeToolName = '';
  setWorkPhase(busy ? (compactionState.active ? 'compacting' : (serverState.phase || 'starting')) : 'idle', {
    startedAt: compactionState.active ? compactionState.startedAt : serverState.startedAt,
  });
  if (shouldUpdateUI) updateUI();
}

function refreshStatusPresentation() {
  const working = state.isStreaming || workPhase !== 'idle';
  const nextText = working
    ? (workStatusCopy(workPhase) || t('piWorking'))
    : (connectionState === 'connected' ? (tailscaleUrl ? `${t('connected')} · TS` : t('connected')) : t('disconnected'));
  const nextTitle = working
    ? t('escStop')
    : (connectionState === 'connected' ? (tailscaleUrl || t('connectedPi')) : t('waitingReconnect'));
  statusIndicator.classList.toggle('streaming', working);
  statusIndicator.classList.toggle('connected', !working && connectionState === 'connected');
  statusIndicator.classList.toggle('disconnected', !working && connectionState === 'disconnected');
  if (statusText.textContent !== nextText) statusText.textContent = nextText;
  if (statusText.title !== nextTitle) statusText.title = nextTitle;
  updateTabTitle();
}

function updateCostDisplay() {
  if (sessionTotalCost > 0) {
    sessionCostEl.textContent = `$${sessionTotalCost.toFixed(4)}`;
    sessionCostEl.classList.add('visible');
  } else {
    sessionCostEl.classList.remove('visible');
  }
}

function clearContextUsage() {
  contextRefreshSequence++;
  currentContextUsage = null;
  lastInputTokens = 0;
  lastUsage = null;
  updateTokenUsage();
}

function applyContextUsage(usage) {
  if (!usage || typeof usage !== 'object') return;
  // A compaction estimate is useful in the completed lifecycle row, but it is
  // not current provider usage. The compact header must show unknown until Pi
  // reports the first authoritative post-compaction assistant usage.
  currentContextUsage = usage.estimatedAfterCompaction
    ? { ...usage, tokens: null, awaitingFreshUsage: true }
    : { ...usage };
  if (typeof currentContextUsage.tokens === 'number') lastInputTokens = currentContextUsage.tokens;
  else lastInputTokens = 0;
  if (Number(usage.contextWindow) > 0) contextWindowSize = Number(usage.contextWindow);
  updateTokenUsage();
}

function getDisplayedContextTokens() {
  if (currentContextUsage && Object.hasOwn(currentContextUsage, 'tokens')) {
    return typeof currentContextUsage.tokens === 'number' ? currentContextUsage.tokens : null;
  }
  return lastInputTokens > 0 ? lastInputTokens : null;
}

function updateTokenUsage() {
  const displayedTokens = getDisplayedContextTokens();
  const hasTokens = typeof displayedTokens === 'number' && Number.isFinite(displayedTokens) && displayedTokens >= 0;
  if (hasTokens && contextWindowSize > 0) {
    const pct = Math.max(0, Math.round((displayedTokens / contextWindowSize) * 100));
    tokenUsageEl.textContent = pct === 0 && displayedTokens > 0 ? '<1%' : `${pct}%`;
    tokenUsageEl.classList.add('visible');
    tokenUsageEl.classList.remove('warning', 'critical');
    if (pct >= 80) {
      tokenUsageEl.classList.add('critical');
    } else if (pct >= 60) {
      tokenUsageEl.classList.add('warning');
    }
    const sourceLabel = contextSourceCopy({ contextSource: contextWindowSource }).detail;
    tokenUsageEl.title = t('ctxTitle', {
      used: `${(displayedTokens / 1000).toFixed(1)}K`,
      total: formatContextSize(contextWindowSize),
      source: sourceLabel,
    });
    if (pct >= 80 && !compactionState.active) {
      showCompactButton();
    } else {
      hideCompactButton();
    }
  } else if (hasTokens) {
    // No context window info yet, just show raw tokens.
    tokenUsageEl.textContent = `${(displayedTokens / 1000).toFixed(1)}k`;
    tokenUsageEl.classList.add('visible');
    tokenUsageEl.classList.remove('warning', 'critical');
    tokenUsageEl.title = t('ctxUsageCurrent');
    hideCompactButton();
  } else {
    tokenUsageEl.textContent = compactionState.active ? '…' : '—';
    tokenUsageEl.classList.add('visible');
    tokenUsageEl.classList.remove('warning', 'critical');
    tokenUsageEl.title = compactionState.active ? t('workCompacting') : t('ctxUsageUnknown');
    hideCompactButton();
  }
  if (typeof updateContextViz === 'function') {
    const viz = document.getElementById('context-viz');
    if (viz && !viz.classList.contains('hidden')) updateContextViz();
  }
}

function showCompactButton() {
  if (compactionState.active || document.getElementById('compact-btn')) return;
  const btn = document.createElement('button');
  btn.id = 'compact-btn';
  btn.className = 'compact-btn';
  btn.type = 'button';
  btn.textContent = t('compactBtn');
  btn.title = t('compactBtnTitle');
  btn.setAttribute('aria-label', t('compactBtnTitle'));
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add('is-working');
    btn.textContent = t('compactWorkingShort');
    const result = await rpcCommand({ type: 'compact' }, t('compactWorkingShort'));
    if (result?.success) hideCompactButton();
    else {
      btn.disabled = false;
      btn.classList.remove('is-working');
      btn.textContent = t('compactBtn');
    }
  });
  // Keep the action in the same fixed-height group as the usage pill. This
  // prevents the critical state from pushing the status cluster out of line.
  const group = tokenUsageEl.closest('.context-usage-group') || tokenUsageEl.parentElement;
  group.appendChild(btn);
}

function hideCompactButton() {
  const btn = document.getElementById('compact-btn');
  if (btn) btn.remove();
}

async function fetchContextWindow() {
  // Delegate to fetchModelInfo which also updates the model button
  await fetchModelInfo();
}

let tailscaleUrl = '';

function updateConnectionStatus(status) {
  const previous = connectionState;
  connectionState = status;
  refreshStatusPresentation();

  if (status === 'connected') {
    if (previous === 'disconnected') showToast(t('reconnected'), 'success', 2200);
    if (!tailscaleUrl) {
      // Delay health check to avoid competing with mirror_sync during reconnect.
      // Never overwrite a work phase that started while this request was open.
      setTimeout(() => {
        fetch('/api/health').then(r => r.json()).then(data => {
          if (data.tailscaleUrl) tailscaleUrl = data.tailscaleUrl;
          refreshStatusPresentation();
        }).catch(() => {});
      }, 3000);
    }
  } else if (status === 'disconnected' && previous === 'connected') {
    showToast(t('reconnecting'), 'warning', 3200);
  }
}

function updateUI() {
  const isStreaming = state.isStreaming;
  refreshStatusPresentation();

  messageInput.disabled = false;
  sendBtn.disabled = false;

  if (isStreaming) {
    abortBtn.classList.remove('hidden');
    sendBtn.classList.add('hidden');
  } else {
    abortBtn.classList.add('hidden');
    sendBtn.classList.remove('hidden');
    flushQueue();
  }
}

// ═══════════════════════════════════════
// WebSocket session switch handler
// ═══════════════════════════════════════

// Update the browser immediately when Pi begins replacing the session. The
// session_start snapshot (or the bounded state probe for a Web-created empty
// session) supplies the authoritative new sessionFile.
function prepareForSessionSwitch(detail = {}) {
  console.log('[App] Session switching', detail.sessionFile || detail.action || '');
  renderGeneration++;
  historyPageState = null;
  historyBufferedEntries = [];
  historyBufferedLoading = false;
  historyPreviewSessionFile = null;
  viewingActiveSession = true;
  resetConversationMetrics();
  currentStreamingElement = null;
  currentStreamingThinking = '';
  currentStreamingText = '';
  resetStreamingDeltas();
  if (toolUpdateFrame !== null) cancelAnimationFrame(toolUpdateFrame);
  toolUpdateFrame = null;
  pendingToolUpdates.clear();
  state.reset();
  messageRenderer.clear();
  toolCardRenderer.clear();
  messageRenderer.renderWelcome();
  sidebar.clearActive();
  updateMirrorInputState();
  updateMirrorLiveIndicator();
}

wsClient.addEventListener('sessionSwitch', (event) => {
  prepareForSessionSwitch(event.detail);
});

// ═══════════════════════════════════════
// Theme / Settings
// ═══════════════════════════════════════



const settingsBtn = document.getElementById('settings-btn');
const settingsPanel = document.getElementById('settings-panel');
const settingsOverlay = document.getElementById('settings-overlay');
const settingsClose = document.getElementById('settings-close');
const themeGrid = document.getElementById('theme-grid');
const appearanceModeSelect = document.getElementById('appearance-mode-select');
const appearanceModeHint = document.getElementById('appearance-mode-hint');
let automaticThemeTimer = null;

const toggleAutoCompact = document.getElementById('toggle-auto-compact');
const btnThinkingLevel = document.getElementById('btn-thinking-level');
const toggleShowThinking = document.getElementById('toggle-show-thinking');
const tokenSaverBtn = document.getElementById('toggle-token-saver');
const tokenSaverHeaderBtn = document.getElementById('token-saver-btn');

function updateTokenSaverBtn() {
  const buttons = [tokenSaverBtn, tokenSaverHeaderBtn].filter(Boolean);
  for (const button of buttons) {
    button.className = `${button === tokenSaverHeaderBtn ? 'token-saver-tag' : 'settings-toggle'}${tokenSaverEnabled ? ' on' : ''}`;
    button.title = t(tokenSaverEnabled ? 'tokenSaverOn' : 'tokenSaverOff');
    button.setAttribute('aria-pressed', String(tokenSaverEnabled));
  }
}
updateTokenSaverBtn();

function appearanceHintKey(mode) {
  if (mode === 'time') return 'appearanceTimeHint';
  if (mode === 'light') return 'appearanceLightHint';
  if (mode === 'dark') return 'appearanceDarkHint';
  if (mode === 'manual') return 'appearanceManualHint';
  return 'appearanceSystemHint';
}

function refreshAppearanceControls() {
  const mode = getAppearanceMode();
  if (appearanceModeSelect) {
    appearanceModeSelect.value = mode;
    for (const option of appearanceModeSelect.options) {
      const keys = {
        system: 'appearanceSystem',
        time: 'appearanceTime',
        light: 'appearanceLight',
        dark: 'appearanceDark',
        manual: 'appearanceManual',
      };
      option.textContent = t(keys[option.value] || 'appearanceSystem');
    }
  }
  if (appearanceModeHint) appearanceModeHint.textContent = t(appearanceHintKey(mode));
}

function refreshThemeGridSelection() {
  const current = getCurrentTheme();
  themeGrid?.querySelectorAll('.theme-swatch').forEach((swatch) => {
    const selected = swatch.dataset.theme === current;
    swatch.classList.toggle('active', selected);
    swatch.setAttribute('aria-pressed', String(selected));
  });
}

function scheduleAutomaticThemeRefresh() {
  if (automaticThemeTimer) clearTimeout(automaticThemeTimer);
  automaticThemeTimer = null;
  if (getAppearanceMode() !== 'time') return;
  const now = new Date();
  const next = new Date(now);
  if (now.getHours() < 7) {
    next.setHours(7, 0, 1, 0);
  } else if (now.getHours() < 19) {
    next.setHours(19, 0, 1, 0);
  } else {
    next.setDate(next.getDate() + 1);
    next.setHours(7, 0, 1, 0);
  }
  automaticThemeTimer = setTimeout(() => {
    refreshAutomaticTheme();
    refreshThemeGridSelection();
    scheduleAutomaticThemeRefresh();
  }, Math.max(1000, next.getTime() - now.getTime()));
}

function buildThemeGrid() {
  themeGrid.replaceChildren();
  const current = getCurrentTheme();

  // Built-in themes first, then the user's own.
  for (const theme of allThemes()) {
    const id = theme.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.theme = id;
    btn.className = `theme-swatch${current === id ? ' active' : ''}${theme.builtIn ? '' : ' custom'}`;
    btn.setAttribute('aria-pressed', String(current === id));
    const colors = document.createElement('span');
    colors.className = 'swatch-colors';
    for (const color of theme.colors || []) {
      const dot = document.createElement('span');
      dot.className = 'swatch-dot';
      dot.style.background = color;
      colors.appendChild(dot);
    }
    const name = document.createElement('span');
    name.className = 'swatch-name';
    name.textContent = theme.name;
    btn.append(colors, name);
    btn.title = t('useTheme', { name: theme.name });
    btn.addEventListener('click', () => {
      themeEditor.close();
      selectTheme(id);
      refreshAppearanceControls();
      refreshThemeGridSelection();
      scheduleAutomaticThemeRefresh();
      themeEditor.render();
    });
    themeGrid.appendChild(btn);
  }
}

// ── Worktrees ─────────────────────────────────────────────────────────
// The manager loads on first use.
let worktreePanel = null;
async function openWorktreeManager(root) {
  if (!worktreePanel) {
    const { createWorktreePanel } = await import('./worktrees.js');
    worktreePanel = createWorktreePanel({
      notify: (message, kind = 'info') => showToast(message, kind, kind === 'error' ? 4600 : 2600),
      openWorktree,
      onChanged: () => { void sidebar.loadSessions({ quiet: true }); },
    });
  }
  await worktreePanel.open(root);
}

const sameFolderPath = (a, b) => {
  const clean = (value) => String(value || '').replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return !!a && !!b && clean(a) === clean(b);
};

// Switching to a worktree means working in its folder: join a session that
// is already running there, else resume the most recent one recorded there,
// else start a new one.
async function openWorktree(worktree) {
  const currentPort = IN_HUB ? currentHubPort() : Number(location.port || 0);
  const running = liveInstances.find((item) => sameFolderPath(item.cwd, worktree.path) && Number(item.port) !== currentPort);
  if (running) {
    window.location.assign(IN_HUB ? `/w/${running.port}/` : `${location.protocol}//${location.hostname}:${running.port}/`);
    return;
  }
  const res = await fetch('/api/git/worktrees/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // The hub starts new sessions itself; a single Pi needs a file to switch to.
    body: JSON.stringify({ root: worktree.path, path: worktree.path, create: !IN_HUB }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  if (IN_HUB) {
    await hubOpenSession(data.sessionFile ? { sessionFile: data.sessionFile } : { cwd: worktree.path });
    return;
  }
  const result = await rpcCommand({ type: 'resume_session', sessionFile: data.sessionFile }, t('worktreeSwitching'));
  if (!result?.success) throw new Error(result?.error || t('worktreeOpenFailed'));
}

// The editor is only needed inside Settings, so its code loads on first use.
let themeEditor = { render() {}, close() {}, isEditing: () => false };
let themeEditorLoading = null;
function ensureThemeEditor() {
  if (!themeEditorLoading) {
    themeEditorLoading = import('./theme-editor.js').then((module) => {
      themeEditor = module.createThemeEditor({
        host: document.getElementById('theme-custom'),
        notify: (message, kind = 'info') => showToast(message, kind, kind === 'error' ? 4200 : 2200),
        onChange: () => {
          refreshAppearanceControls();
          buildThemeGrid();
          scheduleAutomaticThemeRefresh();
        },
      });
    }).catch(() => { themeEditorLoading = null; });
  }
  return themeEditorLoading;
}

appearanceModeSelect?.addEventListener('change', () => {
  themeEditor.close();
  setAppearanceMode(appearanceModeSelect.value);
  refreshAppearanceControls();
  refreshThemeGridSelection();
  scheduleAutomaticThemeRefresh();
});

// ── Settings tabs ─────────────────────────────────────────────────────
// The management panes are separate modules, loaded when first shown.
const settingsPaneLoaders = {
  accounts: async (host) => {
    const { mountAccounts } = await import('./settings-accounts.js');
    return mountAccounts(host, {
      notify: (message, kind = 'info') => showToast(message, kind, kind === 'error' ? 5200 : 2400),
      onAccountsChanged: () => { void fetchModelInfo({ showStatus: false, refreshProviderMetadata: false }); },
      useModel: async (provider, modelId) => {
        const result = await rpcCommand({ type: 'set_model', provider, modelId });
        if (result?.success) void fetchModelInfo({ showStatus: false, refreshProviderMetadata: false });
        return !!result?.success;
      },
    });
  },
  advanced: async (host) => {
    const { mountAdvanced } = await import('./settings-advanced.js');
    return mountAdvanced(host, {
      notify: (message, kind = 'info') => showToast(message, kind, kind === 'error' ? 5200 : 2400),
      reload: async () => !!(await rpcCommand({ type: 'reload_models' }))?.success,
    });
  },
  packages: async (host) => {
    const { mountPackages } = await import('./settings-packages.js');
    return mountPackages(host, {
      notify: (message, kind = 'info') => showToast(message, kind, kind === 'error' ? 5200 : 2400),
      // Pi rebuilds its extensions on reload, this server included; the page
      // reconnects by itself afterwards.
      reload: async () => {
        const result = await rpcCommand({ type: 'reload_models' });
        if (!result?.success) showToast(result?.error || t('pkgReloadFailed'), 'error', 5200);
        return !!result?.success;
      },
    });
  },
};
const settingsPanes = {};
let activeSettingsTab = 'general';
function showSettingsTab(name) {
  activeSettingsTab = name;
  for (const tab of document.querySelectorAll('.settings-tab')) {
    const selected = tab.dataset.settingsTab === name;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
  }
  for (const pane of document.querySelectorAll('.settings-pane')) pane.hidden = pane.id !== `settings-pane-${name}`;
  settingsPanel.classList.toggle('wide', name !== 'general');
  const subtitle = document.getElementById('settings-subtitle');
  if (subtitle) subtitle.textContent = t({ accounts: 'settingsSubtitleAccounts', packages: 'settingsSubtitlePackages', advanced: 'settingsSubtitleAdvanced' }[name] || 'settingsSubtitle');
  const loader = settingsPaneLoaders[name];
  if (!loader) return;
  const host = document.getElementById(`settings-pane-${name}`);
  if (settingsPanes[name]) { settingsPanes[name].then((pane) => pane?.refresh?.()); return; }
  host.textContent = t('loading');
  settingsPanes[name] = loader(host).catch((error) => { host.textContent = String(error?.message || error); delete settingsPanes[name]; return null; });
}
for (const tab of document.querySelectorAll('.settings-tab')) tab.addEventListener('click', () => showSettingsTab(tab.dataset.settingsTab));
// The panes are built with the language they were opened in; rebuild them
// when it changes.
onLocaleChange(() => {
  for (const name of Object.keys(settingsPanes)) {
    settingsPanes[name].then((pane) => pane?.destroy?.());
    delete settingsPanes[name];
  }
  if (!settingsPanel.classList.contains('hidden')) showSettingsTab(activeSettingsTab);
});

async function openSettings() {
  closeCommandPalette();
  closeModelDropdown();
  closeThinkingMenu();
  closePlanModeMenu();
  if (contextViz) contextViz.classList.add('hidden');
  refreshAutomaticTheme();
  refreshAppearanceControls();
  buildThemeGrid();
  ensureThemeEditor().then(() => themeEditor.render());
  document.body.classList.add('settings-open');
  settingsPanel.classList.remove('hidden');
  settingsOverlay.classList.remove('hidden');
  scheduleObstructionLayoutUpdate();

  // Fetch current state for toggles
  try {
    const resp = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'get_state' }),
    });
    const data = await resp.json();
    if (data.success && data.data) {
      const s = data.data;
      if (s.tokenSaverEnabled !== undefined) {
        tokenSaverEnabled = !!s.tokenSaverEnabled;
        localStorage.setItem('tau-token-saver', String(tokenSaverEnabled));
        updateTokenSaverBtn();
      }

      // Thinking level
      currentThinkingLevel = s.thinkingLevel || 'off';
      const level = THINKING_LEVELS().find(item => item.id === currentThinkingLevel) || THINKING_LEVELS()[0];
      btnThinkingLevel.textContent = level.label;
      updateThinkingBtn();
    }
  } catch (e) {
    // Silent
  }

  // Fetch auth state
  try {
    const authData = await rpcCommand({ type: 'get_auth' });
    if (authData?.success && authData.data?.configured) {
      authSection.style.display = '';
      toggleAuth.className = `settings-toggle${authData.data.enabled ? ' on' : ''}`;
    } else {
      authSection.style.display = 'none';
    }
  } catch {
    authSection.style.display = 'none';
  }
}

function closeSettings() {
  // An unsaved theme edit is only a preview; leaving settings discards it.
  themeEditor.close();
  settingsPanel.classList.add('hidden');
  settingsOverlay.classList.add('hidden');
  document.body.classList.remove('settings-open');
  scheduleObstructionLayoutUpdate();
}

settingsBtn.addEventListener('click', () => openSettings());
settingsClose.addEventListener('click', closeSettings);
settingsOverlay.addEventListener('click', closeSettings);

// Token saver is intentionally conservative: it does not rewrite prompts or
// truncate history. It disables reasoning tokens and restores the previous level.
async function toggleTokenSaver() {
  const buttons = [tokenSaverBtn, tokenSaverHeaderBtn].filter(Boolean);
  buttons.forEach(button => { button.disabled = true; });
  try {
    const result = await rpcCommand({ type: 'set_token_saver', enabled: !tokenSaverEnabled }, t('tokenSaverWorking'));
    if (result?.success && result.data) {
      tokenSaverEnabled = !!result.data.enabled;
      localStorage.setItem('tau-token-saver', String(tokenSaverEnabled));
      currentThinkingLevel = result.data.thinkingLevel || currentThinkingLevel;
      updateTokenSaverBtn();
      updateThinkingBtn();
      showToast(t(tokenSaverEnabled ? 'tokenSaverOn' : 'tokenSaverOff'), 'success', 2200);
    }
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
}

tokenSaverBtn?.addEventListener('click', toggleTokenSaver);
tokenSaverHeaderBtn?.addEventListener('click', toggleTokenSaver);

// Completion notifications toggle (per browser)
const toggleNotify = document.getElementById('toggle-notify');
const notifyKindsRow = document.getElementById('setting-notify-kinds');
function syncNotifyToggle() {
  if (!toggleNotify) return;
  const on = notificationsEnabled();
  toggleNotify.classList.toggle('on', on);
  toggleNotify.setAttribute('aria-checked', on ? 'true' : 'false');
  // Which occasions notify is only a question while notifications are on.
  if (notifyKindsRow) {
    notifyKindsRow.hidden = !on;
    const kinds = notifyKinds();
    for (const box of notifyKindsRow.querySelectorAll('input[data-notify-kind]')) box.checked = kinds[box.dataset.notifyKind] !== false;
  }
}
notifyKindsRow?.addEventListener('change', (event) => {
  const box = event.target.closest?.('input[data-notify-kind]');
  if (box) setNotifyKind(box.dataset.notifyKind, box.checked);
});
syncNotifyToggle();
toggleNotify?.addEventListener('click', async () => {
  if (notificationsEnabled()) {
    await setNotificationsEnabled(false);
    syncNotifyToggle();
    showToast(t('notifyOff'), 'success', 2000);
    return;
  }
  if (!notificationsSupported()) {
    showToast(t('notifyNeedsSecure'), 'info', 5000);
    return;
  }
  const granted = await setNotificationsEnabled(true);
  syncNotifyToggle();
  showToast(t(granted ? 'notifyOn' : 'notifyBlocked'), granted ? 'success' : 'error', granted ? 2000 : 5000);
});

// Auto-compaction toggle
toggleAutoCompact.addEventListener('click', async () => {
  const wasOn = toggleAutoCompact.classList.contains('on');
  toggleAutoCompact.disabled = true;
  const data = await rpcCommand({ type: 'set_auto_compaction', enabled: !wasOn });
  toggleAutoCompact.disabled = false;
  if (data?.success) {
    const enabled = data.data?.enabled !== false;
    toggleAutoCompact.classList.toggle('on', enabled);
    showToast(t(enabled ? 'autoCompactOn' : 'autoCompactOff'), 'success', 2000);
  }
});

// Thinking level cycle (settings panel button)
btnThinkingLevel.addEventListener('click', async () => {
  const data = await rpcCommand({ type: 'cycle_thinking_level' }, t('adjustingThink'));
  if (data?.success && data.data?.level) {
    currentThinkingLevel = data.data.level;
    const level = THINKING_LEVELS().find(item => item.id === currentThinkingLevel) || THINKING_LEVELS()[0];
    btnThinkingLevel.textContent = level.label;
    updateThinkingBtn();
    showToast(t('thinkingSet', { level: level.label }), 'success', 2000);
  }
});

// Show thinking toggle (local pref)
const showThinking = localStorage.getItem('tau-show-thinking') !== 'false';
toggleShowThinking.className = `settings-toggle${showThinking ? ' on' : ''}`;
if (!showThinking) document.body.classList.add('hide-thinking');

const toggleFoldSteps = document.getElementById('toggle-fold-steps');
if (toggleFoldSteps) {
  const sync = () => { toggleFoldSteps.classList.toggle('on', foldSteps); toggleFoldSteps.setAttribute('aria-checked', String(foldSteps)); };
  sync();
  toggleFoldSteps.addEventListener('click', () => { void setFoldSteps(!foldSteps).then(sync); sync(); });
}

toggleShowThinking.addEventListener('click', () => {
  const isOn = toggleShowThinking.classList.contains('on');
  toggleShowThinking.className = `settings-toggle${isOn ? '' : ' on'}`;
  document.body.classList.toggle('hide-thinking', isOn);
  localStorage.setItem('tau-show-thinking', !isOn);
});

// Auth toggle
const toggleAuth = document.getElementById('toggle-auth');
const authSection = document.getElementById('settings-auth-section');

toggleAuth.addEventListener('click', async () => {
  const isOn = toggleAuth.classList.contains('on');
  const data = await rpcCommand({ type: 'set_auth', enabled: !isOn });
  if (data?.success) {
    toggleAuth.className = `settings-toggle${!isOn ? ' on' : ''}`;
  }
});

// ═══════════════════════════════════════
// Provider settings
// ═══════════════════════════════════════

let editingRelayId = null;

async function loadRelayProviders() {
  try {
    const resp = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'get_providers' }),
    });
    const data = await resp.json();
    if (data?.success && Array.isArray(data.data?.providers)) {
      relayProviders = data.data.providers;
      relayBackendReady = true;
    } else {
      relayBackendReady = false;
    }
  } catch {
    relayBackendReady = false;
  }
}

function parseContextInput(raw) {
  const text = String(raw || '').trim().toLowerCase().replace(/,/g, '');
  if (!text) return null;
  const match = text.match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
  if (!match) return NaN;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return NaN;
  if (match[2] === 'm') return Math.round(value * 1000000);
  if (match[2] === 'k') return Math.round(value * 1000);
  return Math.round(value);
}

async function editModelContext(model) {
  const source = contextSourceCopy(model);
  const official = model.officialContextWindow ? formatContextSize(model.officialContextWindow) : t('ctxNone');
  const relay = model.providerContextWindow ? formatContextSize(model.providerContextWindow) : t('ctxNone');
  const current = model.contextWindow ? formatContextSize(model.contextWindow) : t('ctxUnknown');
  const hint = [
    t('ctxEditCurrent', { value: current, source: source.short }),
    t('ctxEditOfficial', { value: official }),
    t('ctxEditRelay', { value: relay }),
    t('ctxEditHint'),
  ].join('\n');
  closeModelDropdown();
  const result = await requestInlineDialog('input', {
    title: t('ctxEditLead', { name: formatModelName(model) }),
    message: hint,
    placeholder: t('ctxEditHint'),
    prefill: model.contextWindow ? String(model.contextWindow) : '',
    allowEmpty: true,
  });
  if (result.cancelled) return;
  const entered = result.value ?? '';
  const reset = !String(entered).trim();
  const nextWindow = reset ? null : parseContextInput(entered);
  if (!reset && !Number.isFinite(nextWindow)) {
    showToast(t('ctxEditInvalid'), 'error', 3600);
    return;
  }
  const data = await rpcCommand({
    type: 'save_model_context',
    provider: model.provider,
    modelId: model.id,
    contextWindow: nextWindow,
    reset,
  }, reset ? t('ctxResetting') : t('ctxSaving'));
  if (!data?.success) return;
  await fetchModelInfo({ refreshProviderMetadata: true });
  if (data.data?.activeModelRefreshed && Number(data.data?.runtimeContextWindow) > 0) {
    contextWindowSize = Number(data.data.runtimeContextWindow);
    contextWindowSource = 'runtime';
    if (currentContextUsage) currentContextUsage = { ...currentContextUsage, contextWindow: contextWindowSize };
    updateTokenUsage();
  }
  showToast(reset ? t('ctxResetOk', { name: formatModelName(model) }) : t('ctxSaved', {
    name: formatModelName(model),
    value: formatContextSize(data.data?.contextWindow || nextWindow),
  }), 'success', 2800);
}

function slugifyRelayId(name) {
  const ascii = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii) return ascii.slice(0, 32);
  return `relay-${Date.now().toString(36)}`;
}

function showRelayEditor(provider) {
  if (!modelDropdownMenu) return;
  closeThinkingMenu();
  editingRelayId = provider?.id || '';
  const isNew = !provider;
  const api = provider?.api || 'openai-completions';
  modelDropdown.classList.add('open');
  modelDropdownBtn.setAttribute('aria-expanded', 'true');
  modelDropdownMenu.classList.remove('hidden');
  modelDropdownMenu.innerHTML = `
    <div class="relay-editor in-model-menu">
      <div class="relay-editor-title">${isNew ? t('addRelayTitle') : t('editRelayTitle', { name: escapeHtml(provider.name || provider.id) })}</div>
      <p class="settings-lead">${t('relayLead')}</p>
      <label class="relay-field">
        <span>${t('name')}</span>
        <input id="relay-name" class="settings-input relay-input" placeholder="${escapeHtml(t('namePh'))}" value="${escapeHtml(provider?.name || '')}" />
      </label>
      <label class="relay-field">
        <span>${t('apiUrl')}</span>
        <input id="relay-url" class="settings-input relay-input" placeholder="https://api.example.com/v1" value="${escapeHtml(provider?.baseUrl || '')}" />
      </label>
      <label class="relay-field">
        <span>${t('apiKey')}</span>
        <input id="relay-key" class="settings-input relay-input" type="password" placeholder="${escapeHtml(provider?.apiKeySet ? t('keySaved') : t('keyPh'))}" value="" autocomplete="off" />
      </label>
      <details class="relay-advanced">
        <summary>${t('advanced')}</summary>
        <label class="relay-field">
          <span>${t('internalId')}</span>
          <input id="relay-id" class="settings-input relay-input" ${isNew ? '' : 'readonly'} placeholder="${escapeHtml(t('idPh'))}" value="${escapeHtml(provider?.id || '')}" />
        </label>
        <label class="relay-field">
          <span>${t('apiType')}</span>
          <select id="relay-api" class="settings-input relay-input">
            <option value="openai-completions" ${api === 'openai-completions' ? 'selected' : ''}>${t('apiCompat')}</option>
            <option value="openai-responses" ${api === 'openai-responses' ? 'selected' : ''}>OpenAI Responses</option>
            <option value="anthropic-messages" ${api === 'anthropic-messages' ? 'selected' : ''}>Anthropic Messages</option>
          </select>
        </label>
      </details>
      <div class="relay-actions">
        <button type="button" class="relay-btn" id="relay-test-btn">${t('testFirst')}</button>
        <button type="button" class="relay-btn primary" id="relay-save-btn">${t('saveSync')}</button>
        ${isNew ? '' : `<button type="button" class="relay-btn danger" id="relay-delete-btn">${t('delete')}</button>`}
        <button type="button" class="relay-btn ghost" id="relay-cancel-btn">${t('cancel')}</button>
      </div>
      <div class="relay-status" id="relay-status"></div>
    </div>
  `;
  const nameInput = document.getElementById('relay-name');
  const idInput = document.getElementById('relay-id');
  if (isNew && nameInput && idInput) {
    nameInput.addEventListener('input', () => {
      if (!idInput.dataset.manual) idInput.value = slugifyRelayId(nameInput.value);
    });
    idInput.addEventListener('input', () => { idInput.dataset.manual = '1'; });
  }
  document.getElementById('relay-test-btn')?.addEventListener('click', testRelayFromEditor);
  document.getElementById('relay-save-btn')?.addEventListener('click', saveRelayFromEditor);
  document.getElementById('relay-delete-btn')?.addEventListener('click', deleteRelayFromEditor);
  document.getElementById('relay-cancel-btn')?.addEventListener('click', () => openModelDropdown());
  nameInput?.focus();
}

function readRelayEditor() {
  return {
    id: document.getElementById('relay-id')?.value.trim() || '',
    name: document.getElementById('relay-name')?.value.trim() || '',
    baseUrl: document.getElementById('relay-url')?.value.trim() || '',
    apiKey: document.getElementById('relay-key')?.value.trim() || '',
    api: document.getElementById('relay-api')?.value || 'openai-completions',
  };
}

function setRelayStatus(text, kind = 'info') {
  const el = document.getElementById('relay-status');
  if (!el) return;
  el.className = `relay-status ${kind}`;
  el.textContent = text || '';
}

async function testRelayFromEditor() {
  const form = readRelayEditor();
  if (!form.baseUrl) {
    setRelayStatus(t('needUrl'), 'error');
    return;
  }
  setRelayStatus(t('testingRelay'), 'info');
  const data = await rpcCommand({
    type: 'test_provider',
    id: form.id,
    baseUrl: form.baseUrl,
    apiKey: form.apiKey || undefined,
  });
  if (!data?.success) {
    setRelayStatus(humanizeError(data?.error) || t('testFail'), 'error');
    return;
  }
  const sample = (data.data.models || []).slice(0, 4).map(m => m.id).join(' / ');
  setRelayStatus(t('testOk', { n: data.data.count, sample: sample ? t('testOkSample', { sample }) : '' }), 'success');
}

async function saveRelayFromEditor() {
  const form = readRelayEditor();
  if (!form.baseUrl) {
    setRelayStatus(t('needUrl'), 'error');
    return;
  }
  if (!form.id) {
    form.id = slugifyRelayId(form.name || form.baseUrl);
    const idInput = document.getElementById('relay-id');
    if (idInput) idInput.value = form.id;
  }
  setRelayStatus(t('savingRelay'), 'info');
  const data = await rpcCommand({
    type: 'save_provider',
    ...form,
    name: form.name || form.id,
    fetchModels: true,
    apiKey: form.apiKey || undefined,
  });
  if (!data?.success) {
    setRelayStatus(humanizeError(data?.error) || t('saveFail'), 'error');
    return;
  }
  const saved = data.data.provider;
  if (data.data.fetchError) {
    showToast(t('savedNoModels', { name: saved.name || saved.id }), 'warning', 4200);
    setRelayStatus(t('savedNoModelsDetail', { err: data.data.fetchError }), 'error');
  } else {
    showToast(t('savedOk', { name: saved.name || saved.id, n: saved.modelCount || 0 }), 'success', 3600);
  }
  await loadRelayProviders();
  await fetchModelInfo({ showStatus: false, refreshProviderMetadata: true });
  openModelDropdown();
}

function dropProviderLocally(id) {
  const before = availableModels.length;
  relayProviders = relayProviders.filter((item) => item.id !== id);
  availableModels = availableModels.filter((model) => model.provider !== id);
  if (currentModelProvider === id) {
    currentModelId = '';
    currentModelProvider = '';
    updateModelLabel();
  }
  return before - availableModels.length;
}

async function deleteRelayFromEditor() {
  const form = readRelayEditor();
  if (!form.id) return;
  const name = form.name || form.id;
  const providerSnapshot = relayProviders.find((item) => item.id === form.id) || {
    id: form.id,
    name: form.name,
    baseUrl: form.baseUrl,
    api: form.api,
    apiKeySet: !form.apiKey,
  };
  closeModelDropdown();
  const decision = await requestInlineDialog('confirm', {
    title: t('confirmPlease'),
    message: t('confirmDelete', { name }),
  });
  if (!decision.confirmed) {
    showRelayEditor(providerSnapshot);
    return;
  }
  showRelayEditor(providerSnapshot);
  const deleteBtn = document.getElementById('relay-delete-btn');
  const saveBtn = document.getElementById('relay-save-btn');
  const testBtn = document.getElementById('relay-test-btn');
  if (deleteBtn) deleteBtn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  if (testBtn) testBtn.disabled = true;
  setRelayStatus(t('deletingRelay', { name }), 'info');
  const data = await rpcCommand({ type: 'delete_provider', id: form.id });
  if (!data?.success) {
    if (deleteBtn) deleteBtn.disabled = false;
    if (saveBtn) saveBtn.disabled = false;
    if (testBtn) testBtn.disabled = false;
    setRelayStatus(humanizeError(data?.error) || t('deleteFail'), 'error');
    return;
  }
  const removed = dropProviderLocally(form.id);
  const message = t('deletedBanner', { name, n: removed });
  modelMenuNotice = { kind: 'success', text: message };
  showToast(message, 'success', 3200);
  if (modelDropdownMenu) {
    modelDropdownMenu.innerHTML = `
      <div class="relay-editor in-model-menu">
        <div class="model-menu-notice success">${escapeHtml(message)}</div>
        <div class="relay-actions">
          <button type="button" class="relay-btn primary" id="relay-deleted-back">${escapeHtml(t('backToRelays'))}</button>
        </div>
      </div>
    `;
    document.getElementById('relay-deleted-back')?.addEventListener('click', (event) => {
      event.stopPropagation();
      openModelDropdown();
    });
  }
  await loadRelayProviders();
  await fetchModelInfo({ showStatus: false, refreshProviderMetadata: true });
  dropProviderLocally(form.id);
}

// Restore and schedule the selected appearance behavior. The inline head
// script already chose the correct palette before first paint; this reconciles
// storage and arranges the next local-time boundary.
refreshAutomaticTheme();
refreshAppearanceControls();
scheduleAutomaticThemeRefresh();

// ═══════════════════════════════════════
// Context Window Visualiser
// ═══════════════════════════════════════

const contextViz = document.getElementById('context-viz');
const contextBar = document.getElementById('context-bar');
const contextLegend = document.getElementById('context-legend');
const contextVizUsed = document.getElementById('context-viz-used');
const contextVizTotal = document.getElementById('context-viz-total');
const contextVizState = document.getElementById('context-viz-state');
const contextCompactNow = document.getElementById('context-compact-now');


function formatTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function updateContextViz() {
  if (contextVizState) {
    if (compactionState.active || compactionState.awaitingFreshUsage) {
      const details = [
        compactionStageCopy(),
        compactionElapsed() && t('compactElapsed', { elapsed: compactionElapsed() }),
        compactionState.queuedPrompts ? t('compactionQueuedCount', { n: compactionState.queuedPrompts }).replace(/^\s*·\s*/, '') : '',
      ].filter(Boolean);
      contextVizState.textContent = details.join(' · ');
    } else {
      contextVizState.textContent = t('contextReady');
    }
  }
  if (contextCompactNow) {
    contextCompactNow.disabled = compactionState.active || state.isStreaming;
    contextCompactNow.textContent = compactionState.active ? t('compactWorkingShort') : t('contextCompactNow');
  }
  const authoritative = currentContextUsage;
  const total = Number(authoritative?.contextWindow) || contextWindowSize;
  const authoritativeTokens = typeof authoritative?.tokens === 'number' ? authoritative.tokens : null;
  const usageExplicitlyUnknown = !!authoritative && Object.hasOwn(authoritative, 'tokens') && authoritative.tokens === null;
  if (!total) {
    contextBar.innerHTML = '';
    contextLegend.innerHTML = `<div class="context-legend-item"><span>${t('ctxUsageUnknown')}</span></div>`;
    contextVizUsed.textContent = t('ctxUsageUnknown');
    contextVizTotal.textContent = '—';
    return;
  }

  const input = lastUsage?.input || 0;
  const cacheRead = lastUsage?.cacheRead || 0;
  // Pi's context estimate is authoritative and remains available between turns.
  // Provider usage is used only for the optional cache/message breakdown.
  const providerUsed = input + cacheRead;
  const totalUsed = authoritativeTokens ?? (usageExplicitlyUnknown ? null : providerUsed);
  if (totalUsed === null) {
    contextBar.innerHTML = '';
    contextLegend.innerHTML = `<div class="context-legend-item"><span>${compactionState.active ? t('workCompacting') : t('ctxUsageAwaitingFresh')}</span></div>`;
    contextVizUsed.textContent = compactionState.active ? t('workCompacting') : t('ctxUsageAwaitingFresh');
    contextVizTotal.textContent = `— / ${formatTokens(total)}`;
    return;
  }
  const canBreakDown = !!lastUsage && providerUsed > 0 && Math.abs(providerUsed - totalUsed) <= Math.max(1000, totalUsed * 0.2);
  const freshInput = canBreakDown ? input : totalUsed;
  const shownCache = canBreakDown ? cacheRead : 0;
  const free = Math.max(0, total - totalUsed);

  const segments = [
    { key: 'cache', label: t('ctxCache'), tokens: shownCache, color: 'cache' },
    { key: 'messages', label: t('ctxMessages'), tokens: freshInput, color: 'messages' },
    { key: 'free', label: t('ctxAvailable'), tokens: free, color: 'free' },
  ];

  // Build bar
  contextBar.innerHTML = '';
  for (const seg of segments) {
    if (seg.tokens <= 0) continue;
    const pct = (seg.tokens / total) * 100;
    const el = document.createElement('div');
    el.className = `context-bar-segment ${seg.color}`;
    el.style.width = `${pct}%`;
    el.title = `${seg.label}: ${formatTokens(seg.tokens)}`;
    contextBar.appendChild(el);
  }

  // Build legend
  contextLegend.innerHTML = '';
  for (const seg of segments) {
    const item = document.createElement('div');
    item.className = 'context-legend-item';
    item.innerHTML = `
      <span class="context-legend-left">
        <span class="context-legend-dot ${seg.color}"></span>
        ${seg.label}
      </span>
      <span class="context-legend-value">${formatTokens(seg.tokens)}</span>
    `;
    contextLegend.appendChild(item);
  }

  // Footer
  const pct = Math.round((totalUsed / total) * 100);
  contextVizUsed.textContent = t('ctxUsedPercent', { pct });
  contextVizTotal.textContent = `${formatTokens(totalUsed)} / ${formatTokens(total)}`;
}

contextCompactNow?.addEventListener('click', async (event) => {
  event.stopPropagation();
  if (contextCompactNow.disabled) return;
  contextCompactNow.disabled = true;
  const result = await rpcCommand({ type: 'compact' }, t('compactWorkingShort'));
  if (!result?.success) contextCompactNow.disabled = false;
  updateContextViz();
});

// Toggle on click
tokenUsageEl.addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = contextViz.classList.contains('hidden');
  if (isHidden) {
    updateContextViz();
    contextViz.classList.remove('hidden');
  } else {
    contextViz.classList.add('hidden');
  }
});

// Close on click outside
document.addEventListener('click', (e) => {
  if (!contextViz.contains(e.target) && e.target !== tokenUsageEl) {
    contextViz.classList.add('hidden');
  }
});

// ═══════════════════════════════════════
// Voice Input
// ═══════════════════════════════════════

const micBtn = document.getElementById('mic-btn');
let recognition = null;
let isRecording = false;

if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  recognition = new SpeechRecognition();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = 'zh-CN';

  let finalTranscript = '';
  let interimTranscript = '';

  recognition.addEventListener('result', (e) => {
    interimTranscript = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) {
        finalTranscript += e.results[i][0].transcript;
      } else {
        interimTranscript += e.results[i][0].transcript;
      }
    }
    // Show live transcription in the input
    messageInput.value = finalTranscript + interimTranscript;
    messageInput.dispatchEvent(new Event('input'));
  });

  recognition.addEventListener('end', () => {
    if (isRecording) {
      // Stopped unexpectedly — clean up
      stopRecording();
    }
  });

  recognition.addEventListener('error', (e) => {
    console.error('[Voice] Error:', e.error);
    showToast(t('voiceMiss'), 'warning', 3200);
    stopRecording();
  });

  micBtn.addEventListener('click', () => {
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  });

  function startRecording() {
    finalTranscript = messageInput.value; // Append to existing text
    interimTranscript = '';
    isRecording = true;
    micBtn.classList.add('recording');
    micBtn.title = t('stopVoice');
    recognition.start();
    messageInput.focus();
  }

  function stopRecording() {
    isRecording = false;
    micBtn.classList.remove('recording');
    micBtn.title = t('voiceInput');
    try { recognition.stop(); } catch {}
    // Commit final transcript
    messageInput.value = finalTranscript;
    messageInput.dispatchEvent(new Event('input'));
    messageInput.focus();
  }
} else {
  // No speech recognition support — hide mic button
  micBtn.style.display = 'none';
}



// ═══════════════════════════════════════
// Initialize
// ═══════════════════════════════════════

// Responsive shell: session navigation becomes a slide-over panel on tablets
// and phones. Context metrics move into an expandable composer row there.
const mobileBar = document.getElementById('mobile-model-bar');
const contextToggle = document.getElementById('mobile-context-toggle');
const desktopContextGroup = document.querySelector('.context-usage-group');
const desktopMetricsCluster = document.querySelector('.header-cluster-metrics');
const statusMetric = document.getElementById('status');
const sessionCostMetric = document.getElementById('session-cost');
const tokenUsageMetric = document.getElementById('token-usage');
let responsiveNarrow = null;

function applyResponsiveShell() {
  const narrow = isMobile();
  if (narrow === responsiveNarrow) return;
  responsiveNarrow = narrow;
  if (narrow) {
    sidebarEl.classList.add('collapsed');
    sidebarOverlay.classList.remove('visible');
    if (mobileBar && sessionCostMetric && desktopContextGroup) {
      mobileBar.append(sessionCostMetric, desktopContextGroup);
      mobileBar.classList.add('collapsed');
      contextToggle?.classList.remove('flipped');
    }
  } else {
    sidebarEl.classList.remove('collapsed');
    sidebarOverlay.classList.remove('visible');
    if (desktopMetricsCluster && statusMetric) {
      desktopMetricsCluster.insertBefore(sessionCostMetric, statusMetric);
      desktopMetricsCluster.insertBefore(desktopContextGroup, statusMetric);
    }
  }
  scheduleObstructionLayoutUpdate();
}

contextToggle?.addEventListener('click', () => {
  mobileBar?.classList.toggle('collapsed');
  contextToggle.classList.toggle('flipped', !mobileBar?.classList.contains('collapsed'));
  scheduleObstructionLayoutUpdate();
});

const narrowLayoutMedia = window.matchMedia?.(NARROW_LAYOUT_QUERY);
narrowLayoutMedia?.addEventListener?.('change', applyResponsiveShell);
applyResponsiveShell();

// Launcher
const launcherEl = document.getElementById('launcher');
const launcher = new Launcher(launcherEl, async (projectPath) => {
  try {
    const res = await fetch('/api/projects/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectPath }),
    });
    const data = await res.json();
    if (data.ok) {
      // Refresh the launcher to show the new active instance
      setTimeout(() => launcher.load(), 2000);
    }
  } catch (e) {
    console.error('[Launcher] Failed to launch:', e);
  }
});

// Check if launcher should show (projects configured)
async function initLauncher() {
  try {
    const res = await fetch('/api/projects');
    const data = await res.json();
    if (data.projects && data.projects.length > 0) {
      launcher.projects = data.projects;
      launcher.render();
      // Show launcher by default, add a nav link in the sidebar
      addLauncherNav();
    }
  } catch {}
}

function addLauncherNav() {
  const modeToggle = document.getElementById('mode-toggle');
  if (!modeToggle || modeToggle.querySelector('.mode-link-launcher')) return;

  const launcherLink = document.createElement('span');
  launcherLink.className = 'mode-link mode-link-launcher';
  launcherLink.title = t('project');
  launcherLink.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';
  launcherLink.addEventListener('click', () => {
    showLauncher();
  });
  modeToggle.appendChild(launcherLink);
}

function showLauncher() {
  launcherEl.classList.remove('hidden');
  messagesContainer.style.display = 'none';
  document.querySelector('.input-area').style.display = 'none';
  document.querySelector('.welcome')?.remove();

  // Update nav state
  document.querySelectorAll('.mode-link').forEach(l => l.classList.remove('active'));
  document.querySelector('.mode-link-launcher')?.classList.add('active');

  launcher.load();
}

function hideLauncher() {
  launcherEl.classList.add('hidden');
  messagesContainer.style.display = '';
  document.querySelector('.input-area').style.display = '';

  // Update nav state
  document.querySelectorAll('.mode-link').forEach(l => l.classList.remove('active'));
  document.querySelector('.mode-link:first-child')?.classList.add('active');
}

// Make the tau icon in sidebar switch back to chat
document.querySelector('.mode-link:first-child')?.addEventListener('click', () => {
  hideLauncher();
});

wsClient.connect();
messageRenderer.renderWelcome();
sidebar.loadSessions().then(() => {
  if (isMirrorMode) updateMirrorLiveIndicator();
});
initLauncher();

// Register service worker for PWA
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// Dismiss mobile splash screen
const splash = document.getElementById('mobile-splash');
if (splash) {
  requestAnimationFrame(() => {
    splash.classList.add('hidden');
    setTimeout(() => splash.remove(), 300);
  });
}

console.log('🚀 Tau initialized');
