/**
 * Custom theme controls for Settings → Appearance: create, edit, import,
 * export and delete. Edits preview live on the whole page; nothing is stored
 * until "Save theme".
 */
import { t } from './i18n.js';
import {
  themes, SEED_FIELDS, FONT_SIZE_RANGE,
  getTheme, getCurrentTheme, applyTheme, selectTheme, previewTheme,
  saveCustomTheme, deleteCustomTheme, exportTheme, importTheme,
  readSeedsFromPage, parseHex, toHex, contrast,
} from './themes.js';

const FONT_CHOICES = {
  system: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  serif: 'Georgia, "Songti SC", SimSun, "Noto Serif CJK SC", serif',
  mono: '"SF Mono", Menlo, Consolas, "Cascadia Mono", monospace',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/**
 * @param {{ host: HTMLElement, notify: (message: string, kind?: string) => void, onChange: () => void }} options
 *   onChange runs after the set of themes or the selected theme changed.
 */
export function createThemeEditor({ host, notify, onChange }) {
  let draft = null;        // theme being edited, or null
  let returnTo = null;     // theme id to restore on cancel
  let pageSeeds = {};      // what the colors look like before any override

  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = 'application/json,.json';
  fileInput.hidden = true;
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const theme = importTheme((await file.text()).slice(0, 200000));
      selectTheme(theme.id);
      notify(t('themeImported', { name: theme.name }), 'success');
      onChange();
      render();
    } catch (error) {
      notify(t(error?.message === 'Too many custom themes' ? 'themeTooMany' : 'themeImportFailed'), 'error');
    }
  });

  function startNew() {
    const current = getTheme(getCurrentTheme());
    returnTo = current.id;
    pageSeeds = readSeedsFromPage();
    draft = current.builtIn
      ? { name: t('themeNameDefault'), base: current.id, seeds: {}, options: {}, overrides: {} }
      // Starting from a custom theme copies it.
      : { name: `${current.name} 2`, base: current.base, seeds: { ...current.seeds }, options: { ...current.options }, overrides: { ...current.overrides } };
    render();
  }

  function startEdit(themeId) {
    const theme = getTheme(themeId);
    if (!theme || theme.builtIn) return;
    returnTo = themeId;
    // Colors the base theme shows for seeds this theme does not override.
    applyTheme(theme.base, { remember: false });
    pageSeeds = readSeedsFromPage();
    draft = { id: theme.id, name: theme.name, base: theme.base, seeds: { ...theme.seeds }, options: { ...theme.options }, overrides: { ...theme.overrides } };
    previewTheme(draft);
    render();
  }

  function cancel() {
    if (returnTo) applyTheme(returnTo, { remember: false });
    draft = null;
    render();
  }

  function save() {
    try {
      const saved = saveCustomTheme(draft);
      draft = null;
      selectTheme(saved.id);
      notify(t('themeSaved'), 'success');
      onChange();
      render();
    } catch {
      notify(t('themeTooMany'), 'error');
    }
  }

  function remove() {
    if (!draft?.id || !window.confirm(t('themeDeleteConfirm', { name: draft.name }))) return;
    const base = draft.base;
    deleteCustomTheme(draft.id);
    draft = null;
    selectTheme(base);
    notify(t('themeDeleted'), 'success');
    onChange();
    render();
  }

  function download() {
    const saved = saveCustomTheme(draft);
    draft.id = saved.id;
    const blob = new Blob([exportTheme(saved.id)], { type: 'application/json' });
    const link = el('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${saved.name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'tau-theme'}.tau-theme.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    onChange();
  }

  // ── Editor form ─────────────────────────────────────────────────────────
  function renderEditor() {
    const form = el('form', 'theme-editor');
    form.setAttribute('aria-label', t(draft.id ? 'themeEditorTitleEdit' : 'themeEditorTitleNew'));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      save();
    });
    form.appendChild(el('h3', 'theme-editor-title', t(draft.id ? 'themeEditorTitleEdit' : 'themeEditorTitleNew')));

    const warning = el('p', 'theme-editor-warning hidden', t('themeLowContrast'));
    warning.setAttribute('role', 'status');
    const refresh = () => {
      previewTheme(draft);
      const background = draft.seeds.background || pageSeeds.background;
      const text = draft.seeds.text || pageSeeds.text;
      warning.classList.toggle('hidden', !background || !text || contrast(text, background) >= 4.5);
    };

    // Name and base
    const nameField = el('label', 'theme-field');
    nameField.appendChild(el('span', 'theme-field-label', t('themeName')));
    const nameInput = el('input', 'settings-input');
    nameInput.type = 'text';
    nameInput.maxLength = 40;
    nameInput.required = true;
    nameInput.value = draft.name;
    nameInput.addEventListener('input', () => { draft.name = nameInput.value; });
    nameField.appendChild(nameInput);

    const baseField = el('label', 'theme-field');
    baseField.appendChild(el('span', 'theme-field-label', t('themeBase')));
    const baseSelect = el('select', 'settings-input');
    for (const [id, theme] of Object.entries(themes)) {
      const option = el('option', '', theme.name);
      option.value = id;
      baseSelect.appendChild(option);
    }
    baseSelect.value = draft.base;
    baseSelect.addEventListener('change', () => {
      draft.base = baseSelect.value;
      // Re-read the colors the new base shows on its own.
      applyTheme(draft.base, { remember: false });
      pageSeeds = readSeedsFromPage();
      refresh();
      render();
    });
    baseField.appendChild(baseSelect);
    const top = el('div', 'theme-editor-row');
    top.append(nameField, baseField);
    form.appendChild(top);

    // Colors
    const colors = el('fieldset', 'theme-fieldset');
    colors.appendChild(el('legend', '', t('themeColors')));
    for (const field of SEED_FIELDS) {
      const label = t(field.label);
      const row = el('div', 'theme-color-row');
      const id = `theme-seed-${field.key}`;
      const name = el('label', 'theme-color-name', label);
      name.htmlFor = id;
      const picker = el('input', 'theme-color-picker');
      picker.type = 'color';
      picker.id = id;
      const hex = el('input', 'theme-color-hex');
      hex.type = 'text';
      hex.maxLength = 7;
      hex.spellcheck = false;
      hex.setAttribute('aria-label', `${label} (hex)`);
      const reset = button('↺', 'theme-color-reset', () => {
        delete draft.seeds[field.key];
        sync();
        refresh();
      });
      reset.title = t('themeSeedReset', { name: label });
      reset.setAttribute('aria-label', t('themeSeedReset', { name: label }));
      const sync = () => {
        const overridden = !!draft.seeds[field.key];
        const value = draft.seeds[field.key] || pageSeeds[field.key] || '#000000';
        picker.value = value;
        hex.value = overridden ? value : '';
        hex.placeholder = t('themeSeedInherited');
        reset.disabled = !overridden;
        row.classList.toggle('overridden', overridden);
      };
      picker.addEventListener('input', () => {
        draft.seeds[field.key] = picker.value;
        sync();
        refresh();
      });
      hex.addEventListener('change', () => {
        const rgb = parseHex(hex.value);
        if (rgb) draft.seeds[field.key] = toHex(rgb);
        else if (!hex.value.trim()) delete draft.seeds[field.key];
        sync();
        refresh();
      });
      sync();
      row.append(name, picker, hex, reset);
      colors.appendChild(row);
    }
    colors.appendChild(warning);
    form.appendChild(colors);

    // Type
    const type = el('fieldset', 'theme-fieldset');
    type.appendChild(el('legend', '', t('themeType')));

    const sizeRow = el('label', 'theme-field theme-field-inline');
    sizeRow.appendChild(el('span', 'theme-field-label', t('themeFontSize')));
    const size = el('input');
    size.type = 'range';
    size.min = String(FONT_SIZE_RANGE.min);
    size.max = String(FONT_SIZE_RANGE.max);
    size.step = '1';
    size.value = String(draft.options.fontSize || FONT_SIZE_RANGE.default);
    const sizeValue = el('output', 'theme-field-value', `${size.value}px`);
    size.addEventListener('input', () => {
      draft.options.fontSize = Number(size.value);
      sizeValue.textContent = `${size.value}px`;
      refresh();
    });
    sizeRow.append(size, sizeValue);
    type.appendChild(sizeRow);

    const sansRow = el('label', 'theme-field');
    sansRow.appendChild(el('span', 'theme-field-label', t('themeFontSans')));
    const sans = el('select', 'settings-input');
    for (const [value, key] of [['', 'themeFontDefault'], ['system', 'themeFontSystem'], ['serif', 'themeFontSerif'], ['mono', 'themeFontMonoChoice'], ['custom', 'themeFontCustom']]) {
      const option = el('option', '', t(key));
      option.value = value;
      sans.appendChild(option);
    }
    const sansCustom = el('input', 'settings-input');
    sansCustom.type = 'text';
    sansCustom.placeholder = t('themeFontCustomPlaceholder');
    sansCustom.setAttribute('aria-label', t('themeFontSans'));
    const known = Object.entries(FONT_CHOICES).find(([, stack]) => stack === draft.options.fontSans)?.[0];
    sans.value = !draft.options.fontSans ? '' : (known || 'custom');
    sansCustom.value = known ? '' : (draft.options.fontSans || '');
    sansCustom.hidden = sans.value !== 'custom';
    const applySans = () => {
      if (sans.value === 'custom') draft.options.fontSans = sansCustom.value.trim() || undefined;
      else draft.options.fontSans = FONT_CHOICES[sans.value] || undefined;
      sansCustom.hidden = sans.value !== 'custom';
      refresh();
    };
    sans.addEventListener('change', applySans);
    sansCustom.addEventListener('change', applySans);
    sansRow.append(sans, sansCustom);
    type.appendChild(sansRow);

    const monoRow = el('label', 'theme-field');
    monoRow.appendChild(el('span', 'theme-field-label', t('themeFontMono')));
    const mono = el('input', 'settings-input');
    mono.type = 'text';
    mono.placeholder = t('themeFontMonoPlaceholder');
    mono.value = draft.options.fontMono || '';
    mono.addEventListener('change', () => {
      draft.options.fontMono = mono.value.trim() || undefined;
      refresh();
    });
    monoRow.appendChild(mono);
    type.appendChild(monoRow);
    form.appendChild(type);

    // Actions
    const actions = el('div', 'theme-editor-actions');
    const saveBtn = el('button', 'theme-btn primary', t('themeSave'));
    saveBtn.type = 'submit';
    actions.appendChild(saveBtn);
    actions.appendChild(button(t('themeCancel'), 'theme-btn', cancel));
    actions.appendChild(button(t('themeExport'), 'theme-btn', download));
    if (draft.id) actions.appendChild(button(t('themeDelete'), 'theme-btn danger', remove));
    form.appendChild(actions);

    refresh();
    return form;
  }

  function render() {
    host.replaceChildren(fileInput);
    if (draft) {
      host.appendChild(renderEditor());
      return;
    }
    const bar = el('div', 'theme-custom-bar');
    bar.appendChild(el('span', 'settings-label', t('themeCustom')));
    const buttons = el('div', 'theme-custom-buttons');
    const current = getTheme(getCurrentTheme());
    if (current && !current.builtIn) {
      buttons.appendChild(button(t('themeEdit', { name: current.name }), 'theme-btn', () => startEdit(current.id)));
    }
    buttons.appendChild(button(t('themeNew'), 'theme-btn', startNew));
    buttons.appendChild(button(t('themeImport'), 'theme-btn', () => fileInput.click()));
    bar.appendChild(buttons);
    host.appendChild(bar);
    host.appendChild(el('p', 'settings-inline-hint', t('themeHint')));
  }

  return {
    render,
    /** Leave edit mode without saving (settings closed, another theme picked). */
    close() {
      if (draft) cancel();
    },
    isEditing: () => !!draft,
  };
}
