import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

// themes.js and theme-boot.js are browser files. Give them the few globals
// they touch, then load them the way the page does: boot first, module after.
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

class FakeStyle {
  constructor() { this.values = new Map(); }
  setProperty(name, value) { this.values.set(name, value); }
  removeProperty(name) { this.values.delete(name); }
  getPropertyValue(name) { return this.values.get(name) || ""; }
}

const root = {
  attributes: {},
  style: new FakeStyle(),
  classList: { add() {} },
  lang: "",
  setAttribute(name, value) { this.attributes[name] = String(value); },
  getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
  removeAttribute(name) { delete this.attributes[name]; },
};
const store = new Map();
globalThis.document = { documentElement: root };
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => { store.set(key, String(value)); },
  removeItem: (key) => { store.delete(key); },
};
globalThis.window = globalThis;
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
Object.defineProperty(globalThis, "navigator", { value: { languages: ["zh-CN"], language: "zh-CN" }, configurable: true });

const bootSource = fs.readFileSync(path.join(publicDir, "theme-boot.js"), "utf8");
const runBoot = () => vm.runInThisContext(bootSource);
runBoot();

// Node 20 treats .js as CommonJS, so import an .mjs copy of the module.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tau-themes-"));
fs.copyFileSync(path.join(publicDir, "themes.js"), path.join(tmp, "themes.mjs"));
const themes = await import(pathToFileURL(path.join(tmp, "themes.mjs")).href);
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function reset() {
  store.clear();
  root.attributes = {};
  root.style = new FakeStyle();
}

test("boot applies the default light theme and the interface language", () => {
  reset();
  runBoot();
  assert.equal(root.getAttribute("data-theme"), "terracotta");
  assert.equal(root.getAttribute("data-scheme"), "light");
  assert.equal(root.getAttribute("data-custom-theme"), null);
  assert.equal(root.lang, "zh-CN");
});

test("boot honours a manually chosen built-in theme", () => {
  reset();
  store.set("tau-theme", "midnight");
  runBoot();
  assert.equal(root.getAttribute("data-theme"), "midnight");
  assert.equal(root.getAttribute("data-scheme"), "dark");
});

test("token names and values that could escape a declaration are refused", () => {
  const boot = globalThis.TauThemeBoot;
  assert.equal(boot.safeTokenName("--accent"), true);
  assert.equal(boot.safeTokenName("color"), false);
  assert.equal(boot.safeTokenName("--Accent"), false);
  assert.equal(boot.safeTokenValue("#1f7a8c"), true);
  assert.equal(boot.safeTokenValue('"SF Mono", Menlo, monospace'), true);
  assert.equal(boot.safeTokenValue("color-mix(in srgb, #fff 80%, #000)"), true);
  for (const bad of ["red; } body { display: none", "url(http://evil.example/x)", "image-set('a.png' 1x)", "</style>", "", "x".repeat(301), 12]) {
    assert.equal(boot.safeTokenValue(bad), false, String(bad).slice(0, 30));
  }
});

test("seed colors derive readable companion tokens", () => {
  const tokens = themes.deriveTokens({ background: "#f3f7f8", accent: "#9ad0d8", userBubble: "#ffd166" }, {}, "terracotta");
  assert.equal(tokens["--bg-solid"], "#f3f7f8");
  assert.equal(tokens["--accent"], "#9ad0d8");
  // A pale accent is darkened for text until it is readable on the background.
  assert.ok(themes.contrast(tokens["--accent-text"], "#f3f7f8") >= 4.5);
  // Dark text on a light bubble, light text on a dark accent fill.
  assert.equal(tokens["--user-bubble-text"], "#161616");
  assert.equal(tokens["--on-accent"], "#161616");
  assert.equal(themes.deriveTokens({ accent: "#1f4e79" }, {}, "night")["--on-accent"], "#ffffff");
  // Nothing is overridden without a seed.
  assert.deepEqual(themes.deriveTokens({}, {}, "night"), {});
  assert.deepEqual(themes.deriveTokens({ accent: "not-a-color" }, {}, "night"), {});
});

test("type options become tokens only inside their limits", () => {
  assert.equal(themes.deriveTokens({}, { fontSize: 17 }, "night")["--chat-font-size"], "17px");
  assert.equal(themes.deriveTokens({}, { fontSize: 15 }, "night")["--chat-font-size"], undefined);
  assert.equal(themes.deriveTokens({}, { fontSize: 99 }, "night")["--chat-font-size"], undefined);
  assert.equal(themes.deriveTokens({}, { fontMono: '"Cascadia Code", monospace' }, "night")["--font-mono"], '"Cascadia Code", monospace');
  assert.equal(themes.deriveTokens({}, { fontSans: "x; } *{}" }, "night")["--font-sans"], undefined);
});

test("a custom theme is saved, selected, and applied on top of its base", () => {
  reset();
  const saved = themes.saveCustomTheme({ name: "Sea salt", base: "terracotta", seeds: { accent: "#1f7a8c" }, options: { fontSize: 17 } });
  assert.match(saved.id, /^custom-[a-z0-9]+$/);
  themes.selectTheme(saved.id);
  assert.equal(root.getAttribute("data-theme"), "terracotta");
  assert.equal(root.getAttribute("data-scheme"), "light");
  assert.equal(root.getAttribute("data-custom-theme"), saved.id);
  assert.equal(root.style.getPropertyValue("--accent"), "#1f7a8c");
  assert.equal(root.style.getPropertyValue("--chat-font-size"), "17px");
  assert.equal(themes.getCurrentTheme(), saved.id);
  assert.equal(store.get("tau-theme-light"), saved.id);

  // A fresh page load restores it before paint.
  root.attributes = {};
  root.style = new FakeStyle();
  runBoot();
  assert.equal(root.getAttribute("data-custom-theme"), saved.id);
  assert.equal(root.style.getPropertyValue("--accent"), "#1f7a8c");

  // Switching to a built-in removes every override.
  themes.selectTheme("night");
  assert.equal(root.getAttribute("data-custom-theme"), null);
  assert.equal(root.style.getPropertyValue("--accent"), "");
  assert.equal(root.style.values.size, 0);
});

test("export and import round-trip; invalid files are rejected", () => {
  reset();
  const saved = themes.saveCustomTheme({ name: "Round trip", base: "night", seeds: { accent: "#88aaff", background: "#101418" }, overrides: { "--border": "#223344" } });
  const text = themes.exportTheme(saved.id);
  assert.deepEqual(Object.keys(JSON.parse(text)), ["tau-theme", "name", "base", "seeds", "options", "overrides"]);
  const copy = themes.importTheme(text);
  assert.notEqual(copy.id, saved.id);
  assert.deepEqual(copy.tokens, saved.tokens);
  assert.equal(copy.tokens["--border"], "#223344");
  assert.equal(themes.listCustomThemes().length, 2);

  assert.throws(() => themes.importTheme("not json"), /not-json/);
  assert.throws(() => themes.importTheme('{"name":"x","base":"night"}'), /not-a-theme/);
  assert.throws(() => themes.importTheme('{"tau-theme":1,"base":"nope"}'), /not-a-theme/);

  const hostile = themes.importTheme(JSON.stringify({ "tau-theme": 1, name: "x", base: "night", overrides: { "--accent": "red; } body{display:none", "--bg-solid": "url(http://evil.example)", "color": "red", "--border": "#123456" } }));
  assert.deepEqual(hostile.overrides, { "--border": "#123456" });
});

test("deleting the active custom theme falls back to its base", () => {
  reset();
  const saved = themes.saveCustomTheme({ name: "Temp", base: "sage", seeds: { accent: "#336699" } });
  themes.selectTheme(saved.id);
  themes.deleteCustomTheme(saved.id);
  assert.equal(themes.listCustomThemes().length, 0);
  assert.equal(root.getAttribute("data-theme"), "sage");
  assert.equal(root.getAttribute("data-custom-theme"), null);
  assert.equal(root.style.values.size, 0);
  assert.equal(store.get("tau-theme"), "sage");
});

test("every theme in themes.css defines the same tokens", () => {
  const css = fs.readFileSync(path.join(publicDir, "themes.css"), "utf8");
  const blocks = {};
  for (const match of css.matchAll(/:root\[data-theme="(\w+)"\]\s*\{([^}]*)\}/g)) {
    blocks[match[1]] = [...match[2].matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]).sort();
  }
  assert.deepEqual(Object.keys(blocks).sort(), Object.keys(themes.themes).sort());
  for (const [name, tokens] of Object.entries(blocks)) {
    // --header-pill-text has a CSS fallback and is only set by light themes.
    const comparable = tokens.filter((token) => token !== "--header-pill-text");
    assert.deepEqual(comparable, blocks.night.filter((token) => token !== "--header-pill-text"), `theme ${name}`);
  }
  // Component styles must not name a theme.
  for (const file of ["style.css", "upgrade.css", "tau2.css"]) {
    assert.equal(/\[data-theme=/.test(fs.readFileSync(path.join(publicDir, file), "utf8").replace(/:root\[data-theme\]/g, "")), false, file);
  }
});
