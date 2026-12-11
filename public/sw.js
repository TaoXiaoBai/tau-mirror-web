// Tau Service Worker — minimal, just enables PWA install
// No aggressive caching since Tau connects to a live local server

const CACHE_NAME = 'tau-v47';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll([
      '/',
      '/themes.css',
      '/theme-boot.js',
      '/style.css',
      '/upgrade.css',
      '/tau2.css',
      '/base.js',
      '/highlight.js',
      '/autocomplete.js',
      '/notifications.js',
      '/git-panel.js',
      '/file-browser.js',
      '/launcher.js',
      '/boot.js',
      '/app.js',
      '/i18n.js',
      '/state.js',
      '/themes.js',
      '/theme-editor.js',
      '/markdown.js',
      '/file-refs.js',
      '/stream-markdown.js',
      '/thinking.js',
      '/message-renderer.js',
      '/tool-card.js',
      '/dialogs.js',
      '/session-sidebar.js',
      '/websocket-client.js',
      '/manifest.json',
    ]))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) => Promise.all(
      names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name))
    ))
  );
  self.clients.claim();
});

// Do not recache on every request. That fights the live local server and
// burns main-thread work while chatting. SW is only for install + offline.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.method !== 'GET') return;
  // Live endpoints are never intercepted: the root API/WebSocket, the hub
  // control API, and everything proxied to a session under /w/<port>/.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;
  if (url.pathname.startsWith('/hub/') || url.pathname.startsWith('/w/')) return;

  // The file of the interface language in use is kept as it goes by, so the
  // page still has its strings offline. The other languages are never fetched.
  const keep = url.pathname.startsWith('/locales/');
  event.respondWith(
    fetch(event.request).then((response) => {
      if (keep && response.ok) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)));
      }
      return response;
    }).catch(() => caches.match(event.request).then((cached) => {
      return cached || new Response('Tau is offline — start your pi session to connect.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain' },
      });
    }))
  );
});
