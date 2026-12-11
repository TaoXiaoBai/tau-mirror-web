/*
 * Theme + language bootstrap. Loaded as a blocking script in <head> so the
 * right palette is on <html> before the first paint (no flash of the default
 * theme). themes.js builds on the helpers exported here, so the rules for
 * applying a theme exist in exactly one place.
 */
(function () {
  var DARK = ['night', 'dawn', 'midnight'];
  var LIGHT = ['clean', 'terracotta', 'sage'];
  var CUSTOM_KEY = 'tau-custom-themes';
  var root = document.documentElement;

  function read(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function readCustomThemes() {
    try {
      var data = JSON.parse(read(CUSTOM_KEY) || 'null');
      return data && Array.isArray(data.themes) ? data.themes : [];
    } catch (e) {
      return [];
    }
  }

  function isBuiltIn(id) {
    return DARK.indexOf(id) !== -1 || LIGHT.indexOf(id) !== -1;
  }

  // Token values come from user-editable JSON. They are only ever assigned
  // with style.setProperty (never concatenated into CSS), and anything that
  // could load a resource or break out of a declaration is refused.
  function safeTokenName(name) {
    return typeof name === 'string' && /^--[a-z0-9-]{1,48}$/.test(name);
  }

  function safeTokenValue(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[;{}<>@\\]|url\s*\(|image-set\s*\(|expression\s*\(/i.test(value);
  }

  /**
   * Put a theme on <html>.
   * @param {{ id: string, base?: string, tokens?: Object }} theme  a built-in
   *        ({ id }) or a custom theme ({ id, base, tokens }).
   */
  function apply(theme) {
    var base = isBuiltIn(theme.base) ? theme.base : (isBuiltIn(theme.id) ? theme.id : 'night');
    var previous = (root.getAttribute('data-theme-tokens') || '').split(' ');
    for (var i = 0; i < previous.length; i++) {
      if (previous[i]) root.style.removeProperty(previous[i]);
    }
    var applied = [];
    var tokens = theme.tokens || {};
    for (var name in tokens) {
      if (!Object.prototype.hasOwnProperty.call(tokens, name)) continue;
      if (!safeTokenName(name) || !safeTokenValue(tokens[name])) continue;
      root.style.setProperty(name, tokens[name]);
      applied.push(name);
    }
    root.setAttribute('data-theme', base);
    root.setAttribute('data-scheme', DARK.indexOf(base) !== -1 ? 'dark' : 'light');
    if (applied.length) root.setAttribute('data-theme-tokens', applied.join(' '));
    else root.removeAttribute('data-theme-tokens');
    if (isBuiltIn(theme.id)) root.removeAttribute('data-custom-theme');
    else root.setAttribute('data-custom-theme', theme.id);
  }

  window.TauThemeBoot = {
    DARK: DARK,
    LIGHT: LIGHT,
    CUSTOM_KEY: CUSTOM_KEY,
    isBuiltIn: isBuiltIn,
    readCustomThemes: readCustomThemes,
    safeTokenName: safeTokenName,
    safeTokenValue: safeTokenValue,
    apply: apply,
  };

  // ── Resolve the theme to start with ───────────────────────────────────
  var customs = readCustomThemes();
  function find(id) {
    if (isBuiltIn(id)) return { id: id };
    for (var i = 0; i < customs.length; i++) {
      if (customs[i] && customs[i].id === id && isBuiltIn(customs[i].base)) return customs[i];
    }
    return null;
  }
  function isDark(theme) {
    return DARK.indexOf(theme.base || theme.id) !== -1;
  }

  var saved = read('tau-theme');
  if (saved === 'dark') saved = 'night';
  if (saved === 'light') saved = 'terracotta';
  var mode = read('tau-appearance-mode') || (saved ? 'manual' : 'system');
  var darkTheme = find(read('tau-theme-dark'));
  var lightTheme = find(read('tau-theme-light'));
  if (!darkTheme || !isDark(darkTheme)) darkTheme = { id: 'night' };
  if (!lightTheme || isDark(lightTheme)) lightTheme = { id: 'terracotta' };
  var hour = new Date().getHours();
  var wantsDark = mode === 'dark'
    || (mode === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme:dark)').matches)
    || (mode === 'time' && (hour >= 19 || hour < 7));
  var manual = mode === 'manual' ? find(saved) : null;
  apply(manual || (mode === 'light' ? lightTheme : (wantsDark ? darkTheme : lightTheme)));

  // ── Reading width chosen by the user ──────────────────────────────────
  var contentWidth = parseInt(read('tau-content-width') || '', 10);
  if (isFinite(contentWidth)) {
    root.style.setProperty('--tau-content-width-manual', Math.max(640, Math.min(2000, contentWidth)) + 'px');
    root.classList.add('content-width-manual');
  }

  // ── Language ──────────────────────────────────────────────────────────
  var pref = read('tau-lang');
  var zh = false;
  if (pref === 'zh') zh = true;
  else if (pref !== 'en') {
    var langs = [].concat(navigator.languages || [], [navigator.language, navigator.userLanguage]).filter(Boolean);
    zh = langs.some(function (l) { return String(l).toLowerCase().indexOf('zh') === 0; });
  }
  root.lang = zh ? 'zh-CN' : 'en';
})();
