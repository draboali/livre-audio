// Service worker : l'application fonctionne hors ligne après la première visite.
const VERSION = 'livre-audio-v3';
const CORE = [
  './',
  'index.html',
  'styles.css',
  'manifest.webmanifest',
  'js/app.js',
  'js/db.js',
  'js/readers.js',
  'js/text.js',
  'js/piper.js',
  'js/piper-worker.js',
  'js/deepgram.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
];
const LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(CORE);
    // Les bibliothèques externes : on essaie, sans bloquer l'installation.
    await Promise.all(LIBS.map(async (url) => {
      try {
        const res = await fetch(url, { mode: 'cors' });
        if (res.ok) await cache.put(url, res);
      } catch { /* hors ligne : elles seront mises en cache plus tard */ }
    }));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    // on ne touche pas au cache des voix naturelles (« voix-piper »)
    await Promise.all(keys.filter((k) => k.startsWith('livre-audio-') && k !== VERSION).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!url.protocol.startsWith('http')) return;
  // Voix naturelles : déjà gardées par le moteur de voix lui-même, pas de double stockage.
  if (url.hostname.endsWith('huggingface.co') || url.hostname.endsWith('hf.co') || (url.pathname.includes('/piper-wasm@') && !url.pathname.endsWith('.js'))) return;

  if (url.origin === self.location.origin) {
    // Fichiers de l'app : réseau d'abord (mises à jour), cache si hors ligne.
    event.respondWith((async () => {
      const cache = await caches.open(VERSION);
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch {
        return (await cache.match(req, { ignoreSearch: true }))
          || (req.mode === 'navigate' ? cache.match('index.html') : Response.error());
      }
    })());
    return;
  }

  // Bibliothèques et données OCR externes : cache d'abord (elles ne changent pas).
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok || res.type === 'opaque') cache.put(req, res.clone()).catch(() => {});
    return res;
  })());
});
