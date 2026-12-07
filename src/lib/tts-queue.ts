import { type AudioStore, ensureSpeech, speakableText, type Synthesizer } from './speech';
import { MAX_SPEAK_CHARS, voiceFor } from './voices';

/** Pre-generating the spoken clips: when words are added or changed (MCP
 * add_vocab / update_vocab), one message per text goes into the Cloudflare
 * Queue `vokabeltrainer-tts`; the Worker's queue handler (src/worker.ts)
 * synthesizes it into R2 under the same key the play route reads
 * (/api/audio/<lang>/<text>). The play route still generates on a miss, so a lagging or
 * missing queue only costs the first tap a second. Producers: new or changed
 * words (both sides), multiple-choice distractors once they are stored, and
 * every learning page for the texts of its round (cardJobs) – the consumer
 * skips clips that exist (R2 head), so that costs one small batch per round. */

export interface SpeechJob {
  text: string;
  lang: string;
  /** Re-queued by the app admin (MCP tts_failures): a made clip closes its failure row. */
  retry?: boolean;
}

/** The same queue also makes the multiple-choice distractors of a word
 * (src/lib/distractors.ts) – one message per word. */
export interface DistractorJob {
  kind: 'distractors';
  vocabId: string;
}

/** The part of a Queue binding the producer needs. */
export interface JobQueue {
  sendBatch(messages: Iterable<{ body: SpeechJob | DistractorJob }>): Promise<unknown>;
}

export const isDistractorJob = (b: unknown): b is DistractorJob =>
  !!b && (b as DistractorJob).kind === 'distractors' && typeof (b as DistractorJob).vocabId === 'string';

/** Enqueues distractor jobs (unique ids). Never throws: until they exist, MC uses other words of the list. */
export const enqueueDistractors = async (queue: JobQueue | null | undefined, vocabIds: Iterable<string>): Promise<number> => {
  const ids = [...new Set(vocabIds)];
  if (!queue || !ids.length) return 0;
  try {
    for (let i = 0; i < ids.length; i += BATCH)
      await queue.sendBatch(ids.slice(i, i + BATCH).map((vocabId) => ({ body: { kind: 'distractors' as const, vocabId } })));
  } catch (e) {
    console.error('queue: enqueue distractors failed', e);
    return 0;
  }
  return ids.length;
};

/** Texts the app reads aloud for a word: both sides of the card (the
 * example sentence has no speaker button). */
export const vocabJobs = (
  vocab: { foreign_text: string; native_text: string }[],
  list: { foreign_lang: string; native_lang: string },
): SpeechJob[] =>
  vocab.flatMap((v) => [
    { text: v.foreign_text, lang: list.foreign_lang },
    { text: v.native_text, lang: list.native_lang },
  ]);

/** Distractors read aloud as multiple-choice options: wrong foreign words
 * in the foreign language, wrong native words in the native one. */
export const distractorJobs = (
  set: { toForeign?: readonly string[]; toNative?: readonly string[] },
  list: { foreign_lang: string; native_lang: string },
): SpeechJob[] => [
  ...(set.toForeign ?? []).map((text) => ({ text, lang: list.foreign_lang })),
  ...(set.toNative ?? []).map((text) => ({ text, lang: list.native_lang })),
];

/** Every text the learning screen may read for these cards: prompt, answer
 * and the multiple-choice options (in the answer language). */
export const cardJobs = (
  cards: readonly { prompt: string; promptLang: string; answer: string; answerLang: string; mc?: readonly string[] | null }[],
): SpeechJob[] =>
  cards.flatMap((c) => [
    { text: c.prompt, lang: c.promptLang },
    { text: c.answer, lang: c.answerLang },
    ...(c.mc ?? []).map((text) => ({ text, lang: c.answerLang })),
  ]);

const BATCH = 100; // Queues: at most 100 messages per sendBatch

/** Enqueues the jobs that have a voice, once per voice + text. Never throws:
 * pre-generation is an optimisation, the play route covers any gap. */
export const enqueueSpeech = async (queue: JobQueue | null | undefined, jobs: SpeechJob[], opts: { retry?: boolean } = {}): Promise<number> => {
  if (!queue) return 0;
  const seen = new Set<string>();
  const unique: SpeechJob[] = [];
  for (const j of jobs) {
    const voice = voiceFor(j.lang);
    const text = speakableText(j.text, j.lang);
    const key = `${voice?.voice}\n${text}`;
    if (!voice || !text || text.length > MAX_SPEAK_CHARS || seen.has(key)) continue;
    seen.add(key);
    unique.push(opts.retry || j.retry ? { text, lang: j.lang, retry: true } : { text, lang: j.lang });
  }
  try {
    for (let i = 0; i < unique.length; i += BATCH) await queue.sendBatch(unique.slice(i, i + BATCH).map((body) => ({ body })));
  } catch (e) {
    console.error('tts queue: enqueue failed', e);
  }
  return unique.length;
};

/** The parts of a queue message the consumer uses. */
export interface JobMessage {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

const isJob = (b: unknown): b is SpeechJob =>
  !!b && typeof (b as SpeechJob).text === 'string' && typeof (b as SpeechJob).lang === 'string';

/** Queue consumer for distractor jobs: `make` creates and stores them for one
 * word (db.ts#makeDistractors). Failures are retried with backoff. */
export const consumeDistractors = async (messages: readonly JobMessage[], make: ((vocabId: string) => Promise<'made' | 'skipped'>) | null) => {
  const stats = { made: 0, skipped: 0, retried: 0 };
  for (const m of messages) {
    const job = m.body;
    if (!isDistractorJob(job) || !make) {
      stats.skipped++;
      m.ack();
      continue;
    }
    try {
      if ((await make(job.vocabId)) === 'made') stats.made++;
      else stats.skipped++;
      m.ack();
    } catch (e) {
      console.error('queue: distractors failed', job.vocabId, e);
      stats.retried++;
      m.retry({ delaySeconds: Math.min(600, 30 * 2 ** m.attempts) });
    }
  }
  return stats;
};

/** max_retries of the consumer in wrangler.jsonc: a message is delivered at
 * most this + 1 times, then it goes to the dead-letter queue. */
export const QUEUE_MAX_RETRIES = 5;

/** Queue consumer: synthesizes missing clips into the store. Failures are
 * retried with backoff (max_retries in wrangler.jsonc, then the dead-letter
 * queue); the last failed delivery is logged (`failed`, tts-failures.ts).
 * Without Azure (previews, no key) messages are dropped. */
export const consumeSpeech = async (
  messages: readonly JobMessage[],
  deps: {
    store: AudioStore | null;
    synth: Synthesizer | null;
    /** The last delivery failed too: log it (tts_failures). */
    failed?: (job: SpeechJob, error: unknown, attempts: number) => Promise<unknown>;
    /** A re-queued clip (job.retry) is there now: close its failure row. */
    made?: (job: SpeechJob) => Promise<unknown>;
  },
) => {
  const stats = { generated: 0, existing: 0, skipped: 0, retried: 0 };
  for (const m of messages) {
    const job = m.body;
    if (!isJob(job) || !voiceFor(job.lang) || !speakableText(job.text, job.lang) || !deps.store || !deps.synth) {
      stats.skipped++;
      m.ack();
      continue;
    }
    try {
      if (await ensureSpeech(deps.store, deps.synth, job.text, job.lang)) stats.generated++;
      else stats.existing++;
      if (job.retry) await deps.made?.(job);
      m.ack();
    } catch (e) {
      console.error('tts queue: generating failed', job.lang, job.text, e);
      if (m.attempts > QUEUE_MAX_RETRIES) await deps.failed?.(job, e, m.attempts);
      stats.retried++;
      m.retry({ delaySeconds: Math.min(600, 15 * 2 ** m.attempts) });
    }
  }
  return stats;
};
