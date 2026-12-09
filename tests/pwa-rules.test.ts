import { describe, expect, it } from 'vitest';
import { GET } from '../src/pages/manifest.webmanifest';
import { AUDIO_PATH_PREFIX, cacheable, classify, isHtml, isLoginUrl, isLogout, overflow, precacheable, redirectAlias } from '../src/pwa/rules';

const O = 'https://vt.example';
const get = (path: string, extra: { mode?: string; accept?: string } = {}) => classify({ method: 'GET', url: O + path, ...extra }, O);
const nav = (path: string) => get(path, { mode: 'navigate', accept: 'text/html,application/xhtml+xml' });

describe('classify', () => {
  it('never handles auth, OAuth, MCP, login or the SW itself', () => {
    for (const p of ['/auth/start', '/auth/callback?code=x', '/auth/logout', '/auth/dev-login', '/oauth/authorize?x=1', '/oauth/token', '/mcp', '/mcp/sse', '/.well-known/oauth-authorization-server', '/login', '/login?next=/eltern', '/sw.js'])
      expect(nav(p), p).toBe('bypass');
  });
  it('never handles non-GET requests (answers, tests, logout)', () => {
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH'])
      for (const p of ['/api/review', '/api/tests/1/finish', '/k/x/test', AUDIO_PATH_PREFIX + 'a.mp3']) expect(classify({ method: m, url: O + p, mode: 'cors' }, O)).toBe('bypass');
  });
  it('leaves API GETs alone except audio', () => {
    expect(get('/api/review')).toBe('bypass');
    expect(get('/api/tests/1/read')).toBe('bypass');
    expect(get(`${AUDIO_PATH_PREFIX}abc.mp3`)).toBe('audio');
    expect(get(`${AUDIO_PATH_PREFIX}v/123?lang=en`)).toBe('audio');
  });
  it('caches hashed assets and icons as static', () => {
    expect(get('/_astro/Layout.I0CJ3uO3.css')).toBe('static');
    expect(get('/_astro/learn.abc.js')).toBe('static');
    expect(get('/icon-maskable-512.png')).toBe('static');
    expect(get('/icon.svg')).toBe('static');
    expect(get('/offline.html')).toBe('static');
  });
  it('treats navigations as pages', () => {
    expect(nav('/')).toBe('page');
    expect(nav('/k/abc')).toBe('page');
    expect(nav('/k/abc/lernen?pauken=l1')).toBe('page');
    expect(nav('/eltern/kind/1')).toBe('page');
    expect(get('/eltern', { accept: 'text/html' })).toBe('page');
  });
  it("treats ClientRouter page fetches (Accept */*) as script-fetched pages", () => {
    expect(get('/k/abc', { mode: 'cors', accept: '*/*' })).toBe('html');
    expect(get('/k/abc/lernen?modus=schriftlich', { mode: 'cors' })).toBe('html');
    expect(get('/eltern', { mode: 'cors', accept: '*/*' })).toBe('html');
    expect(get('/api/review', { mode: 'cors', accept: '*/*' })).toBe('bypass');
    expect(get('/auth/logout', { mode: 'cors', accept: '*/*' })).toBe('bypass');
    expect(get('/k/abc', { mode: 'cors', accept: 'application/json' })).toBe('bypass');
  });
  it('recognises HTML responses', () => {
    expect(isHtml(res(200, { 'content-type': 'text/html; charset=utf-8' }))).toBe(true);
    expect(isHtml(res(200, { 'content-type': 'application/json' }))).toBe(false);
    expect(isHtml(res(200))).toBe(false);
  });
  it('ignores other origins and unknown subresources', () => {
    expect(classify({ method: 'GET', url: 'https://cdn.example/_astro/x.js' }, O)).toBe('bypass');
    expect(get('/manifest.webmanifest')).toBe('bypass');
    expect(get('/favicon.ico')).toBe('bypass');
  });
});

const res = (status: number, headers: Record<string, string> = {}, more: Partial<{ type: string; redirected: boolean; url: string }> = {}) => ({
  status,
  headers: new Headers(headers),
  ...more,
});

describe('cacheable', () => {
  it('accepts plain 200s', () => {
    expect(cacheable(res(200, { 'content-type': 'text/html' }, { type: 'basic', url: `${O}/k/a` }))).toBe(true);
  });
  it('rejects errors, partial content, redirects and opaque responses', () => {
    expect(cacheable(res(404))).toBe(false);
    expect(cacheable(res(500))).toBe(false);
    expect(cacheable(res(206))).toBe(false);
    expect(cacheable(res(200, {}, { redirected: true }))).toBe(false);
    expect(cacheable(res(0, {}, { type: 'opaqueredirect' }))).toBe(false);
    expect(cacheable(res(200, {}, { type: 'opaque' }))).toBe(false);
  });
  it('rejects responses that set cookies or forbid storing', () => {
    expect(cacheable(res(200, { 'set-cookie': 'vt=1' }))).toBe(false);
    expect(cacheable(res(200, { 'cache-control': 'private, no-store' }))).toBe(false);
  });
  it('rejects the login page', () => {
    expect(cacheable(res(200, {}, { url: `${O}/login?next=%2F` }))).toBe(false);
  });
});

describe('helpers', () => {
  it('detects logout and login', () => {
    expect(isLogout({ method: 'POST', url: `${O}/auth/logout` }, O)).toBe(true);
    expect(isLogout({ method: 'GET', url: `${O}/eltern` }, O)).toBe(false);
    expect(isLoginUrl(`${O}/login`)).toBe(true);
    expect(isLoginUrl('not a url')).toBe(false);
  });
  it('evicts the oldest entries beyond the limit', () => {
    expect(overflow([1, 2, 3, 4, 5], 3)).toEqual([1, 2]);
    expect(overflow([1, 2], 3)).toEqual([]);
  });
  it('precaches build assets, icons and the offline page only', () => {
    expect(precacheable('/_astro/a.B1.js')).toBe(true);
    expect(precacheable('/_astro/Layout.x.css')).toBe(true);
    expect(precacheable('/icon-192.png')).toBe(true);
    expect(precacheable('/offline.html')).toBe(true);
    expect(precacheable('/_headers')).toBe(false);
    expect(precacheable('/sw.js')).toBe(false);
    expect(precacheable('/_astro/x.js.map')).toBe(false);
  });
});

describe('manifest', () => {
  it('is installable: standalone, root scope, any + maskable icons', async () => {
    const r = await GET({} as never);
    expect(r.headers.get('content-type')).toContain('application/manifest+json');
    const m = (await r.json()) as { categories: string[]; icons: { sizes: string; purpose: string }[] };
    expect(m).toMatchObject({ name: 'Vokabeltrainer', start_url: '/', scope: '/', display: 'standalone', lang: 'de', orientation: 'any' });
    expect(m.categories).toContain('education');
    const icons = m.icons;
    for (const size of ['192x192', '512x512']) {
      expect(icons.some((i) => i.sizes === size && i.purpose === 'any')).toBe(true);
      expect(icons.some((i) => i.sizes === size && i.purpose === 'maskable')).toBe(true);
    }
  });
});

describe('redirectAlias (offline: the written test of a to-do)', () => {
  it('stores the test page under the to-do URL, nothing else', () => {
    expect(redirectAlias(`${O}/k/kid1/test?lang=fr`, `${O}/k/kid1/test/t123`)).toBe(true);
    expect(redirectAlias(`${O}/k/kid1/test?lang=fr`, `${O}/k/kid1`)).toBe(false);
    expect(redirectAlias(`${O}/k/kid1/test?lang=fr`, `${O}/k/kid2/test/t123`)).toBe(false);
    expect(redirectAlias(`${O}/k/kid1/test?lang=fr`, `${O}/k/kid1/test/t1/x`)).toBe(false);
    expect(redirectAlias(`${O}/k/kid1/lernen?lang=fr`, `${O}/k/kid1`)).toBe(false);
    expect(redirectAlias(`${O}/k/kid1/test`, 'https://evil.example/k/kid1/test/t1')).toBe(false);
  });
});
