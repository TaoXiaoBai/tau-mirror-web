// Which "Host" a request may carry.
//
// A page on any website can make the browser send requests to an address on
// this computer; with DNS rebinding it can even make them count as
// same-origin, because the name it controls is pointed at 127.0.0.1 after the
// page has loaded. What such a request cannot do is name this computer in its
// Host header: it carries the attacker's name. So Tau answers only when the
// Host is one it has reason to expect: a loopback name, an address of this
// machine when it listens beyond loopback, or a name the user listed.

import os from "node:os";

const SAFE_HOST = /^[a-z0-9._:-]+$/;

/** "Example.com:3001" → "example.com", "[::1]:3001" → "::1". Null when it is not a host. */
export function hostnameOf(header) {
  if (typeof header !== "string") return null;
  let value = header.trim().toLowerCase();
  if (!value || value.length > 300 || /[\s/\\@?#]/.test(value)) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end < 0) return null;
    const rest = value.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    value = value.slice(1, end);
  } else {
    const colon = value.lastIndexOf(":");
    // One colon: a port. More than one without brackets: a bare IPv6 address.
    if (colon >= 0 && value.indexOf(":") === colon) {
      if (!/^\d{1,5}$/.test(value.slice(colon + 1))) return null;
      value = value.slice(0, colon);
    }
  }
  value = value.replace(/\.$/, "");
  return value && SAFE_HOST.test(value) ? value : null;
}

const isLoopbackName = (name) => name === "localhost" || name.endsWith(".localhost") || name === "::1" || /^127(?:\.\d{1,3}){3}$/.test(name);
const isWildcardBind = (host) => host === "0.0.0.0" || host === "::" || host === "";

/** Entries from an environment variable or a settings value: a list, or text separated by commas or spaces. */
export function parseAllowedHosts(...sources) {
  const out = [];
  for (const source of sources) {
    const items = Array.isArray(source) ? source : typeof source === "string" ? source.split(/[\s,]+/) : [];
    for (const item of items) {
      const text = String(item ?? "").trim().toLowerCase();
      if (!text) continue;
      if (text === "*") { out.push("*"); continue; }
      const wildcard = text.startsWith("*.");
      // A pasted address is fine: only its host part is used.
      const host = hostnameOf((wildcard ? text.slice(2) : text).replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, ""));
      if (host) out.push(wildcard ? `*.${host}` : host);
    }
  }
  return [...new Set(out)];
}

/**
 * @param {{ bindHost?: string, allowed?: string[], interfaces?: () => Record<string, any[]>, hostname?: () => string, refreshMs?: number }} [options]
 */
export function createHostGuard({ bindHost = "127.0.0.1", allowed = [], interfaces = () => os.networkInterfaces(), hostname = () => os.hostname(), refreshMs = 30_000 } = {}) {
  const bind = String(bindHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const exact = new Set();
  const suffixes = [];
  let allowAll = false;
  for (const entry of allowed) {
    if (entry === "*") allowAll = true;
    else if (entry.startsWith("*.")) suffixes.push(entry.slice(1));
    else exact.add(entry);
  }
  // Listening on loopback only: nothing but loopback names is expected.
  // Beyond loopback: this machine's own addresses and names as well.
  const beyondLoopback = isWildcardBind(bind) || !isLoopbackName(bind);
  if (bind && !isWildcardBind(bind)) exact.add(bind);

  let own = new Set();
  let ownAt = 0;
  const ownNames = () => {
    if (!beyondLoopback) return own;
    const now = Date.now();
    if (now - ownAt < refreshMs && ownAt !== 0) return own;
    ownAt = now;
    own = new Set();
    try {
      for (const list of Object.values(interfaces() || {})) {
        for (const address of list || []) {
          if (address?.address) own.add(String(address.address).toLowerCase().replace(/%.*$/, ""));
        }
      }
    } catch {}
    try {
      const name = String(hostname() || "").toLowerCase().replace(/\.$/, "");
      if (name) {
        own.add(name);
        const short = name.split(".")[0];
        own.add(short);
        own.add(`${short}.local`);
      }
    } catch {}
    return own;
  };

  return {
    allowAll,
    /** @param {string | undefined} hostHeader */
    allows(hostHeader) {
      if (allowAll) return true;
      const name = hostnameOf(hostHeader);
      if (!name) return false;
      if (isLoopbackName(name) || exact.has(name)) return true;
      if (suffixes.some((suffix) => name.endsWith(suffix) && name.length > suffix.length)) return true;
      return ownNames().has(name);
    },
    /** For the message shown when a request is refused: the host as it may safely be printed. */
    printable(hostHeader) {
      return hostnameOf(hostHeader) || "(no usable Host header)";
    },
  };
}

/** The plain-text answer for a refused host. */
export function refusedHostMessage(printableHost) {
  return [
    `Tau did not answer because this page was opened as "${printableHost}", which is not one of the addresses it expects.`,
    "",
    "This check stops other websites from reaching Tau through your browser.",
    `If "${printableHost}" is an address you use for this computer (a domain, a tunnel, a reverse proxy), allow it and restart:`,
    "",
    `  TAU_ALLOWED_HOSTS=${printableHost}`,
    "",
    'or add "allowedHosts": ["' + printableHost + '"] to the "tau" block of ~/.pi/agent/settings.json. For `tau serve`, --allowed-host does the same.',
    "",
  ].join("\n");
}
