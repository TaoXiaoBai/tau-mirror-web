// Worktree manager: the checkouts of one repository, with switching,
// creating and removing. Loaded on first use.

import { t } from './i18n.js';

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, code: data?.code });
  return data;
}

// Refusals the server explains with a code; anything else shows git's own words.
const ERROR_KEYS = {
  bad_branch: 'worktreeErrBadBranch',
  bad_base: 'worktreeErrBadBase',
  branch_exists: 'worktreeErrBranchExists',
  branch_missing: 'worktreeErrBranchMissing',
  branch_checked_out: 'worktreeErrCheckedOut',
  path_exists: 'worktreeErrPathExists',
  parent_missing: 'worktreeErrParentMissing',
};

const folderName = (value) => String(value || '').split(/[\\/]/).filter(Boolean).pop() || value;
const slug = (value) => String(value).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'worktree';

/**
 * @param {{
 *   notify: (message: string, kind?: string) => void,
 *   openWorktree: (worktree: { path: string, branch: string | null }) => Promise<void> | void,
 *   onChanged?: () => void,
 * }} options
 */
export function createWorktreePanel({ notify, openWorktree, onChanged }) {
  let dialog = null;
  let root = null;
  let data = null;
  let pathEdited = false;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = el('dialog', 'worktree-dialog');
    dialog.setAttribute('aria-labelledby', 'worktree-title');
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    document.body.appendChild(dialog);
    return dialog;
  }

  async function load() {
    data = await request('GET', `/api/git/worktrees?root=${encodeURIComponent(root)}`);
    render();
  }

  function render() {
    const host = ensureDialog();
    host.replaceChildren();
    const head = el('div', 'worktree-head');
    head.appendChild(el('h2', 'worktree-title', data?.repo ? t('worktreesOf', { name: data.repo.name }) : t('worktrees')));
    head.firstChild.id = 'worktree-title';
    const close = el('button', 'worktree-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('close'));
    close.addEventListener('click', () => host.close());
    head.appendChild(close);
    host.appendChild(head);

    if (!data?.repo) {
      host.appendChild(el('p', 'worktree-empty', t('worktreeNotRepo')));
      return;
    }

    const list = el('ul', 'worktree-list');
    for (const worktree of data.worktrees) list.appendChild(renderRow(worktree));
    host.appendChild(list);
    host.appendChild(renderForm());
  }

  function renderRow(worktree) {
    const row = el('li', `worktree-row${worktree.current ? ' current' : ''}`);
    const main = el('div', 'worktree-main');
    main.appendChild(el('span', 'worktree-branch', worktree.branch || t('worktreeDetached', { head: String(worktree.head || '').slice(0, 7) })));
    const where = el('span', 'worktree-path', folderName(worktree.path));
    where.title = worktree.path;
    main.appendChild(where);
    row.appendChild(main);

    const tags = el('div', 'worktree-tags');
    if (worktree.current) tags.appendChild(el('span', 'worktree-tag here', t('worktreeCurrent')));
    if (worktree.main) tags.appendChild(el('span', 'worktree-tag', t('worktreeMain')));
    if (worktree.live > 0 && !worktree.current) tags.appendChild(el('span', 'worktree-tag live', t('worktreeRunning')));
    if (worktree.sessions > 0) tags.appendChild(el('span', 'worktree-tag', t('worktreeSessions', { n: worktree.sessions })));
    if (worktree.prunable) tags.appendChild(el('span', 'worktree-tag warn', t('worktreeMissing')));
    row.appendChild(tags);

    const actions = el('div', 'worktree-actions');
    if (!worktree.current && !worktree.prunable) {
      const open = el('button', 'worktree-btn primary', t('worktreeOpen'));
      open.type = 'button';
      open.addEventListener('click', async () => {
        open.disabled = true;
        try {
          await openWorktree(worktree);
          dialog.close();
        } catch (error) {
          notify(`${t('worktreeOpenFailed')}: ${error.message}`, 'error');
          open.disabled = false;
        }
      });
      actions.appendChild(open);
    }
    if (!worktree.main && !worktree.current) {
      const remove = el('button', 'worktree-btn', t('worktreeRemove'));
      remove.type = 'button';
      remove.addEventListener('click', () => removeWorktree(worktree, remove, row));
      actions.appendChild(remove);
    }
    row.appendChild(actions);
    return row;
  }

  // Removal is confirmed in the row itself. (The page's own confirmation
  // dialog would sit underneath this one, which is in the browser's top layer.)
  function askInRow(row, message, confirmLabel) {
    return new Promise((resolve) => {
      row.querySelector('.worktree-confirm')?.remove();
      const box = el('div', 'worktree-confirm');
      box.setAttribute('role', 'alertdialog');
      box.appendChild(el('p', 'worktree-confirm-text', message));
      const yes = el('button', 'worktree-btn danger', confirmLabel);
      const no = el('button', 'worktree-btn', t('cancel'));
      yes.type = 'button';
      no.type = 'button';
      const answer = (value) => { box.remove(); resolve(value); };
      yes.addEventListener('click', () => answer(true));
      no.addEventListener('click', () => answer(false));
      box.append(yes, no);
      row.appendChild(box);
      no.focus();
    });
  }

  async function removeWorktree(worktree, button, row) {
    const name = worktree.branch || folderName(worktree.path);
    if (!await askInRow(row, t('worktreeRemoveMessage', { path: worktree.path }), t('worktreeRemove'))) return;
    button.disabled = true;
    try {
      try {
        await request('POST', '/api/git/worktrees/remove', { root, path: worktree.path });
      } catch (error) {
        if (error.code !== 'dirty') throw error;
        // Uncommitted work would be lost: ask again, in those words.
        if (!await askInRow(row, t('worktreeDirtyMessage', { name }), t('worktreeRemoveAnyway'))) { button.disabled = false; return; }
        await request('POST', '/api/git/worktrees/remove', { root, path: worktree.path, force: true });
      }
      notify(t('worktreeRemoved', { name }), 'success');
      onChanged?.();
      await load();
    } catch (error) {
      notify(error.code === 'in_use' ? t('worktreeInUse') : `${t('worktreeRemoveFailed')}: ${error.message}`, 'error');
      button.disabled = false;
    }
  }

  function renderForm() {
    const form = el('form', 'worktree-form');
    form.appendChild(el('h3', 'worktree-subtitle', t('worktreeNew')));
    const checkedOut = new Set(data.worktrees.map((worktree) => worktree.branch).filter(Boolean));
    const free = data.branches.filter((branch) => !checkedOut.has(branch));

    const mode = el('div', 'worktree-mode');
    const radio = (value, label, checked, disabled) => {
      const wrap = el('label', 'worktree-radio');
      const input = el('input');
      input.type = 'radio';
      input.name = 'worktree-mode';
      input.value = value;
      input.checked = checked;
      input.disabled = !!disabled;
      wrap.append(input, document.createTextNode(` ${label}`));
      mode.appendChild(wrap);
      return input;
    };
    const asNew = radio('new', t('worktreeNewBranch'), true);
    const asExisting = radio('existing', t('worktreeExistingBranch'), false, free.length === 0);
    form.appendChild(mode);

    const field = (labelText, control) => {
      const wrap = el('label', 'worktree-field');
      wrap.appendChild(el('span', 'worktree-label', labelText));
      wrap.appendChild(control);
      form.appendChild(wrap);
      return wrap;
    };
    const branch = el('input', 'worktree-input');
    branch.type = 'text';
    branch.autocomplete = 'off';
    branch.spellcheck = false;
    branch.placeholder = 'feature/name';
    const branchField = field(t('worktreeBranch'), branch);
    const existing = el('select', 'worktree-input');
    for (const name of free) existing.appendChild(new Option(name, name));
    const existingField = field(t('worktreeBranch'), existing);
    const base = el('input', 'worktree-input');
    base.type = 'text';
    base.autocomplete = 'off';
    base.spellcheck = false;
    base.placeholder = t('worktreeBasePlaceholder');
    const baseField = field(t('worktreeBase'), base);
    const where = el('input', 'worktree-input');
    where.type = 'text';
    where.autocomplete = 'off';
    where.spellcheck = false;
    field(t('worktreePath'), where);

    const error = el('p', 'worktree-error');
    error.setAttribute('role', 'alert');
    form.appendChild(error);
    const submit = el('button', 'worktree-btn primary', t('worktreeCreate'));
    submit.type = 'submit';
    form.appendChild(submit);

    const chosen = () => (asNew.checked ? branch.value.trim() : existing.value);
    const sync = () => {
      branchField.hidden = !asNew.checked;
      baseField.hidden = !asNew.checked;
      existingField.hidden = asNew.checked;
      if (!pathEdited) where.value = chosen() ? `${data.pathPrefix}${slug(chosen())}` : '';
    };
    pathEdited = false;
    where.addEventListener('input', () => { pathEdited = where.value.trim() !== ''; });
    for (const control of [asNew, asExisting, branch, existing]) control.addEventListener('input', sync);
    sync();

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      error.textContent = '';
      const name = chosen();
      if (!name) { error.textContent = t('worktreeBranchRequired'); branch.focus(); return; }
      submit.disabled = true;
      try {
        const result = await request('POST', '/api/git/worktrees', {
          root,
          branch: name,
          createBranch: asNew.checked,
          base: asNew.checked ? base.value.trim() : '',
          path: where.value.trim(),
        });
        notify(t('worktreeCreated', { name: result.worktree.branch || name }), 'success');
        onChanged?.();
        await load();
      } catch (failure) {
        error.textContent = ERROR_KEYS[failure.code] ? t(ERROR_KEYS[failure.code], { name }) : failure.message;
        submit.disabled = false;
      }
    });
    return form;
  }

  return {
    /** Show the worktrees of the repository that contains `repoRoot`. */
    async open(repoRoot) {
      root = repoRoot;
      const host = ensureDialog();
      host.replaceChildren(el('p', 'worktree-empty', t('loading')));
      if (!host.open) host.showModal();
      try {
        await load();
      } catch (error) {
        host.replaceChildren(el('p', 'worktree-empty', `${t('worktreeLoadFailed')}: ${error.message}`));
      }
    },
  };
}
