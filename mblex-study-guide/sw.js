/*
 * Service worker: makes the study guide open with no signal, and installable.
 *
 * Freshness first, so an update never hides behind an old copy:
 * - The page itself and every same-origin file: network first. The browser revalidates
 *   with the server each time (cheap when nothing changed) and the copy saved here is
 *   only used when the network fails or takes longer than a few seconds to answer.
 * - Pictures under data/images/ and diagrams under data/diagrams/ (the live site ships them as
 *   separate files, listed in assets.json by scripts/build.py): saved once in their own cache that survives new
 *   versions, served from it at once and revalidated in the background. Once the page has
 *   loaded it asks the worker to fetch any it doesn't have yet, so every diagram works offline.
 * - Google Fonts: served from the saved copy, refreshed in the background.
 * - Everything else (Google sign-in and Drive for sync, the GitHub API) is not touched.
 * The page (assets/js/pwa.js) also compares its build with deploy.json and offers a
 * reload when the live site is newer. VERSION is stamped by scripts/build.py; a new
 * version replaces this worker at once and deletes the old saved copies.
 */
const VERSION = 'f108da022d74';
const CACHE = 'mblex-' + VERSION, FONTS = 'mblex-fonts', IMG = 'mblex-img';
const CORE = ['./', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const WAIT = 4000; // ms to wait for the network before showing the saved copy

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(CORE.map(u => fetch(new Request(u, { cache: 'reload' }))
    .then(r => r.ok ? c.put(u, r) : null).catch(() => null)))));
});
// fill the picture cache in the background, a few at a time; drop pictures the site no longer lists
async function warmImages() {
  const list = await fetch('assets.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null);
  if (!Array.isArray(list)) return;
  const c = await caches.open(IMG), want = new Set(list.map(u => new URL(u, scope()).href));
  for (const req of await c.keys()) if (!want.has(req.url)) await c.delete(req);
  const todo = [];
  for (const u of want) if (!(await c.match(u))) todo.push(u);
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(u => fetch(u).then(r => r.ok ? c.put(u, r) : null).catch(() => null)));
  }
}
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('mblex-') && k !== CACHE && k !== FONTS && k !== IMG).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// the page asks for this once it has loaded (assets/js/pwa.js), so it never competes with the page itself
// only this site's own pages can reach a worker, but check anyway: the sender must be a page of this origin
self.addEventListener('message', e => {
  const from = e.source && e.source.url ? new URL(e.source.url).origin : e.origin;
  if (from === location.origin && e.data === 'warm-images') e.waitUntil(warmImages());
});

const scope = () => new URL(self.registration.scope);
// the page is saved under one key, whatever ?query or index.html spelling opened it
const keyOf = req => { const u = new URL(req.url); if (req.mode === 'navigate') { u.search = ''; u.hash = ''; if (u.pathname.endsWith('/index.html')) u.pathname = u.pathname.slice(0, -10); } return u.href; };

async function networkFirst(e) {
  const req = e.request, key = keyOf(req), c = await caches.open(CACHE);
  // ?fresh=… comes from the page's "Reload" button: always wait for the network then
  const patient = req.mode === 'navigate' && new URL(req.url).searchParams.has('fresh');
  const net = fetch(req, req.mode === 'navigate' ? { cache: 'no-cache' } : undefined).then(r => {
    if (r.ok && (r.type === 'basic' || r.type === 'default')) { const copy = r.clone(); e.waitUntil(c.put(key, copy)); }
    return r;
  });
  const saved = c.match(key);
  try {
    if (patient || !(await saved)) return await net;
    let t; const late = new Promise(res => { t = setTimeout(res, WAIT, null); });
    const r = await Promise.race([net.catch(() => null), late]); clearTimeout(t);
    if (r) return r;
    e.waitUntil(net.catch(() => null)); // slow network: show the saved copy now, keep the fresh one for next time
    return (await saved) || net;
  } catch (err) {
    return (await saved) || (req.mode === 'navigate' && await c.match(new URL('./', scope()).href)) || Response.error();
  }
}
async function image(e) {
  const c = await caches.open(IMG), key = new URL(e.request.url).href, hit = await c.match(key);
  const net = fetch(e.request).then(r => { if (r.ok && r.type === 'basic') e.waitUntil(c.put(key, r.clone())); return r; });
  if (hit) { e.waitUntil(net.catch(() => null)); return hit; }
  return net;
}
async function fonts(e) {
  const c = await caches.open(FONTS), hit = await c.match(e.request);
  const net = fetch(e.request).then(r => { if (r.ok || r.type === 'opaque') e.waitUntil(c.put(e.request, r.clone())); return r; });
  if (hit) { e.waitUntil(net.catch(() => null)); return hit; }
  return net;
}

self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') { e.respondWith(fonts(e)); return; }
  if (u.origin !== location.origin || !u.href.startsWith(scope().href)) return;
  // the deploy record is the update check itself, and the agent dashboard has its own live data: never serve those saved
  if (u.pathname.endsWith('/deploy.json') || u.pathname.includes('/agents/')) return;
  if (u.pathname.includes('/data/images/') || u.pathname.includes('/data/diagrams/')) { e.respondWith(image(e)); return; }
  e.respondWith(networkFirst(e));
});
