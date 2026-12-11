/**
 * URL base handling.
 *
 * Tau is served at the site root when it runs as a Pi extension, and under
 * /w/<port>/ when the hub proxies one of several running sessions. Every
 * same-origin API and WebSocket URL goes through withBase() so the same UI
 * code works in both places.
 */

const match = window.location.pathname.match(/^\/w\/\d+(?=\/|$)/);

/** '' at the root, '/w/<port>' behind the hub. */
export const BASE = match ? match[0] : '';

/** True when this page is served through the hub. */
export const IN_HUB = BASE !== '';

/** Prefix a root-relative API path with the base. Idempotent. */
export function withBase(path) {
  if (!BASE || typeof path !== 'string') return path;
  if (!path.startsWith('/') || path.startsWith('//')) return path;
  if (path === BASE || path.startsWith(`${BASE}/`)) return path;
  if (path.startsWith('/hub/')) return path; // hub endpoints live at the root
  return BASE + path;
}

/** WebSocket URL for this session. */
export function wsUrl() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${withBase('/ws')}`;
}

// Existing code calls fetch('/api/…') in many places. Route those through
// the base once here instead of touching every call site.
if (BASE && !window.__tauFetchPatched) {
  window.__tauFetchPatched = true;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => nativeFetch(typeof input === 'string' ? withBase(input) : input, init);
}
