import astro from '@astrojs/cloudflare/entrypoints/server';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { backgroundSynthesizer, type SpeechVars } from './lib/config';
import { mcpHandler } from './lib/mcp/handler';
import { providerOptions } from './lib/mcp/provider';
import { claudeDistractors } from './lib/distractors';
import { makeDistractors, planAllKids } from './lib/db';
import { consumeDistractors, consumeSpeech, isDistractorJob, type JobQueue } from './lib/tts-queue';
import { failureDetail, logTtsFailure, resolveTtsFailure } from './lib/tts-failures';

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
  /** Consumer of vokabeltrainer-tts: pre-generates read-aloud clips into R2. */
  async queue(batch, env) {
    const speech = batch.messages.filter((m) => !isDistractorJob(m.body));
    const distractors = batch.messages.filter((m) => isDistractorJob(m.body));
    const synth = backgroundSynthesizer(env as unknown as SpeechVars);
    const stats = await consumeSpeech(speech, {
      store: env.AUDIO,
      synth,
      failed: (job, e) => logTtsFailure(env.DB, { lang: job.lang, text: job.text, source: 'queue', synthId: synth?.id, ...failureDetail(e) }),
      made: (job) => resolveTtsFailure(env.DB, job.lang, job.text),
    });
    const ttsQueue = (env as unknown as { TTS_QUEUE?: JobQueue }).TTS_QUEUE ?? null;
    // Multiple-choice distractors (src/lib/distractors.ts), made by Claude.
    const key = (env as unknown as SpeechVars).ANTHROPIC_API_KEY;
    const generate = key ? claudeDistractors(key) : null;
    const dStats = await consumeDistractors(distractors, generate ? (id) => makeDistractors(env.DB, generate, id, undefined, ttsQueue) : null);
    console.log('tts queue', batch.queue, JSON.stringify(stats), 'distractors', JSON.stringify(dStats));
  },
  /** Cron trigger (wrangler.jsonc, 03:00 UTC = 04:00/05:00 in Germany): plans
   * every kid's day (src/lib/daily-plan.ts) for the German calendar date. */
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(planAllKids(env.DB, controller.scheduledTime).then((n) => console.log('daily plans', n)));
  },
} satisfies ExportedHandler<Env>;
