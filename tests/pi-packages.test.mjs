import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { checkPackageSource, isInside, parseSkillFile, resourcePattern, skillFileContent, toggleEntries, togglePackageSkill, validSkillName } from "../lib/pi-packages.mjs";

test("package sources are classified and odd ones refused", () => {
  assert.deepEqual(checkPackageSource(" npm:@example/pi-tools@1.0.0 "), { ok: true, kind: "npm", source: "npm:@example/pi-tools@1.0.0", name: "@example/pi-tools" });
  assert.equal(checkPackageSource("npm:pi-tools").name, "pi-tools");
  assert.equal(checkPackageSource("npm:pi-tools@^2").kind, "npm");
  assert.deepEqual(checkPackageSource("git:github.com/example/pi-tools@v1"), { ok: true, kind: "git", source: "git:github.com/example/pi-tools@v1", name: "example/pi-tools" });
  assert.equal(checkPackageSource("https://github.com/example/pi-tools.git").name, "example/pi-tools");
  assert.equal(checkPackageSource("git@github.com:example/pi-tools.git").name, "example/pi-tools");
  assert.equal(checkPackageSource("./local-package").kind, "local");
  assert.equal(checkPackageSource("/srv/pi/tools/").name, "tools");
  assert.equal(checkPackageSource("C:\\pi\\tools").kind, "local");

  for (const bad of ["", "   ", "--registry=http://evil", "-rf", "npm:", "npm:--foo", "npm:Bad Name", "npm:ok@1.0.0 --ignore-scripts=false", "git:", "git:-oProxyCommand=x", "git:host/repo with space", "x\u0000y", "npm:" + "a".repeat(600)]) {
    assert.equal(checkPackageSource(bad).ok, false, JSON.stringify(bad));
  }
  // A bare word is neither a path nor a known kind: say so instead of guessing.
  assert.deepEqual(checkPackageSource("pi-tools"), { ok: false, error: "unknown_kind" });
});

test("skill names follow the Agent Skills rule", () => {
  for (const good of ["pdf-tools", "a", "release-notes-2"]) assert.equal(validSkillName(good), true, good);
  for (const bad of ["", "PDF", "-a", "a-", "a--b", "a b", "a_b", "../x", "a".repeat(65), null]) assert.equal(validSkillName(bad), false, String(bad));
});

test("skill frontmatter: plain, quoted and block values", () => {
  const plain = parseSkillFile("---\nname: pdf-tools\ndescription: Extract text. Use when reading PDFs.\n---\n# PDF tools\n");
  assert.deepEqual([plain.name, plain.description, plain.disableModelInvocation, plain.body], ["pdf-tools", "Extract text. Use when reading PDFs.", false, "# PDF tools\n"]);

  const quoted = parseSkillFile('\uFEFF---\r\nname: "a-b"\r\ndescription: \'It\'\'s quoted: yes\'\r\ndisable-model-invocation: true\r\nlicense: MIT\r\n---\r\nBody');
  assert.deepEqual([quoted.name, quoted.description, quoted.disableModelInvocation, quoted.body], ["a-b", "It's quoted: yes", true, "Body"]);

  const folded = parseSkillFile("---\nname: long\ndescription: >\n  First line\n  second line.\n\nmetadata:\n  author: someone\n---\nx");
  assert.equal(folded.description, "First line second line.");
  const literal = parseSkillFile("---\ndescription: |\n  one\n  two\nname: n\n---\n");
  assert.deepEqual([literal.description, literal.name], ["one\ntwo", "n"]);

  // No frontmatter: nothing is invented, the text is all body.
  assert.deepEqual(parseSkillFile("# Just a note"), { name: "", description: "", disableModelInvocation: false, body: "# Just a note" });
  // An unclosed block is not frontmatter.
  assert.equal(parseSkillFile("---\nname: x\n").name, "");
});

test("a written skill file reads back the same", () => {
  const description = 'Says "hi": use when greeting — 也支持中文\n and line breaks';
  const text = skillFileContent({ name: "greeter", description, body: "# Greeter\r\n\r\nSay hello." });
  const parsed = parseSkillFile(text);
  assert.equal(parsed.name, "greeter");
  assert.equal(parsed.description, 'Says "hi": use when greeting — 也支持中文 and line breaks');
  assert.equal(parsed.body.trim(), "# Greeter\n\nSay hello.");
  assert.match(skillFileContent({ name: "empty", description: "d", body: "" }), /\n# empty\n$/);
});

test("switching a skill off and on replaces its entry instead of stacking", () => {
  let entries = toggleEntries(undefined, "skills/a/SKILL.md", false);
  assert.deepEqual(entries, ["-skills/a/SKILL.md"]);
  entries = toggleEntries(["./extra", ...entries, "!skills/a/SKILL.md", "-skills/b/SKILL.md"], "skills/a/SKILL.md", true);
  assert.deepEqual(entries, ["./extra", "-skills/b/SKILL.md", "+skills/a/SKILL.md"]);
});

test("a package skill's choice is stored on that package's entry", () => {
  const packages = ["npm:one", { source: "npm:two", skills: ["-skills/x/SKILL.md"], extensions: [] }];
  const first = togglePackageSkill(packages, "npm:one", "skills/a/SKILL.md", false);
  assert.deepEqual(first[0], { source: "npm:one", skills: ["-skills/a/SKILL.md"] });
  assert.equal(packages[0], "npm:one", "the input list is left alone");
  const second = togglePackageSkill(packages, "npm:two", "skills/x/SKILL.md", true);
  assert.deepEqual(second[1], { source: "npm:two", skills: ["+skills/x/SKILL.md"], extensions: [] });
  assert.equal(togglePackageSkill(packages, "npm:missing", "x", true), null);
});

test("paths: stored pattern and containment", () => {
  const base = path.resolve("/home/u/.pi/agent");
  assert.equal(resourcePattern(path.join(base, "skills", "a", "SKILL.md"), base), path.join("skills", "a", "SKILL.md"));
  assert.equal(isInside(base, path.join(base, "skills")), true);
  assert.equal(isInside(base, base), true);
  assert.equal(isInside(path.join(base, "skills"), path.join(base, "skills-other")), false);
  assert.equal(isInside(path.join(base, "skills"), path.resolve("/etc")), false);
});
