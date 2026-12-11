import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkProxy, maskProxy, writeJsonKey } from "../lib/pi-settings.mjs";

test("a proxy is shown without its password", () => {
  assert.equal(maskProxy("http://proxy.example:8080"), "http://proxy.example:8080");
  assert.equal(maskProxy("http://proxy.example:8080/"), "http://proxy.example:8080/");
  assert.equal(maskProxy("http://user:s3cret@proxy.example:8080"), "http://user:****@proxy.example:8080");
  assert.equal(maskProxy("https://u:p%40ss@10.0.0.1:3128"), "https://u:****@10.0.0.1:3128");
  assert.equal(maskProxy(""), "");
  assert.equal(maskProxy("not a url //u:pw@h"), "not a url //u:****@h");
});

test("what is stored for a proxy typed on the page", () => {
  assert.deepEqual(checkProxy("  http://127.0.0.1:7890 "), { ok: true, value: "http://127.0.0.1:7890" });
  assert.deepEqual(checkProxy(""), { ok: true, value: undefined });
  assert.deepEqual(checkProxy("127.0.0.1:7890"), { ok: true, value: "http://127.0.0.1:7890" }, "a bare host:port is read as http");
  assert.deepEqual(checkProxy("https://u:pw@proxy.example:443"), { ok: true, value: "https://u:pw@proxy.example:443" });
  // The masked form coming back keeps the stored password.
  const stored = "http://user:s3cret@proxy.example:8080";
  assert.deepEqual(checkProxy(maskProxy(stored), stored), { ok: true, value: stored, unchanged: true });
  assert.deepEqual(checkProxy("http://user:****@other.example:8080", stored), { ok: false, error: "masked" });
  for (const [bad, error] of [["socks5://127.0.0.1:1080", "scheme"], ["ftp://x", "scheme"], ["just words", "invalid"], ["http://", "invalid"], ["http://a b", "invalid"], ["http://x\n.example", "invalid"], ["http://" + "a".repeat(2100), "invalid"]]) {
    assert.deepEqual(checkProxy(bad), { ok: false, error }, bad.slice(0, 30));
  }
});

test("one key of a settings file is changed and the rest kept", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tau-settings-"));
  try {
    const file = path.join(dir, "agent", "settings.json");
    writeJsonKey(file, "httpProxy", "http://127.0.0.1:7890");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { httpProxy: "http://127.0.0.1:7890" });
    fs.writeFileSync(file, JSON.stringify({ theme: "dark", packages: ["npm:x"], tau: { port: 3001 }, httpProxy: "old" }));
    writeJsonKey(file, "httpProxy", "http://new:1");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { theme: "dark", packages: ["npm:x"], tau: { port: 3001 }, httpProxy: "http://new:1" });
    writeJsonKey(file, "httpProxy", undefined);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), ["theme", "packages", "tau"]);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["settings.json"], "no temporary file is left behind");

    // A file someone is in the middle of editing by hand is not overwritten.
    fs.writeFileSync(file, "{ not json");
    assert.throws(() => writeJsonKey(file, "httpProxy", "x"), /not changed/);
    assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
    fs.writeFileSync(file, "[1,2]");
    assert.throws(() => writeJsonKey(file, "httpProxy", "x"), /not changed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
