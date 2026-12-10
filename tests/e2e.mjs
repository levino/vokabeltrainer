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
assert(await page.isVisible('a:has-text("Kind anlegen")'), 'empty state links to creating a kid');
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

// Pages change client-side (ClientRouter): wait for the new page, not for a load event.
// The learning script is ready once it marked its data (src/scripts/page.ts).
const startRound = async (p) => {
  await p.waitForSelector('#session-data[data-vt-init]', { state: 'attached' });
  await p.click('#start');
};
const openKid = async () => {
  await page.click(`a.kid:has-text("${kidName}")`);
  await page.waitForSelector('#todos');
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

// Kid view: "Heute zu tun" has English, written and spoken (one item per language × style).
await page.goto(`${BASE}/`);
await shot('05-kid-picker');
await openKid();
assert(await page.isVisible('h2:has-text("Heute zu tun")'), 'kid home shows today\'s to-dos');
const todoWritten = page.locator('.todos li[data-key="en:written"]');
const todoOral = page.locator('.todos li[data-key="en:oral"]');
assert((await todoWritten.count()) === 1 && (await todoOral.count()) === 1, 'one to-do per style for English');
assert((await todoWritten.textContent()).includes('Englisch schriftlich'), 'the to-do names language and style');
assert((await todoWritten.textContent()).includes('Noch nicht angefangen'), 'the to-do nudges to start');
assert(!(await page.isVisible('text=Pauken')), 'no "Pauken" anywhere');
assert((await page.locator('details.more form.pick').count()) === 1, 'kid home offers its own package (language/list/direction/style)');
await page.waitForTimeout(800); // view transition (kid emoji morph) settles
await shot('06-kid-home');
await todoWritten.locator('a.todo-btn').click();
await page.waitForSelector('#start');
assert(page.url().includes('modus=schriftlich') && page.url().includes('lang=en'), 'the to-do starts a written English round');
await shot('06b-learn-intro');
await startRound(page);
await page.waitForSelector('#prompt');
assert((await page.textContent('#counter')).trim() === '0 / 4', 'the round contains the 4 new words');
await shot('07-learn-prompt');
// Read-aloud goes through /api/audio/<vocabId>/<side> (spoken text stored in D1) (Azure in production, stub clip here).
const [tts] = await Promise.all([page.waitForResponse((r) => r.url().includes('/api/audio/')), page.click('#speak-prompt')]);
assert([200, 206].includes(tts.status()) && (tts.headers()['content-type'] ?? '').startsWith('audio/'), `speaker plays a server clip (${tts.status()})`);
const again = await page.request.get(tts.url());
assert(again.headers()['x-audio-cache'] === 'hit', 'the clip is cached in R2');
assert((await page.locator('.grade').count()) === 2, 'written mode has only richtig / falsch');
assert((await page.evaluate(() => window.__vtMic?.().tracks.length ?? 0)) === 0, 'written mode never opens the microphone');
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
assert(!(await page.textContent('.vt-cel')).includes('Punkte') && !(await page.isVisible('#done .vt-sum')), 'kids see the badge as a surprise, without points');
await page.waitForTimeout(700); // let the pop-in animation finish for the screenshot
await shot('09b-celebration');
await page.click('.vt-cel-ok');
assert(!(await page.isVisible('.vt-cel')), 'celebration closes with "Weiter"');
await page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 10000 });
assert(true, 'all answers and the finished round were sent to the server');
// Regression: the answers of a normal round reach the schedule (mode learn → card_state).
const afterRound = await call('kid_progress', { kid: kidName });
assert(/Wörter: Sitzt: 0, Fast sicher: 0, Wird geübt: [1-9]\d*, Noch nicht dran: 0/.test(afterRound), `answers created FSRS card states (${afterRound.split('\n').find((l) => l.includes('Wird geübt:'))})`);
assert(afterRound.includes('Heute zu tun: 1 von 2 erledigt') && afterRound.includes('✅ Englisch schriftlich'), 'MCP progress shows the written to-do as done');

await page.click('#done a:has-text("Fertig")');
await page.waitForURL(new RegExp(`/k/[^/]+$`));
await page.waitForSelector('.todos li[data-key="en:written"].done');
assert(true, 'the written to-do is checked off');
assert((await page.locator('.todos li.done').count()) === 1, 'only the written to-do is done');
assert(!(await page.isVisible('text=Alles geschafft für heute!')), 'the spoken round is still open');

// Free package: nothing is due → an Extra-Runde with the words already seen.
await page.click('button.size:has-text("10 Wörter")');
await page.waitForSelector('#start');
assert(page.url().includes('n=10'), 'package size goes into the URL');
await startRound(page);
await page.waitForSelector('#prompt');
assert((await page.textContent('#counter')).trim() === '0 / 4', 'extra round with the 4 seen words');
assert(await page.isVisible('#extra-badge'), 'cards are marked as Extra-Runde');
await shot('09b-extra-round');
for (let i = 0; i < 4; i++) {
  await page.click('#reveal');
  await page.click('.grade.good');
}
assert(await page.isVisible('#again-round'), 'a chosen package offers "Noch eine Runde"');
await page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 10000 });

// Exam: tag two words, set a test in 3 days (Berlin calendar).
const berlin = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(t);
const examDate = berlin(Date.now() + 3 * 86400000);
assert((await call('tag_vocab', { list: listName, words: ['the dog', 'the cat'], add: ['Seite 1'] })).includes('2 Wörter'), 'MCP tag_vocab');
const examName = `Unit 1 Test ${run}`;
assert((await call('create_exam', { kid: kidName, name: examName, date: examDate, list: listName, tags: ['Seite 1'] })).includes('2 Wörter'), 'MCP create_exam with a tag');
await page.goto(`${BASE}/`);
await openKid();
const examCard = page.locator('.card.exam');
assert((await examCard.textContent()).includes('noch 3 Tage'), 'kid home shows the exam with a countdown');
assert((await examCard.textContent()).includes('2 Wörter'), 'exam card shows the word count');
assert(await page.isVisible('.todos li[data-key="en:written"] .tag:has-text("Test am")'), 'the English to-dos are marked with the exam');
await shot('09c-exam-card');
await examCard.locator('a:has-text("Für den Test üben")').click();
await page.waitForSelector('a.mode-btn[data-modus="schriftlich"]');
assert(await page.isVisible('text=Wie willst du üben?'), 'the exam round asks for the style first');
await page.click('a.mode-btn[data-modus="schriftlich"]');
await startRound(page);
await page.waitForSelector('#prompt');
assert((await page.textContent('#counter')).trim() === '0 / 2', 'exam round has the 2 exam words');
for (let i = 0; i < 2; i++) {
  await page.click('#reveal');
  await page.click('.grade.good');
}
await page.waitForSelector('#exam-feedback:not([hidden])');
assert((await page.textContent('#exam-feedback')).includes('Super vorbereitet! Alle 2 Wörter'), 'readiness feedback after the exam round');
await shot('09d-exam-done');
await page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 10000 });
await page.goto(`${BASE}/`);
await openKid();
await page.locator('.card.exam button:has-text("Probetest")').click();
await page.waitForURL(/\/test\/[^/]+$/);
assert((await page.locator('.prompts li').count()) === 2, 'Probetest asks only the 2 exam words');


// Written test: photo of the sheet, read by the stub transcriber (TRANSCRIBE_STUB=1,
// localhost only), which "reads" the right answers with a typo in no. 1.
await page.goto(`${BASE}/`);
await openKid();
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
await openKid();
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
await openKid();
assert((await page.locator('.todos li[data-key^="fr:"]').count()) === 2, 'French gets its own two to-dos');
await page.locator('.todos li[data-key="fr:oral"] a.todo-btn').click();
await page.waitForSelector('#start');
assert(page.url().includes('modus=muendlich'), 'the spoken to-do starts an oral round');
// The stub hears the expected answer; e2e picks its variant per request.
// The round: 2 receptive introductions (French → German, never seen before),
// then both words German → French.
const variants = ['', '', 'yellow', '', 'silent', 'wrong'];
await page.route('**/api/speech?*', (route) => {
  const v = variants.shift();
  return route.continue({ url: v ? `${route.request().url()}&stub=${v}` : route.request().url() });
});
await startRound(page);
await page.waitForSelector('#record');
assert((await page.textContent('#counter')).trim() === '0 / 4', 'new words are introduced receptively first, then asked productively (4 cards)');
const firstPrompt = await page.textContent('#prompt');
assert(['le chien', 'la maison'].includes(firstPrompt), `a new word is first shown in French (${firstPrompt})`);
assert(await page.isVisible('text=Sag die Lösung auf Deutsch'), 'oral mode asks to say the answer');
// The microphone listens by itself as soon as the card is shown; "Prüfen" checks.
const listening = async () => page.waitForFunction(() => document.getElementById('rec-dot')?.classList.contains('on'), null, { timeout: 8000 });
const say = async () => {
  await listening();
  await page.waitForTimeout(900); // the fake microphone beeps: something to hear
  await page.click('#record');
};
const mic = () => page.evaluate(() => window.__vtMic());
// 1st card: right (German, not assessed) → "Richtig!" and on by itself.
await say();
await page.waitForSelector('#flash:not([hidden])');
assert(true, 'right answer: "Richtig!" flash');
await page.waitForFunction(() => document.getElementById('counter')?.textContent?.trim() === '1 / 4', null, { timeout: 5000 });
assert(true, 'right and green: next card by itself');
assert((await mic()).tracks.filter((t) => t === 'live').length === 1, 'one microphone stream stays open during the round');
// 2nd card: right as well.
await say();
await page.waitForFunction(() => document.getElementById('counter')?.textContent?.trim() === '2 / 4', null, { timeout: 5000 });
// 3rd card (German → French): right, but one word yellow → panel, tip, wait.
assert(['le chien', 'la maison'].includes(await page.textContent('#answer')), 'now asked German → French');
await say();
await page.waitForSelector('#answer-box:not([hidden])');
assert((await page.textContent('#verdict')).includes('Richtig'), 'spoken answer judged right');
assert(await page.isVisible('#pron'), 'pronunciation panel is shown');
assert((await page.getAttribute('#pron-light', 'class')).includes('yellow'), 'overall light is yellow');
assert((await page.textContent('#pron-score')).includes('74 von 100'), 'overall score is shown');
assert((await page.locator('#pron-words .w.weak').count()) === 1, 'the yellow word is marked');
await page.waitForFunction(() => /„|\w/.test((document.getElementById('comment')?.textContent ?? '').replace('💬 …', '')));
assert(true, 'a short tip follows for yellow pronunciation');
assert(await page.isVisible('#next'), 'not green: waits for "Weiter"');
await shot('16-oral-yellow');
// "Nochmal sprechen": pronunciation only, shows the improvement.
await page.click('#practice');
await page.waitForTimeout(900);
if ((await page.textContent('#practice')).includes('Fertig')) await page.click('#practice', { force: true, timeout: 1000 }).catch(() => {});
await page.waitForFunction(() => /Super/.test(document.getElementById('practice-result')?.textContent ?? ''), null, { timeout: 10000 });
assert((await page.textContent('#pron-delta')).includes('Besser! 74 → 92'), 'retry shows the improvement');
assert((await page.textContent('#verdict')).includes('Richtig'), 'the retry does not change the grade');
await page.click('#next');
// 4th card: nothing understood → listen again; then wrong → feedback, kid overrules.
await say();
await page.waitForSelector('#self-check:not([hidden])');
assert((await page.textContent('#hint')).includes('nichts verstanden'), 'nothing understood: say it again or check yourself');
await say();
await page.waitForSelector('#answer-box:not([hidden])');
assert((await page.textContent('#verdict')).includes('Nicht ganz'), 'wrong spoken answer is judged wrong');
assert(!(await page.isVisible('#pron')), 'no pronunciation score for a wrong word');
await page.waitForFunction(() => (document.getElementById('comment')?.textContent ?? '').includes('Richtig ist'));
assert(true, 'the comment names the right answer');
await shot('17-oral-wrong');
await page.click('#override');
assert((await page.textContent('#verdict')).includes('Richtig'), 'kid can overrule: "war doch richtig"');
await page.click('#next');
await page.waitForSelector('#done:not([hidden])');
assert((await page.textContent('#done-text')).includes('4 Karten geschafft'), 'oral round finished');
await page.unroute('**/api/speech?*');
assert((await mic()).tracks.every((t) => t === 'ended') && !(await mic()).context, 'round over: microphone and audio context released');
await page.waitForFunction(() => localStorage.getItem('vt-outbox') === '[]', null, { timeout: 10000 });
let frProgress = '';
for (let i = 0; i < 20 && !frProgress.includes('✅ Französisch mündlich'); i++) {
  if (i) await page.waitForTimeout(500);
  frProgress = await call('kid_progress', { kid: kidName });
}
assert(frProgress.includes('✅ Französisch mündlich'), 'the spoken French to-do is done');

// Leaving a round in the middle (client-side navigation) releases the microphone.
await page.goto(`${BASE}/k/${await page.evaluate(() => location.pathname.split('/')[2])}/lernen?lang=fr&modus=muendlich&n=10`);
await startRound(page);
await listening();
assert((await mic()).tracks.includes('live'), 'a new round opens the microphone after the tap');
await page.click('a.close');
await page.waitForURL(new RegExp(`/k/[^/]+$`));
await page.waitForFunction(() => window.__vtMic().tracks.every((t) => t === 'ended'), null, { timeout: 5000 });
assert(true, 'leaving the round (✕) stops every microphone track');
// Hidden page (app switch) releases it as well.
await page.goto(`${BASE}/k/${await page.evaluate(() => location.pathname.split('/')[2])}/lernen?lang=fr&modus=muendlich&n=10`);
await startRound(page);
await listening();
await page.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
});
assert((await mic()).tracks.every((t) => t === 'ended'), 'hiding the page stops every microphone track');
await page.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
});
await page.waitForFunction(() => /Zuhören/.test(document.getElementById('record')?.textContent ?? ''));
assert((await mic()).tracks.every((t) => t === 'ended'), 'back on the page: the microphone waits for a tap ("Zuhören")');

// Read-only parent area reflects what Claude set up and the kid learned.
const noForms = async (what) => {
  const forms = await page.locator('form:not([action="/auth/logout"])').count();
  assert(forms === 0, `${what} has no forms (read-only)`);
};
await page.goto(`${BASE}/eltern`);
assert(await page.isVisible(`.kidcard:has-text("${kidName}")`), '/eltern lists the kid');
assert(await page.isVisible(`a:has-text("${listName}")`), '/eltern lists the list');
await noForms('/eltern');
await shot('10-parent-overview');
await page.click(`.kidcard a:has-text("${kidName}")`);
await page.waitForURL(/\/eltern\/kind\//);
assert(true, 'kid detail page opens');
assert(await page.isVisible(`td:has-text("${listName}")`), 'kid page shows the assigned list');
assert(await page.isVisible('td:has-text("4/4")'), 'kid page shows 4/4 cards seen');
assert(await page.isVisible('text=Fremdsprache → Deutsch'), 'kid page shows the direction');
assert(await page.isVisible('text=Lernmethode: FSRS'), 'kid page shows the method');
assert(await page.isVisible('td:has-text("4 von 4")'), 'kid page lists the photo test');
assert(await page.isVisible('td:has-text("3 von 4")'), 'kid page lists the self-corrected test');
assert(await page.isVisible(`td:has-text("${examName}")`), 'kid page lists the exam');
assert(await page.isVisible('h2:has-text("Heute zu tun")'), 'kid page shows today\'s to-dos');
await noForms('kid page');
await shot('11-kid-progress');
await page.click(`a:has-text("${listName}")`);
await page.waitForURL(/\/eltern\/liste\//);
assert(true, 'list detail page opens');
assert((await page.locator('tbody tr').count()) === 4, 'list page shows 4 words');
assert(await page.isVisible('text=I run fast.'), 'list page shows the example sentence');
assert(await page.isVisible(`a:has-text("${kidName}")`), 'list page shows which kid learns it');
await page.click('a.chip:has-text("Seite 1")');
await page.waitForURL(/\?tag=Seite%201/);
assert(true, 'tag chip filters by GET parameter');
assert((await page.locator('tbody tr').count()) === 2, 'tag filter shows the 2 tagged words');
await noForms('list page');
await shot('12-list');
await page.goto(`${BASE}/eltern/familie`);
assert(await page.isVisible(`text=claude mcp add --transport http vokabeln ${BASE}/mcp`), 'family page shows MCP instructions');
assert((await page.locator('form[action="/auth/logout"]').count()) === 1, 'family page keeps the logout button');
// The family page has one form: inviting a second parent by e-mail.
const pin = await page.request.get(`${BASE}/eltern/pin`, { maxRedirects: 0 });
assert(pin.status() === 404, `PIN page is gone (${pin.status()})`);

const overview = await call('overview', {});
assert(overview.includes(kidName), 'MCP overview sees the kid');
const prog = await call('kid_progress', { kid: kidName });
assert(prog.includes('4 Karten:') && prog.includes(`„${examName}“`), 'MCP progress reflects learning and the exam');
assert(prog.includes('Letzte Tests:') && prog.includes('3 von 4 richtig'), 'MCP progress lists the tests');
assert(/Level \d+ .* Punkte/.test(prog) && prog.includes('Erste Runde') && prog.includes('Wochenziel:'), 'MCP progress shows level, points, badges and weekly goal');

// Mobile layout of the learning screen: no page scroll, the main buttons
// inside the viewport – written and oral, asking and feedback state.
const state = await ctx.storageState();
const kidPath = await (async () => {
  await page.goto(`${BASE}/`);
  await openKid();
  return new URL(page.url()).pathname;
})();
const fits = async (p, what, buttons) => {
  const m = await p.evaluate((sel) => {
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const inside = sel.map((s) => {
      const el = [...document.querySelectorAll(s)].find((e) => e.offsetParent !== null);
      if (!el) return `${s}: missing`;
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= vh + 0.5 && r.left >= 0 && r.right <= vw + 0.5 ? null : `${s}: ${Math.round(r.top)}–${Math.round(r.bottom)} of ${vh}`;
    });
    return { sh: document.documentElement.scrollHeight, vh, bad: inside.filter(Boolean) };
  }, buttons);
  assert(m.sh <= m.vh && !m.bad.length, `${what}: no page scroll (${m.sh} ≤ ${m.vh}), buttons visible ${m.bad.join(', ')}`);
};
for (const name of ['iPhone SE (3rd gen)', 'iPhone 14', 'iPad (gen 7)']) {
  const mctx = await browser.newContext({ ...devices[name], locale: 'de-DE', permissions: ['microphone'], storageState: state });
  const p = await mctx.newPage();
  p.on('pageerror', (e) => console.error('pageerror', e));
  // Written: asking, then the answer with the grade buttons.
  await p.goto(`${BASE}${kidPath}/lernen?lang=en&modus=schriftlich&n=10`);
  await startRound(p);
  await p.waitForSelector('#prompt');
  await fits(p, `${name} written, asking`, ['#reveal', '#prompt']);
  await p.click('#reveal');
  await fits(p, `${name} written, answer`, ['.grade.again', '.grade.good']);
  // Oral: listening, then the feedback state (yellow pronunciation, tip).
  await p.route('**/api/speech?*', (route) => route.continue({ url: `${route.request().url()}&stub=yellow` }));
  await p.goto(`${BASE}${kidPath}/lernen?lang=fr&modus=muendlich&n=10`);
  await startRound(p);
  await p.waitForFunction(() => document.getElementById('rec-dot')?.classList.contains('on'), null, { timeout: 8000 });
  await fits(p, `${name} oral, listening`, ['#record', '#dunno']);
  await p.waitForTimeout(900);
  await p.click('#record');
  await p.waitForSelector('#answer-box:not([hidden])');
  await p.waitForFunction(() => !(document.getElementById('comment')?.textContent ?? '').includes('…'), null, { timeout: 8000 });
  await fits(p, `${name} oral, feedback`, ['#next']);
  if (shots) await p.screenshot({ path: `${shots}/18-mobile-${name.replace(/\W+/g, '-')}.png` });
  await p.close();
  await mctx.close();
}

await browser.close();
console.log('All e2e checks passed.');
