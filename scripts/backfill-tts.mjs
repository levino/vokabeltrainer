// One-off: enqueue every word for read-aloud pre-generation – run it once
// after deploying migration 0026 (it also fills the spoken texts of older
// words: vocab.foreign_speech / native_speech, distractor speech), and again
// after SSML_VERSION changed in src/lib/speech.ts (every clip then has a new key).
//   NODE_USE_ENV_PROXY=1 node scripts/backfill-tts.mjs [--dry-run]
// Reads all word ids from the production D1 (wrangler d1 execute --remote) and
// sends {kind: 'clips', vocabId} messages to the queue vokabeltrainer-tts via
// the Cloudflare API, using wrangler's login (wrangler auth token). The
// Worker's queue consumer fills missing spoken texts (src/lib/speech-texts.ts),
// skips clips that already exist and languages without a voice, so running
// it twice is harmless. No text is sent: the consumer reads it from D1.
import { execFileSync } from 'node:child_process';

const QUEUE = 'vokabeltrainer-tts';
const ACCOUNT = '5053d1efd2363dddd39894540ff101e6';
const dry = process.argv.includes('--dry-run');

const wrangler = (...args) =>
  execFileSync('npx', ['wrangler', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: process.env });

const rows = JSON.parse(wrangler('d1', 'execute', 'DB', '--remote', '--json', '--command', 'SELECT id FROM vocab'))[0].results;
const jobs = [...new Set(rows.map((r) => r.id))].map((vocabId) => ({ kind: 'clips', vocabId }));
console.log(`${jobs.length} words`);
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
