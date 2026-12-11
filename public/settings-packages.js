// Settings → Packages and skills: install, update and remove Pi packages,
// switch skills on and off, read them, and write or delete your own.
// Loaded on first use.

import { addStrings, t } from './i18n.js';
import { paneStylesReady } from './pane-style.js';

addStrings({
  en: {
    pkgNeedsReload: "Changes take effect after Pi reloads.",
    pkgReload: "Reload now",
    pkgReloading: "Reloading…",
    pkgPackages: "Packages",
    pkgSkills: "Skills",
    pkgUnsupported: "This version of Pi does not let the page manage packages. Use pi install and pi config in a terminal.",
    pkgSourceLabel: "Package source",
    pkgScopeLabel: "Install for",
    pkgScopeUser: "Personal",
    pkgScopeProject: "This project",
    pkgInstall: "Install",
    pkgInstallHint: "From npm (npm:name), a git repository (git:host/user/repo or its URL), or a folder on this computer. Packages run code with your permissions: install only what you trust.",
    pkgUntrusted: "Pi has not marked this project as trusted, so its own packages and skills are not loaded.",
    pkgJobInstall: "Installing {source}…",
    pkgJobRemove: "Removing {source}…",
    pkgJobUpdate: "Updating {source}…",
    pkgJobFailed: "Failed: {what}",
    pkgAllPackages: "all packages",
    pkgNotInstalled: "{source} could not be installed: {message}",
    pkgNone: "No packages installed.",
    pkgMissing: "not installed",
    pkgCountExtensions: "{n} extensions",
    pkgCountSkills: "{n} skills",
    pkgCountPrompts: "{n} prompts",
    pkgCountThemes: "{n} themes",
    pkgNoResources: "Nothing loaded from it",
    pkgUpdate: "Update",
    pkgUpdateAll: "Update all",
    pkgRemove: "Remove",
    pkgRemoveConfirm: "Remove this package?",
    pkgBusy: "Another package change is still running",
    pkgUnknownKind: "Start with npm: or git:, or give a folder path such as ./my-package",
    pkgBadSource: "That is not a package source Pi can install",
    pkgInstalled: "Package installed",
    pkgRemoved: "Package removed",
    pkgUpdated: "Packages are up to date",
    pkgNewSkill: "New skill",
    pkgSkillSearch: "Search skills",
    pkgNoSkills: "No skills yet. Write one here, or install a package that brings some.",
    pkgNoSkillMatch: "No skill matches.",
    pkgSkillEnabled: "Use the skill {name}",
    pkgFromPackage: "from {name}",
    pkgManualOnly: "manual only",
    pkgManualOnlyHint: "The model does not pick this skill by itself; run it with /skill:name",
    pkgNoDescription: "No description",
    pkgView: "View",
    pkgHide: "Hide",
    pkgDelete: "Delete",
    pkgDeleteConfirm: "Delete this skill and its files?",
    pkgSkillDeleted: "Deleted the skill {name}",
    pkgSkillName: "Name",
    pkgSkillNameHint: "Lowercase letters, digits and single hyphens, at most 64 characters",
    pkgSkillDescription: "Description",
    pkgSkillDescriptionHint: "What it does and when to use it. The model decides from this line.",
    pkgSkillDescriptionRequired: "Write a description of at most 1024 characters",
    pkgSkillBody: "Instructions",
    pkgSkillWhere: "Save in",
    pkgSkillScopeUser: "My skills (all projects)",
    pkgSkillScopeProject: "This project (.pi/skills)",
    pkgCreateSkill: "Create skill",
    pkgSkillCreated: "Created the skill {name}",
    pkgSkillExists: "A skill with that name already exists",
    pkgSkillTruncated: "Only the beginning is shown.",
  },
  zh: {
    pkgNeedsReload: "更改会在 Pi 重新加载后生效。",
    pkgReload: "立即重新加载",
    pkgReloading: "正在重新加载…",
    pkgPackages: "插件包",
    pkgSkills: "技能",
    pkgUnsupported: "这个版本的 Pi 不支持在网页里管理插件包，请在终端里用 pi install 和 pi config。",
    pkgSourceLabel: "插件包来源",
    pkgScopeLabel: "安装范围",
    pkgScopeUser: "个人",
    pkgScopeProject: "仅此项目",
    pkgInstall: "安装",
    pkgInstallHint: "支持 npm（npm:包名）、git 仓库（git:主机/用户/仓库，或仓库地址）和本机文件夹。插件包会以你的权限运行代码，只安装你信任的来源。",
    pkgUntrusted: "Pi 没有把这个项目标记为受信任，所以项目自带的插件包和技能没有加载。",
    pkgJobInstall: "正在安装 {source}…",
    pkgJobRemove: "正在卸载 {source}…",
    pkgJobUpdate: "正在更新 {source}…",
    pkgJobFailed: "失败：{what}",
    pkgAllPackages: "全部插件包",
    pkgNotInstalled: "{source} 没能安装：{message}",
    pkgNone: "还没有安装插件包。",
    pkgMissing: "未安装",
    pkgCountExtensions: "{n} 个扩展",
    pkgCountSkills: "{n} 个技能",
    pkgCountPrompts: "{n} 个提示词",
    pkgCountThemes: "{n} 个主题",
    pkgNoResources: "没有加载任何内容",
    pkgUpdate: "更新",
    pkgUpdateAll: "全部更新",
    pkgRemove: "卸载",
    pkgRemoveConfirm: "卸载这个插件包？",
    pkgBusy: "还有一项插件包操作没完成",
    pkgUnknownKind: "请以 npm: 或 git: 开头，或者填文件夹路径，比如 ./my-package",
    pkgBadSource: "这不是 Pi 能安装的插件包来源",
    pkgInstalled: "插件包已安装",
    pkgRemoved: "插件包已卸载",
    pkgUpdated: "插件包已是最新",
    pkgNewSkill: "新建技能",
    pkgSkillSearch: "搜索技能",
    pkgNoSkills: "还没有技能。可以在这里写一个，或者安装带技能的插件包。",
    pkgNoSkillMatch: "没有匹配的技能。",
    pkgSkillEnabled: "启用技能 {name}",
    pkgFromPackage: "来自 {name}",
    pkgManualOnly: "仅手动",
    pkgManualOnlyHint: "模型不会自己选用这个技能，要用 /skill:名称 来运行",
    pkgNoDescription: "没有描述",
    pkgView: "查看",
    pkgHide: "收起",
    pkgDelete: "删除",
    pkgDeleteConfirm: "删除这个技能和它的文件？",
    pkgSkillDeleted: "已删除技能 {name}",
    pkgSkillName: "名称",
    pkgSkillNameHint: "小写字母、数字和单个连字符，最多 64 个字符",
    pkgSkillDescription: "描述",
    pkgSkillDescriptionHint: "写清它做什么、什么时候用。模型靠这一句决定要不要用它。",
    pkgSkillDescriptionRequired: "请填写描述，最多 1024 个字符",
    pkgSkillBody: "说明内容",
    pkgSkillWhere: "保存到",
    pkgSkillScopeUser: "我的技能（所有项目）",
    pkgSkillScopeProject: "仅此项目（.pi/skills）",
    pkgCreateSkill: "创建技能",
    pkgSkillCreated: "已创建技能 {name}",
    pkgSkillExists: "已经有同名的技能了",
    pkgSkillTruncated: "只显示了开头部分。",
  },
});

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};
const button = (label, className, handler) => {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
};

async function request(method, url, body) {
  const res = await fetch(url, { method, cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { code: data?.code, status: res.status });
  return data;
}

/**
 * @param {HTMLElement} host
 * @param {{ notify: (message: string, kind?: string) => void, reload: () => Promise<boolean> }} options
 */
export function mountPackages(host, { notify, reload }) {
  let data = null;
  let jobTimer = null;
  let skillFilter = '';
  let confirming = null;          // "remove:<scope>:<source>" or "delete:<path>"
  let creating = false;
  let reloading = false;
  const draft = { source: '', scope: 'user', name: '', description: '', body: '', skillScope: 'user' };
  const opened = new Map();       // skill path → content, or null while loading

  const banner = el('div', 'pkg-banner');
  const packagesSection = el('section', 'pkg-section');
  const skillsSection = el('section', 'pkg-section');
  void paneStylesReady().then(() => host.replaceChildren(banner, packagesSection, skillsSection));

  const jobRunning = () => data?.job?.state === 'running';
  const scopeLabel = (scope) => t(scope === 'project' ? 'pkgScopeProject' : 'pkgScopeUser');

  function renderBanner() {
    banner.replaceChildren();
    banner.hidden = !data?.needsReload;
    if (banner.hidden) return;
    banner.appendChild(el('span', '', t('pkgNeedsReload')));
    const action = button(reloading ? t('pkgReloading') : t('pkgReload'), 'acct-btn primary small', async () => {
      reloading = true;
      renderBanner();
      const ok = await reload();
      reloading = false;
      if (ok) { data.needsReload = false; setTimeout(() => void load(), 1500); }
      renderBanner();
    });
    action.disabled = reloading;
    banner.appendChild(action);
  }

  // ── Packages ────────────────────────────────────────────────────────
  function renderPackages() {
    packagesSection.replaceChildren();
    const head = el('div', 'pkg-head');
    head.appendChild(el('h4', 'pkg-title', t('pkgPackages')));
    if (data?.packages?.some((item) => item.kind !== 'local')) {
      const all = button(t('pkgUpdateAll'), 'acct-btn small', () => startJob('/api/packages/update', {}));
      all.disabled = jobRunning();
      head.appendChild(all);
    }
    packagesSection.appendChild(head);
    if (!data?.supported) { packagesSection.appendChild(el('p', 'acct-empty', t('pkgUnsupported'))); return; }

    const form = el('form', 'pkg-install');
    const input = el('input', 'settings-input pkg-source');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = 'npm:@scope/name · git:github.com/user/repo';
    input.setAttribute('aria-label', t('pkgSourceLabel'));
    input.value = draft.source;
    input.addEventListener('input', () => { draft.source = input.value; });
    const scope = el('select', 'settings-input pkg-scope');
    scope.setAttribute('aria-label', t('pkgScopeLabel'));
    for (const value of ['user', 'project']) {
      const option = el('option', '', scopeLabel(value));
      option.value = value;
      if (value === 'project' && !data.projectTrusted) option.disabled = true;
      scope.appendChild(option);
    }
    scope.value = draft.scope;
    scope.addEventListener('change', () => { draft.scope = scope.value; });
    const submit = el('button', 'acct-btn primary', t('pkgInstall'));
    submit.type = 'submit';
    submit.disabled = jobRunning();
    form.append(input, scope, submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const source = input.value.trim();
      if (!source) { input.focus(); return; }
      void startJob('/api/packages/install', { source, scope: draft.scope }, () => { draft.source = ''; });
    });
    packagesSection.appendChild(form);
    packagesSection.appendChild(el('p', 'pkg-hint', t('pkgInstallHint')));
    if (!data.projectTrusted) packagesSection.appendChild(el('p', 'pkg-hint', t('pkgUntrusted')));

    const job = data.job;
    if (job && (job.state === 'running' || job.state === 'error')) {
      const line = el('p', `pkg-job ${job.state}`);
      line.setAttribute('role', job.state === 'error' ? 'alert' : 'status');
      const what = t({ install: 'pkgJobInstall', remove: 'pkgJobRemove', update: 'pkgJobUpdate' }[job.action], { source: job.source === '*' ? t('pkgAllPackages') : job.source });
      line.textContent = job.state === 'running' ? `${what} ${job.log[job.log.length - 1] || ''}`.trim() : `${t('pkgJobFailed', { what })} ${job.error || ''}`;
      packagesSection.appendChild(line);
    }

    for (const failure of data.failures || []) {
      packagesSection.appendChild(el('p', 'pkg-job error', t('pkgNotInstalled', { source: failure.source, message: failure.message })));
    }

    if (data.packages.length === 0) { packagesSection.appendChild(el('p', 'acct-empty', t('pkgNone'))); return; }
    const list = el('div', 'pkg-list');
    for (const item of data.packages) {
      const row = el('div', 'pkg-row');
      const main = el('div', 'pkg-main');
      const title = el('div', 'pkg-name');
      title.appendChild(el('span', '', item.name));
      if (item.version) title.appendChild(el('span', 'pkg-version', item.version));
      title.appendChild(el('span', 'pkg-tag', scopeLabel(item.scope)));
      if (!item.installed) title.appendChild(el('span', 'pkg-tag warn', t('pkgMissing')));
      main.appendChild(title);
      main.appendChild(el('div', 'pkg-source-text', item.path || item.source));
      if (item.description) main.appendChild(el('div', 'pkg-desc', item.description));
      const parts = [['extensions', 'pkgCountExtensions'], ['skills', 'pkgCountSkills'], ['prompts', 'pkgCountPrompts'], ['themes', 'pkgCountThemes']].filter(([key]) => item.resources[key] > 0).map(([key, label]) => t(label, { n: item.resources[key] }));
      main.appendChild(el('div', 'pkg-counts', parts.length ? parts.join(' · ') : t('pkgNoResources')));
      row.appendChild(main);

      const actions = el('div', 'pkg-actions');
      const key = `remove:${item.scope}:${item.source}`;
      if (confirming === key) {
        actions.appendChild(el('span', 'pkg-confirm-text', t('pkgRemoveConfirm')));
        actions.appendChild(button(t('pkgRemove'), 'acct-btn small danger', () => { confirming = null; void startJob('/api/packages/remove', { source: item.source, scope: item.scope }); }));
        actions.appendChild(button(t('cancel'), 'acct-btn small', () => { confirming = null; render(); }));
      } else {
        if (item.kind !== 'local') {
          const update = button(t('pkgUpdate'), 'acct-btn small', () => startJob('/api/packages/update', { source: item.source }));
          update.disabled = jobRunning();
          actions.appendChild(update);
        }
        const remove = button(t('pkgRemove'), 'acct-btn small', () => { confirming = key; render(); });
        remove.disabled = jobRunning();
        actions.appendChild(remove);
      }
      row.appendChild(actions);
      list.appendChild(row);
    }
    packagesSection.appendChild(list);
  }

  async function startJob(url, body, onStarted) {
    try {
      const result = await request('POST', url, body);
      data.job = result.job;
      onStarted?.();
      render();
      watchJob();
    } catch (error) {
      notify(error.code === 'busy' ? t('pkgBusy') : error.code === 'unknown_kind' ? t('pkgUnknownKind') : error.code ? t('pkgBadSource') : error.message, 'error');
    }
  }

  function watchJob() {
    clearInterval(jobTimer);
    jobTimer = setInterval(async () => {
      try {
        const result = await request('GET', '/api/packages/job');
        if (!result.job || result.job.state === 'running') {
          if (JSON.stringify(result.job) !== JSON.stringify(data.job)) { data.job = result.job; renderPackages(); }
          return;
        }
        clearInterval(jobTimer);
        if (result.job.state === 'done') notify(t({ install: 'pkgInstalled', remove: 'pkgRemoved', update: 'pkgUpdated' }[result.job.action]), 'success');
        await load();
      } catch { /* the instance may be busy; try again */ }
    }, 700);
  }

  // ── Skills ──────────────────────────────────────────────────────────
  function renderSkills() {
    skillsSection.replaceChildren();
    const head = el('div', 'pkg-head');
    head.appendChild(el('h4', 'pkg-title', t('pkgSkills')));
    if (data?.supported) head.appendChild(button(creating ? t('cancel') : t('pkgNewSkill'), 'acct-btn small', () => { creating = !creating; renderSkills(); }));
    skillsSection.appendChild(head);
    if (!data?.supported) return;
    if (creating) skillsSection.appendChild(renderSkillForm());

    if (data.skills.length > 6) {
      const search = el('input', 'settings-input pkg-skill-search');
      search.type = 'search';
      search.placeholder = t('pkgSkillSearch');
      search.setAttribute('aria-label', t('pkgSkillSearch'));
      search.value = skillFilter;
      search.addEventListener('input', () => { skillFilter = search.value.trim().toLowerCase(); renderSkillList(list); });
      skillsSection.appendChild(search);
    }
    const list = el('div', 'pkg-list');
    skillsSection.appendChild(list);
    renderSkillList(list);
  }

  function renderSkillList(list) {
    list.replaceChildren();
    const shown = data.skills.filter((skill) => !skillFilter || `${skill.name} ${skill.description}`.toLowerCase().includes(skillFilter));
    if (shown.length === 0) { list.appendChild(el('p', 'acct-empty', data.skills.length ? t('pkgNoSkillMatch') : t('pkgNoSkills'))); return; }
    for (const skill of shown) {
      const row = el('div', `pkg-row skill${skill.enabled ? '' : ' off'}`);
      const toggle = el('input', 'pkg-switch');
      toggle.type = 'checkbox';
      toggle.setAttribute('role', 'switch');
      toggle.checked = skill.enabled;
      toggle.setAttribute('aria-label', t('pkgSkillEnabled', { name: skill.name }));
      toggle.addEventListener('change', async () => {
        toggle.disabled = true;
        try {
          await request('POST', '/api/skills/toggle', { path: skill.path, enabled: toggle.checked });
          skill.enabled = toggle.checked;
          data.needsReload = true;
        } catch (error) {
          toggle.checked = skill.enabled;
          notify(error.message, 'error');
        }
        toggle.disabled = false;
        row.classList.toggle('off', !skill.enabled);
        renderBanner();
      });
      row.appendChild(toggle);

      const main = el('div', 'pkg-main');
      const title = el('div', 'pkg-name');
      title.appendChild(el('span', '', skill.name));
      title.appendChild(el('span', 'pkg-tag', skill.package ? t('pkgFromPackage', { name: skill.packageName || skill.package }) : scopeLabel(skill.scope)));
      if (skill.manualOnly) { const tag = el('span', 'pkg-tag', t('pkgManualOnly')); tag.title = t('pkgManualOnlyHint'); title.appendChild(tag); }
      main.appendChild(title);
      main.appendChild(el('div', 'pkg-desc', skill.description || t('pkgNoDescription')));
      if (opened.has(skill.path)) {
        const content = opened.get(skill.path);
        main.appendChild(el('pre', 'pkg-skill-text', content === null ? t('loading') : content));
      }
      row.appendChild(main);

      const actions = el('div', 'pkg-actions');
      const key = `delete:${skill.path}`;
      if (confirming === key) {
        actions.appendChild(el('span', 'pkg-confirm-text', t('pkgDeleteConfirm')));
        actions.appendChild(button(t('pkgDelete'), 'acct-btn small danger', async () => {
          confirming = null;
          try { await request('POST', '/api/skills/delete', { path: skill.path }); notify(t('pkgSkillDeleted', { name: skill.name }), 'success'); }
          catch (error) { notify(error.message, 'error'); }
          await load();
        }));
        actions.appendChild(button(t('cancel'), 'acct-btn small', () => { confirming = null; renderSkillList(list); }));
      } else {
        const view = button(opened.has(skill.path) ? t('pkgHide') : t('pkgView'), 'acct-btn small', async () => {
          if (opened.has(skill.path)) { opened.delete(skill.path); renderSkillList(list); return; }
          opened.set(skill.path, null);
          renderSkillList(list);
          try {
            const result = await request('GET', `/api/skills/read?path=${encodeURIComponent(skill.path)}`);
            opened.set(skill.path, result.content + (result.truncated ? `\n\n${t('pkgSkillTruncated')}` : ''));
          } catch (error) { opened.delete(skill.path); notify(error.message, 'error'); }
          renderSkillList(list);
        });
        actions.appendChild(view);
        if (skill.own) actions.appendChild(button(t('pkgDelete'), 'acct-btn small', () => { confirming = key; renderSkillList(list); }));
      }
      row.appendChild(actions);
      list.appendChild(row);
    }
  }

  function renderSkillForm() {
    const form = el('form', 'pkg-skill-form');
    const field = (labelText, control, hint) => {
      const label = el('label', 'pkg-field');
      label.appendChild(el('span', 'pkg-field-label', labelText));
      label.appendChild(control);
      if (hint) label.appendChild(el('span', 'pkg-field-hint', hint));
      return label;
    };
    const name = el('input', 'settings-input');
    name.type = 'text';
    name.autocomplete = 'off';
    name.spellcheck = false;
    name.maxLength = 64;
    name.placeholder = 'release-notes';
    name.value = draft.name;
    name.addEventListener('input', () => { draft.name = name.value; });
    const description = el('textarea', 'settings-input');
    description.rows = 2;
    description.maxLength = 1024;
    description.value = draft.description;
    description.addEventListener('input', () => { draft.description = description.value; });
    const body = el('textarea', 'settings-input pkg-skill-body');
    body.rows = 7;
    body.spellcheck = false;
    body.value = draft.body;
    body.addEventListener('input', () => { draft.body = body.value; });
    const scope = el('select', 'settings-input');
    for (const value of ['user', 'project']) {
      const option = el('option', '', t(value === 'project' ? 'pkgSkillScopeProject' : 'pkgSkillScopeUser'));
      option.value = value;
      scope.appendChild(option);
    }
    scope.value = draft.skillScope;
    scope.addEventListener('change', () => { draft.skillScope = scope.value; });
    const submit = el('button', 'acct-btn primary', t('pkgCreateSkill'));
    submit.type = 'submit';
    form.append(
      field(t('pkgSkillName'), name, t('pkgSkillNameHint')),
      field(t('pkgSkillDescription'), description, t('pkgSkillDescriptionHint')),
      field(t('pkgSkillBody'), body),
      field(t('pkgSkillWhere'), scope),
      submit,
    );
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await request('POST', '/api/skills/create', { name: draft.name.trim(), description: draft.description.trim(), body: draft.body, scope: draft.skillScope });
        notify(t('pkgSkillCreated', { name: draft.name.trim() }), 'success');
        Object.assign(draft, { name: '', description: '', body: '' });
        creating = false;
        await load();
      } catch (error) {
        submit.disabled = false;
        const message = { bad_name: t('pkgSkillNameHint'), bad_description: t('pkgSkillDescriptionRequired'), exists: t('pkgSkillExists') }[error.code] || error.message;
        notify(message, 'error');
        if (error.code === 'bad_name' || error.code === 'exists') name.focus();
        else if (error.code === 'bad_description') description.focus();
      }
    });
    queueMicrotask(() => { if (!draft.name) name.focus(); });
    return form;
  }

  function render() {
    renderBanner();
    renderPackages();
    renderSkills();
  }

  async function load() {
    await paneStylesReady();
    try {
      data = await request('GET', '/api/packages');
    } catch (error) {
      data = { supported: false, packages: [], skills: [], failures: [], job: null, needsReload: false };
      notify(error.message, 'error');
    }
    render();
    if (jobRunning()) watchJob();
  }

  void load();
  return { refresh: load, destroy() { clearInterval(jobTimer); } };
}
