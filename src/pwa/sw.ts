// Service worker, bundled to /sw.js by src/pwa/integration.ts (build: into
// dist/client with the precache list; dev: served on the fly without precache).
// Rules: src/pwa/rules.ts.
import { AUDIO_CACHE_MAX, OFFLINE_URL, PAGES_CACHE_MAX, cacheable, classify, isHtml, isLoginUrl, isLogout, overflow, redirectAlias } from './rules';

declare const __SW_VERSION__: string;
declare const __SW_PRECACHE__: string[];

// Minimal SW typings (the project's TS lib is DOM, not WebWorker).
interface ExtendableEvent extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface FetchEvent extends ExtendableEvent {
  request: Request;
  preloadResponse: Promise<Response | undefined>;
  respondWith(r: Response | Promise<Response>): void;
}
interface MessageEventLike extends ExtendableEvent {
  data: unknown;
}
interface SWScope {
  location: Location;
  registration: ServiceWorkerRegistration & { navigationPreload?: { enable(): Promise<void> } };
  clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', fn: (e: ExtendableEvent) => void): void;
  addEventListener(type: 'fetch', fn: (e: FetchEvent) => void): void;
  addEventListener(type: 'message', fn: (e: MessageEventLike) => void): void;
}
const sw = self as unknown as SWScope;

const VERSION = __SW_VERSION__;
const STATIC = `vt-static-${VERSION}`;
const PAGES = `vt-pages-${VERSION}`;
// Audio doesn't depend on the app version: keep it across updates.
const AUDIO = 'vt-audio-v1';
const KEEP = new Set([STATIC, PAGES, AUDIO]);
const ORIGIN = sw.location.origin;

sw.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC);
      // The offline page is essential; the rest is best-effort. Cloudflare
      // redirects /offline.html → /offline; a redirected response can't answer
      // a navigation, so store a fresh copy of the body.
      const off = await fetch(OFFLINE_URL);
      if (!off.ok) throw new Error(`offline page: ${off.status}`);
      await cache.put(OFFLINE_URL, new Response(await off.blob(), { headers: { 'content-type': 'text/html; charset=utf-8' } }));
      await Promise.all(__SW_PRECACHE__.filter((u) => u !== OFFLINE_URL).map((u) => cache.add(u).catch(() => undefined)));
    })(),
  );
  // No skipWaiting here: an update waits until the user taps "neu laden"
  // (src/scripts/pwa.ts), so a running learning round isn't swapped mid-way.
});

sw.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith('vt-') && !KEEP.has(key)) await caches.delete(key);
      await sw.registration.navigationPreload?.enable().catch(() => undefined);
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener('message', (e) => {
  const type = (e.data as { type?: string } | null)?.type;
  if (type === 'SKIP_WAITING') void sw.skipWaiting();
  if (type === 'CLEAR_PAGES') e.waitUntil(caches.delete(PAGES));
});

const trim = async (name: string, max: number) => {
  const cache = await caches.open(name);
  for (const key of overflow(await cache.keys(), max)) await cache.delete(key);
};

const put = async (name: string, req: Request, res: Response, max?: number) => {
  if (!cacheable(res)) return;
  const cache = await caches.open(name);
  await cache.put(req, res);
  if (max) await trim(name, max);
};

const cacheFirst = async (e: FetchEvent, name: string, max?: number) => {
  const hit = await caches.match(e.request);
  if (hit) return hit;
  const res = await fetch(e.request);
  e.waitUntil(put(name, e.request, res.clone(), max));
  return res;
};

const audio = async (e: FetchEvent) => {
  // <audio> sends Range requests; cache the full file under the plain URL.
  const key = new Request(e.request.url, { credentials: 'same-origin' });
  const hit = await caches.match(key, { cacheName: AUDIO });
  if (hit) return hit;
  const res = await fetch(e.request.headers.has('range') ? key : e.request);
  if (res.status === 200) e.waitUntil(put(AUDIO, key, res.clone(), AUDIO_CACHE_MAX));
  return res;
};

/** A page reached by a redirect (the written test of a to-do, rules.ts#redirectAlias):
 * stored under both URLs. A fresh Response, since a redirected one can't answer a navigation. */
const alias = async (from: string, to: string, res: Response) => {
  const body = await res.blob();
  const copy = () => new Response(body, { status: 200, headers: res.headers });
  await put(PAGES, new Request(from), copy());
  await put(PAGES, new Request(to), copy(), PAGES_CACHE_MAX);
};

/** Network-first page: a navigation, or (navigation = false) a ClientRouter
 * fetch of the next page – both share the page cache, keyed by URL. */
const page = async (e: FetchEvent, navigation = true) => {
  try {
    const res = (navigation && e.preloadResponse ? await e.preloadResponse.catch(() => undefined) : undefined) ?? (await fetch(e.request));
    if (isLoginUrl(res.url)) e.waitUntil(caches.delete(PAGES));
    else if (res.redirected && res.status === 200 && isHtml(res) && redirectAlias(e.request.url, res.url)) e.waitUntil(alias(e.request.url, res.url, res.clone()));
    else if (navigation || isHtml(res)) e.waitUntil(put(PAGES, new Request(e.request.url), res.clone(), PAGES_CACHE_MAX));
    return res;
  } catch {
    const cached = await caches.match(e.request.url, { cacheName: PAGES });
    if (cached) return cached;
    // A script fetch fails as usual (the router then navigates for real).
    if (!navigation) return Response.error();
    return (await caches.match(OFFLINE_URL)) ?? new Response('Offline', { status: 503 });
  }
};

sw.addEventListener('fetch', (e) => {
  const req = e.request;
  const info = { method: req.method, url: req.url, mode: req.mode, accept: req.headers.get('accept') };
  if (isLogout(info, ORIGIN)) {
    e.waitUntil(caches.delete(PAGES));
    return;
  }
  switch (classify(info, ORIGIN)) {
    case 'static':
      return e.respondWith(cacheFirst(e, STATIC));
    case 'audio':
      return e.respondWith(audio(e));
    case 'page':
      return e.respondWith(page(e));
    case 'html':
      return e.respondWith(page(e, false));
    default:
      // With navigation preload on, the browser has already sent this page
      // request; not answering it would make the browser send it a second
      // time. That double request redeemed the one-time OIDC code twice
      // (/auth/callback → 500). So bypassed navigations use the preload.
      if (req.mode === 'navigate') return e.respondWith(e.preloadResponse.catch(() => undefined).then((r) => r ?? fetch(req)));
      return;
  }
});
