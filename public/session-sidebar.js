/**
 * Session Sidebar - Lists sessions grouped by project, handles switching
 */

import { t } from './i18n.js';
import { withBase } from './base.js';

export class SessionSidebar {
  constructor(container, onSessionSelect, options = {}) {
    this.container = container;
    this.onSessionSelect = onSessionSelect;
    this.onSessionDeleted = options.onSessionDeleted || null;
    this.onSessionRenamed = options.onSessionRenamed || null;
    // Opens the worktree manager for a repository (its root folder).
    this.onWorktrees = options.onWorktrees || null;
    this.confirmAction = typeof options.confirmAction === 'function'
      ? options.confirmAction
      : async () => false;
    this.activeSessionFile = null;
    this.projects = [];
    this.collapsedProjects = new Set();
    this.searchQuery = '';
    this.favourites = JSON.parse(localStorage.getItem('tau-favourites') || '[]');
    this.contextMenu = null;
    // How the list is arranged: grouped by project folder, or one list with
    // the most recently used session first.
    this.sortMode = 'project';
    try { if (localStorage.getItem('tau-session-sort') === 'date') this.sortMode = 'date'; } catch { /* private mode */ }

    // Close context menu on click anywhere
    document.addEventListener('click', () => this.closeContextMenu());
    document.addEventListener('contextmenu', (e) => {
      // Close if right-clicking outside a session item
      if (!e.target.closest('.session-item')) this.closeContextMenu();
    });
  }

  setSortMode(mode) {
    this.sortMode = mode === 'date' ? 'date' : 'project';
    try { localStorage.setItem('tau-session-sort', this.sortMode); } catch { /* private mode */ }
    this.render();
  }

  /** Every session in one list, newest first, under headings for how long ago. */
  renderByDate() {
    const all = [];
    for (const project of this.projects) {
      for (const session of project.sessions) all.push({ session, project, time: Date.parse(session.timestamp) || 0 });
    }
    all.sort((a, b) => b.time - a.time);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const day = 86400000;
    const buckets = [
      { label: t('dateToday'), from: startOfToday.getTime() },
      { label: t('dateYesterday'), from: startOfToday.getTime() - day },
      { label: t('dateWeek'), from: startOfToday.getTime() - 6 * day },
      { label: t('dateMonth'), from: startOfToday.getTime() - 29 * day },
      { label: t('dateOlder'), from: -Infinity },
    ];
    let index = 0;
    for (const bucket of buckets) {
      const items = [];
      while (index < all.length && all[index].time >= bucket.from) items.push(all[index++]);
      if (items.length === 0) continue;
      const group = document.createElement('div');
      group.className = 'project-group date-group';
      const header = document.createElement('div');
      header.className = 'project-header date-header';
      const name = document.createElement('span');
      name.className = 'project-name';
      name.textContent = bucket.label;
      const count = document.createElement('span');
      count.className = 'project-count';
      count.textContent = String(items.length);
      header.append(name, count);
      const sessions = document.createElement('div');
      sessions.className = 'project-sessions';
      for (const { session, project } of items) sessions.appendChild(this.buildSessionItem(session, project, { showProject: true }));
      group.append(header, sessions);
      this.container.appendChild(group);
    }
  }

  saveFavourites() {
    localStorage.setItem('tau-favourites', JSON.stringify(this.favourites));
  }

  isFavourite(filePath) {
    return this.favourites.includes(filePath);
  }

  toggleFavourite(filePath) {
    const idx = this.favourites.indexOf(filePath);
    if (idx >= 0) {
      this.favourites.splice(idx, 1);
    } else {
      this.favourites.push(filePath);
    }
    this.saveFavourites();
    this.render();
  }

  async loadSessions(options = {}) {
    try {
      if (!options.quiet) {
        this.container.innerHTML = Array.from({length: 6}, () =>
          '<div class="session-skeleton"><div class="session-skeleton-title"></div><div class="session-skeleton-meta"></div></div>'
        ).join('');
      }
      const res = await fetch('/api/sessions', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      this.projects = data.projects || [];
      this.render();
      return true;
    } catch (error) {
      console.error('[Sidebar] Failed to load sessions:', error);
      if (!options.quiet) {
        this.container.innerHTML = '<div class="session-loading">Failed to load sessions</div>';
      }
      return false;
    }
  }

  setSearchQuery(query) {
    this.searchQuery = query.toLowerCase().trim();

    // Clear pending full-text search
    if (this._searchTimer) clearTimeout(this._searchTimer);

    if (!this.searchQuery) {
      this._searchResults = null;
      this.applySearch();
      return;
    }

    // Instant: filter titles
    this.applySearch();

    // Debounced: full-text search (300ms)
    if (this.searchQuery.length >= 2) {
      this._searchTimer = setTimeout(() => this.fullTextSearch(this.searchQuery), 300);
    }
  }

  async fullTextSearch(query) {
    // Don't search if query changed since debounce
    if (query !== this.searchQuery) return;
    if (this._searchAbort) this._searchAbort.abort();
    this._searchAbort = new AbortController();

    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal: this._searchAbort.signal });
      const data = await res.json();
      if (query !== this.searchQuery) return; // stale

      this._searchResults = data.results || [];
      this.renderSearchResults();
    } catch (err) {
      if (err?.name !== 'AbortError') console.error('[Sidebar] Search failed:', err);
    }
  }

  renderSearchResults() {
    if (!this._searchResults || this._searchResults.length === 0) return;

    // Remove previous search results section
    const existing = this.container.querySelector('.search-results-group');
    if (existing) existing.remove();

    const group = document.createElement('div');
    group.className = 'search-results-group';

    const header = document.createElement('div');
    header.className = 'project-header search-results-header';
    header.innerHTML = `<span>🔍</span> <span>Message matches</span> <span class="project-count">${this._searchResults.length}</span>`;
    group.appendChild(header);

    const sessionsDiv = document.createElement('div');
    sessionsDiv.className = 'project-sessions';

    for (const result of this._searchResults) {
      const item = document.createElement('div');
      item.className = 'session-item search-result-item';
      item.dataset.filePath = result.filePath;

      if (result.filePath === this.activeSessionFile) {
        item.classList.add('active');
      }

      const title = result.sessionName || result.firstMessage || t('untitledSession');
      const snippet = result.matches[0]?.snippet || '';
      const matchCount = result.matches.length;
      const time = this.formatTime(result.sessionTimestamp);

      item.innerHTML = `
        <div class="session-title-row">
          <div class="session-title" title="${this.escapeHtml(title)}">${this.escapeHtml(title)}</div>
          <button type="button" class="session-delete-btn" title="${this.escapeHtml(t('deleteSessionTitle'))}" aria-label="${this.escapeHtml(t('deleteSessionTitle'))}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
          </button>
        </div>
        <div class="search-snippet">${this.highlightMatch(snippet, this.searchQuery)}</div>
        <div class="session-meta">${time}${matchCount > 1 ? ` · ${matchCount} matches` : ''}</div>
      `;

      const findSession = () => {
        for (const project of this.projects) {
          const session = project.sessions.find(s => s.filePath === result.filePath);
          if (session) return { session, project };
        }
        return { session: { filePath: result.filePath, name: result.sessionName, firstMessage: result.firstMessage }, project: { path: result.project } };
      };

      item.addEventListener('click', () => {
        const found = findSession();
        this.onSessionSelect(found.session, found.project);
      });
      item.querySelector('.session-delete-btn')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const found = findSession();
        this.deleteSession(found.session, item);
      });

      sessionsDiv.appendChild(item);
    }

    group.appendChild(sessionsDiv);
    // Insert at top of container
    this.container.insertBefore(group, this.container.firstChild);
  }

  highlightMatch(text, query) {
    if (!query) return this.escapeHtml(text);
    const escaped = this.escapeHtml(text);
    const re = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    return escaped.replace(re, '<mark>$1</mark>');
  }

  applySearch() {
    if (!this.searchQuery) {
      this.container.querySelectorAll('.session-item').forEach(el => el.classList.remove('hidden'));
      this.container.querySelectorAll('.project-group').forEach(el => el.style.display = '');
      const favSection = this.container.querySelector('.favourites-group');
      if (favSection) favSection.style.display = '';
      // Remove full-text results
      const searchGroup = this.container.querySelector('.search-results-group');
      if (searchGroup) searchGroup.remove();
      return;
    }

    // Search favourites section
    const favSection = this.container.querySelector('.favourites-group');
    if (favSection) {
      let hasVisible = false;
      favSection.querySelectorAll('.session-item').forEach(item => {
        const title = (item.querySelector('.session-title')?.textContent || '').toLowerCase();
        const matches = title.includes(this.searchQuery);
        item.classList.toggle('hidden', !matches);
        if (matches) hasVisible = true;
      });
      favSection.style.display = hasVisible ? '' : 'none';
    }

    this.container.querySelectorAll('.project-group').forEach(group => {
      let hasVisible = false;
      group.querySelectorAll('.session-item').forEach(item => {
        const title = (item.querySelector('.session-title')?.textContent || '').toLowerCase();
        const matches = title.includes(this.searchQuery);
        item.classList.toggle('hidden', !matches);
        if (matches) hasVisible = true;
      });
      group.style.display = hasVisible ? '' : 'none';
    });
  }

  setActive(filePath) {
    this.activeSessionFile = filePath;
    this.container.querySelectorAll('.session-item').forEach(el => {
      el.classList.toggle('active', el.dataset.filePath === filePath);
    });
  }

  clearActive() {
    this.activeSessionFile = null;
    this.container.querySelectorAll('.session-item').forEach(el => el.classList.remove('active'));
  }

  // ═══════════════════════════════════════
  // Context Menu
  // ═══════════════════════════════════════

  showContextMenu(e, session, project, itemEl) {
    e.preventDefault();
    this.closeContextMenu();

    const isFav = this.isFavourite(session.filePath);
    const menu = document.createElement('div');
    menu.className = 'session-context-menu';

    const items = [
      { icon: isFav ? '★' : '☆', label: isFav ? t('unfavourite') : t('favourite'), action: () => this.toggleFavourite(session.filePath) },
      { icon: '✎', label: t('renameSession'), action: () => this.startRename(session, itemEl) },
      { icon: '📋', label: t('exportHtml'), action: () => this.exportSession(session) },
      { icon: '🗑', label: t('deleteSession'), action: () => this.deleteSession(session, itemEl), danger: true },
    ];

    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'context-menu-item' + (item.danger ? ' danger' : '');
      row.innerHTML = `<span class="context-menu-icon">${item.icon}</span>${item.label}`;
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.closeContextMenu();
        item.action();
      });
      menu.appendChild(row);
    }

    // Position
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    let x = e.clientX;
    let y = e.clientY;
    if (x + rect.width > window.innerWidth) x = window.innerWidth - rect.width - 8;
    if (y + rect.height > window.innerHeight) y = window.innerHeight - rect.height - 8;
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    this.contextMenu = menu;
  }

  closeContextMenu() {
    if (this.contextMenu) {
      this.contextMenu.remove();
      this.contextMenu = null;
    }
  }

  startRename(session, itemEl) {
    const titleEl = itemEl.querySelector('.session-title');
    if (!titleEl || titleEl.tagName === 'INPUT') return;
    const currentName = titleEl.textContent;
    let done = false;

    const input = document.createElement('input');
    input.className = 'session-rename-input';
    input.value = currentName;
    input.setAttribute('aria-label', t('renameSession'));
    titleEl.replaceWith(input);
    input.focus();
    input.select();

    const restoreTitle = (text) => {
      const newTitle = document.createElement('div');
      newTitle.className = 'session-title';
      newTitle.title = text;
      newTitle.textContent = text;
      if (input.isConnected) input.replaceWith(newTitle);
      return newTitle;
    };

    const commit = async (save) => {
      if (done) return;
      done = true;
      const newName = input.value.trim();
      if (!save || !newName || newName === currentName) {
        restoreTitle(currentName);
        return;
      }
      try {
        const res = await fetch('/api/sessions/rename', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePath: session.filePath, name: newName }),
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) {
          restoreTitle(currentName);
          const msg = data.error === 'invalid' ? t('renameSessionGone') : t('renameSessionFail');
          this.onSessionRenamed?.(false, session, msg);
          return;
        }
        const saved = data.name || newName;
        session.name = saved;
        restoreTitle(saved);
        // Re-fetch so success means both the write API and a fresh list read
        // agree. render() also updates favourite/search duplicates.
        const reloaded = await this.loadSessions({ quiet: true });
        if (!reloaded) throw new Error('rename_verify_failed');
        const persisted = this.projects
          .flatMap((project) => project.sessions || [])
          .find((item) => item.filePath === session.filePath)?.name;
        if (persisted !== saved) throw new Error('rename_verify_failed');
        this.setActive(this.activeSessionFile);
        this.onSessionRenamed?.(true, session, t('renameSessionOk', { name: saved }));
      } catch {
        if (input.isConnected) restoreTitle(currentName);
        this.onSessionRenamed?.(false, session, t('renameSessionFail'));
      }
    };

    input.addEventListener('blur', () => commit(true));
    input.addEventListener('keydown', (ke) => {
      if (ke.key === 'Enter') { ke.preventDefault(); input.blur(); }
      if (ke.key === 'Escape') { ke.preventDefault(); commit(false); }
    });
    input.addEventListener('click', (e) => e.stopPropagation());
  }

  sessionLabel(session) {
    return session?.name || session?.firstMessage || t('emptySession');
  }

  async deleteSession(session, itemEl) {
    if (!session?.filePath) return false;
    const name = this.sessionLabel(session);
    if (!await this.confirmAction(t('deleteSessionTitle'), t('deleteSessionConfirm', { name }))) return false;
    try {
      const res = await fetch('/api/sessions/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: session.filePath }),
        signal: AbortSignal.timeout(4000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error === 'live'
          ? t('deleteSessionLive')
          : data.error === 'invalid'
            ? t('deleteSessionGone')
            : t('deleteSessionFail');
        this.onSessionDeleted?.(false, session, msg);
        return false;
      }

      this.projects = this.projects.map((project) => ({
        ...project,
        sessions: (project.sessions || []).filter((item) => item.filePath !== session.filePath),
      })).filter((project) => project.sessions.length > 0);

      const favIdx = this.favourites.indexOf(session.filePath);
      if (favIdx >= 0) {
        this.favourites.splice(favIdx, 1);
        this.saveFavourites();
      }
      if (this._searchResults) {
        this._searchResults = this._searchResults.filter((item) => item.filePath !== session.filePath);
      }
      this.render();
      if (this.searchQuery) {
        this.applySearch();
        if (this._searchResults?.length) this.renderSearchResults();
      }

      const wasActive = session.filePath === this.activeSessionFile;
      if (wasActive) this.clearActive();
      this.onSessionDeleted?.(true, session, t('deleteSessionOk'));
      return true;
    } catch (e) {
      console.error('[Sidebar] Delete failed:', e);
      this.onSessionDeleted?.(false, session, t('deleteSessionFail'));
      return false;
    }
  }

  async exportSession(session) {
    try {
      const data = await (await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'export_html' }),
      })).json();
      if (data?.success && data.data?.path) {
        window.open(withBase(`/api/sessions/${encodeURIComponent(data.data.path)}`));
      }
    } catch { /* silent */ }
  }

  // ═══════════════════════════════════════
  // Render
  // ═══════════════════════════════════════

  buildSessionItem(session, project, { showProject = false } = {}) {
    const item = document.createElement('div');
    item.className = 'session-item';
    item.dataset.filePath = session.filePath;

    if (session.filePath === this.activeSessionFile) {
      item.classList.add('active');
    }

    const title = this.sessionLabel(session);
    const time = this.formatTime(session.timestamp);
    const tmuxTag = session.tmux ? '<span class="session-tag tmux-tag">tmux</span>' : '';
    const favIcon = this.isFavourite(session.filePath) ? '<span class="session-fav-icon">★</span>' : '';

    item.innerHTML = `
      <div class="session-title-row">
        ${favIcon}
        <div class="session-title" title="${this.escapeHtml(title)}">${this.escapeHtml(title)}</div>
        ${tmuxTag}
        <button type="button" class="session-rename-btn" title="${this.escapeHtml(t('renameSession'))}" aria-label="${this.escapeHtml(t('renameSession'))}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        </button>
        <button type="button" class="session-delete-btn" title="${this.escapeHtml(t('deleteSessionTitle'))}" aria-label="${this.escapeHtml(t('deleteSessionTitle'))}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
        </button>
      </div>
      <div class="session-meta">${time}</div>
    `;
    if (showProject) {
      // In the by-date list the folder is no longer the heading: say it here.
      const folder = String(project?.path || project?.dirName || '').split(/[\\/]/).filter(Boolean).pop() || '';
      if (folder) {
        const meta = item.querySelector('.session-meta');
        const where = document.createElement('span');
        where.className = 'session-project';
        where.textContent = folder;
        where.title = project?.path || folder;
        meta.append(' · ', where);
      }
    }

    item.addEventListener('click', () => this.onSessionSelect(session, project));
    item.addEventListener('contextmenu', (e) => this.showContextMenu(e, session, project, item));
    item.querySelector('.session-rename-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.startRename(session, item);
    });
    item.querySelector('.session-delete-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.deleteSession(session, item);
    });

    return item;
  }

  render() {
    if (this.projects.length === 0) {
      this.container.innerHTML = '<div class="session-loading">No sessions found</div>';
      return;
    }

    this.container.innerHTML = '';

    // Favourites section — collect from all projects
    const favSessions = [];
    for (const project of this.projects) {
      for (const session of project.sessions) {
        if (this.isFavourite(session.filePath)) {
          favSessions.push({ session, project });
        }
      }
    }

    if (favSessions.length > 0) {
      const favGroup = document.createElement('div');
      favGroup.className = 'favourites-group';

      const header = document.createElement('div');
      header.className = 'project-header favourites-header';
      header.innerHTML = `<span class="fav-star">★</span> <span>Favourites</span> <span class="project-count">${favSessions.length}</span>`;
      favGroup.appendChild(header);

      const sessionsDiv = document.createElement('div');
      sessionsDiv.className = 'project-sessions';
      for (const { session, project } of favSessions) {
        sessionsDiv.appendChild(this.buildSessionItem(session, project));
      }
      favGroup.appendChild(sessionsDiv);
      this.container.appendChild(favGroup);
    }

    if (this.sortMode === 'date') {
      this.renderByDate();
      return;
    }

    // Project groups. Folders that are checkouts (worktrees) of one git
    // repository share a group, each under its branch.
    for (const group of this.groupProjects()) {
      const groupEl = document.createElement('div');
      groupEl.className = 'project-group';
      const isCollapsed = this.collapsedProjects.has(group.key);
      const total = group.projects.reduce((sum, project) => sum + project.sessions.length, 0);

      const header = document.createElement('div');
      header.className = `project-header${isCollapsed ? ' collapsed' : ''}`;
      header.innerHTML = `
        <span class="chevron">▼</span>
        <span class="project-name" title="${this.escapeHtml(group.title)}">${this.escapeHtml(group.name)}</span>
        <span class="project-count">${total}</span>
      `;
      if (group.repoRoot && this.onWorktrees) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'project-worktrees';
        button.title = t('worktrees');
        button.setAttribute('aria-label', `${t('worktrees')}: ${group.name}`);
        button.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="8" r="2.2"/><path d="M6 7.2v9.6M18 10.2c0 4-6 3-11.5 6"/></svg>';
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          this.onWorktrees(group.repoRoot);
        });
        header.insertBefore(button, header.querySelector('.project-count'));
      }

      const sessionsDiv = document.createElement('div');
      sessionsDiv.className = `project-sessions${isCollapsed ? ' collapsed' : ''}`;
      header.addEventListener('click', () => {
        if (this.collapsedProjects.has(group.key)) this.collapsedProjects.delete(group.key);
        else this.collapsedProjects.add(group.key);
        header.classList.toggle('collapsed');
        sessionsDiv.classList.toggle('collapsed');
      });
      groupEl.appendChild(header);

      for (const project of group.projects) {
        if (group.projects.length > 1) {
          const label = document.createElement('div');
          label.className = 'worktree-heading';
          const branch = project.repo?.branch || this.folderName(project.repo?.root || project.path);
          label.innerHTML = `
            <span class="worktree-heading-branch">${this.escapeHtml(branch)}</span>
            <span class="worktree-heading-path" title="${this.escapeHtml(project.path)}">${this.escapeHtml(this.folderName(project.path))}</span>
          `;
          sessionsDiv.appendChild(label);
        }
        for (const session of project.sessions) {
          sessionsDiv.appendChild(this.buildSessionItem(session, project));
        }
      }

      groupEl.appendChild(sessionsDiv);
      this.container.appendChild(groupEl);
    }

    if (this.searchQuery) this.applySearch();
  }

  hasSession(filePath) {
    return this.projects.some((project) => project.sessions.some((session) => session.filePath === filePath));
  }

  folderName(value) {
    const parts = String(value || '').split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : String(value || '');
  }

  /**
   * Projects in list order, with folders of one git repository merged into
   * a single group at the position of its most recent member.
   */
  groupProjects() {
    const groups = new Map();
    for (const project of this.projects) {
      const key = project.repo?.id ? `repo:${project.repo.id}` : `dir:${project.dirName}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          name: project.repo?.name || this.folderName(project.path),
          title: project.repo?.id ? project.repo.id.replace(/[\\/]\.git$/, '') : project.path,
          repoRoot: project.repo?.root || null,
          projects: [],
        };
        groups.set(key, group);
      }
      group.projects.push(project);
    }
    for (const group of groups.values()) {
      // The main checkout first, then the others by recency (list order).
      group.projects.sort((a, b) => Number(!!b.repo?.main) - Number(!!a.repo?.main));
      const main = group.projects.find((project) => project.repo?.main);
      if (main) group.repoRoot = main.repo.root;
    }
    return [...groups.values()];
  }

  formatTime(isoTimestamp) {
    try {
      const date = new Date(isoTimestamp);
      const now = new Date();
      const diffMs = now.getTime() - date.getTime();
      const diffMins = Math.floor(diffMs / 60000);
      const diffHours = Math.floor(diffMs / 3600000);
      const days = Math.floor(diffMs / 86400000);

      // Follow the interface language, not the browser default.
      const locale = document.documentElement.lang || undefined;
      if (diffMins < 1) return t('timeJustNow');
      if (diffMins < 60) return t('timeMinutesAgo', { n: diffMins });
      if (diffHours < 24) return t('timeHoursAgo', { n: diffHours });
      if (days === 1) return t('timeYesterday');
      if (days < 7) return date.toLocaleDateString(locale, { weekday: 'long' });
      return date.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
    } catch {
      return '';
    }
  }

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }
}
