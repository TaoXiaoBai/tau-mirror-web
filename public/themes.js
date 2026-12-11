/**
 * Theme system.
 *
 * Built-in themes are complete token sets in themes.css. A custom theme is a
 * built-in theme ("base") plus token overrides that are set on <html>; it is
 * described by a few seed colors and type options, from which the related
 * tokens are derived, and can carry hand-written overrides for any token.
 *
 * An independent appearance mode decides when the preferred light or dark
 * theme is used. Applying a theme is delegated to theme-boot.js, which also
 * runs before first paint.
 */

const boot = window.TauThemeBoot;

export const themes = {
  night: { name: 'Dusk', dark: true, colors: ['#1b1e22', '#4f78ad', '#9c96cc', '#6fa8b7'] },
  dawn: { name: 'Dawn', dark: true, colors: ['#1b1d27', '#6574aa', '#b09ac9', '#79a9bd'] },
  midnight: { name: 'Midnight', dark: true, colors: ['#0d1014', '#4775a7', '#918abd', '#6796a4'] },
  clean: { name: 'Clean', dark: false, colors: ['#ffffff', '#0580c4', '#007aff', '#5ac8fa'] },
  terracotta: { name: 'Terracotta', dark: false, colors: ['#f4f1ec', '#b06a48', '#5c2860', '#3a6a9b'] },
  sage: { name: 'Sage', dark: false, colors: ['#f0f2ec', '#6a7d5a', '#4a3860', '#3a6a7a'] },
};

const THEME_KEY = 'tau-theme';
const LIGHT_THEME_KEY = 'tau-theme-light';
const DARK_THEME_KEY = 'tau-theme-dark';
const APPEARANCE_KEY = 'tau-appearance-mode';
const CUSTOM_KEY = boot.CUSTOM_KEY;
const VALID_MODES = new Set(['manual', 'system', 'time', 'light', 'dark']);
const DEFAULT_LIGHT = 'terracotta';
const DEFAULT_DARK = 'night';
const TIME_DARK_START = 19;
const TIME_DARK_END = 7;
const EXPORT_FORMAT = 1;
const MAX_CUSTOM_THEMES = 40;

// ─────────────────────────────────────────────────────────────
// Color helpers
// ─────────────────────────────────────────────────────────────

export function parseHex(value) {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value || '').trim());
  if (!match) return null;
  let hex = match[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

export function toHex(rgb) {
  return `#${rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('')}`;
}

/** Blend `a` toward `b` by `amount` (0…1). */
function mix(a, b, amount) {
  const left = parseHex(a);
  const right = parseHex(b);
  return toHex(left.map((c, i) => c + (right[i] - c) * amount));
}

function alpha(hex, opacity) {
  const [r, g, b] = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${opacity})`;
}

function luminance(hex) {
  const [r, g, b] = parseHex(hex).map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Nudge `color` away from `background` until text in it is readable. */
function readableOn(color, background, minimum = 4.5) {
  if (contrast(color, background) >= minimum) return color;
  const target = luminance(background) > 0.4 ? '#000000' : '#ffffff';
  for (let step = 1; step <= 20; step++) {
    const candidate = mix(color, target, step / 20);
    if (contrast(candidate, background) >= minimum) return candidate;
  }
  return target;
}

// ─────────────────────────────────────────────────────────────
// Custom themes: seeds → tokens
// ─────────────────────────────────────────────────────────────

/** The colors a custom theme is described by, in editor order. */
export const SEED_FIELDS = [
  { key: 'background', token: '--bg-solid', label: 'themeSeedBackground' },
  { key: 'sidebar', token: '--tau-sidebar', label: 'themeSeedSidebar' },
  { key: 'text', token: '--text-primary', label: 'themeSeedText' },
  { key: 'accent', token: '--accent', label: 'themeSeedAccent' },
  { key: 'userBubble', token: '--user-bubble', label: 'themeSeedUserBubble' },
  { key: 'tool', token: '--tool-accent', label: 'themeSeedTool' },
  { key: 'thinking', token: '--thinking-accent', label: 'themeSeedThinking' },
];

export const FONT_SIZE_RANGE = { min: 13, max: 20, default: 15 };

function isDarkBase(base) {
  return !!themes[base]?.dark;
}

/**
 * Turn seed colors and type options into token overrides. Only tokens that
 * follow from a provided seed are returned; everything else keeps the base
 * theme's value.
 */
export function deriveTokens(seeds = {}, options = {}, base = DEFAULT_DARK) {
  const dark = isDarkBase(base);
  const tokens = {};
  const valid = (key) => (parseHex(seeds[key]) ? toHex(parseHex(seeds[key])) : null);
  const bg = valid('background') || themes[base]?.colors?.[0] || (dark ? '#1b1e22' : '#f4f1ec');
  const fg = valid('text') || (dark ? '#e2e5e9' : '#141414');

  if (valid('background')) {
    tokens['--bg-solid'] = bg;
    tokens['--tau-chat'] = bg;
    tokens['--header-bg'] = dark ? mix(bg, fg, 0.03) : alpha(bg, 0.72);
    tokens['--bg-frosted'] = dark ? mix(bg, fg, 0.04) : alpha(bg, 0.85);
    tokens['--bg-glass'] = dark ? mix(bg, fg, 0.06) : alpha(bg, 0.6);
    tokens['--bg-glass-strong'] = dark ? mix(bg, fg, 0.08) : alpha(bg, 0.75);
    tokens['--tau-surface-strong'] = dark ? mix(bg, fg, 0.08) : mix(bg, '#ffffff', 0.75);
  }
  if (valid('background') || valid('text')) {
    // Hover fills, hairlines and secondary text sit between the two.
    tokens['--bg-glass-hover'] = dark ? mix(bg, fg, 0.1) : alpha(fg, 0.06);
    tokens['--bg-glass-active'] = dark ? mix(bg, fg, 0.14) : alpha(fg, 0.1);
    tokens['--tau-surface'] = dark ? mix(bg, fg, 0.06) : alpha(fg, 0.035);
    tokens['--tau-surface-hover'] = dark ? mix(bg, fg, 0.1) : alpha(fg, 0.065);
    tokens['--border'] = dark ? mix(bg, fg, 0.12) : alpha(fg, 0.07);
    tokens['--border-hover'] = dark ? mix(bg, fg, 0.18) : alpha(fg, 0.11);
    tokens['--border-bright'] = dark ? mix(bg, fg, 0.26) : alpha(fg, 0.16);
    tokens['--tau-divider'] = dark ? mix(bg, fg, 0.14) : alpha(fg, 0.09);
  }
  if (valid('text')) {
    tokens['--text-primary'] = fg;
    tokens['--text-secondary'] = mix(fg, bg, 0.3);
    tokens['--text-dim'] = mix(fg, bg, 0.48);
    tokens['--text-ghost'] = mix(fg, bg, 0.76);
    tokens['--header-pill-text'] = mix(fg, bg, 0.3);
  }
  const sidebar = valid('sidebar') || (valid('background') ? mix(bg, '#000000', dark ? 0.22 : 0.1) : null);
  if (sidebar) {
    tokens['--tau-sidebar'] = sidebar;
    tokens['--sidebar-bg-mobile'] = dark ? sidebar : alpha(sidebar, 0.97);
  }
  const accent = valid('accent');
  if (accent) {
    tokens['--accent'] = accent;
    tokens['--accent-text'] = readableOn(accent, bg);
    tokens['--accent-subtle'] = alpha(accent, dark ? 0.14 : 0.1);
    tokens['--accent-glow'] = alpha(accent, 0.18);
    tokens['--on-accent'] = contrast('#ffffff', accent) >= contrast('#161616', accent) ? '#ffffff' : '#161616';
  }
  const bubble = valid('userBubble');
  if (bubble) {
    tokens['--user-bubble'] = bubble;
    tokens['--user-bubble-text'] = contrast('#ffffff', bubble) >= contrast('#161616', bubble) ? '#ffffff' : '#161616';
  }
  for (const [key, name] of [['tool', 'tool'], ['thinking', 'thinking']]) {
    const color = valid(key);
    if (!color) continue;
    tokens[`--${name}-accent`] = color;
    tokens[`--${name}-accent-text`] = readableOn(color, bg);
    tokens[`--${name}-bg`] = dark ? mix(bg, color, 0.1) : alpha(color, 0.06);
  }

  const size = Number(options.fontSize);
  if (Number.isFinite(size) && size >= FONT_SIZE_RANGE.min && size <= FONT_SIZE_RANGE.max && size !== FONT_SIZE_RANGE.default) {
    tokens['--chat-font-size'] = `${size}px`;
  }
  if (boot.safeTokenValue(options.fontSans)) tokens['--font-sans'] = options.fontSans;
  if (boot.safeTokenValue(options.fontMono)) tokens['--font-mono'] = options.fontMono;
  return tokens;
}

function sanitizeOverrides(overrides) {
  const clean = {};
  if (!overrides || typeof overrides !== 'object') return clean;
  for (const [name, value] of Object.entries(overrides)) {
    if (boot.safeTokenName(name) && boot.safeTokenValue(value)) clean[name] = value;
  }
  return clean;
}

/** Normalize anything theme-shaped (a draft, stored data, imported JSON). */
function normalizeCustomTheme(input) {
  const base = themes[input?.base] ? input.base : DEFAULT_DARK;
  const seeds = {};
  for (const field of SEED_FIELDS) {
    const rgb = parseHex(input?.seeds?.[field.key]);
    if (rgb) seeds[field.key] = toHex(rgb);
  }
  const options = {};
  const size = Number(input?.options?.fontSize);
  if (Number.isFinite(size)) options.fontSize = Math.max(FONT_SIZE_RANGE.min, Math.min(FONT_SIZE_RANGE.max, Math.round(size)));
  for (const key of ['fontSans', 'fontMono']) {
    if (boot.safeTokenValue(input?.options?.[key])) options[key] = input.options[key].trim();
  }
  const overrides = sanitizeOverrides(input?.overrides);
  const name = String(input?.name || '').trim().slice(0, 40) || 'Custom';
  const id = /^custom-[a-z0-9]{4,16}$/.test(input?.id || '') ? input.id : `custom-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id, name, base, seeds, options, overrides,
    // Kept alongside the description so theme-boot.js can apply the theme
    // before paint without the derivation code.
    tokens: { ...deriveTokens(seeds, options, base), ...overrides },
  };
}

export function listCustomThemes() {
  return boot.readCustomThemes()
    .filter((item) => item && typeof item === 'object' && themes[item.base])
    .map(normalizeCustomTheme);
}

function writeCustomThemes(list) {
  localStorage.setItem(CUSTOM_KEY, JSON.stringify({ version: 1, themes: list.slice(0, MAX_CUSTOM_THEMES) }));
}

function customPreviewColors(theme) {
  const baseColors = themes[theme.base].colors;
  return [
    theme.seeds.background || baseColors[0],
    theme.seeds.accent || baseColors[1],
    theme.seeds.tool || baseColors[2],
    theme.seeds.thinking || baseColors[3],
  ];
}

/** Every selectable theme: built-ins first, then the user's own. */
export function allThemes() {
  const builtIn = Object.entries(themes).map(([id, theme]) => ({ id, name: theme.name, dark: theme.dark, colors: theme.colors, builtIn: true }));
  const custom = listCustomThemes().map((theme) => ({
    ...theme, dark: isDarkBase(theme.base), colors: customPreviewColors(theme), builtIn: false,
  }));
  return [...builtIn, ...custom];
}

export function getTheme(themeId) {
  return allThemes().find((theme) => theme.id === themeId) || null;
}

/** Create or update a custom theme. Returns the stored theme. */
export function saveCustomTheme(draft) {
  const theme = normalizeCustomTheme(draft);
  const list = listCustomThemes();
  const index = list.findIndex((item) => item.id === theme.id);
  if (index >= 0) list[index] = theme;
  else {
    if (list.length >= MAX_CUSTOM_THEMES) throw new Error('Too many custom themes');
    list.push(theme);
  }
  writeCustomThemes(list);
  return theme;
}

export function deleteCustomTheme(themeId) {
  const list = listCustomThemes();
  const removed = list.find((item) => item.id === themeId);
  if (!removed) return;
  writeCustomThemes(list.filter((item) => item.id !== themeId));
  // Anything that pointed at the deleted theme falls back to its base.
  for (const key of [THEME_KEY, LIGHT_THEME_KEY, DARK_THEME_KEY]) {
    if (localStorage.getItem(key) === themeId) localStorage.setItem(key, removed.base);
  }
  if (document.documentElement.getAttribute('data-custom-theme') === themeId) {
    boot.apply({ id: removed.base });
  }
}

/** Show a theme without storing it (live preview while editing). */
export function previewTheme(draft) {
  const theme = normalizeCustomTheme(draft);
  boot.apply(theme);
  return theme;
}

export function exportTheme(themeId) {
  const theme = listCustomThemes().find((item) => item.id === themeId);
  if (!theme) return null;
  return JSON.stringify({
    'tau-theme': EXPORT_FORMAT,
    name: theme.name,
    base: theme.base,
    seeds: theme.seeds,
    options: theme.options,
    overrides: theme.overrides,
  }, null, 2);
}

/** Import a theme file. Throws when the text is not a Tau theme. */
export function importTheme(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('not-json'); }
  if (!data || typeof data !== 'object' || data['tau-theme'] !== EXPORT_FORMAT || !themes[data.base]) throw new Error('not-a-theme');
  // Imported themes always get a fresh id so they never replace an existing one.
  return saveCustomTheme({ ...data, id: undefined });
}

/**
 * Read the seed colors that are on screen right now, as opaque hex values,
 * so a new custom theme starts from exactly what the user is looking at.
 */
export function readSeedsFromPage() {
  const probe = document.createElement('span');
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const resolve = (token, under) => {
    probe.style.color = '';
    probe.style.color = `var(${token})`;
    const computed = getComputedStyle(probe).color;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = under || '#000000';
    context.fillRect(0, 0, 1, 1);
    context.fillStyle = computed;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return toHex([r, g, b]);
  };
  const seeds = {};
  seeds.background = resolve('--bg-solid');
  for (const field of SEED_FIELDS) {
    if (field.key !== 'background') seeds[field.key] = resolve(field.token, seeds.background);
  }
  probe.remove();
  return seeds;
}

// ─────────────────────────────────────────────────────────────
// Selection and appearance mode
// ─────────────────────────────────────────────────────────────

function normalizeTheme(themeId) {
  if (themeId === 'dark') return DEFAULT_DARK;
  if (themeId === 'light') return DEFAULT_LIGHT;
  return getTheme(themeId) ? themeId : '';
}

function themeIsDark(themeId) {
  return !!getTheme(themeId)?.dark;
}

function storedPalette(kind) {
  const key = kind === 'dark' ? DARK_THEME_KEY : LIGHT_THEME_KEY;
  const fallback = kind === 'dark' ? DEFAULT_DARK : DEFAULT_LIGHT;
  const saved = normalizeTheme(localStorage.getItem(key));
  return saved && themeIsDark(saved) === (kind === 'dark') ? saved : fallback;
}

function rememberPalette(themeId) {
  if (!getTheme(themeId)) return;
  localStorage.setItem(themeIsDark(themeId) ? DARK_THEME_KEY : LIGHT_THEME_KEY, themeId);
}

function systemWantsDark() {
  return !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}

function localTimeWantsDark(date = new Date()) {
  const hour = date.getHours();
  return hour >= TIME_DARK_START || hour < TIME_DARK_END;
}

export function getAppearanceMode() {
  const saved = localStorage.getItem(APPEARANCE_KEY);
  if (VALID_MODES.has(saved)) return saved;
  // Existing Tau users chose a concrete palette. Preserve that behavior until
  // they explicitly select an automatic mode; new users follow the OS.
  return localStorage.getItem(THEME_KEY) ? 'manual' : 'system';
}

export function resolveTheme(mode = getAppearanceMode(), date = new Date()) {
  const saved = normalizeTheme(localStorage.getItem(THEME_KEY));
  if (mode === 'manual') return saved || (systemWantsDark() ? DEFAULT_DARK : DEFAULT_LIGHT);
  if (mode === 'dark') return storedPalette('dark');
  if (mode === 'light') return storedPalette('light');
  if (mode === 'time') return storedPalette(localTimeWantsDark(date) ? 'dark' : 'light');
  return storedPalette(systemWantsDark() ? 'dark' : 'light');
}

export function applyTheme(themeId, options = {}) {
  const normalized = normalizeTheme(themeId) || DEFAULT_DARK;
  const theme = getTheme(normalized);
  boot.apply(theme.builtIn ? { id: theme.id } : theme);
  if (options.remember !== false) {
    localStorage.setItem(THEME_KEY, normalized);
    rememberPalette(normalized);
  }
  return normalized;
}

export function applyAppearanceMode(mode = getAppearanceMode()) {
  const normalizedMode = VALID_MODES.has(mode) ? mode : 'system';
  localStorage.setItem(APPEARANCE_KEY, normalizedMode);
  const resolved = resolveTheme(normalizedMode);
  applyTheme(resolved, { remember: false });
  return resolved;
}

export function setAppearanceMode(mode) {
  return applyAppearanceMode(mode);
}

export function selectTheme(themeId) {
  const normalized = normalizeTheme(themeId) || DEFAULT_DARK;
  applyTheme(normalized);
  // Choosing a swatch means “keep this exact palette” until the user selects
  // another appearance mode.
  localStorage.setItem(APPEARANCE_KEY, 'manual');
  return normalized;
}

export function getCurrentTheme() {
  const root = document.documentElement;
  return normalizeTheme(root.getAttribute('data-custom-theme') || root.getAttribute('data-theme')) || resolveTheme();
}

export function refreshAutomaticTheme() {
  const mode = getAppearanceMode();
  if (mode === 'manual') return getCurrentTheme();
  return applyAppearanceMode(mode);
}

const systemScheme = window.matchMedia?.('(prefers-color-scheme: dark)');
systemScheme?.addEventListener?.('change', () => {
  if (getAppearanceMode() === 'system') applyAppearanceMode('system');
});
