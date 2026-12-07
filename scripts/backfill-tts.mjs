// One-off: enqueue every existing word and stored multiple-choice distractor
// for read-aloud pre-generation (run it again after SSML_VERSION changed in
// src/lib/speech.ts: every clip then has a new key).
//   NODE_USE_ENV_PROXY=1 node scripts/backfill-tts.mjs [--dry-run]
// Reads all vocab from the production D1 (wrangler d1 execute --remote) and
// sends {text, lang} messages to the queue vokabeltrainer-tts via the
// Cloudflare API, using wrangler's login (wrangler auth token). The Worker's
// queue consumer skips clips that already exist and languages without a
// voice, so running it twice is harmless.
import { execFileSync } from 'node:child_process';

const QUEUE = 'vokabeltrainer-tts';
const ACCOUNT = '5053d1efd2363dddd39894540ff101e6';
const dry = process.argv.includes('--dry-run');

const wrangler = (...args) =>
  execFileSync('npx', ['wrangler', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: process.env });

const rows = JSON.parse(
  wrangler(
    'd1', 'execute', 'DB', '--remote', '--json', '--command',
    'SELECT v.foreign_text, v.native_text, l.foreign_lang, l.native_lang FROM vocab v JOIN lists l ON l.id = v.list_id',
  ),
)[0].results;

// Multiple-choice options (src/lib/distractors.ts) are read aloud too.
const distractors = JSON.parse(
  wrangler(
    'd1', 'execute', 'DB', '--remote', '--json', '--command',
    "SELECT d.to_foreign, d.to_native, l.foreign_lang, l.native_lang FROM vocab_distractors d JOIN vocab v ON v.id = d.vocab_id JOIN lists l ON l.id = v.list_id WHERE d.source != 'pending'",
  ),
)[0].results;
const parse = (s) => {
  try {
    const a = JSON.parse(s ?? '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

const seen = new Set();
const jobs = [];
for (const r of rows)
  for (const job of [
    { text: r.foreign_text, lang: r.foreign_lang },
    { text: r.native_text, lang: r.native_lang },
  ]) {
    const text = job.text.normalize('NFC').replace(/\s+/g, ' ').trim();
    const key = `${job.lang}\n${text}`;
    if (!text || seen.has(key)) continue;
    seen.add(key);
    jobs.push({ text, lang: job.lang });
  }
for (const d of distractors)
  for (const job of [
    ...parse(d.to_foreign).map((text) => ({ text, lang: d.foreign_lang })),
    ...parse(d.to_native).map((text) => ({ text, lang: d.native_lang })),
  ]) {
    const text = job.text.normalize('NFC').replace(/\s+/g, ' ').trim();
    const key = `${job.lang}\n${text}`;
    if (!text || seen.has(key)) continue;
    seen.add(key);
    jobs.push({ text, lang: job.lang });
  }
console.log(`${rows.length} words + ${distractors.length} distractor sets → ${jobs.length} texts`);
if (dry) process.exit(0);

const queueId = /Queue ID:\s*(\S+)/.exec(wrangler('queues', 'info', QUEUE))[1];
const token = wrangler('auth', 'token').trim().split('\n').at(-1).trim();
for (let i = 0; i < jobs.length; i += 100) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/queues/${queueId}/messages/batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: jobs.slice(i, i + 100).map((body) => ({ body, content_type: 'json' })) }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.success) throw new Error(`sending failed: HTTP ${res.status} ${JSON.stringify(body.errors ?? body)}`);
  console.log(`sent ${Math.min(i + 100, jobs.length)} / ${jobs.length}`);
}
