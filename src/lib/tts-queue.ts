/** The Cloudflare Queue `vokabeltrainer-tts` only wakes the word worker
 * (src/lib/vocab-queue.ts): after every change of words one message
 * {kind: 'vocab'} goes in, the consumer (src/worker.ts) works the due
 * entries of vocab_queue. The work itself and its retries (backoff via
 * vocab_queue.next_attempt_at, cron every 5 minutes) live in D1, not in the
 * Cloudflare Queue. Messages of older formats are dropped. */

export interface VocabJob {
  kind: 'vocab';
}

/** The part of a Queue binding the producer needs. */
export interface JobQueue {
  sendBatch(messages: Iterable<{ body: VocabJob }>): Promise<unknown>;
}

export const isVocabJob = (b: unknown): b is VocabJob => !!b && (b as VocabJob).kind === 'vocab';

/** Wakes the worker. false: no queue or sending failed (the caller works the queue itself, or the cron does). */
export const kickVocabQueue = async (queue: JobQueue | null | undefined): Promise<boolean> => {
  if (!queue) return false;
  try {
    await queue.sendBatch([{ body: { kind: 'vocab' } }]);
    return true;
  } catch (e) {
    console.error('queue: wake failed', e);
    return false;
  }
};
