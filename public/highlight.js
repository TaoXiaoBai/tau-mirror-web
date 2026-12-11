/**
 * Syntax highlighting for code blocks.
 *
 * The highlighter core and each language definition are loaded on demand, so
 * a conversation without code pays nothing. Blocks are highlighted when they
 * scroll into view, and the result is cached by language + source so the
 * streaming renderer can repaint a finished block without re-tokenising it.
 */

const ALIASES = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', javascript: 'javascript', node: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', typescript: 'typescript',
  py: 'python', python: 'python', python3: 'python',
  sh: 'bash', bash: 'bash', zsh: 'bash', console: 'shell', shell: 'shell', shellsession: 'shell',
  json: 'json', jsonc: 'json', json5: 'json', jsonl: 'json',
  yaml: 'yaml', yml: 'yaml',
  xml: 'xml', html: 'xml', htm: 'xml', svg: 'xml', vue: 'xml', svelte: 'xml', xhtml: 'xml',
  css: 'css', scss: 'scss', sass: 'scss', less: 'less',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  diff: 'diff', patch: 'diff',
  go: 'go', golang: 'go',
  rs: 'rust', rust: 'rust',
  java: 'java', kt: 'kotlin', kotlin: 'kotlin', kts: 'kotlin',
  c: 'c', h: 'c', cpp: 'cpp', 'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  cs: 'csharp', csharp: 'csharp', 'c#': 'csharp',
  php: 'php', rb: 'ruby', ruby: 'ruby', swift: 'swift',
  sql: 'sql', mysql: 'sql', postgres: 'sql', postgresql: 'sql', sqlite: 'sql',
  lua: 'lua', dockerfile: 'dockerfile', docker: 'dockerfile',
  ini: 'ini', toml: 'ini', conf: 'ini', cfg: 'ini', env: 'ini',
  makefile: 'makefile', make: 'makefile', mk: 'makefile',
  ps1: 'powershell', powershell: 'powershell', pwsh: 'powershell',
  nginx: 'nginx', graphql: 'graphql', gql: 'graphql',
  r: 'r', pl: 'perl', perl: 'perl',
  objc: 'objectivec', objectivec: 'objectivec', 'objective-c': 'objectivec',
  dart: 'dart', scala: 'scala', hs: 'haskell', haskell: 'haskell',
  ex: 'elixir', exs: 'elixir', elixir: 'elixir', clj: 'clojure', clojure: 'clojure',
  proto: 'protobuf', protobuf: 'protobuf',
  vim: 'vim', tex: 'latex', latex: 'latex', cmake: 'cmake', groovy: 'groovy', gradle: 'groovy',
  http: 'http', properties: 'properties',
};

const MAX_HIGHLIGHT_CHARS = 200_000;
const CACHE_LIMIT = 300;

let corePromise = null;
const languagePromises = new Map();
const cache = new Map();

function loadCore() {
  if (!corePromise) {
    corePromise = import('./vendor/highlight/core.min.js').then((module) => module.default);
  }
  return corePromise;
}

function loadLanguage(name) {
  let promise = languagePromises.get(name);
  if (!promise) {
    promise = Promise.all([loadCore(), import(`./vendor/highlight/languages/${name}.js`)])
      .then(([hljs, module]) => {
        hljs.registerLanguage(name, module.default);
        return hljs;
      })
      .catch(() => null);
    languagePromises.set(name, promise);
  }
  return promise;
}

function remember(key, html) {
  cache.set(key, html);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

async function highlightElement(code) {
  if (!code.isConnected || code.dataset.hl) return;
  const language = ALIASES[String(code.dataset.lang || '').toLowerCase()];
  if (!language) {
    code.dataset.hl = 'none';
    return;
  }
  const source = code.textContent || '';
  if (!source.trim() || source.length > MAX_HIGHLIGHT_CHARS) {
    code.dataset.hl = 'none';
    return;
  }
  const key = `${language}\n${source}`;
  let html = cache.get(key);
  if (html === undefined) {
    const hljs = await loadLanguage(language);
    if (!hljs) {
      code.dataset.hl = 'none';
      return;
    }
    try {
      html = hljs.highlight(source, { language, ignoreIllegals: true }).value;
    } catch {
      code.dataset.hl = 'none';
      return;
    }
    remember(key, html);
  }
  // The block may have been repainted while the language was loading.
  if (!code.isConnected || code.dataset.hl || code.textContent !== source) return;
  code.innerHTML = html;
  code.dataset.hl = language;
  code.classList.add('hljs');
}

/**
 * Highlighted HTML for a whole source text, or null when the language is not
 * known or the text is too long to be worth tokenising.
 */
export async function highlightSource(source, languageHint) {
  const language = ALIASES[String(languageHint || '').toLowerCase()];
  if (!language || !source || source.length > 400_000) return null;
  const hljs = await loadLanguage(language);
  if (!hljs) return null;
  try {
    return hljs.highlight(source, { language, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}

/**
 * Highlight code blocks under `container`, now and as they are added.
 * Blocks inside the still-changing tail of a streaming message are skipped
 * until they become stable.
 */
export function watchCodeBlocks(container) {
  if (!container || !('IntersectionObserver' in window) || !('MutationObserver' in window)) return;

  const visible = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      visible.unobserve(entry.target);
      highlightElement(entry.target);
    }
  }, { root: null, rootMargin: '600px 0px' });

  const consider = (code) => {
    if (code.dataset.hl || !code.dataset.lang || code.closest('.stream-live')) return;
    const language = ALIASES[String(code.dataset.lang).toLowerCase()];
    if (!language) return;
    // Repaints of an already highlighted block come straight from the cache.
    const cached = cache.get(`${language}\n${code.textContent || ''}`);
    if (cached !== undefined) {
      code.innerHTML = cached;
      code.dataset.hl = language;
      code.classList.add('hljs');
      return;
    }
    visible.observe(code);
  };

  const scan = (node) => {
    if (node.nodeType !== 1) return;
    if (node.matches?.('pre > code[data-lang]')) consider(node);
    node.querySelectorAll?.('pre > code[data-lang]').forEach(consider);
  };

  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) scan(node);
    }
  }).observe(container, { childList: true, subtree: true });

  scan(container);
}
