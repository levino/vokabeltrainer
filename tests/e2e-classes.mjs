// End-to-end walk-through of classes and invite links against a running dev
// server (DEV_LOGIN=1 in .dev.vars, localhost only):
//   BASE_URL=http://localhost:4321 node tests/e2e-classes.mjs [screenshot-dir]
// Parent A creates a class and an invite link via MCP; parent B opens the link
// logged out, logs in, lands in the class, assigns a kid and the kid learns a
// class list.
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
const newParent = async () => {
  const ctx = await browser.newContext({ ...devices['iPad (gen 7) landscape'], locale: 'de-DE' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error('pageerror', e));
  return { ctx, page };
};
const shot = async (page, name) => shots && page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

/** MCP OAuth (dynamic registration, consent in the logged-in browser, PKCE) → tool caller. */
const connectMcp = async (page) => {
  const redirect = 'http://localhost:9/callback';
  const reg = await (
    await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'E2E', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
    })
  ).json();
  const verifier = randomBytes(40).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  await page.goto(
    `${BASE}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's' })}`,
  );
  const [req] = await Promise.all([page.waitForRequest((r) => r.url().startsWith(redirect)), page.click('button[value=allow]').catch(() => {})]);
  const code = new URL(req.url()).searchParams.get('code');
  const tok = await (
    await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect }),
    })
  ).json();
  if (!tok.access_token) throw new Error(`✗ no access token: ${JSON.stringify(tok)}`);
  let id = 0;
  return async (name, args = {}) => {
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`✗ MCP ${name} → HTTP ${res.status}: ${body}`);
    const json = (res.headers.get('content-type') ?? '').includes('text/event-stream')
      ? JSON.parse(body.split('\n').filter((l) => l.startsWith('data:')).at(-1).slice(5))
      : JSON.parse(body);
    const text = json.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(json.error);
    return { text, isError: !json.result || !!json.result.isError };
  };
};

// ── Parent A: class, class list, invite link (all via MCP) ──
const A = await newParent();
await A.page.goto(`${BASE}/auth/dev-login?as=klasseA-${run}&next=/eltern`);
const callA = await connectMcp(A.page);
const className = `5a Gruppe A ${run}`;
const listName = `Englisch Unit 4 ${run}`;
assert((await callA('create_class', { name: className, school: 'KGS' })).text.includes('Admin'), 'A creates a class');
const created = await callA('create_list', { name: listName, foreign_lang: 'en' });
assert(created.text.includes(`in der Klasse „${className}“`), 'create_list defaults to the only class');
await callA('add_vocab', {
  list: listName,
  items: [
    { foreign: 'the river', native: 'der Fluss' },
    { foreign: 'the bridge', native: 'die Brücke' },
    { foreign: 'to swim', native: 'schwimmen' },
  ],
});
const inv = await callA('create_invite', { kind: 'class', class: className, max_uses: 30 });
const inviteUrl = inv.text.match(/https?:\/\/\S+\/einladung\/\S+/)?.[0];
assert(inviteUrl?.startsWith(`${BASE}/einladung/`), `create_invite returns a link (${inviteUrl})`);
await A.page.goto(`${BASE}/eltern`);
assert(await A.page.isVisible(`text=${className}`), 'A sees the class in the parent area');
assert(await A.page.isVisible(`a:has-text("${listName}")`), 'A sees the class list in the parent area');

// ── Parent B: opens the link logged out, logs in, lands in the class ──
const B = await newParent();
await B.page.goto(inviteUrl);
assert(B.page.url().includes('/login'), 'logged-out visit of the invite link asks to log in');
assert(await B.page.isVisible('text=Du wurdest eingeladen'), 'login page mentions the invitation');
await shot(B.page, 'c01-login-invited');
// A fresh dev login without `next`: the token waits in the cookie.
await B.page.goto(`${BASE}/auth/dev-login?as=klasseB-${run}`);
assert(B.page.url() === inviteUrl, 'after login the invite link opens again');
assert(await B.page.isVisible(`h1:has-text("Willkommen in der Klasse ${className}")`), 'B sees the welcome page of the class');
assert(await B.page.isVisible(`a:has-text("${listName}")`), 'welcome page shows the class lists');
assert(await B.page.isVisible('text=Ihr habt noch kein Kind angelegt'), 'without kids it explains how to add one');
await shot(B.page, 'c02-welcome-no-kid');

const callB = await connectMcp(B.page);
await callB('create_kid', { name: `Ben${run}`, emoji: '🐼' });
const ovB = (await callB('overview')).text;
assert(ovB.includes(`Liste „${listName}“`), 'MCP overview of B shows the class list');
assert(!ovB.includes('klasseA'), 'B does not see who A is');
assert((await callB('delete_list', { list: listName })).isError, 'B may not delete A’s class list');

// Kid assignment on the landing page: the one allowed web write.
await B.page.goto(inviteUrl);
assert(await B.page.isVisible('h2:has-text("Ordne dein Kind der Klasse zu")'), 'landing page offers the kid assignment');
await shot(B.page, 'c03-welcome-assign');
await B.page.click('#assign-kids button[type=submit]');
// Forms are submitted client-side (ClientRouter): wait for the new page.
await B.page.waitForSelector(`text=Ben${run} ist jetzt in der Klasse. 1 Liste zum Lernen zugewiesen.`);
assert(true, 'kid joins the class and gets the lists');
assert(await B.page.isVisible(`text=🐼 Ben${run} ist in der Klasse`), 'kid is shown as member, form is gone');
await shot(B.page, 'c04-assigned');

// B's parent area: class, lists; no forms (read-only).
await B.page.goto(`${BASE}/eltern`);
assert(await B.page.isVisible(`a:has-text("${className}")`), 'B sees the class in the parent area');
assert(await B.page.isVisible('text=2 Familien · 1 Kinder'), 'class shows counts only');
assert((await B.page.locator('form:not([action="/auth/logout"])').count()) === 0, '/eltern stays read-only');
await B.page.click(`a:has-text("${className}")`);
await B.page.waitForURL(/\/eltern\/klasse\//);
assert(true, 'class page opens');
assert(await B.page.isVisible(`text=🐼 Ben${run}`), 'class page lists our kid');
await shot(B.page, 'c05-class-page');
await B.page.click(`a:has-text("${listName}")`);
await B.page.waitForSelector('text=Klassenliste von');
assert(true, 'list page marks the class list');
assert(await B.page.isVisible(`a:has-text("Ben${run}")`), 'list page shows our kid learning it');

// The kid learns the class list.
await B.page.goto(`${BASE}/`);
await B.page.click(`a.kid:has-text("Ben${run}")`);
await B.page.waitForSelector('#todos');
const todoB = B.page.locator('.todos li[data-key$=":written"] a.todo-btn');
assert((await todoB.count()) === 1, 'the class list brings its language onto "Heute zu tun"');
await todoB.click();
await B.page.waitForSelector('#session-data[data-vt-init]', { state: 'attached' });
await B.page.click('#start');
await B.page.waitForSelector('#prompt');
assert(/^0 \/ [1-9]/.test((await B.page.textContent('#counter')).trim()), 'the round has the class list words');
for (let i = 0; i < 10 && !(await B.page.isVisible('#done')); i++) {
  await B.page.click('#reveal');
  await B.page.click('.grade.good');
}
assert(await B.page.isVisible('#done'), 'kid finished the class list session');
await B.page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 10000 });
const progB = (await callB('kid_progress', { kid: `Ben${run}` })).text;
const lineB = progB.split('\n').find((l) => l.includes(`„${listName}“`)) ?? '';
const [, cardsB, newB] = lineB.match(/(\d+) Wörter: .* Noch nicht dran: (\d+)/) ?? [];
assert(cardsB && Number(newB) < Number(cardsB), `B's progress counts the class list (${lineB})`);

// A class test (set by A on the class list) shows up for B's kid, with B's kid's readiness.
const examDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(Date.now() + 5 * 86400000);
const examText = (await callA('create_exam', { name: `Klassentest ${run}`, date: examDate, list: listName })).text;
assert(examText.includes('für die ganze Klasse'), 'MCP create_exam on a class list makes a class test');
await B.page.goto(`${BASE}/`);
await B.page.click(`a.kid:has-text("Ben${run}")`);
await B.page.waitForSelector('#todos');
assert((await B.page.locator('.card.exam').textContent()).includes(`Klassentest ${run}`), 'B’s kid sees the class test with a countdown');
assert((await callB('delete_exam', { exam: `Klassentest ${run}`, confirm: true })).isError, 'B may not delete A’s class test');

// Progress stays private: A's family has no kid learning it, A sees counts only.
const listedA = (await callA('list_classes')).text;
assert(listedA.includes('2 Familien · 1 Kinder') && !listedA.includes(`Ben${run}`), 'A sees counts, not B’s kid');
await A.page.goto(`${BASE}/eltern/familie`);
assert(await A.page.isVisible(`tr.invite:has-text("Klasse ${className}")`), 'A sees the invite link status');
assert(await A.page.isVisible('tr.invite:has-text("1 von 30")'), 'invite shows 1 of 30 uses');
const invites = (await callA('list_invites')).text;
await callA('revoke_invite', { id: invites.match(/\[id ([^\]]+)\]/)[1] });
const C = await newParent();
await C.page.goto(`${BASE}/auth/dev-login?as=klasseC-${run}&next=${encodeURIComponent(new URL(inviteUrl).pathname)}`);
assert(await C.page.isVisible('text=wurde zurückgezogen'), 'a revoked link is refused');

await browser.close();
console.log('All class e2e checks passed.');
