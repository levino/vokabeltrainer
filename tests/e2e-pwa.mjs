// PWA end-to-end checks against a production-like build (service worker needs
// the built /_astro assets and public/_headers):
//   npm run build
//   npx wrangler d1 migrations apply DB --local
//   npx wrangler dev -c dist/server/wrangler.json --port 4601 --local-upstream localhost:4601 --persist-to .wrangler/state
//   BASE_URL=http://localhost:4601 node tests/e2e-pwa.mjs
// Uses /auth/dev-login (DEV_LOGIN=1 in .dev.vars, localhost only).
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const BASE = process.env.BASE_URL ?? 'http://localhost:4601';
const run = randomBytes(3).toString('hex');
const assert = (cond, msg) => {
  if (!cond) throw new Error(`✗ ${msg}`);
  console.log(`✓ ${msg}`);
};

// ───────────────────────── manifest, icons, sw.js headers ─────────────────────────
const mres = await fetch(`${BASE}/manifest.webmanifest`);
assert(mres.ok && (mres.headers.get('content-type') ?? '').includes('application/manifest+json'), 'manifest is served as application/manifest+json');
const manifest = await mres.json();
assert(manifest.name === 'Vokabeltrainer' && manifest.short_name && manifest.lang === 'de', 'manifest has name, short_name, lang');
assert(manifest.start_url === '/' && manifest.scope === '/' && manifest.display === 'standalone', 'manifest: start_url/scope "/" and standalone');
assert(/^#[0-9a-f]{6}$/i.test(manifest.theme_color) && /^#[0-9a-f]{6}$/i.test(manifest.background_color), 'manifest has theme/background colors');
for (const icon of manifest.icons) {
  const r = await fetch(new URL(icon.src, BASE));
  const buf = Buffer.from(await r.arrayBuffer());
  assert(r.ok && (r.headers.get('content-type') ?? '').startsWith(icon.type.split(';')[0]), `icon ${icon.src} reachable (${icon.type})`);
  if (icon.type === 'image/png') {
    const [w, h] = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
    assert(icon.sizes === `${w}x${h}`, `icon ${icon.src} is really ${icon.sizes}`);
  }
}
for (const purpose of ['any', 'maskable'])
  for (const size of ['192x192', '512x512'])
    assert(manifest.icons.some((i) => i.sizes === size && (i.purpose ?? 'any').split(' ').includes(purpose)), `manifest has a ${purpose} ${size} icon`);
const swRes = await fetch(`${BASE}/sw.js`);
assert(swRes.ok && /javascript/.test(swRes.headers.get('content-type') ?? ''), 'sw.js is served as JavaScript');
assert(/no-cache/.test(swRes.headers.get('cache-control') ?? ''), `sw.js has Cache-Control: no-cache (${swRes.headers.get('cache-control')})`);

// ─────────────────────── setup: parent + kid + list via MCP ───────────────────────
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['Pixel 7'], locale: 'de-DE', serviceWorkers: 'allow' });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.error('pageerror', e));
await page.goto(`${BASE}/auth/dev-login?as=pwa-${run}&next=/eltern`);
assert(page.url().endsWith('/eltern'), 'dev login lands in the parent area');

const redirect = 'http://localhost:9/callback';
const reg = await (await fetch(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'E2E PWA', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) })).json();
const verifier = randomBytes(40).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
await page.goto(`${BASE}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's' })}`);
const [req] = await Promise.all([page.waitForRequest((r) => r.url().startsWith(redirect)), page.click('button[value=allow]').catch(() => {})]);
const code = new URL(req.url()).searchParams.get('code');
const tok = await (await fetch(`${BASE}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect }) })).json();
let rpcId = 0;
const call = async (name, args) => {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.text();
  if (!res.ok || body.includes('"isError":true')) throw new Error(`✗ MCP ${name}: ${body}`);
};
const kidName = `Pia${run}`;
const listName = `PWA ${run}`;
await call('create_kid', { name: kidName, emoji: '🦊' });
await call('create_list', { name: listName, foreign_lang: 'en' });
await call('add_vocab', { list: listName, items: [{ foreign: 'the dog', native: 'der Hund' }, { foreign: 'the cat', native: 'die Katze' }, { foreign: 'the house', native: 'das Haus' }] });
await call('assign_list', { kid: kidName, list: listName, direction: 'to_native' });
assert(true, 'setup via MCP: kid with 3 words');

// ─────────────────────────── service worker registration ───────────────────────────
await page.goto(`${BASE}/`);
await page.evaluate(() => navigator.serviceWorker.ready);
if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload();
assert(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/sw.js')), 'service worker registers and controls the page');
assert(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope === `${location.origin}/`), 'service worker scope is the site root');
assert(await page.evaluate(async () => !!(await caches.match('/offline.html'))), 'offline page is precached');
assert(await page.evaluate(async () => (await caches.keys()).some((k) => k.startsWith('vt-static-'))), 'versioned static cache exists');

// Kid home + learning page visited online (→ in the page cache).
await page.click(`a.kid:has-text("${kidName}")`);
// Client-side navigation (ClientRouter): wait for the kid home itself.
await page.waitForSelector('#todos');
const kidUrl = page.url();
assert(await page.isVisible('.todos li[data-key="en:written"]'), 'kid home shows the written English to-do');
assert(await page.isVisible('#pwa-install') === false, 'install button stays hidden without beforeinstallprompt');
await page.click('.todos li[data-key="en:written"] a.todo-btn');
await page.waitForSelector('#session-data[data-vt-init]', { state: 'attached' });
await page.click('#start');
await page.waitForSelector('#prompt');

// ──────────────────────── offline: finish the round, then flush ────────────────────────
await ctx.setOffline(true);
for (let i = 0; i < 6 && !(await page.isVisible('#done')); i++) {
  await page.click('#reveal');
  await page.click('.grade.good');
}
assert(await page.isVisible('#done'), 'learning round can be finished offline');
const pending = await page.evaluate(() => JSON.parse(localStorage.getItem('vt-outbox') ?? '[]').length);
assert(pending === 3, `answers wait in the outbox while offline (${pending})`);
assert(await page.isVisible('#offline'), 'learning page shows the offline notice');

// Leave the round while still offline: the kid home comes from the page cache.
await page.goto(kidUrl);
assert(await page.isVisible(`text=${kidName}`), 'offline: visited kid home loads from cache');
await page.reload();
assert(await page.isVisible(`text=${kidName}`), 'offline: reload of a visited page shows its content');
await page.goto(`${BASE}/eltern/familie`);
assert(await page.isVisible('text=Du bist offline'), 'offline: unvisited page shows the offline page');
await page.goto(kidUrl);
await ctx.setOffline(false);
await page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 15000 });
assert(true, 'back online: the outbox is flushed from the kid home');
await page.waitForFunction(() => (localStorage.getItem('vt-rounds') ?? '[]') === '[]', null, { timeout: 15000 });
assert(true, 'back online: the round finished offline is booked from the kid home');
await page.goto(kidUrl);
assert(await page.isVisible('.todos li[data-key="en:written"].done'), 'server received the offline answers and the round');

// ──────────────────────────── never cached: auth & API ────────────────────────────
const cached = await page.evaluate(async () => {
  const urls = [];
  for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) urls.push(`${name} ${new URL(r.url).pathname}`);
  return urls;
});
assert(cached.some((u) => u.includes('vt-pages-') && u.includes('/k/')), 'visited pages are in the page cache');
const bad = cached.filter((u) => /\s\/(auth|oauth|mcp|login|api\/(?!audio\/))/.test(u) || u.endsWith(' /sw.js'));
assert(bad.length === 0, `no auth / OAuth / MCP / login / API responses cached (${bad.join(', ') || 'none'})`);

// Logout drops the cached family pages.
await page.goto(`${BASE}/eltern/familie`);
await page.click('form[action="/auth/logout"] button');
await page.waitForURL(/\/login/);
await page.waitForFunction(async () => {
  for (const name of await caches.keys()) if (name.startsWith('vt-pages-') && (await (await caches.open(name)).keys()).length) return false;
  return true;
}, null, { timeout: 5000 });
assert(true, 'logout clears the page cache');
await page.reload();
const after = await page.evaluate(async () => {
  const urls = [];
  for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) urls.push(new URL(r.url).pathname);
  return urls;
});
assert(!after.some((u) => /^\/(login|auth\/)/.test(u)), 'login page and auth redirects are not cached');

// ────────────────────────────────── install UX ──────────────────────────────────
{
  // Android/desktop Chrome: button appears on beforeinstallprompt and calls prompt().
  const p = await ctx.newPage();
  await p.goto(`${BASE}/auth/dev-login?as=pwa-${run}&next=/eltern`);
  assert(await p.isHidden('#pwa-install'), 'install button hidden until the browser offers installation');
  await p.evaluate(() => {
    const e = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(e, { prompt: async () => void (window.__prompted = true), userChoice: Promise.resolve({ outcome: 'accepted' }) });
    window.dispatchEvent(e);
  });
  assert(await p.isVisible('#pwa-install-btn'), 'beforeinstallprompt shows "App installieren"');
  await p.click('#pwa-install-btn');
  await p.waitForFunction(() => window.__prompted === true);
  assert(await p.isHidden('#pwa-install'), 'install prompt is shown and the button disappears');
  await p.close();

  // iOS Safari: hint "Teilen → Zum Home-Bildschirm".
  const ios = await browser.newContext({ ...devices['iPhone 13'], locale: 'de-DE' });
  const ip = await ios.newPage();
  await ip.goto(`${BASE}/auth/dev-login?as=pwa-${run}&next=/eltern`);
  assert(await ip.isVisible('#pwa-install-btn'), 'iOS: install button visible');
  await ip.click('#pwa-install-btn');
  assert(await ip.isVisible('text=Zum Home-Bildschirm'), 'iOS: hint explains Teilen → Zum Home-Bildschirm');
  await ios.close();

  // Standalone (installed app): no button.
  const sa = await browser.newContext({ ...devices['iPhone 13'], locale: 'de-DE' });
  await sa.addInitScript(() => Object.defineProperty(navigator, 'standalone', { get: () => true }));
  const sp = await sa.newPage();
  await sp.goto(`${BASE}/auth/dev-login?as=pwa-${run}&next=/eltern`);
  assert(await sp.isHidden('#pwa-install'), 'standalone: install button hidden');
  await sa.close();
}

// ─────────────── update flow (opt-in: PWA_SW_FILE=dist/client/sw.js) ───────────────
// Changes the served sw.js on disk, so only run it against a throwaway build.
if (process.env.PWA_SW_FILE) {
  const { appendFile, readFile, writeFile } = await import('node:fs/promises');
  const original = await readFile(process.env.PWA_SW_FILE, 'utf8');
  const p = await ctx.newPage();
  try {
    await p.goto(`${BASE}/auth/dev-login?as=pwa-${run}&next=/eltern`);
    await p.evaluate(() => navigator.serviceWorker.ready);
    await p.evaluate(async () => (await caches.open('vt-static-old')).put('/x', new Response('x')));
    await appendFile(process.env.PWA_SW_FILE, `\n// update ${run}\n`);
    await p.waitForTimeout(1500);
    await p.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.update());
    await p.waitForSelector('#pwa-update:not([hidden])', { timeout: 15000 });
    assert(await p.isVisible('text=Neue Version'), 'new SW → "Neue Version – neu laden" banner');
    await Promise.all([p.waitForEvent('load'), p.click('#pwa-update-btn')]);
    assert(await p.isHidden('#pwa-update'), 'tapping "neu laden" activates the new SW and reloads');
    assert(!(await p.evaluate(() => caches.has('vt-static-old'))), 'activation deletes outdated caches');
  } finally {
    await writeFile(process.env.PWA_SW_FILE, original);
    await p.close();
  }
}

await browser.close();
console.log('All PWA e2e checks passed.');
