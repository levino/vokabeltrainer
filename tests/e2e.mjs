// End-to-end walk-through against a running dev server (npm run dev):
//   BASE_URL=http://localhost:4321 node tests/e2e.mjs [screenshot-dir]
// Uses /auth/dev-login (DEV_LOGIN=1 in .dev.vars, localhost only) and the
// speech stubs (SPEECH_STUB=1: Azure STT/TTS and Claude's comment). The
// microphone is Chromium's fake device (a beep), permission auto-granted.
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
const shot = async (name) => shots && page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

await page.goto(`${BASE}/`);
assert(page.url().includes('/login'), 'unauthenticated visit redirects to /login');
await shot('01-login');
await page.goto(`${BASE}/auth/dev-login?as=e2e-${run}&next=/eltern`);
assert(page.url().endsWith('/eltern'), 'dev login lands in the parent area');

// Fresh family: the read-only parent area points to Claude for setup.
assert(await page.isVisible('text=Noch keine Kinder'), 'empty parent area shows the kids empty state');
assert(await page.isVisible('text=Lege das Kind Mia an'), 'empty state points to Claude/MCP');
assert(await page.isVisible(`text=${BASE}/mcp`), 'parent area shows the MCP connector URL');
await shot('02-parent-empty');

// MCP without a token is rejected with a pointer to the OAuth metadata.
const anon = await fetch(`${BASE}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
});
assert(anon.status === 401, `unauthenticated MCP request is rejected (${anon.status})`);
assert((anon.headers.get('www-authenticate') ?? '').includes('resource_metadata'), 'www-authenticate names resource_metadata');

// MCP OAuth: dynamic registration, consent in the browser, PKCE token.
const redirect = 'http://localhost:9/callback';
const reg = await (await fetch(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'E2E', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) })).json();
assert(reg.client_id, 'dynamic client registration returns a client_id');
const verifier = randomBytes(40).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
await page.goto(`${BASE}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1' })}`);
await shot('03-consent');
const [req] = await Promise.all([page.waitForRequest((r) => r.url().startsWith(redirect)), page.click('button[value=allow]').catch(() => {})]);
const cb = new URL(req.url());
assert(cb.searchParams.get('state') === 's1', 'consent redirects back with state');
const tokRes = await fetch(`${BASE}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: cb.searchParams.get('code'), code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect }) });
const tok = await tokRes.json().catch(() => ({}));
if (!tok.access_token) console.error('token response', tokRes.status, JSON.stringify(tok));
assert(tok.access_token, 'token endpoint issues an access token');

let rpcId = 0;
const rpc = async (method, params) => {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`✗ MCP ${method} → HTTP ${res.status}: ${body}`);
  // JSON mode normally; tolerate an SSE-framed answer as well.
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).at(-1);
    return JSON.parse(data);
  }
  return JSON.parse(body);
};
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
assert(init.result?.serverInfo, 'MCP initialize answers with serverInfo');
const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r.error);
  if (!r.result || r.result.isError) throw new Error(`✗ MCP tool ${name} failed: ${text}`);
  return text;
};

// Setup via MCP (the web UI is read-only).
const kidName = `Mia${run}`;
const listName = `Englisch Unit 1 ${run}`;
assert((await call('create_kid', { name: kidName, emoji: '🐼' })).includes(kidName), 'MCP create_kid');
assert((await call('create_list', { name: listName, foreign_lang: 'en' })).includes(listName), 'MCP create_list');
const added = await call('add_vocab', {
  list: listName,
  items: [
    { foreign: 'the dog', native: 'der Hund' },
    { foreign: 'the cat', native: 'die Katze' },
    { foreign: 'to run', native: 'rennen', example: 'I run fast.' },
    { foreign: 'the house', native: 'das Haus' },
  ],
});
assert(added.includes('4 Wörter'), `MCP add_vocab adds 4 words (${added})`);
await call('assign_list', { kid: kidName, list: listName, direction: 'to_native' });
assert(true, 'MCP assign_list (to_native)');
assert((await call('update_kid', { kid: kidName, algorithm: 'fsrs' })).includes('FSRS'), 'MCP update_kid switches to FSRS');

// Kid view
await page.goto(`${BASE}/`);
await shot('05-kid-picker');
await page.click(`a.kid:has-text("${kidName}")`);
assert(await page.isVisible('text=4 Karten warten'), 'kid home shows 4 waiting cards');
assert(await page.isVisible('a.go:has-text("Mündlich")'), 'kid home offers written and oral practice');
await shot('06-kid-home');
await page.click('a.go:has-text("Schriftlich")');
await page.waitForSelector('#prompt');
await shot('07-learn-prompt');
// Read-aloud goes through /api/audio/<lang>/<text> (Azure in production, stub clip here).
const [tts] = await Promise.all([page.waitForResponse((r) => r.url().includes('/api/audio/')), page.click('#speak-prompt')]);
assert([200, 206].includes(tts.status()) && (tts.headers()['content-type'] ?? '').startsWith('audio/'), `speaker plays a server clip (${tts.status()})`);
const again = await page.request.get(tts.url());
assert(again.headers()['x-audio-cache'] === 'hit', 'the clip is cached in R2');
assert((await page.locator('.grade').count()) === 2, 'written mode has only richtig / falsch');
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
// Gamification: the finished round is reported, the first badge is celebrated.
await page.waitForSelector('.vt-cel .badge[data-code="first-round"]', { timeout: 20000 });
assert(true, 'round celebration shows the new badge "Erste Runde"');
assert(/\+\d+ Punkte/.test(await page.textContent('#done .vt-sum')), 'done screen shows the points earned');
await page.waitForTimeout(700); // let the pop-in animation finish for the screenshot
await shot('09b-celebration');
await page.click('.vt-cel-ok');
assert(!(await page.isVisible('.vt-cel')), 'celebration closes with "Weiter"');
await page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 10000 });
assert(true, 'all answers were sent to the server');

await page.goto(`${BASE}/`);
await page.click(`a.kid:has-text("${kidName}")`);
assert(await page.isVisible('text=Für heute ist alles geschafft'), 'nothing left today');
assert(await page.isVisible('.kidstats >> text=Level 1'), 'kid home shows the level widget');
assert(await page.isVisible('.kidstats >> text=1 von 7 Tagen geübt'), 'kid home week view counts today (a whole round)');
assert(await page.isVisible('.kidstats >> text=Erste Runde'), 'kid home shows the newest badge');
await shot('09c-kid-home-stats');
await page.click('a:has-text("Meine Abzeichen")');
await page.waitForURL(/\/abzeichen$/);
assert(await page.isVisible('.badge.unlocked[data-code="first-round"] >> text=Erste Runde'), 'badges page lists the unlocked badge');
assert(await page.isVisible('.badge.locked[data-code="streak-7"]'), 'badges page shows locked badges with a hint');
assert(await page.isVisible('text=Punkte und Abzeichen bleiben dir immer'), 'badges page promises nothing is ever taken away');
await shot('09d-badges');
await page.goto(`${BASE}/`);
await page.click(`a.kid:has-text("${kidName}")`);
await page.click('a:has-text("Pauken (alle Wörter)")');
assert(await page.isVisible('text=Wie willst du üben?'), 'cramming asks for the practice mode first');
await page.click('a.mode-btn:has-text("Schriftlich")');
await page.waitForSelector('#prompt');
assert((await page.textContent('#counter')).trim() === '0 / 4', 'cram session contains all 4 words');


// Written test: photo of the sheet, read by the stub transcriber (TRANSCRIBE_STUB=1,
// localhost only), which "reads" the right answers with a typo in no. 1.
await page.goto(`${BASE}/`);
await page.click(`a.kid:has-text("${kidName}")`);
await page.click('button:has-text("Test schreiben")');
await page.waitForURL(/\/test\/[^/]+$/);
assert((await page.locator('.prompts li').count()) === 4, 'test shows 4 numbered prompts');
assert(await page.isVisible('text=mach ein Foto vom Zettel'), 'test explains paper + photo');
await shot('13-test-write');
const sheet = await ctx.newPage();
await sheet.setContent('<body style="background:#fff;font:28px cursive;padding:20px">1. Hund<br>2. Katze<br>3. rennen<br>4. Haus</body>');
const jpeg = await sheet.screenshot({ type: 'jpeg', quality: 80 });
await sheet.close();
await page.setInputFiles('#photo', { name: 'zettel.jpg', mimeType: 'image/jpeg', buffer: jpeg });
await page.waitForSelector('#review:not([hidden])');
assert((await page.locator('#results li').count()) === 4, 'all 4 answers come back graded');
const first = page.locator('#results li[data-n="1"]');
assert((await first.getAttribute('class')).includes('good'), 'the small typo in no. 1 still counts as right');
assert((await first.textContent()).includes('Richtig:'), 'the typo shows the correct spelling');
assert((await page.locator('#results li.good').count()) === 4, 'all 4 answers are right');
assert((await page.locator('#results li.hard').count()) === 0, 'no "fast" grade any more');
await shot('14-test-review');
await first.locator('button:has-text("doch falsch")').click();
assert((await page.locator('#results li.good').count()) === 3, 'the kid can overrule a grade');
await first.locator('button:has-text("war doch richtig")').click();
assert((await page.locator('#results li.good').count()) === 4, '… and back');
await page.click('#finish');
await page.waitForSelector('#done:not([hidden])');
assert((await page.textContent('#score')).trim() === '4 von 4 richtig', 'score after finishing');
await page.waitForSelector('.vt-cel .badge[data-code="perfect-test"]', { timeout: 10000 });
assert(true, 'perfect test is celebrated with its badge');
await page.click('.vt-cel-ok');
await shot('15-test-done');

// Without a photo: self-correction with the usual three buttons.
await page.goto(`${BASE}/`);
await page.click(`a.kid:has-text("${kidName}")`);
await page.click('button:has-text("Test schreiben")');
await page.waitForURL(/\/test\/[^/]+$/);
await page.click('#write .self-btn');
assert((await page.locator('#results li').first().locator('.grade-btns button').count()) === 2, 'self-correction: richtig / falsch only');
assert(await page.isVisible('#finish:disabled'), 'self-correction needs a grade for every answer');
const rows = page.locator('#results li');
for (let i = 0; i < 4; i++) await rows.nth(i).locator(`button[data-grade="${i === 0 ? 'again' : 'good'}"]`).click();
await page.click('#finish');
await page.waitForSelector('#done:not([hidden])');
assert((await page.textContent('#score')).trim() === '3 von 4 richtig', 'self-corrected test is saved');

// Oral mode: a French list learned German → French, so answers get pronunciation scores.
const frName = `Französisch ${run}`;
await call('create_list', { name: frName, foreign_lang: 'fr' });
await call('add_vocab', { list: frName, items: [{ foreign: 'le chien', native: 'der Hund' }, { foreign: 'la maison', native: 'das Haus' }] });
await call('assign_list', { kid: kidName, list: frName, direction: 'to_foreign' });
await page.goto(`${BASE}/`);
await page.click(`a.kid:has-text("${kidName}")`);
assert(await page.isVisible('text=2 Karten warten'), 'the two new French words are waiting');
await page.click('a.go:has-text("Mündlich")');
await page.waitForSelector('#record');
assert(await page.isVisible('text=Sag die Lösung auf Französisch'), 'oral mode asks to say the answer');
// The stub hears the expected answer; e2e picks its variant per request.
// weak (1st answer), normal (practice), silent + wrong (2nd card).
const variants = ['weak', '', 'silent', 'wrong'];
await page.route('**/api/speech?*', (route) => {
  const v = variants.shift();
  return route.continue({ url: v ? `${route.request().url()}&stub=${v}` : route.request().url() });
});
// The fake microphone beeps with pauses, so recording may also stop by
// itself (pause detection); otherwise the second tap stops it.
const say = async () => {
  await page.click('#record');
  await page.waitForSelector('#record.on');
  await page.waitForTimeout(700);
  await page.locator('#record.on').click({ force: true, timeout: 1000 }).catch(() => {});
};
// 1st card: right, one weak word → pronunciation shown, weak word marked, Claude's tip.
await say();
await page.waitForSelector('#answer-box:not([hidden])');
assert((await page.textContent('#verdict')).includes('Richtig'), 'spoken answer judged right');
assert(await page.isVisible('#pron'), 'pronunciation score is shown');
assert((await page.locator('#pron-words .w.bad').count()) === 1, 'the weak word is highlighted');
await page.waitForFunction(() => /„/.test(document.getElementById('comment')?.textContent ?? ''));
assert(true, 'a short AI comment follows for weak pronunciation');
await shot('16-oral-weak');
await page.click('#practice');
await page.waitForTimeout(700);
if ((await page.textContent('#practice')).includes('Fertig')) await page.click('#practice', { force: true, timeout: 1000 }).catch(() => {});
await page.waitForFunction(() => /ausgesprochen|Richtig gesagt|Übe noch/.test(document.getElementById('practice-result')?.textContent ?? ''));
assert(true, 'pronunciation practice of the foreign word');
await page.click('#next');
// 2nd card: nothing understood → retry offered; then wrong → comment, kid overrules.
await say();
await page.waitForSelector('#self-check:not([hidden])');
assert((await page.textContent('#hint')).includes('nichts verstanden'), 'nothing understood: retry or check yourself');
await say();
await page.waitForSelector('#answer-box:not([hidden])');
assert((await page.textContent('#verdict')).includes('Nicht ganz'), 'wrong spoken answer is judged wrong');
assert(!(await page.isVisible('#pron')), 'no pronunciation score for a wrong word');
await page.waitForFunction(() => (document.getElementById('comment')?.textContent ?? '').includes('Richtig ist'));
assert(true, 'AI comment names the right answer');
await shot('17-oral-wrong');
await page.click('#override');
assert((await page.textContent('#verdict')).includes('Richtig'), 'kid can overrule: "war doch richtig"');
await page.click('#next');
await page.waitForSelector('#done:not([hidden])');
assert((await page.textContent('#done-text')).includes('2 Karten geschafft'), 'oral round finished');
await page.unroute('**/api/speech?*');

// Read-only parent area reflects what Claude set up and the kid learned.
const noForms = async (what) => {
  const forms = await page.locator('form:not([action="/auth/logout"])').count();
  assert(forms === 0, `${what} has no forms (read-only)`);
};
await page.goto(`${BASE}/eltern`);
assert(await page.isVisible(`a.kidcard:has-text("${kidName}")`), '/eltern lists the kid');
assert(await page.isVisible(`a:has-text("${listName}")`), '/eltern lists the list');
await noForms('/eltern');
await shot('10-parent-overview');
await page.click(`a.kidcard:has-text("${kidName}")`);
assert(page.url().includes('/eltern/kind/'), 'kid detail page opens');
assert(await page.isVisible(`td:has-text("${listName}")`), 'kid page shows the assigned list');
assert(await page.isVisible('td:has-text("4/4")'), 'kid page shows 4/4 cards seen');
assert(await page.isVisible('text=Fremdsprache → Deutsch'), 'kid page shows the direction');
assert(await page.isVisible('text=Lernmethode: FSRS'), 'kid page shows the method');
assert(await page.isVisible('td:has-text("4 von 4")'), 'kid page lists the photo test');
assert(await page.isVisible('td:has-text("3 von 4")'), 'kid page lists the self-corrected test');
assert(await page.isVisible('text=Punkte & Abzeichen'), 'kid page shows points and badges');
assert(await page.isVisible('td:has-text("Perfekter Test")'), 'kid page lists unlocked badges');
assert(await page.isVisible('text=Letzte 7 Tage'), 'kid page shows the last 7 days');
await noForms('kid page');
await shot('11-kid-progress');
await page.click(`a:has-text("${listName}")`);
assert(page.url().includes('/eltern/liste/'), 'list detail page opens');
assert((await page.locator('tbody tr').count()) === 4, 'list page shows 4 words');
assert(await page.isVisible('text=I run fast.'), 'list page shows the example sentence');
assert(await page.isVisible(`a:has-text("${kidName}")`), 'list page shows which kid learns it');
await noForms('list page');
await shot('12-list');
await page.goto(`${BASE}/eltern/familie`);
assert(await page.isVisible(`text=claude mcp add --transport http vokabeln ${BASE}/mcp`), 'family page shows MCP instructions');
assert((await page.locator('form[action="/auth/logout"]').count()) === 1, 'family page keeps the logout button');
await noForms('family page');
const pin = await page.request.get(`${BASE}/eltern/pin`, { maxRedirects: 0 });
assert(pin.status() === 404, `PIN page is gone (${pin.status()})`);

const overview = await call('overview', {});
assert(overview.includes(kidName), 'MCP overview sees the kid');
const prog = await call('kid_progress', { kid: kidName });
assert(prog.includes('4/4 Karten gesehen'), 'MCP progress reflects the learning session');
assert(prog.includes('Letzte Tests:') && prog.includes('3 von 4 richtig'), 'MCP progress lists the tests');
assert(/Level \d+ .* Punkte/.test(prog) && prog.includes('Erste Runde') && prog.includes('Wochenziel:'), 'MCP progress shows level, points, badges and weekly goal');

await browser.close();
console.log('All e2e checks passed.');
