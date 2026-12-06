import { type AudioStore, ensureSpeech, speakableText, type Synthesizer } from './speech';
import { MAX_SPEAK_CHARS, voiceFor } from './voices';

/** Pre-generating the spoken clips: when words are added or changed (MCP
 * add_vocab / update_vocab), one message per text goes into the Cloudflare
 * Queue `vokabeltrainer-tts`; the Worker's queue handler (src/worker.ts)
 * synthesizes it into R2 under the same key the play route reads
 * (/api/audio/<lang>/<text>). The play route still generates on a miss, so a lagging or
 * missing queue only costs the first tap a second. */

export interface SpeechJob {
  text: string;
  lang: string;
}

/** The part of a Queue binding the producer needs. */
export interface JobQueue {
  sendBatch(messages: Iterable<{ body: SpeechJob }>): Promise<unknown>;
}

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

const BATCH = 100; // Queues: at most 100 messages per sendBatch

/** Enqueues the jobs that have a voice, once per voice + text. Never throws:
 * pre-generation is an optimisation, the play route covers any gap. */
export const enqueueSpeech = async (queue: JobQueue | null | undefined, jobs: SpeechJob[]): Promise<number> => {
  if (!queue) return 0;
  const seen = new Set<string>();
  const unique: SpeechJob[] = [];
  for (const j of jobs) {
    const voice = voiceFor(j.lang);
    const text = speakableText(j.text);
    const key = `${voice?.voice}\n${text}`;
    if (!voice || !text || text.length > MAX_SPEAK_CHARS || seen.has(key)) continue;
    seen.add(key);
    unique.push({ text, lang: j.lang });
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

/** Queue consumer: synthesizes missing clips into the store. Failures are
 * retried with backoff (max_retries in wrangler.jsonc, then the dead-letter
 * queue). Without Azure (previews, no key) messages are dropped. */
export const consumeSpeech = async (
  messages: readonly JobMessage[],
  deps: { store: AudioStore | null; synth: Synthesizer | null },
) => {
  const stats = { generated: 0, existing: 0, skipped: 0, retried: 0 };
  for (const m of messages) {
    const job = m.body;
    if (!isJob(job) || !voiceFor(job.lang) || !speakableText(job.text) || !deps.store || !deps.synth) {
      stats.skipped++;
      m.ack();
      continue;
    }
    try {
      if (await ensureSpeech(deps.store, deps.synth, job.text, job.lang)) stats.generated++;
      else stats.existing++;
      m.ack();
    } catch (e) {
      console.error('tts queue: generating failed', job.lang, e);
      stats.retried++;
      m.retry({ delaySeconds: Math.min(600, 15 * 2 ** m.attempts) });
    }
  }
  return stats;
};
