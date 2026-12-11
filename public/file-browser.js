/**
 * File Browser — right sidebar file tree with drag-and-drop
 */

const FILE_ICONS = {
  // Folders
  directory: '📁',
  // Code
  js: '📄', ts: '📄', jsx: '📄', tsx: '📄',
  py: '🐍', rb: '💎', go: '📄', rs: '🦀',
  // Web
  html: '🌐', css: '🎨', svg: '🎨',
  // Data
  json: '📋', yaml: '📋', yml: '📋', toml: '📋',
  xml: '📋', csv: '📋',
  // Docs
  md: '📝', txt: '📝', rst: '📝',
  // Images
  png: '🖼️', jpg: '🖼️', jpeg: '🖼️', gif: '🖼️',
  webp: '🖼️', ico: '🖼️',
  // Config
  env: '🔒', gitignore: '🔒', lock: '🔒',
  // Default
  default: '📄',
};

export function getFileIcon(name, isDirectory) {
  if (isDirectory) return FILE_ICONS.directory;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return FILE_ICONS[ext] || FILE_ICONS.default;
}

function formatSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

export class FileBrowser {
  constructor(container, pathEl, messageInput, onFileInserted = null, options = {}) {
    this.container = container;
    this.pathEl = pathEl;
    this.messageInput = messageInput;
    this.onFileInserted = onFileInserted;
    // Opens a file in the viewer. Without it a click inserts the path, as before.
    this.onOpenFile = options.onOpenFile || null;
    // Receives files dropped onto the list from outside the browser.
    this.onUploadFiles = options.onUploadFiles || null;
    this.insertLabel = options.insertLabel || 'Insert path';
    this.setupUploadDrop();
    this.currentPath = null;
    this.rootPath = null;

    this.setupDropTarget();
  }

  async load(dirPath) {
    this.container.innerHTML = '<div class="file-loading">Loading…</div>';

    try {
      const url = dirPath
        ? `/api/files?path=${encodeURIComponent(dirPath)}`
        : '/api/files';
      const res = await fetch(url);
      const data = await res.json();

      if (data.error) {
        const errorEl = document.createElement('div');
        errorEl.className = 'file-loading';
        errorEl.textContent = data.error;
        this.container.replaceChildren(errorEl);
        return;
      }

      this.currentPath = data.path;
      this.rootPath = data.root || this.rootPath || data.path;
      this.pathEl.textContent = data.path;
      this.pathEl.title = data.path;
      this.render(data.items);
    } catch (err) {
      this.container.innerHTML = '<div class="file-loading">Failed to load</div>';
    }
  }

  getParentPath() {
    if (!this.currentPath) return null;
    const key = (value) => String(value || '').replace(/[\\/]+$/, '').toLowerCase();
    if (this.rootPath && key(this.currentPath) === key(this.rootPath)) return null;
    const sep = this.currentPath.includes('\\') ? '\\' : '/';
    const normalized = this.currentPath.endsWith(sep) ? this.currentPath.slice(0, -1) : this.currentPath;
    const lastSep = normalized.lastIndexOf(sep);
    if (lastSep <= 0) return sep === '/' ? '/' : null;
    const parent = normalized.slice(0, lastSep);
    const result = /^[A-Za-z]:$/.test(parent) ? parent + sep : parent;
    if (this.rootPath) {
      const rootKey = key(this.rootPath);
      const resultKey = key(result);
      if (resultKey !== rootKey && !resultKey.startsWith(rootKey + sep.toLowerCase())) return null;
    }
    return result;
  }

  render(items) {
    this.container.innerHTML = '';

    if (items.length === 0) {
      this.container.innerHTML = '<div class="file-loading">Empty directory</div>';
      return;
    }

    for (const item of items) {
      const el = document.createElement('div');
      el.className = `file-item${item.isDirectory ? ' directory' : ''}`;
      el.draggable = true;
      el.dataset.path = item.path;
      el.dataset.name = item.name;
      el.dataset.isDirectory = item.isDirectory;

      const icon = getFileIcon(item.name, item.isDirectory);
      const size = item.isDirectory ? '' : formatSize(item.size);

      const iconEl = document.createElement('span');
      iconEl.className = 'file-icon';
      iconEl.textContent = icon;
      const nameEl = document.createElement('span');
      nameEl.className = 'file-name';
      nameEl.title = item.name;
      nameEl.textContent = item.name;
      el.append(iconEl, nameEl);
      if (size) {
        const sizeEl = document.createElement('span');
        sizeEl.className = 'file-size';
        sizeEl.textContent = size;
        el.appendChild(sizeEl);
      }

      // Put the path into the message without opening the file.
      if (!item.isDirectory && this.onOpenFile) {
        const insert = document.createElement('button');
        insert.type = 'button';
        insert.className = 'file-insert';
        insert.title = this.insertLabel;
        insert.setAttribute('aria-label', `${this.insertLabel}: ${item.name}`);
        insert.textContent = '+';
        insert.addEventListener('click', (event) => {
          event.stopPropagation();
          this.insertPath(item.path);
        });
        el.appendChild(insert);
      }

      // Click: open a folder, or show the file
      el.addEventListener('click', () => {
        if (item.isDirectory) {
          this.load(item.path);
        } else if (this.onOpenFile) {
          this.onOpenFile(item.path);
        } else {
          this.insertPath(item.path);
        }
      });

      // Double-click: open file natively
      el.addEventListener('dblclick', (e) => {
        e.preventDefault();
        if (!item.isDirectory) {
          this.openNatively(item.path);
        }
      });

      // Drag start
      el.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', item.path);
        e.dataTransfer.effectAllowed = 'copy';
        el.classList.add('dragging');
      });

      el.addEventListener('dragend', () => {
        el.classList.remove('dragging');
      });

      this.container.appendChild(el);
    }
  }

  async openNatively(filePath) {
    try {
      await fetch('/api/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath }),
      });
    } catch (err) {
      console.error('[FileBrowser] Failed to open:', err);
    }
  }

  insertPath(filePath) {
    const input = this.messageInput;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    input.value = input.value.substring(0, start) + filePath + ' ' + input.value.substring(end);
    input.selectionStart = input.selectionEnd = start + filePath.length + 1;
    input.focus();
    input.dispatchEvent(new Event('input'));
    if (this.onFileInserted) this.onFileInserted(filePath);
  }

  // Files dragged in from the desktop are uploaded into the folder shown.
  setupUploadDrop() {
    const list = this.container;
    const carriesFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
    list.addEventListener('dragover', (event) => {
      if (!this.onUploadFiles || !carriesFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      list.classList.add('upload-hover');
    });
    list.addEventListener('dragleave', (event) => {
      if (!list.contains(event.relatedTarget)) list.classList.remove('upload-hover');
    });
    list.addEventListener('drop', (event) => {
      list.classList.remove('upload-hover');
      if (!this.onUploadFiles || !carriesFiles(event)) return;
      event.preventDefault();
      const files = [...event.dataTransfer.files];
      if (files.length) this.onUploadFiles(files, this.currentPath);
    });
  }

  setupDropTarget() {
    const input = this.messageInput;

    input.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      input.classList.add('file-drop-hover');
    });

    input.addEventListener('dragleave', () => {
      input.classList.remove('file-drop-hover');
    });

    input.addEventListener('drop', (e) => {
      e.preventDefault();
      input.classList.remove('file-drop-hover');

      const filePath = e.dataTransfer.getData('text/plain');
      // Accept Unix paths (/) and Windows paths (C:\ or C:/)
      if (filePath && (filePath.startsWith('/') || /^[A-Za-z]:[\\\/]/.test(filePath))) {
        this.insertPath(filePath);
      }
    });
  }
}
