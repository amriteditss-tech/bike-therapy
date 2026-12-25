/*
 * RIDGELINE service worker.
 *
 * Strategy: network first, cache as a fallback. A fresh deploy therefore shows
 * up on the very next load (no stale-JS surprises), while the game still boots
 * and plays offline using whatever was cached on the previous visit.
 *
 * Bump CACHE_VERSION only if you want to force old caches to be dropped.
 */
const CACHE_VERSION = 'ridgeline-v1';

const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png',
  './js/main.js',
  './js/game.js',
  './js/world.js',
  './js/rider.js',
  './js/track.js',
  './js/input.js',
  './js/audio.js',
  './js/ui.js',
  './js/particles.js',
  './vendor/three.module.min.js',
  './fonts/Bungee-Regular.woff2',
  './fonts/Outfit-Variable.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE_VERSION);
        const hit = await cache.match(request);
        if (hit) return hit;
        if (request.mode === 'navigate') {
          // Any page navigation while offline falls back to the cached game shell.
          return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
        }
        return Response.error();
      }),
  );
});
