// End-to-end walk-through against a running dev server (npm run dev):
//   BASE_URL=http://localhost:4321 node tests/e2e.mjs [screenshot-dir]
// Uses /auth/dev-login (DEV_LOGIN=1 in .dev.vars, localhost only).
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

const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['iPad (gen 7) landscape'], locale: 'de-DE' });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.error('pageerror', e));
const shot = async (name) => shots && page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

await page.goto(`${BASE}/`);
assert(page.url().includes('/login'), 'unauthenticated visit redirects to /login');
await shot('01-login');
await page.goto(`${BASE}/auth/dev-login?as=e2e-${run}&next=/eltern`);
assert(page.url().endsWith('/eltern'), 'dev login lands in the parent area');

// Kid and list
await page.fill('input[name=emoji]', '🐼');
await page.fill('form:has(input[value=create-kid]) input[name=name]', `Mia${run}`);
await page.click('form:has(input[value=create-kid]) button');
assert(await page.isVisible(`text=Mia${run} ist angelegt`), 'kid created');
await page.goto(`${BASE}/eltern`);
await page.fill('#ln', `Englisch Unit 1 ${run}`);
await page.selectOption('#fl', 'en');
await page.click('form:has(input[value=create-list]) button');
assert(page.url().includes('/eltern/liste/'), 'list created');
await page.fill('#f', 'the dog');
await page.fill('#n', 'der Hund');
await page.click('form#add button');
await page.click('summary');
await page.fill('textarea[name=lines]', 'the cat = die Katze\nto run ; rennen; I run fast.\nthe house - das Haus');
await page.click('form:has(input[value=bulk]) button');
assert(await page.isVisible('text=3 Wörter hinzugefügt'), 'bulk paste adds 3 words');
assert((await page.locator('tbody tr').count()) === 4, 'list shows 4 words');
await shot('03-list');

// Assign to kid
await page.goto(`${BASE}/eltern`);
await page.click(`a.kidcard:has-text("Mia${run}")`);
await page.selectOption('#ad', 'to_native');
await page.click('form:has(input[value=assign]) button');
assert(await page.isVisible('text=zugewiesen'), 'list assigned');
await page.click('label.method:has-text("FSRS")');
await page.click('form:has(input[value=save]) button');
assert(await page.isVisible('text=Gespeichert'), 'method switched to FSRS');
await shot('04-kid-settings');

// Kid view
await page.goto(`${BASE}/`);
await shot('05-kid-picker');
await page.click(`a.kid:has-text("Mia${run}")`);
assert(await page.isVisible('text=4 Karten warten'), 'kid home shows 4 waiting cards');
await shot('06-kid-home');
await page.click('a.go');
await page.waitForSelector('#prompt');
await shot('07-learn-prompt');
const seen = [];
for (let i = 0; i < 12 && !(await page.isVisible('#done')); i++) {
  const prompt = await page.textContent('#prompt');
  seen.push(prompt);
  await page.click('#reveal');
  if (i === 0) await shot('08-learn-revealed');
  // First card: not known → it must come back later in the session.
  await page.click(i === 0 ? '.grade.again' : '.grade.good');
}
assert(await page.isVisible('#done'), 'session finished');
assert(seen.length === 5 && seen[0] === seen[4] && seen[0] === 'the dog', `forgotten card repeated (${seen.join(', ')})`);
assert((await page.textContent('#done-text')).includes('3 davon gleich beim ersten Mal'), 'summary counts first-try answers');
await shot('09-done');
await page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 10000 });
assert(true, 'all answers were sent to the server');

await page.goto(`${BASE}/`);
await page.click(`a.kid:has-text("Mia${run}")`);
assert(await page.isVisible('text=Für heute ist alles geschafft'), 'nothing left today');
await page.click('a:has-text("Pauken (alle Wörter)")');
await page.waitForSelector('#prompt');
assert((await page.textContent('#counter')).trim() === '0 / 4', 'cram session contains all 4 words');

// Parent PIN
await page.goto(`${BASE}/eltern/familie`);
await page.fill('#pin', '4711');
await page.click('form:has(input[value=pin]) button');
await page.click('text=Elternbereich jetzt sperren');
await page.goto(`${BASE}/eltern`);
assert(page.url().includes('/eltern/pin'), 'parent area locked behind PIN');
await page.fill('input[name=pin]', '0000');
await page.click('button');
assert(await page.isVisible('text=Falsche PIN'), 'wrong PIN rejected');
await page.fill('input[name=pin]', '4711');
await page.click('button');
assert(page.url().endsWith('/eltern'), 'right PIN opens the parent area');

// MCP: dynamic registration, consent in the browser, PKCE token, tool call.
const redirect = 'http://localhost:9/callback';
const reg = await (await fetch(`${BASE}/oauth/register`, { method: 'POST', body: JSON.stringify({ client_name: 'E2E', redirect_uris: [redirect] }) })).json();
const verifier = randomBytes(40).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
await page.goto(`${BASE}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1' })}`);
await shot('10-consent');
const [req] = await Promise.all([page.waitForRequest((r) => r.url().startsWith(redirect)), page.click('button[value=allow]').catch(() => {})]);
const cb = new URL(req.url());
assert(cb.searchParams.get('state') === 's1', 'consent redirects back with state');
const tok = await (await fetch(`${BASE}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: cb.searchParams.get('code'), code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect }) })).json();
assert(tok.access_token, 'token endpoint issues an access token');
const rpc = async (method, params) =>
  (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
const overview = await rpc('tools/call', { name: 'overview', arguments: {} });
assert(overview.result.content[0].text.includes(`Mia${run}`), 'MCP overview sees the kid created in the UI');
const prog = await rpc('tools/call', { name: 'kid_progress', arguments: { kid: `Mia${run}` } });
assert(prog.result.content[0].text.includes('4/4 Karten gesehen'), 'MCP progress reflects the learning session');

await browser.close();
console.log('All e2e checks passed.');
