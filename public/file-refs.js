// Recognising references to files in what the model writes, such as
// `src/app.ts:42` or `lib/util.py:10-20`, so they can open the file viewer.

// File types whose bare name ("package.json", "main.py") is taken for a file
// even without a folder in front. Anything with a folder in front
// ("docs/notes.adoc") counts whatever its extension.
const KNOWN_EXTENSIONS = new Set((
  'js mjs cjs jsx ts mts cts tsx vue svelte astro json jsonc json5 jsonl yaml yml toml ini cfg conf env lock '
  + 'md mdx markdown txt rst adoc csv tsv log html htm css scss sass less xml svg '
  + 'py pyi rb go rs java kt kts swift c h cc cpp cxx hpp m mm cs fs php pl lua r dart scala groovy gradle '
  + 'ex exs erl hs clj cljs elm zig nim sql graphql gql proto tf hcl sh bash zsh fish ps1 bat cmd '
  + 'dockerfile makefile cmake patch diff png jpg jpeg gif webp pdf docx ipynb'
).split(' '));

// In a code span the name is delimited, so any letters count; in running text
// only ASCII names do, because the text around them may not use spaces.
const SEGMENT = '[\\p{L}\\p{N}_@+~.-]+';
const ASCII_SEGMENT = '[\\w@+~.-]+';
// An optional drive or leading slash, folders, a file name with an extension,
// then an optional line or line range (":42", ":10-20", "#L42", "#L10-L20").
const PATTERN = new RegExp(
  `^((?:[A-Za-z]:)?[\\\\/]?(?:${SEGMENT}[\\\\/])*${SEGMENT}\\.([A-Za-z][A-Za-z0-9]{0,9}))`
  + '(?::(\\d{1,7})(?:[-–](\\d{1,7}))?(?::\\d{1,5})?|#L(\\d{1,7})(?:-L?(\\d{1,7}))?)?$',
  'u',
);
const BARE_NAMES = /^(?:Dockerfile|Makefile|Rakefile|Gemfile|Procfile|LICENSE|README|CHANGELOG)$/;

/**
 * @param {string} text a candidate, e.g. the content of an inline code span
 * @returns {{ path: string, line: number | null, endLine: number | null } | null}
 */
export function parseFileRef(text) {
  const value = String(text ?? '').trim();
  if (!value || value.length > 400 || /\s/.test(value)) return null;
  // Web addresses and package specifiers are not files in the workspace.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith('@') && !/[\\/].*\./.test(value)) return null;
  const match = PATTERN.exec(value);
  if (!match) {
    const bare = /^((?:[\p{L}\p{N}_@+~.-]+[\\/])*(\w+))(?::(\d{1,7})(?:[-–](\d{1,7}))?)?$/u.exec(value);
    if (bare && BARE_NAMES.test(bare[2]) && (bare[3] || bare[1] !== bare[2] || /^[A-Z][a-z]/.test(bare[2]))) {
      return { path: bare[1], line: bare[3] ? Number(bare[3]) : null, endLine: bare[4] ? Number(bare[4]) : null };
    }
    return null;
  }
  const path = match[1];
  const hasFolder = /[\\/]/.test(path);
  if (!hasFolder && !KNOWN_EXTENSIONS.has(match[2].toLowerCase())) return null;
  // "1.2.3", "v2.0" and the like.
  if (!hasFolder && /^\d/.test(path) && /^[\d.]+$/.test(path.slice(0, path.lastIndexOf('.')))) return null;
  const line = Number(match[3] ?? match[5]) || null;
  let endLine = Number(match[4] ?? match[6]) || null;
  if (line && endLine && endLine < line) endLine = null;
  return { path, line, endLine };
}

// In running text a reference needs a line number to count: "see utils.ts"
// is left alone, "see utils.ts:42" becomes a link.
const IN_TEXT = new RegExp(
  `(^|[\\s(\\[（「“"'，,;；:：]|[^\\x00-\\x7F])((?:[A-Za-z]:)?[\\\\/]?(?:${ASCII_SEGMENT}[\\\\/])*${ASCII_SEGMENT}\\.[A-Za-z][A-Za-z0-9]{0,9}:\\d{1,7}(?:[-–]\\d{1,7})?)(?=$|[\\s)\\]）」”"'，,.;；。:：!?！？]|[^\\x00-\\x7F])`,
  'g',
);

/**
 * Call `replace(ref, text)` for each reference with a line number in plain
 * text and splice in what it returns.
 */
export function replaceFileRefsInText(text, replace) {
  return String(text).replace(IN_TEXT, (whole, before, candidate) => {
    const ref = parseFileRef(candidate);
    return ref && ref.line ? `${before}${replace(ref, candidate)}` : whole;
  });
}
