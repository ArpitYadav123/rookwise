// RookWise Service Worker (GPL-3.0) — v29: Master v18 (Contrast Fixes, Gemini Retry/Fallback, Better Explanations, Fuzzy Username, Before/After Toggle, Check Highlight, Brilliant Recheck & Explore)
const CACHE_NAME = 'rookwise-v30';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon.svg',
  './course.css',
  './course.js',
  './course/manifest.json'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then((c) => Promise.allSettled(CORE_ASSETS.map((u) => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);

  // Never cache live API calls (Gemini, Lichess API, Chess.com API)
  if (
    url.hostname.includes('generativelanguage.googleapis.com') ||
    url.hostname.includes('api.chess.com') ||
    url.hostname === 'lichess.org'
  ) {
    return;
  }

  // Same-origin Stockfish engine files (.js / .wasm): network-first, ONLY cache valid 200 non-HTML responses
  const isEngineAsset = url.origin === self.location.origin && /stockfish.*\.(js|wasm)$/i.test(url.pathname);
  if (isEngineAsset) {
    e.respondWith(
      fetch(e.request).then((res) => {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && res.status === 200 && !ct.includes('text/html')) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(e.request, clone));
        }
        return res;
      }).catch(() => caches.match(e.request))
    );
    return;
  }

  // Cache-first for immutable pinned CDN assets (Chessground, chess.js, piece SVGs)
  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(
      caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
        if (res.ok && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(e.request, clone));
        }
        return res;
      }))
    );
    return;
  }

  // Network-first with cache fallback for same-origin app & course files (never cache errors or HTML 404s for non-HTML files)
  e.respondWith(
    fetch(e.request).then((res) => {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const isNonHtmlAsset = /\.(js|css|json|wasm|svg|webmanifest)$/i.test(url.pathname);
      if (res.ok && res.status === 200 && (!isNonHtmlAsset || !ct.includes('text/html'))) {
        const clone = res.clone();
        caches.open(CACHE_NAME).then((c) => c.put(e.request, clone));
      }
      return res;
    }).catch(() => caches.match(e.request))
  );
});
