import astro from '@astrojs/cloudflare/entrypoints/server';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { backgroundSynthesizer, type SpeechVars } from './lib/config';
import { mcpHandler } from './lib/mcp/handler';
import { providerOptions } from './lib/mcp/provider';
import { claudeDistractors } from './lib/distractors';
import { closeDays } from './lib/db';
import { localHour } from './lib/gamification/store';
import { type QueueDeps, processVocabQueue, refreshClips } from './lib/vocab-queue';

/** What the word worker uses here: Haiku and Azure when configured. */
const queueDeps = (env: Env): QueueDeps => {
  const vars = env as unknown as SpeechVars;
  return { generate: vars.ANTHROPIC_API_KEY ? claudeDistractors(vars.ANTHROPIC_API_KEY) : null, synth: backgroundSynthesizer(vars), store: env.AUDIO };
};

/** Every 5 minutes (wrangler.jsonc): retries of the word queue, clips of finished words (backfill, voice change). */
const QUEUE_CRON = '*/5 * * * *';

const providers = new Map<string, OAuthProvider>();

export default {
  fetch(request, env, ctx) {
    const origin = new URL(request.url).origin;
    let provider = providers.get(origin);
    if (!provider) {
      provider = new OAuthProvider(providerOptions(origin, { apiHandler: mcpHandler, defaultHandler: astro }));
      providers.set(origin, provider);
    }
    return provider.fetch(request, env, ctx);
  },
  /** Consumer of vokabeltrainer-tts: every message only wakes the word worker (src/lib/vocab-queue.ts). */
  async queue(batch, env) {
    for (const m of batch.messages) m.ack();
    const stats = await processVocabQueue(env.DB, queueDeps(env));
    console.log('vocab queue', JSON.stringify(stats));
  },
  /** Cron triggers (wrangler.jsonc): every 5 minutes the word queue and the
   * clips; at 01:00 and 02:00 UTC the one that is 03:00 in Germany (CET or
   * CEST) writes the to-dos of the previous day of every kid (db.ts#closeDays). */
  async scheduled(controller, env, ctx) {
    if (controller.cron === QUEUE_CRON) {
      const deps = queueDeps(env);
      ctx.waitUntil(
        processVocabQueue(env.DB, deps)
          .then(async (stats) => console.log('vocab queue (cron)', JSON.stringify(stats), 'clips refreshed', await refreshClips(env.DB, deps)))
          .catch((e) => console.error('vocab queue (cron) failed', e)),
      );
      return;
    }
    if (localHour(controller.scheduledTime) !== 3) return;
    ctx.waitUntil(closeDays(env.DB, controller.scheduledTime).then((n) => console.log('days closed', n)));
  },
} satisfies ExportedHandler<Env>;
