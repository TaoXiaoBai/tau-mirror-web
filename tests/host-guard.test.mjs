import assert from "node:assert/strict";
import test from "node:test";
import { createHostGuard, hostnameOf, parseAllowedHosts, refusedHostMessage } from "../lib/host-guard.mjs";

const machine = { interfaces: () => ({ lo: [{ address: "127.0.0.1" }, { address: "::1" }], eth0: [{ address: "192.168.1.20" }, { address: "fe80::1c2b:3aff:fe4d:5e6f%eth0" }], tailscale0: [{ address: "100.64.0.7" }] }), hostname: () => "Workstation.lan" };

test("the host part of a Host header", () => {
  assert.equal(hostnameOf("localhost:3001"), "localhost");
  assert.equal(hostnameOf("Example.COM"), "example.com");
  assert.equal(hostnameOf("example.com."), "example.com");
  assert.equal(hostnameOf("127.0.0.1:80"), "127.0.0.1");
  assert.equal(hostnameOf("[::1]:3001"), "::1");
  assert.equal(hostnameOf("[fe80::1]"), "fe80::1");
  assert.equal(hostnameOf("fe80::1"), "fe80::1");
  for (const bad of [undefined, "", " ", "a b", "evil.com/path", "user@host", "host:port", "host:999999", "[::1", "[::1]x", "ho\tst", "x".repeat(400), "host?x", "<script>"]) {
    assert.equal(hostnameOf(bad), null, JSON.stringify(bad));
  }
});

test("listening on loopback: only loopback names, whatever the port", () => {
  const guard = createHostGuard({ bindHost: "127.0.0.1", ...machine });
  for (const ok of ["localhost", "localhost:3001", "LOCALHOST:3001", "127.0.0.1:3001", "127.1.2.3", "[::1]:3001", "tau.localhost:3001"]) assert.equal(guard.allows(ok), true, ok);
  // A rebinding page arrives under its own name, even though it reached 127.0.0.1.
  for (const no of ["evil.example:3001", "127.0.0.1.evil.example", "localhost.evil.example", "evillocalhost", "192.168.1.20:3001", "workstation.lan", "0.0.0.0:3001", "", undefined, "1270.0.0.1"]) assert.equal(guard.allows(no), false, String(no));
});

test("listening beyond loopback: this machine's addresses and names too", () => {
  const guard = createHostGuard({ bindHost: "0.0.0.0", ...machine });
  for (const ok of ["localhost:3001", "192.168.1.20:3001", "100.64.0.7", "[fe80::1c2b:3aff:fe4d:5e6f]:3001", "workstation.lan:3001", "workstation:3001", "workstation.local"]) assert.equal(guard.allows(ok), true, ok);
  for (const no of ["evil.example", "192.168.1.21", "workstation.evil.example", "10.0.0.1"]) assert.equal(guard.allows(no), false, no);
  // A specific address to listen on is expected as well.
  assert.equal(createHostGuard({ bindHost: "10.1.2.3", interfaces: () => ({}), hostname: () => "" }).allows("10.1.2.3:3001"), true);
});

test("names the user lists: exact, wildcard, everything", () => {
  const allowed = parseAllowedHosts("tau.example.com, *.ts.net  https://Proxy.Example.org:8443/path", ["Extra.Host", " ", null], undefined);
  assert.deepEqual(allowed, ["tau.example.com", "*.ts.net", "proxy.example.org", "extra.host"]);
  const guard = createHostGuard({ bindHost: "127.0.0.1", allowed, ...machine });
  for (const ok of ["tau.example.com", "tau.example.com:443", "box.tailnet.ts.net", "proxy.example.org", "extra.host:1"]) assert.equal(guard.allows(ok), true, ok);
  for (const no of ["example.com", "x.tau.example.com", "ts.net", "evil-ts.net", "notproxy.example.org"]) assert.equal(guard.allows(no), false, no);

  const open = createHostGuard({ allowed: parseAllowedHosts("*") });
  assert.equal(open.allowAll, true);
  assert.equal(open.allows("anything.example"), true);
  // What cannot be a host name is dropped; a path after one is ignored.
  assert.deepEqual(parseAllowedHosts("<b>", "user@host", "ok.example/some/path", "ok.example"), ["ok.example"]);
});

test("the machine's addresses are looked up again after a while, not on every request", () => {
  let calls = 0;
  let address = "192.168.1.20";
  const guard = createHostGuard({ bindHost: "0.0.0.0", refreshMs: 20, interfaces: () => { calls++; return { eth0: [{ address }] }; }, hostname: () => "box" });
  assert.equal(guard.allows("192.168.1.20"), true);
  assert.equal(guard.allows("192.168.1.20"), true);
  assert.equal(calls, 1);
  address = "192.168.1.99";
  return new Promise((resolve) => setTimeout(() => {
    assert.equal(guard.allows("192.168.1.99"), true);
    assert.equal(guard.allows("192.168.1.20"), false);
    resolve();
  }, 40));
});

test("the refusal names the host safely and says how to allow it", () => {
  const guard = createHostGuard({});
  assert.equal(guard.printable("Evil.Example:3001"), "evil.example");
  assert.equal(guard.printable("<script>alert(1)</script>"), "(no usable Host header)");
  const message = refusedHostMessage(guard.printable("evil.example:3001"));
  assert.match(message, /opened as "evil\.example"/);
  assert.match(message, /TAU_ALLOWED_HOSTS=evil\.example/);
  assert.match(message, /--allowed-host/);
});
