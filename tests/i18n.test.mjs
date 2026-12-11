import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The strings module is a browser module: give it the few globals it reads
// and import a copy from a folder marked as ES modules (Node 20 would read
// the .js files as CommonJS otherwise).
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const stored = new Map();
const browserLanguages = ["en-US"];
globalThis.window = globalThis;
globalThis.document = { documentElement: { lang: "en" }, title: "", querySelectorAll: () => [] };
globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)) };
Object.defineProperty(globalThis, "navigator", { value: { get languages() { return browserLanguages; }, get language() { return browserLanguages[0]; } }, configurable: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tau-i18n-"));
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
fs.copyFileSync(path.join(publicDir, "i18n.js"), path.join(tmp, "i18n.js"));
fs.mkdirSync(path.join(tmp, "locales"));
for (const name of fs.readdirSync(path.join(publicDir, "locales"))) {
  fs.copyFileSync(path.join(publicDir, "locales", name), path.join(tmp, "locales", name));
}
const i18n = await import(pathToFileURL(path.join(tmp, "i18n.js")).href);
const { LOCALES, t, getLocale, getLocalePreference, setLocalePreference, onLocaleChange, localeTable, localeReady } = i18n;
await localeReady;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

/** Choose a language and wait until its strings are there. */
function choose(pref) {
  return new Promise((resolve) => {
    const off = onLocaleChange(() => { off(); resolve(); });
    setLocalePreference(pref);
  });
}

function browserSays(...languages) {
  browserLanguages.splice(0, browserLanguages.length, ...languages);
  return getLocale();
}

/** The tables a part of the page that loads on first use hands to addStrings. */
function lazyTables(file) {
  const source = fs.readFileSync(path.join(publicDir, file), "utf8");
  const start = source.indexOf("addStrings({");
  if (start < 0) return null;
  const from = start + "addStrings(".length;
  let depth = 0;
  let quote = null;
  let end = from;
  for (; end < source.length; end++) {
    const char = source[end];
    if (quote) {
      if (char === "\\") end++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) { end++; break; }
  }
  return new Function(`return (${source.slice(from, end)});`)();
}

const lazyFiles = fs.readdirSync(publicDir).filter((name) => name.endsWith(".js") && name !== "i18n.js" && lazyTables(name));

test("the page offers four languages", () => {
  assert.deepEqual(LOCALES, ["en", "zh", "zh-TW", "ko"]);
  const html = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
  const select = html.slice(html.indexOf('id="lang-select"'), html.indexOf("</select>", html.indexOf('id="lang-select"')));
  for (const locale of LOCALES) assert.ok(select.includes(`value="${locale}"`), `${locale} can be chosen in the settings`);
  for (const locale of ["zh-TW", "ko"]) assert.ok(fs.existsSync(path.join(publicDir, "locales", `${locale}.js`)), `${locale} has its file`);
});

test("every language has every string, with the same placeholders", async () => {
  // Loading a language is what puts its table in memory.
  for (const locale of LOCALES) await choose(locale);
  const english = localeTable("en");
  const keys = Object.keys(english).sort();
  assert.ok(keys.length > 600);
  for (const locale of LOCALES) {
    const table = localeTable(locale);
    assert.ok(table, `${locale} is loaded`);
    assert.deepEqual(Object.keys(table).sort(), keys, `${locale} has the same keys as English`);
    for (const key of keys) {
      assert.equal(typeof table[key], "string", `${locale}.${key}`);
      assert.deepEqual(placeholders(table[key]), placeholders(english[key]), `${locale}.${key} placeholders`);
    }
  }
  await choose("auto");
});

test("the parts that load on first use bring all four languages too", () => {
  assert.ok(lazyFiles.length >= 6);
  for (const file of lazyFiles) {
    const tables = lazyTables(file);
    assert.deepEqual(Object.keys(tables).sort(), [...LOCALES].sort(), `${file} languages`);
    const keys = Object.keys(tables.en).sort();
    for (const locale of LOCALES) {
      assert.deepEqual(Object.keys(tables[locale]).sort(), keys, `${file} ${locale} keys`);
      for (const key of keys) {
        assert.deepEqual(placeholders(tables[locale][key]), placeholders(tables.en[key]), `${file} ${locale}.${key} placeholders`);
      }
    }
  }
});

test("every string the page asks for exists", () => {
  const known = new Set(Object.keys(localeTable("en")));
  for (const file of lazyFiles) for (const key of Object.keys(lazyTables(file).en)) known.add(key);
  const missing = [];
  for (const name of fs.readdirSync(publicDir)) {
    if (!/\.(js|html)$/.test(name)) continue;
    const source = fs.readFileSync(path.join(publicDir, name), "utf8");
    for (const match of source.matchAll(/\bt\(\s*'([A-Za-z0-9]+)'/g)) if (!known.has(match[1])) missing.push(`${name}: ${match[1]}`);
    for (const match of source.matchAll(/data-i18n(?:-[a-z]+)?="([A-Za-z0-9]+)"/g)) if (!known.has(match[1])) missing.push(`${name}: ${match[1]}`);
  }
  assert.deepEqual(missing, []);
});

test("the browser's languages decide when nothing was chosen", () => {
  assert.equal(getLocalePreference(), "auto");
  assert.equal(browserSays("en-US"), "en");
  assert.equal(browserSays("zh-CN", "en"), "zh");
  assert.equal(browserSays("zh"), "zh");
  assert.equal(browserSays("zh-SG"), "zh");
  assert.equal(browserSays("zh-TW"), "zh-TW");
  assert.equal(browserSays("zh-HK", "en"), "zh-TW");
  assert.equal(browserSays("zh-Hant-TW"), "zh-TW");
  assert.equal(browserSays("zh-Hans-HK"), "zh", "an entry that names the Simplified script is Simplified");
  assert.equal(browserSays("ko-KR", "en-US"), "ko");
  assert.equal(browserSays("ko"), "ko");
  // Chinese anywhere wins, as before; otherwise the first language the page has.
  assert.equal(browserSays("en-US", "zh-CN"), "zh");
  assert.equal(browserSays("en-US", "ko"), "en");
  assert.equal(browserSays("ja", "ko"), "ko");
  assert.equal(browserSays("ja", "fr"), "en");
  browserSays("en-US");
});

test("choosing a language loads it, and a choice is remembered", async () => {
  await choose("ko");
  assert.equal(getLocalePreference(), "ko");
  assert.equal(getLocale(), "ko");
  assert.equal(t("send"), "보내기");
  assert.equal(globalThis.document.documentElement.lang, "ko");
  assert.equal(t("nModels", { n: 3 }), "모델 3개");

  await choose("zh-TW");
  assert.equal(t("settings"), "設定");
  assert.equal(globalThis.document.documentElement.lang, "zh-TW");

  await choose("zh");
  assert.equal(t("settings"), "设置");
  assert.equal(globalThis.document.documentElement.lang, "zh-CN");

  await choose("xx");
  assert.equal(getLocalePreference(), "auto", "an unknown choice falls back to the browser's languages");
  assert.equal(t("send"), "Send");
});

test("a string a language lacks comes from its nearest language", async () => {
  await choose("zh-TW");
  const traditional = localeTable("zh-TW");
  const kept = traditional.send;
  delete traditional.send;
  assert.equal(t("send"), localeTable("zh").send, "Traditional Chinese falls back to Simplified");
  traditional.send = kept;

  await choose("ko");
  const korean = localeTable("ko");
  const keptKorean = korean.send;
  delete korean.send;
  assert.equal(t("send"), "Send", "Korean falls back to English");
  korean.send = keptKorean;
  assert.equal(t("noSuchKey"), "noSuchKey");
  await choose("auto");
});

test("Traditional Chinese is not Simplified text", async () => {
  await choose("zh-TW");
  const simplified = localeTable("zh");
  const traditional = localeTable("zh-TW");
  // Characters that only exist in Simplified writing must not be left over.
  const leftovers = Object.entries(traditional).filter(([key, text]) => key !== "langZh" && /[设会话这个关闭门们为说时发档]/.test(text));
  assert.deepEqual(leftovers.map(([key]) => key), []);
  const same = Object.keys(simplified).filter((key) => simplified[key] === traditional[key]);
  assert.ok(same.length < Object.keys(simplified).length / 3, "most strings differ from Simplified");
  assert.equal(traditional.langZh, "简体中文", "a language keeps its own name");
  await choose("auto");
});
