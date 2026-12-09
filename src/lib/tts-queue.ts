import { type AudioStore, ensureSpeech, type Synthesizer } from './speech';
import type { Clip } from './speech-texts';
import { voiceFor } from './voices';

/** Pre-generating the spoken clips: when words are added or changed (MCP
 * add_vocab / update_vocab, parents' pages, class lists), one message per
 * word goes into the Cloudflare Queue `vokabeltrainer-tts`; the Worker's
 * queue handler (src/worker.ts) synthesizes the stored spoken texts of the
 * word (both sides and its multiple-choice distractors, speech-texts.ts) into
 * R2 under the same key the play route GET /api/audio/<vocabId>/<side> reads.
 * A word whose spoken texts are not filled yet (rows from before migration
 * 0026) gets them filled first – that is the backfill (scripts/backfill-tts.mjs
 * sends a job for every word). The play route still generates on a miss, so a
 * lagging queue only costs the first tap a second. Every learning page queues
 * the words of its round – the consumer skips clips that exist (R2 head). */

/** Make the clips of one word (and fill its spoken texts if missing). */
export interface ClipsJob {
  kind: 'clips';
  vocabId: string;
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
  sendBatch(messages: Iterable<{ body: ClipsJob | DistractorJob }>): Promise<unknown>;
}

export const isDistractorJob = (b: unknown): b is DistractorJob =>
  !!b && (b as DistractorJob).kind === 'distractors' && typeof (b as DistractorJob).vocabId === 'string';

export const isClipsJob = (b: unknown): b is ClipsJob => !!b && (b as ClipsJob).kind === 'clips' && typeof (b as ClipsJob).vocabId === 'string';

const BATCH = 100; // Queues: at most 100 messages per sendBatch

const sendJobs = async (queue: JobQueue, bodies: (ClipsJob | DistractorJob)[]) => {
  for (let i = 0; i < bodies.length; i += BATCH) await queue.sendBatch(bodies.slice(i, i + BATCH).map((body) => ({ body })));
};

/** Enqueues distractor jobs (unique ids). Never throws: until they exist, MC uses other words of the list. */
export const enqueueDistractors = async (queue: JobQueue | null | undefined, vocabIds: Iterable<string>): Promise<number> => {
  const ids = [...new Set(vocabIds)];
  if (!queue || !ids.length) return 0;
  try {
    await sendJobs(queue, ids.map((vocabId) => ({ kind: 'distractors' as const, vocabId })));
  } catch (e) {
    console.error('queue: enqueue distractors failed', e);
    return 0;
  }
  return ids.length;
};

/** Enqueues clip jobs, one per word. Never throws: pre-generation is an
 * optimisation, the play route covers any gap. */
export const enqueueClips = async (queue: JobQueue | null | undefined, vocabIds: Iterable<string>, opts: { retry?: boolean } = {}): Promise<number> => {
  const ids = [...new Set(vocabIds)].filter(Boolean);
  if (!queue || !ids.length) return 0;
  try {
    await sendJobs(queue, ids.map((vocabId) => (opts.retry ? { kind: 'clips' as const, vocabId, retry: true } : { kind: 'clips' as const, vocabId })));
  } catch (e) {
    console.error('tts queue: enqueue failed', e);
    return 0;
  }
  return ids.length;
};

/** The parts of a queue message the consumer uses. */
export interface JobMessage {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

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

/** Queue consumer: synthesizes the missing clips of each word into the store.
 * Failures are retried with backoff (max_retries in wrangler.jsonc, then the
 * dead-letter queue); the last failed delivery is logged (`failed`,
 * tts-failures.ts). Without Azure (previews, no key) messages are dropped.
 * Messages of the old format ({text, lang}, before migration 0026) are dropped. */
export const consumeClips = async (
  messages: readonly JobMessage[],
  deps: {
    store: AudioStore | null;
    synth: Synthesizer | null;
    /** The clips of a word with their stored spoken texts (filled first if missing); null: no such word. */
    clips: (vocabId: string) => Promise<Clip[] | null>;
    /** The last delivery failed too: log it (tts_failures). */
    failed?: (clip: Clip, error: unknown, attempts: number) => Promise<unknown>;
    /** A re-queued clip (job.retry) is there now: close its failure row. */
    made?: (clip: Clip) => Promise<unknown>;
  },
) => {
  const stats = { generated: 0, existing: 0, skipped: 0, retried: 0 };
  for (const m of messages) {
    const job = m.body;
    if (!isClipsJob(job) || !deps.store || !deps.synth) {
      if (!isClipsJob(job)) console.error('tts queue: unknown message dropped', JSON.stringify(job).slice(0, 200));
      stats.skipped++;
      m.ack();
      continue;
    }
    let current: Clip | null = null;
    try {
      const clips = await deps.clips(job.vocabId);
      if (!clips) {
        stats.skipped++;
        m.ack();
        continue;
      }
      for (const c of clips) {
        if (!voiceFor(c.lang)) continue;
        if (c.spoken == null) {
          console.error('tts queue: spoken text still missing', job.vocabId, c.ref.side, c.ref.mc ?? '');
          continue;
        }
        if (!c.spoken) continue;
        current = c;
        if (await ensureSpeech(deps.store, deps.synth, c.spoken, c.lang)) stats.generated++;
        else stats.existing++;
        if (job.retry) await deps.made?.(c);
      }
      m.ack();
    } catch (e) {
      console.error('tts queue: generating failed', job.vocabId, current?.lang, current?.spoken, e);
      if (m.attempts > QUEUE_MAX_RETRIES && current) await deps.failed?.(current, e, m.attempts);
      stats.retried++;
      m.retry({ delaySeconds: Math.min(600, 15 * 2 ** m.attempts) });
    }
  }
  return stats;
};
