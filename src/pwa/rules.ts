// Pure caching rules for the service worker (src/pwa/sw.ts). No DOM / SW globals
// here so they can be unit-tested (tests/pwa-rules.test.ts).

/** TTS audio GET route (served from R2, authenticated). Cached cache-first in a
 * bounded runtime cache. Align with the speech feature's route if it differs. */
export const AUDIO_PATH_PREFIX = '/api/audio/';

/** Max. entries per runtime cache (oldest are evicted first). Audio: today's
 * rounds of all languages are downloaded ahead for the offline mode (prompts,
 * answers, all multiple-choice options – a few hundred small clips). */
export const AUDIO_CACHE_MAX = 1500;
export const PAGES_CACHE_MAX = 40;

/** Offline fallback page (public/offline.html), always precached. */
export const OFFLINE_URL = '/offline.html';

/** Paths the SW never touches (auth/session flows, OAuth, MCP, the SW itself). */
const BYPASS = [/^\/auth(\/|$)/, /^\/oauth(\/|$)/, /^\/mcp(\/|$)/, /^\/\.well-known\//, /^\/login$/, /^\/sw\.js$/];

/** Static, unauthenticated files from public/ that are cached alongside /_astro/*. */
const STATIC = [/^\/_astro\//, /^\/icon[\w-]*\.(png|svg)$/, /^\/offline\.html$/];

export type Strategy =
  /** Let the browser go to the network as if there were no SW. */
  | 'bypass'
  /** Hashed build assets + icons: cache-first. */
  | 'static'
  /** TTS audio: cache-first, bounded. */
  | 'audio'
  /** HTML navigations: network-first, cached copy / offline page as fallback. */
  | 'page'
  /** Page fetched by a script – Astro's ClientRouter loads the next page with
   * fetch() (Accept: *\/*, not a navigation): network-first into the same page
   * cache (HTML responses only), cached copy as fallback. No offline page: the
   * fetch fails and the router falls back to a real navigation. */
  | 'html';

export interface RequestInfo {
  method: string;
  url: string;
  /** Request.mode – 'navigate' for page loads. */
  mode?: string;
  /** Accept header. */
  accept?: string | null;
}

export const classify = (req: RequestInfo, origin: string): Strategy => {
  if (req.method !== 'GET') return 'bypass';
  const url = new URL(req.url);
  if (url.origin !== origin) return 'bypass';
  const path = url.pathname;
  if (BYPASS.some((r) => r.test(path))) return 'bypass';
  if (path.startsWith(AUDIO_PATH_PREFIX)) return 'audio';
  if (path.startsWith('/api/')) return 'bypass';
  if (STATIC.some((r) => r.test(path))) return 'static';
  if (req.mode === 'navigate' || (req.accept ?? '').includes('text/html')) return 'page';
  // Extension-less app path fetched without a specific Accept: ClientRouter page load.
  if (!/\.[a-z0-9]+$/i.test(path) && (!req.accept || req.accept === '*/*')) return 'html';
  return 'bypass';
};

export interface ResponseInfo {
  status: number;
  type?: string;
  redirected?: boolean;
  /** Final URL (after redirects). */
  url?: string;
  headers: { get(name: string): string | null };
}

/** May this response be put into a cache? Only complete, same-origin 200s that
 * don't set cookies, aren't marked no-store and didn't end up on the login page. */
export const cacheable = (res: ResponseInfo): boolean => {
  if (res.status !== 200) return false;
  if (res.type && res.type !== 'basic' && res.type !== 'default') return false;
  if (res.headers.get('set-cookie')) return false;
  if (/no-store/i.test(res.headers.get('cache-control') ?? '')) return false;
  if (res.redirected) return false;
  if (res.url && isLoginUrl(res.url)) return false;
  return true;
};

/** The session ended (logout, or a page load bounced to /login): cached pages
 * of the family must go. */
/** Only HTML pages go into the page cache (a script fetch may get anything). */
export const isHtml = (res: Pick<ResponseInfo, 'headers'>) => /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(res.headers.get('content-type') ?? '');

export const isLoginUrl = (url: string) => {
  try {
    return new URL(url).pathname === '/login';
  } catch {
    return false;
  }
};
export const isLogout = (req: RequestInfo, origin: string) => {
  const url = new URL(req.url);
  return url.origin === origin && url.pathname === '/auth/logout';
};

/** Keys to evict so that at most `max` remain (oldest first, insertion order). */
export const overflow = <T>(keys: readonly T[], max: number): T[] => (keys.length > max ? keys.slice(0, keys.length - max) : []);

/** Files of the client build that go into the precache. */
export const precacheable = (path: string) => /^\/_astro\/.+\.(js|css|woff2?|svg|png|webp)$/.test(path) || /^\/icon[\w-]*\.(png|svg)$/.test(path) || path === OFFLINE_URL;

/** The written test of a to-do (/k/<kid>/test?lang=…) redirects to today's test
 * (/k/<kid>/test/<id>). For the offline mode the test page is also stored under
 * the to-do's URL, so the to-do opens offline. Only this redirect: any other
 * (e.g. back to the kid page) is never stored under the requested URL. */
export const redirectAlias = (requestUrl: string, finalUrl: string): boolean => {
  try {
    const from = new URL(requestUrl);
    const to = new URL(finalUrl);
    return from.origin === to.origin && /^\/k\/[^/]+\/test$/.test(from.pathname) && /^\/[^/]+$/.test(to.pathname.slice(from.pathname.length)) && to.pathname.startsWith(from.pathname);
  } catch {
    return false;
  }
};
