// Two jobs: keep the app usable offline, and add the headers that let the fast
// voice use several processor cores (GitHub Pages can't send them itself).
const CACHE = 'earmark-app-v2';
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', 'style.css', 'app.js', 'text.js', 'speech.js', 'voice-worker.js',
    'vendor/pdf/pdf.min.mjs', 'vendor/pdf/pdf.worker.min.mjs', 'vendor/ort.wasm.min.mjs', 'vendor/ort-wasm-simd-threaded.mjs', 'vendor/piper_phonemize.mjs'])));
});
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('earmark-app-') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

function isolate(res) {
  if (!res.status || res.status === 304) return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const vendor = url.pathname.includes('/vendor/') || url.pathname.includes('/fonts/');
    if (vendor) { const hit = await cache.match(e.request); if (hit) return isolate(hit); }
    try {
      const res = await fetch(e.request);
      // The voice worker keeps its own copy of the large .data file.
      if (res.status === 200 && !url.pathname.endsWith('.data')) cache.put(e.request, res.clone()).catch(() => {});
      return isolate(res);
    } catch (err) {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      if (hit) return isolate(hit);
      throw err;
    }
  })());
});
