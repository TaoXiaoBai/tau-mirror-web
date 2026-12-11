// File viewer: source with line numbers and highlighting, rendered Markdown,
// images, audio and video, PDF and a readable preview of Word documents.
// Reloads by itself when the file changes on disk. Loaded on first use.

import { addStrings, t } from './i18n.js';
import { paneStylesReady } from './pane-style.js';

addStrings({
  en: {
    fileViewer: "File viewer",
    fileDownload: "Download",
    fileShowSource: "Source",
    fileShowPreview: "Preview",
    fileTruncated: "Only the beginning is shown. The whole file is {size}.",
    fileRefreshed: "updated just now",
    fileNoPreview: "This kind of file has no preview. Use Download to get it.",
    fileOpenFailed: "Could not open the file",
    fileEmptyDocument: "The document has no text.",
    fileDocumentTruncated: "The document is long; only its beginning is shown.",
  },
  zh: {
    fileViewer: "文件查看",
    fileDownload: "下载",
    fileShowSource: "源码",
    fileShowPreview: "预览",
    fileTruncated: "只显示了开头部分。整个文件有 {size}。",
    fileRefreshed: "刚刚已更新",
    fileNoPreview: "这种文件无法预览，可以点“下载”取回。",
    fileOpenFailed: "打开文件失败",
    fileEmptyDocument: "文档里没有文字。",
    fileDocumentTruncated: "文档较长，只显示了开头部分。",
  },
  ko: {
    fileViewer: "파일 뷰어",
    fileDownload: "다운로드",
    fileShowSource: "원본",
    fileShowPreview: "미리 보기",
    fileTruncated: "앞부분만 표시합니다. 전체 파일은 {size}입니다.",
    fileRefreshed: "방금 업데이트됨",
    fileNoPreview: "이 종류의 파일은 미리 볼 수 없습니다. 다운로드해서 확인하세요.",
    fileOpenFailed: "파일을 열지 못했습니다",
    fileEmptyDocument: "문서에 텍스트가 없습니다.",
    fileDocumentTruncated: "문서가 길어 앞부분만 표시합니다.",
  },
  'zh-TW': {
    fileViewer: "檔案檢視",
    fileDownload: "下載",
    fileShowSource: "原始碼",
    fileShowPreview: "預覽",
    fileTruncated: "只顯示了開頭部分。整個檔案有 {size}。",
    fileRefreshed: "剛剛已更新",
    fileNoPreview: "這種檔案無法預覽，可以點「下載」取回。",
    fileOpenFailed: "開啟檔案失敗",
    fileEmptyDocument: "文件裡沒有文字。",
    fileDocumentTruncated: "文件較長，只顯示了開頭部分。",
  },
});
import { withBase } from './base.js';
import { renderMarkdown } from './markdown.js';
import { highlightSource } from './highlight.js';

const REFRESH_MS = 2000;
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};
const rawUrl = (path, extra = '') => withBase(`/api/file/raw?path=${encodeURIComponent(path)}${extra}`);
const formatSize = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

/**
 * @param {{ host: HTMLElement, notify: (message: string, kind?: string) => void, insertPath: (path: string) => void }} options
 */
export function createFileViewer({ host, notify, insertPath }) {
  let current = null;       // { path, info, mode, line, endLine }
  let timer = null;
  let generation = 0;

  const head = el('header', 'fv-head');
  const title = el('div', 'fv-title');
  const name = el('span', 'fv-name');
  const meta = el('span', 'fv-meta');
  title.append(name, meta);
  const actions = el('div', 'fv-actions');
  const button = (label, handler, className = 'fv-btn') => {
    const node = el('button', className, label);
    node.type = 'button';
    node.addEventListener('click', handler);
    actions.appendChild(node);
    return node;
  };
  const modeButton = button('', () => { current.mode = current.mode === 'preview' ? 'source' : 'preview'; void show(true); });
  button(t('fileInsertPath'), () => { insertPath(current.path); notify(t('fileInserted'), 'success'); });
  const download = el('a', 'fv-btn', t('fileDownload'));
  actions.appendChild(download);
  const close = button('×', () => api.close(), 'fv-btn fv-close');
  close.setAttribute('aria-label', t('close'));
  head.append(title, actions);
  const body = el('div', 'fv-body');
  host.replaceChildren(head, body);
  host.setAttribute('role', 'dialog');
  host.setAttribute('aria-label', t('fileViewer'));
  host.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); api.close(); } });

  function setMeta(info, note) {
    name.textContent = info.relative || info.name;
    name.title = info.path;
    meta.textContent = [formatSize(info.size), note].filter(Boolean).join(' · ');
    download.href = rawUrl(info.path, '&download=1');
    download.setAttribute('download', info.name);
    const canToggle = info.kind === 'markdown';
    modeButton.hidden = !canToggle;
    modeButton.textContent = current.mode === 'preview' ? t('fileShowSource') : t('fileShowPreview');
  }

  function message(text) {
    body.replaceChildren(el('p', 'fv-message', text));
  }

  // ── Text ────────────────────────────────────────────────────────────
  function renderSource(data, keepScroll) {
    const previous = body.querySelector('.fv-code');
    const scroll = keepScroll && previous ? { top: previous.scrollTop, left: previous.scrollLeft } : null;
    const content = data.content.endsWith('\n') ? data.content.slice(0, -1) : data.content;
    const count = content === '' ? 1 : content.split('\n').length;
    const wrap = el('div', 'fv-code');
    wrap.tabIndex = 0;
    let numbers = '';
    for (let i = 1; i <= count; i++) numbers += `${i}\n`;
    const gutter = el('pre', 'fv-gutter', numbers);
    gutter.setAttribute('aria-hidden', 'true');
    const pre = el('pre', 'fv-source');
    const code = el('code', 'hljs', content);
    pre.appendChild(code);
    wrap.append(gutter, pre);
    if (data.truncated) wrap.appendChild(el('p', 'fv-truncated', t('fileTruncated', { size: formatSize(data.size) })));
    body.replaceChildren(wrap);

    const mine = generation;
    void highlightSource(content, data.language).then((html) => {
      // Still the same file and the same text?
      if (html && mine === generation && code.isConnected) code.innerHTML = html;
    });

    if (scroll) {
      wrap.scrollTop = scroll.top;
      wrap.scrollLeft = scroll.left;
    }
    markLines(wrap, pre, count, !scroll);
  }

  function markLines(wrap, pre, count, reveal) {
    const line = current.line;
    if (!line || line > count) return;
    const last = Math.min(count, Math.max(line, current.endLine || line));
    const height = parseFloat(getComputedStyle(pre).lineHeight) || 20;
    const mark = el('div', 'fv-mark');
    mark.style.top = `${(line - 1) * height}px`;
    mark.style.height = `${(last - line + 1) * height}px`;
    pre.appendChild(mark);
    if (reveal) wrap.scrollTop = Math.max(0, (line - 1) * height - wrap.clientHeight / 3);
  }

  // ── Markdown ────────────────────────────────────────────────────────
  function renderDocument(data, keepScroll) {
    const previous = body.querySelector('.fv-doc');
    const top = keepScroll && previous ? previous.scrollTop : 0;
    const scroller = el('div', 'fv-doc');
    // The conversation's own typography.
    const message = el('div', 'message assistant fv-markdown');
    const content = el('div', 'message-content');
    content.innerHTML = renderMarkdown(data.content);
    const folder = current.path.replace(/[\\/][^\\/]*$/, '');
    // Pictures next to the document: the renderer resolves a relative address
    // against this page; it belongs to the document's folder instead.
    const pageFolder = new URL('.', document.baseURI).href;
    for (const image of content.querySelectorAll('img')) {
      const address = image.src || '';
      if (!address.startsWith(pageFolder) || address.slice(pageFolder.length).startsWith('api/')) continue;
      const relative = decodeURIComponent(address.slice(pageFolder.length).split(/[?#]/)[0]);
      image.src = rawUrl(`${folder}/${relative}`);
    }
    message.appendChild(content);
    scroller.appendChild(message);
    body.replaceChildren(scroller);
    scroller.scrollTop = top;
  }

  // ── Word ────────────────────────────────────────────────────────────
  function runsInto(parent, runs) {
    for (const run of runs) {
      let node = document.createTextNode(run.text);
      for (const [flag, tag] of [['bold', 'strong'], ['italic', 'em'], ['underline', 'u'], ['strike', 's']]) {
        if (!run[flag]) continue;
        const wrapper = document.createElement(tag);
        wrapper.appendChild(node);
        node = wrapper;
      }
      parent.appendChild(node);
    }
  }

  function renderWord(data) {
    const scroller = el('div', 'fv-doc');
    const page = el('div', 'fv-word');
    for (const block of data.blocks) {
      if (block.type === 'heading') {
        const heading = el(`h${Math.min(6, Math.max(1, block.level))}`);
        runsInto(heading, block.runs);
        page.appendChild(heading);
      } else if (block.type === 'table') {
        const table = el('table');
        for (const row of block.rows) {
          const tr = el('tr');
          for (const cell of row) {
            const td = el('td');
            cell.forEach((runs, index) => { if (index) td.appendChild(el('br')); runsInto(td, runs); });
            tr.appendChild(td);
          }
          table.appendChild(tr);
        }
        const holder = el('div', 'fv-table');
        holder.appendChild(table);
        page.appendChild(holder);
      } else {
        const paragraph = el('p', block.list ? 'fv-list-item' : '');
        if (block.list) paragraph.style.marginLeft = `${1.2 + block.list.level * 1.4}em`;
        runsInto(paragraph, block.runs);
        page.appendChild(paragraph);
      }
    }
    if (data.blocks.length === 0) page.appendChild(el('p', 'fv-message', t('fileEmptyDocument')));
    if (data.truncated) page.appendChild(el('p', 'fv-truncated', t('fileDocumentTruncated')));
    scroller.appendChild(page);
    body.replaceChildren(scroller);
  }

  // ── Everything else ─────────────────────────────────────────────────
  function renderMedia(info) {
    const version = `&v=${Math.round(info.mtime)}`;
    const holder = el('div', `fv-media fv-${info.kind}`);
    if (info.kind === 'image') {
      const image = el('img');
      image.alt = info.name;
      image.src = rawUrl(info.path, version);
      holder.appendChild(image);
    } else if (info.kind === 'audio' || info.kind === 'video') {
      const media = el(info.kind);
      media.controls = true;
      media.preload = 'metadata';
      media.src = rawUrl(info.path, version);
      holder.appendChild(media);
    } else {
      const frame = el('iframe');
      frame.title = info.name;
      frame.src = rawUrl(info.path, version);
      holder.appendChild(frame);
    }
    body.replaceChildren(holder);
  }

  async function show(keepScroll = false) {
    const mine = ++generation;
    const { path } = current;
    try {
      const info = await getJson(`/api/file/info?path=${encodeURIComponent(path)}`);
      if (mine !== generation) return;
      current.info = info;
      if (!current.mode) current.mode = info.kind === 'markdown' && !current.line ? 'preview' : 'source';
      setMeta(info, keepScroll ? t('fileRefreshed') : '');
      if (info.kind === 'image' || info.kind === 'audio' || info.kind === 'video' || info.kind === 'pdf') {
        renderMedia(info);
      } else if (info.kind === 'docx') {
        const data = await getJson(`/api/file/docx?path=${encodeURIComponent(path)}`);
        if (mine === generation) renderWord(data);
      } else if (info.kind === 'binary') {
        message(t('fileNoPreview'));
      } else {
        const data = await getJson(`/api/file/text?path=${encodeURIComponent(path)}`);
        if (mine !== generation) return;
        if (data.binary) message(t('fileNoPreview'));
        else if (info.kind === 'markdown' && current.mode === 'preview') renderDocument(data, keepScroll);
        else renderSource(data, keepScroll);
      }
    } catch (error) {
      if (mine === generation) message(`${t('fileOpenFailed')}: ${error.message}`);
    }
  }

  // The file may be rewritten while it is open (often by the agent). Ask for
  // its size and time every couple of seconds and reload when they move.
  function watch() {
    clearInterval(timer);
    timer = setInterval(async () => {
      if (!current?.info || document.hidden || host.hidden) return;
      try {
        const info = await getJson(`/api/file/info?path=${encodeURIComponent(current.path)}`);
        if (!current || info.path !== current.info.path) return;
        if (info.mtime !== current.info.mtime || info.size !== current.info.size) await show(true);
      } catch { /* deleted or unreadable for a moment: keep what is shown */ }
    }, REFRESH_MS);
  }

  const api = {
    /** @param {string} path @param {{ line?: number | null, endLine?: number | null }} [where] */
    async open(path, where = {}) {
      await paneStylesReady();
      current = { path, info: null, mode: null, line: where.line || null, endLine: where.endLine || null };
      name.textContent = path.split(/[\\/]/).pop();
      meta.textContent = '';
      message(t('loading'));
      host.hidden = false;
      document.body.classList.add('file-viewer-open');
      close.focus();
      await show();
      watch();
    },
    close() {
      clearInterval(timer);
      timer = null;
      generation++;
      current = null;
      host.hidden = true;
      document.body.classList.remove('file-viewer-open');
      body.replaceChildren();
    },
    isOpen: () => !host.hidden,
  };
  return api;
}
