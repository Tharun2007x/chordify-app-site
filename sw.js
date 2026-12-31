const VERSION = 'chordfinder-v7';
const CORE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './src/style.css',
  './src/app.js',
  './src/player.js',
  './src/sheet.js',
  './src/store.js',
  './src/yt.js',
  './src/beats.js',
  './src/beat-worker.js',
  './src/chord-worker.js',
  './assets/ort/ort.wasm.min.mjs',
  './src/chords.js',
  './src/cqt.js',
  './src/fft.js',
  './src/plan.js',
  './src/diagrams.js',
  './assets/models/config.json',
  './assets/models/cqt-plan.bin',
  './assets/chords/guitar.json',
  './assets/chords/ukulele.json',
  './assets/beatjs/features.js',
  './assets/beatjs/model.js',
  './assets/beatjs/net.js',
  './assets/beatjs/dbn.js',
  './assets/beatjs/tracker.js',
  './assets/beatjs/downbeat_features.js',
  './assets/beatjs/downbeat_net.js',
  './assets/beatjs/downbeat_decode.js',
  './assets/soundtouch/constants.js',
  './assets/soundtouch/SoundTouchNode.js',
  './assets/soundtouch/soundtouch-processor.js',
  './assets/icons/icon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/apple-touch-icon.png',
  './assets/fonts/outfit-latin.woff2',
  './assets/fonts/rubik-latin.woff2',
];

const isHeavyAsset = (path) =>
  path.includes('/assets/models/') || path.includes('/assets/ort/') || path.includes('/assets/chords/') ||
  path.includes('/assets/beatjs/') || path.includes('/assets/soundtouch/') || path.includes('/assets/fonts/');

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // YouTube / Invidious / images go to the network

  if (isHeavyAsset(url.pathname)) {
    // cache-first for big static assets (models, wasm, diagram DBs)
    event.respondWith(
      caches.match(req).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      }),
    );
    return;
  }

  // network-first for app code / HTML so updates land immediately, falling back to cache offline
  event.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(req)),
  );
});
