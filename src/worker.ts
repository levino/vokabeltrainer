import astro from '@astrojs/cloudflare/entrypoints/server';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { backgroundSynthesizer, type SpeechVars } from './lib/config';
import { mcpHandler } from './lib/mcp/handler';
import { providerOptions } from './lib/mcp/provider';
import { claudeDistractors } from './lib/distractors';
import { closeDays, makeDistractors } from './lib/db';
import { clipsOfWord, fillMissingSpeechTexts, fillSpeechTexts } from './lib/speech-texts';
import { localHour } from './lib/gamification/store';
import { consumeClips, consumeDistractors, isDistractorJob, type JobQueue } from './lib/tts-queue';
import { sideParam } from './lib/voices';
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
  /** Consumer of vokabeltrainer-tts: pre-generates read-aloud clips into R2
   * (filling a word's spoken texts first if they are missing – the backfill). */
  async queue(batch, env) {
    const speech = batch.messages.filter((m) => !isDistractorJob(m.body));
    const distractors = batch.messages.filter((m) => isDistractorJob(m.body));
    const synth = backgroundSynthesizer(env as unknown as SpeechVars);
    const stats = await consumeClips(speech, {
      store: env.AUDIO,
      synth,
      clips: async (vocabId) => {
        await fillSpeechTexts(env.DB, { vocabIds: [vocabId], missingOnly: true });
        return clipsOfWord(env.DB, vocabId);
      },
      failed: (c, e) =>
        logTtsFailure(env.DB, {
          lang: c.lang,
          spoken: c.spoken ?? '',
          text: c.text,
          side: sideParam(c.ref),
          vocabId: c.ref.vocabId,
          listId: c.listId,
          source: 'queue',
          synthId: synth?.id,
          ...failureDetail(e),
        }),
      made: (c) => resolveTtsFailure(env.DB, c.lang, c.spoken ?? ''),
    });
    const ttsQueue = (env as unknown as { TTS_QUEUE?: JobQueue }).TTS_QUEUE ?? null;
    // Multiple-choice distractors (src/lib/distractors.ts), made by Claude.
    const key = (env as unknown as SpeechVars).ANTHROPIC_API_KEY;
    const generate = key ? claudeDistractors(key) : null;
    const dStats = await consumeDistractors(distractors, generate ? (id) => makeDistractors(env.DB, generate, id, undefined, ttsQueue) : null);
    console.log('tts queue', batch.queue, JSON.stringify(stats), 'distractors', JSON.stringify(dStats));
  },
  /** Cron triggers (wrangler.jsonc, 01:00 and 02:00 UTC): the one that is
   * 03:00 in Germany (CET or CEST) closes the previous day of every kid – its
   * record of required and done to-dos is fixed from then on (db.ts#closeDays). */
  async scheduled(controller, env, ctx) {
    // Every run: spoken texts not filled yet (rows from before migration 0026), see speech-texts.ts.
    ctx.waitUntil(fillMissingSpeechTexts(env.DB).then((n) => n && console.log('spoken texts filled', n)));
    if (localHour(controller.scheduledTime) !== 3) return;
    ctx.waitUntil(closeDays(env.DB, controller.scheduledTime).then((n) => console.log('days closed', n)));
  },
} satisfies ExportedHandler<Env>;
