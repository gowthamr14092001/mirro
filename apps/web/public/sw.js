// Lets an already visited board open without a network. Board data itself lives in IndexedDB.
const CACHE = 'mirro-shell-1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || /^\/(api|sync|healthz)/.test(url.pathname)) return;
  const page = e.request.mode === 'navigate';
  const key = page ? '/' : e.request;
  const fromNetwork = async () => {
    const res = await fetch(e.request);
    if (res.ok) (await caches.open(CACHE)).put(key, res.clone());
    return res;
  };
  // Hashed assets never change, so the cache is right. Pages come from the network when there is one.
  e.respondWith(url.pathname.startsWith('/assets/')
    ? caches.match(key).then((hit) => hit ?? fromNetwork())
    : fromNetwork().catch(async () => (await caches.match(key)) ?? Response.error()));
});
