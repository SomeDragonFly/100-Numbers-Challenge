// Lets the site open without signal. With signal, the newest files are always used,
// so uploading a new version to Cloudflare still shows up right away.
const SITE = 'n100-site', PHOTOS = 'n100-photos';
const FILES = ['./', 'style.css', 'app.js', 'config.js', 'manifest.webmanifest', 'icon-192.png',
  'vendor/supabase.js', 'vendor/qrcode.js', 'vendor/jsqr.js', 'vendor/leaflet.js', 'vendor/leaflet.css', 'vendor/tokyo-matcha.ttf',
  'vendor/fira-400.woff2', 'vendor/fira-600.woff2', 'vendor/fredoka-600.woff2', 'vendor/mitr-thai-500.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SITE)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

async function newest(request, key) {
  const cache = await caches.open(SITE), stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 5000);   // a very weak signal counts as none
  try {
    const fresh = await fetch(request.mode === 'navigate' ? request.url : request, { signal: stop.signal });
    if (fresh.ok) await cache.put(key, fresh.clone());
    return fresh;
  } catch (err) {
    const saved = await cache.match(key);
    if (saved) return saved;
    throw err;
  } finally { clearTimeout(timer); }
}
// Small board photos never change under the same name, so a saved copy is always right.
async function photo(request) {
  const cache = await caches.open(PHOTOS), saved = await cache.match(request.url);
  if (saved) return saved;
  const fresh = await fetch(request);
  if (fresh.ok && fresh.type !== 'opaque') {
    await cache.put(request.url, fresh.clone());
    const keys = await cache.keys();
    if (keys.length > 400) await Promise.all(keys.slice(0, keys.length - 400).map(k => cache.delete(k)));
  }
  return fresh;
}
self.addEventListener('fetch', e => {
  const { request } = e, url = new URL(request.url);
  if (request.method !== 'GET') return;
  if (/\/storage\/v1\/object\/public\/photos\/.*-thumb\.jpg$/.test(url.pathname)) return e.respondWith(photo(request));
  if (url.origin !== location.origin || /^\/(auth|rest|storage|realtime)\//.test(url.pathname)) return;
  // Invite links differ only after the "?", and all open the same page.
  e.respondWith(newest(request, request.mode === 'navigate' ? new URL('./', location).href : url.origin + url.pathname));
});
