/* WoodMapper service worker
 * - Precaches the app shell (HTML/CSS/JS/icons/vendor) so the app opens offline.
 * - Runtime-caches map tiles (network-first with cache fallback) so viewed areas
 *   can still display without a connection. Tiles are best-effort and capped.
 *
 * NOTE: Bump CACHE_VERSION when you change app-shell files.
 */
const CACHE_VERSION = 'woodmapper-v1.1.11';
const APP_CACHE = CACHE_VERSION + '-app';
const TILE_CACHE = CACHE_VERSION + '-tiles';
const TILE_CACHE_LIMIT = 500; // max tile entries (best-effort)

const APP_SHELL = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/config.example.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
  './vendor/leaflet/leaflet.css',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/images/marker-icon.png',
  './vendor/leaflet/images/marker-icon-2x.png',
  './vendor/leaflet/images/marker-shadow.png',
  './vendor/leaflet/images/layers.png',
  './vendor/leaflet/images/layers-2x.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    // Use individual adds so one failure doesn't break everything; but for local files it should be fine.
    await cache.addAll(APP_SHELL);
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => {
      if (key.startsWith('woodmapper-') && key !== APP_CACHE && key !== TILE_CACHE) {
        return caches.delete(key);
      }
      return Promise.resolve();
    }));
    self.clients.claim();
  })());
});

function isTileRequest(url) {
  // OSM tiles
  if (url.hostname === 'tile.openstreetmap.org') return true;
  // Esri basemaps
  if (url.hostname === 'server.arcgisonline.com' || url.hostname === 'services.arcgisonline.com') return true;
  // Common self-hosted tile path pattern (e.g. /tiles/{z}/{x}/{y}.png)
  if (/\/(tiles|tile)\//.test(url.pathname)) return true;
  // Common tile image extensions
  if (/\.(png|jpg|jpeg|webp|pbf)(\?.*)?$/i.test(url.pathname) && /\/\d+\/\d+\/\d+/.test(url.pathname)) return true;
  return false;
}

async function trimCache(cacheName, maxItems) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxItems) return;
  const toDelete = keys.length - maxItems;
  for (let i = 0; i < toDelete; i++) {
    await cache.delete(keys[i]);
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Map tiles: network-first, fall back to cache (so offline viewing works for visited areas)
  if (isTileRequest(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(TILE_CACHE);
      try {
        const resp = await fetch(req);
        if (resp && (resp.ok || resp.type === 'opaque')) {
          // Clone before caching
          cache.put(req, resp.clone()).then(() => trimCache(TILE_CACHE, TILE_CACHE_LIMIT)).catch(() => {});
        }
        return resp;
      } catch (err) {
        const cached = await cache.match(req);
        if (cached) return cached;
        // Return a transparent-ish empty response rather than failing hard
        return new Response('', { status: 504, statusText: 'Offline' });
      }
    })());
    return;
  }

  // Same-origin app shell
  if (url.origin === self.location.origin) {
    // Never serve service worker from cache-first; that prevents updates.
    const isSw = url.pathname.endsWith('/service-worker.js') || url.pathname === '/service-worker.js';
    const isIndex = req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('/index.html');

    if (isSw) {
      event.respondWith((async () => {
        try {
          const resp = await fetch(req, { cache: 'no-store' });
          if (resp && resp.ok) {
            const cache = await caches.open(APP_CACHE);
            cache.put(req, resp.clone()).catch(() => {});
          }
          return resp;
        } catch (err) {
          const cache = await caches.open(APP_CACHE);
          const cached = await cache.match(req);
          if (cached) return cached;
          throw err;
        }
      })());
      return;
    }

    // Network-first for HTML/CSS/JS so deploys show up quickly.
    const isAppCode = isIndex || url.pathname.endsWith('.js') || url.pathname.endsWith('.css') || url.pathname.endsWith('.webmanifest');
    if (isAppCode) {
      event.respondWith((async () => {
        const cache = await caches.open(APP_CACHE);
        try {
          const resp = await fetch(req);
          if (resp && resp.ok) {
            const key = isIndex ? './index.html' : req;
            cache.put(key, resp.clone()).catch(() => {});
          }
          return resp;
        } catch (err) {
          const cached = await cache.match(req, { ignoreSearch: true }) || (isIndex ? await cache.match('./index.html') : null);
          if (cached) return cached;
          throw err;
        }
      })());
      return;
    }

    // Cache-first for other static assets (icons, vendor, etc.)
    event.respondWith((async () => {
      const cache = await caches.open(APP_CACHE);
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      try {
        const resp = await fetch(req);
        if (resp && resp.ok) {
          cache.put(req, resp.clone()).catch(() => {});
        }
        return resp;
      } catch (err) {
        throw err;
      }
    })());
    return;
  }

  // Other cross-origin requests: pass through
});
