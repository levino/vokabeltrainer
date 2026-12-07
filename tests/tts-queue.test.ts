import { describe, expect, it } from 'vitest';
import { type AudioStore, speechCacheKey, type Synthesizer } from '../src/lib/speech';
import { cardJobs, consumeDistractors, consumeSpeech, distractorJobs, enqueueDistractors, enqueueSpeech, type JobMessage, QUEUE_MAX_RETRIES, type SpeechJob, vocabJobs } from '../src/lib/tts-queue';
import { voiceFor } from '../src/lib/voices';

const fakeQueue = (fail = false) => {
  const batches: { body: SpeechJob }[][] = [];
  return {
    batches,
    sendBatch: async (m: Iterable<{ body: SpeechJob }>) => {
      if (fail) throw new Error('queue down');
      batches.push([...m]);
    },
  };
};

describe('producer', () => {
  const list = { foreign_lang: 'en', native_lang: 'de' };
  it('enqueues both sides of each word, once per voice and text', async () => {
    const q = fakeQueue();
    const jobs = vocabJobs(
      [
        { foreign_text: 'the dog', native_text: 'der Hund' },
        { foreign_text: 'the  dog', native_text: 'der Köter' },
        { foreign_text: 'the cat', native_text: 'die Katze' },
      ],
      list,
    );
    expect(await enqueueSpeech(q, jobs)).toBe(5);
    expect(q.batches).toHaveLength(1);
    expect(q.batches[0].map((m) => m.body)).toEqual([
      { text: 'the dog', lang: 'en' },
      { text: 'der Hund', lang: 'de' },
      { text: 'der Köter', lang: 'de' },
      { text: 'the cat', lang: 'en' },
      { text: 'die Katze', lang: 'de' },
    ]);
  });
  it('skips languages without a voice and sends at most 100 per batch', async () => {
    const q = fakeQueue();
    const latin = vocabJobs([{ foreign_text: 'amare', native_text: 'lieben' }], { foreign_lang: 'la', native_lang: 'de' });
    expect(latin.length).toBe(2);
    expect(await enqueueSpeech(q, latin)).toBe(1);
    const many = Array.from({ length: 150 }, (_, i) => ({ text: `word ${i}`, lang: 'fr' }));
    await enqueueSpeech(q, many);
    expect(q.batches.map((b) => b.length)).toEqual([1, 100, 50]);
  });
  it('covers every spoken text of a round and the MC distractors, with the play route normalisation', async () => {
    const jobs = cardJobs([
      { prompt: 'laufen; rennen', promptLang: 'de', answer: 'to run', answerLang: 'en', mc: ['to run', 'to walk', 'to jump (sth.)'] },
      { prompt: 'der Hund', promptLang: 'de', answer: 'amare', answerLang: 'la' },
    ]);
    expect(jobs).toHaveLength(7);
    const q = fakeQueue();
    expect(await enqueueSpeech(q, jobs)).toBe(5);
    expect(q.batches[0].map((m) => m.body)).toEqual([
      { text: 'laufen, rennen', lang: 'de' },
      { text: 'to run', lang: 'en' },
      { text: 'to walk', lang: 'en' },
      { text: 'to jump something', lang: 'en' },
      { text: 'der Hund', lang: 'de' },
    ]);
    expect(distractorJobs({ toForeign: ['the cat'], toNative: ['die Katze'] }, list)).toEqual([
      { text: 'the cat', lang: 'en' },
      { text: 'die Katze', lang: 'de' },
    ]);
    const r = fakeQueue();
    await enqueueSpeech(r, [{ text: 'x y', lang: 'en' }], { retry: true });
    expect(r.batches[0][0].body).toEqual({ text: 'x y', lang: 'en', retry: true });
  });
  it('is a no-op without a queue (previews, tests) and never throws', async () => {
    expect(await enqueueSpeech(null, [{ text: 'x y', lang: 'en' }])).toBe(0);
    expect(await enqueueSpeech(fakeQueue(true), [{ text: 'the dog', lang: 'en' }])).toBe(1);
  });
});

describe('consumer', () => {
  const msg = (body: unknown, attempts = 1) => {
    const m = { body, attempts, acked: false, retried: null as null | { delaySeconds?: number }, ack: () => (m.acked = true), retry: (o?: { delaySeconds?: number }) => (m.retried = o ?? {}) };
    return m satisfies JobMessage;
  };
  const store = () => {
    const m = new Map<string, ArrayBuffer>();
    const s: AudioStore & { m: typeof m } = {
      m,
      get: async (k) => (m.has(k) ? { arrayBuffer: async () => m.get(k)! } : null),
      head: async (k) => (m.has(k) ? {} : null),
      put: async (k, v) => void m.set(k, v),
    };
    return s;
  };
  const synth = (failOn?: string): Synthesizer & { calls: string[] } => {
    const calls: string[] = [];
    return {
      id: 'azure',
      contentType: 'audio/mpeg',
      calls,
      synthesize: async (text) => {
        calls.push(text);
        if (text === failOn) throw new Error('azure 500');
        return new Uint8Array([1]).buffer;
      },
    };
  };

  it('generates missing clips under the play route key, skips existing ones, acks both', async () => {
    const s = store();
    const t = synth();
    const key = await speechCacheKey('azure', voiceFor('en')!, 'the dog');
    s.m.set(await speechCacheKey('azure', voiceFor('de')!, 'der Hund'), new ArrayBuffer(1));
    const a = msg({ text: 'the dog', lang: 'en' });
    const b = msg({ text: 'der Hund', lang: 'de' });
    expect(await consumeSpeech([a, b], { store: s, synth: t })).toEqual({ generated: 1, existing: 1, skipped: 0, retried: 0 });
    expect(s.m.has(key)).toBe(true);
    expect(t.calls).toEqual(['the dog']);
    expect([a.acked, b.acked]).toEqual([true, true]);
  });
  it('retries failures with backoff and drops invalid or unusable messages', async () => {
    const t = synth('boom');
    const bad = msg({ text: 'boom', lang: 'en' }, 3);
    const junk = msg({ nope: 1 });
    const latin = msg({ text: 'amare', lang: 'la' });
    const stats = await consumeSpeech([bad, junk, latin], { store: store(), synth: t });
    expect(stats).toEqual({ generated: 0, existing: 0, skipped: 2, retried: 1 });
    expect(bad.acked).toBe(false);
    expect(bad.retried).toEqual({ delaySeconds: 120 });
    expect([junk.acked, latin.acked]).toEqual([true, true]);
    // No Azure key (previews): nothing to do, nothing piles up.
    const none = msg({ text: 'the dog', lang: 'en' });
    await consumeSpeech([none], { store: store(), synth: null });
    expect(none.acked).toBe(true);
  });

  it('logs only the last failed delivery and closes re-queued failures that worked', async () => {
    const failed: [string, number][] = [];
    const made: string[] = [];
    const deps = { store: store(), synth: synth('boom'), failed: async (j: SpeechJob, _e: unknown, n: number) => void failed.push([j.text, n]), made: async (j: SpeechJob) => void made.push(j.text) };
    await consumeSpeech([msg({ text: 'boom', lang: 'en' }, QUEUE_MAX_RETRIES)], deps);
    expect(failed).toEqual([]);
    await consumeSpeech([msg({ text: 'boom', lang: 'en' }, QUEUE_MAX_RETRIES + 1)], deps);
    expect(failed).toEqual([['boom', QUEUE_MAX_RETRIES + 1]]);
    await consumeSpeech([msg({ text: 'the cat', lang: 'en', retry: true }), msg({ text: 'the cow', lang: 'en' })], deps);
    expect(made).toEqual(['the cat']);
  });

  it('distractor jobs: made per word, retried on failure, dropped without a generator', async () => {
    const sent: unknown[] = [];
    expect(await enqueueDistractors({ sendBatch: async (m) => void sent.push(...[...m].map((x) => x.body)) }, ['a', 'b', 'a'])).toBe(2);
    expect(sent).toEqual([{ kind: 'distractors', vocabId: 'a' }, { kind: 'distractors', vocabId: 'b' }]);
    expect(await enqueueDistractors(null, ['a'])).toBe(0);
    const ok = msg({ kind: 'distractors', vocabId: 'a' });
    const fail = msg({ kind: 'distractors', vocabId: 'x' }, 2);
    const stats = await consumeDistractors([ok, fail], async (id) => {
      if (id === 'x') throw new Error('claude 529');
      return 'made';
    });
    expect(stats).toEqual({ made: 1, skipped: 0, retried: 1 });
    expect(ok.acked).toBe(true);
    expect(fail.retried).toEqual({ delaySeconds: 120 });
    const none = msg({ kind: 'distractors', vocabId: 'a' });
    await consumeDistractors([none], null);
    expect(none.acked).toBe(true);
  });
});
