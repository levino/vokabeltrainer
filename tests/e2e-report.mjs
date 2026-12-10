// "Problem melden" end-to-end (light) against a running dev server (npm run dev):
//   BASE_URL=http://localhost:4321 node tests/e2e-report.mjs [screenshot-dir]
// Uses /auth/dev-login (DEV_LOGIN=1) and the stubs (SPEECH_STUB=1: the voice
// note is "transcribed" and summarised by stubs). The microphone is
// Chromium's fake device, permission auto-granted.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const BASE = process.env.BASE_URL ?? 'http://localhost:4321';
const shots = process.argv[2];
const run = randomBytes(3).toString('hex');
const assert = (cond, msg) => {
  if (!cond) throw new Error(`✗ ${msg}`);
  console.log(`✓ ${msg}`);
};

const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const ctx = await browser.newContext({ ...devices['iPad (gen 7) landscape'], locale: 'de-DE', permissions: ['microphone'] });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.error('pageerror', e));
if (process.env.DEBUG) page.on('console', (m) => console.log('console', m.type(), m.text()));
const shot = async (name) => shots && page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

await page.goto(`${BASE}/auth/dev-login?as=report-${run}&next=/eltern`);
assert(page.url().endsWith('/eltern'), 'dev login');

// MCP token (OAuth with PKCE, consent in the browser) for the setup and the checks.
const redirect = 'http://localhost:9/callback';
const reg = await (
  await fetch(`${BASE}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'E2E report', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  })
).json();
const verifier = randomBytes(40).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
await page.goto(
  `${BASE}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's' })}`,
);
const [req] = await Promise.all([page.waitForRequest((r) => r.url().startsWith(redirect)), page.click('button[value=allow]').catch(() => {})]);
const tok = await (
  await fetch(`${BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: new URL(req.url()).searchParams.get('code'), code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect }),
  })
).json();
assert(tok.access_token, 'MCP access token');
let rpcId = 0;
const call = async (name, args = {}) => {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  let body = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream'))
    body = body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).at(-1);
  const r = JSON.parse(body);
  const text = r.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r.error);
  if (!r.result || r.result.isError) throw new Error(`✗ MCP tool ${name} failed: ${text}`);
  return text;
};

const kidName = `Rita${run}`;
const listName = `Französisch ${run}`;
await call('create_kid', { name: kidName });
await call('create_list', { name: listName, foreign_lang: 'fr' });
await call('add_vocab', { list: listName, items: [{ foreign: 'porter', native: 'tragen' }, { foreign: 'la maison', native: 'das Haus' }] });
await call('assign_list', { kid: kidName, list: listName, direction: 'to_native' });
const kidId = new RegExp(`${kidName} \\(id ([^)]+)\\)`).exec(await call('overview'))?.[1];
assert(kidId, 'setup via MCP');

// ── on the card: the button appears once learn.ts announces the card (vt:card)
await page.goto(`${BASE}/k/${kidId}/lernen?modus=schriftlich`);
// The round opens with a start screen (no card yet, so no button); start it.
await page.waitForSelector('#session-data[data-vt-init]', { state: 'attached' });
assert(await page.isHidden('#report-open'), 'no "Problem melden" button on the start screen');
await page.click('#start');
await page.waitForSelector('#report-open', { state: 'visible' });
assert(true, '"Problem melden" button is shown on the card');
await page.click('#reveal');
await page.click('#report-open');
await page.waitForSelector('#report-sheet[open]');
assert(await page.isVisible('text=Was ist los?'), 'sheet asks "Was ist los?"');
assert((await page.locator('.rs-cat').count()) === 5, 'five quick-pick categories');
assert(await page.isVisible('text=Sollen wir die Infos zu dieser Vokabel mitschicken?'), 'consent question is asked');
await page.click('.rs-cat[data-cat="tts"]');
assert(await page.isDisabled('#report-send'), 'send waits for the consent answer');
// Voice note: record a moment of the fake microphone, then stop by tapping.
await page.click('#report-mic');
await page.waitForSelector('#report-mic.on');
await page.waitForTimeout(1500);
// The button pulses while recording (never "stable" for Playwright): force the tap.
await page.locator('#report-mic.on').click({ force: true, timeout: 1000 }).catch(() => {});
await page.waitForFunction(() => !document.getElementById('report-mic')?.classList.contains('on'), null, { timeout: 35000 });
const voiceState = await page.textContent('#report-voice-state');
assert(voiceState.includes('Sprachnachricht aufgenommen'), `voice note recorded (${voiceState})`);
// Typing Space in the text field must not reach the learning screen's shortcuts.
await page.fill('#report-text', 'Das klingt wie porteur');
await page.press('#report-text', 'Space');
await page.click('[data-consent="yes"]');
await shot('r1-sheet');
const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith('/api/reports')), page.click('#report-send')]);
assert(res.status() === 200, `report accepted (${res.status()})`);
await page.waitForSelector('text=Danke! Wir schauen uns das an.');
assert(true, 'thank-you message');
await shot('r2-thanks');
await page.waitForSelector('#report-sheet', { state: 'hidden', timeout: 5000 });
assert(await page.isVisible('#answer-box'), 'back on the (revealed) card');

let list = await call('list_problem_reports');
assert(list.includes('[Stub] Wort falsch vorgelesen'), 'stored with the stub summary');
assert(list.includes('Das klingt wie porteur'), 'stored with the typed text');
assert(list.includes('(Stub)'), 'stored with the stub transcript of the voice note');
assert(list.includes('"foreign":"porter"') || list.includes('"foreign":"la maison"'), 'context includes the word (consent given)');
assert(list.includes('"appBuild"') && /\/api\/audio\/[\w-]+\/foreign\?v=/.test(list), 'context includes build id and the read-aloud clip URL');
assert(list.includes('Audio: /api/reports/'), 'voice note audio stored (consent given)');

// ── offline: queued and sent when the network is back
await ctx.setOffline(true);
await page.click('#report-open');
await page.waitForSelector('#report-sheet[open]');
await page.click('.rs-cat[data-cat="tech"]');
await page.fill('#report-text', `offline ${run}`);
await page.click('[data-consent="no"]');
await page.click('#report-send');
await page.waitForSelector('text=Gerade keine Verbindung');
assert((await page.evaluate(() => JSON.parse(localStorage.getItem('vt-report-outbox') ?? '[]').length)) === 1, 'offline report waits in the outbox');
await ctx.setOffline(false);
await page.evaluate(() => window.dispatchEvent(new Event('online')));
await page.waitForFunction(() => JSON.parse(localStorage.getItem('vt-report-outbox') ?? '[]').length === 0, null, { timeout: 15000 });
list = await call('list_problem_reports');
assert(list.includes(`offline ${run}`), 'queued report delivered after reconnect');
assert(/offline [0-9a-f]+\n\s+Nachstellen: Kein Kontext mitgeschickt\.\n\s+Kontext: nicht mitgeschickt/.test(list), 'no context without consent');

// ── oral round: a voice note borrows the microphone; the round listens again afterwards
await page.goto(`${BASE}/k/${kidId}/lernen?modus=muendlich`);
await page.waitForSelector('#session-data[data-vt-init]', { state: 'attached' });
await page.click('#start');
const listening = () => page.waitForFunction(() => document.getElementById('rec-dot')?.classList.contains('on'), null, { timeout: 8000 });
await listening();
await page.click('#report-open');
await page.waitForSelector('#report-sheet[open]');
await page.click('#report-mic');
await page.waitForSelector('#report-mic.on');
await page.waitForTimeout(1200);
await page.locator('#report-mic.on').click({ force: true, timeout: 1000 }).catch(() => {});
await page.waitForFunction(() => !document.getElementById('report-mic')?.classList.contains('on'), null, { timeout: 35000 });
await page.click('#report-cancel');
await page.waitForSelector('#report-sheet', { state: 'hidden', timeout: 5000 });
await listening();
assert((await page.evaluate(() => window.__vtMic().tracks.filter((t) => t === 'live').length)) === 1, 'the microphone stream is still open (one live track)');
await page.waitForTimeout(900); // the fake microphone beeps: something to hear
await page.click('#record');
await page.waitForFunction(() => !document.getElementById('verdict')?.hidden || document.getElementById('counter')?.textContent?.trim().startsWith('1 /'), null, { timeout: 10000 });
// Without a new recording the cancelled clip would be empty ("Ich habe nichts gehört").
assert(!(await page.isVisible('text=Ich habe nichts gehört')), 'the round listens again after the sheet is closed by a tap: the answer is checked');

const id = /• (\S+) ·/.exec(list)?.[1];
assert((await call('resolve_problem_report', { id, note: 'e2e' })).includes('erledigt'), 'resolve via MCP');

await browser.close();
console.log('report e2e: all good');
