/*
 * RIDGELINE GP service worker.
 *
 * Strategy: network first, cache as a fallback. A fresh deploy therefore shows
 * up on the very next load (no stale-JS surprises), while the game still boots
 * and plays offline using whatever was cached on the previous visit.
 *
 * Bump CACHE_VERSION to force old caches to be dropped.
 */
const CACHE_VERSION = 'ridgeline-gp-v2';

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
  './js/moto.js',
  './js/ModelRig.js',
  './js/assets.js',
  './js/input.js',
  './js/audio.js',
  './js/ui.js',
  './js/particles.js',
  './vendor/three.module.min.js',
  './vendor/addons/loaders/GLTFLoader.js',
  './vendor/addons/loaders/DRACOLoader.js',
  './vendor/addons/utils/BufferGeometryUtils.js',
  './vendor/addons/objects/Sky.js',
  './vendor/addons/math/SimplexNoise.js',
  './vendor/addons/postprocessing/EffectComposer.js',
  './vendor/addons/postprocessing/RenderPass.js',
  './vendor/addons/postprocessing/ShaderPass.js',
  './vendor/addons/postprocessing/MaskPass.js',
  './vendor/addons/postprocessing/Pass.js',
  './vendor/addons/postprocessing/UnrealBloomPass.js',
  './vendor/addons/postprocessing/OutputPass.js',
  './vendor/addons/postprocessing/SSAOPass.js',
  './vendor/addons/shaders/CopyShader.js',
  './vendor/addons/shaders/LuminosityHighPassShader.js',
  './vendor/addons/shaders/OutputShader.js',
  './vendor/addons/shaders/SSAOShader.js',
  './vendor/draco/draco_decoder.js',
  './vendor/draco/draco_decoder.wasm',
  './vendor/draco/draco_wasm_wrapper.js',
  './assets/data/jerez.json',
  './assets/models/bikes/bmw-s1000rr-2019.glb',
  './assets/models/tracks/jerez.glb',
  './vehicles.json',
  './fonts/Bungee-Regular.woff2',
  './fonts/Outfit-Variable.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        // Large GLBs may exhaust storage on small devices; cache what fits.
        Promise.allSettled(ASSETS.map((url) => cache.add(new Request(url, { cache: 'reload' })))),
      )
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
    // no-cache revalidates with the server (fast 304s when unchanged) so the
    // browser HTTP cache can never pin an old JS bundle after a deploy.
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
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
          return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
        }
        return Response.error();
      }),
  );
});
