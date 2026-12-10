import { describe, expect, it } from 'vitest';
import { type AudioStore, speechCacheKey, type Synthesizer } from '../src/lib/speech';
import type { Clip } from '../src/lib/speech-texts';
import { type ClipsJob, consumeClips, consumeDistractors, enqueueClips, enqueueDistractors, type JobMessage, QUEUE_MAX_RETRIES } from '../src/lib/tts-queue';
import { voiceFor } from '../src/lib/voices';

const fakeQueue = (fail = false) => {
  const batches: { body: unknown }[][] = [];
  return {
    batches,
    sendBatch: async (m: Iterable<{ body: unknown }>) => {
      if (fail) throw new Error('queue down');
      batches.push([...m]);
    },
  };
};

describe('producer', () => {
  it('enqueues one job per word (no text: the consumer reads it from D1), at most 100 per batch', async () => {
    const q = fakeQueue();
    expect(await enqueueClips(q, ['a', 'b', 'a', ''])).toBe(2);
    expect(q.batches[0].map((m) => m.body)).toEqual([
      { kind: 'clips', vocabId: 'a' },
      { kind: 'clips', vocabId: 'b' },
    ]);
    await enqueueClips(q, Array.from({ length: 150 }, (_, i) => `w${i}`));
    expect(q.batches.map((b) => b.length)).toEqual([2, 100, 50]);
    const r = fakeQueue();
    await enqueueClips(r, ['x'], { retry: true });
    expect(r.batches[0][0].body).toEqual({ kind: 'clips', vocabId: 'x', retry: true } satisfies ClipsJob);
  });
  it('is a no-op without a queue (previews, tests) and never throws', async () => {
    expect(await enqueueClips(null, ['a'])).toBe(0);
    expect(await enqueueClips(fakeQueue(true), ['a'])).toBe(0);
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
  const clip = (vocabId: string, side: 'foreign' | 'native', lang: string, spoken: string, distractorId?: string): Clip => ({
    ref: distractorId == null ? { vocabId, side } : { distractorId },
    vocabId,
    distractorId: distractorId ?? null,
    side,
    listId: 'l',
    lang,
    spoken,
    text: spoken,
  });
  const words: Record<string, Clip[]> = {
    dog: [clip('dog', 'foreign', 'en', 'the dog'), clip('dog', 'native', 'de', 'der Hund'), clip('dog', 'foreign', 'en', 'the cat', 'd0')],
    boom: [clip('boom', 'foreign', 'en', 'boom'), clip('boom', 'native', 'de', 'Bumm')],
    latin: [clip('latin', 'foreign', 'la', 'amare'), clip('latin', 'native', 'de', '')],
    cow: [clip('cow', 'foreign', 'en', 'the cow')],
    empty: [clip('empty', 'foreign', 'en', '')],
  };
  const clips = async (id: string) => words[id] ?? null;

  it('generates the missing clips of a word (sides and distractors) under the play route key, skips existing ones', async () => {
    const s = store();
    const t = synth();
    s.m.set(await speechCacheKey('azure', voiceFor('de')!, 'der Hund'), new ArrayBuffer(1));
    const a = msg({ kind: 'clips', vocabId: 'dog' });
    const b = msg({ kind: 'clips', vocabId: 'latin' });
    expect(await consumeClips([a, b], { store: s, synth: t, clips })).toEqual({ generated: 2, existing: 1, skipped: 0, retried: 0 });
    expect(s.m.has(await speechCacheKey('azure', voiceFor('en')!, 'the dog'))).toBe(true);
    expect(t.calls).toEqual(['the dog', 'the cat']);
    expect([a.acked, b.acked]).toEqual([true, true]);
  });
  it('retries failures with backoff and drops invalid, old-format or unknown messages', async () => {
    const t = synth('boom');
    const bad = msg({ kind: 'clips', vocabId: 'boom' }, 3);
    const junk = msg({ nope: 1 });
    const old = msg({ text: 'the dog', lang: 'en' });
    const gone = msg({ kind: 'clips', vocabId: 'deleted' });
    const empty = msg({ kind: 'clips', vocabId: 'empty' });
    const stats = await consumeClips([bad, junk, old, gone, empty], { store: store(), synth: t, clips });
    expect(stats).toEqual({ generated: 0, existing: 0, skipped: 3, retried: 1 });
    expect(bad.acked).toBe(false);
    expect(bad.retried).toEqual({ delaySeconds: 120 });
    expect([junk.acked, old.acked, gone.acked, empty.acked]).toEqual([true, true, true, true]);
    expect(t.calls).toEqual(['boom']);
    // No Azure key (previews): nothing to do, nothing piles up.
    const none = msg({ kind: 'clips', vocabId: 'dog' });
    await consumeClips([none], { store: store(), synth: null, clips });
    expect(none.acked).toBe(true);
  });

  it('logs only the last failed delivery (with the word) and closes re-queued failures that worked', async () => {
    const failed: [string, string, number][] = [];
    const made: string[] = [];
    const deps = {
      store: store(),
      synth: synth('boom'),
      clips,
      failed: async (c: Clip, _e: unknown, n: number) => void failed.push([c.vocabId, c.spoken, n]),
      made: async (c: Clip) => void made.push(c.spoken),
    };
    await consumeClips([msg({ kind: 'clips', vocabId: 'boom' }, QUEUE_MAX_RETRIES)], deps);
    expect(failed).toEqual([]);
    await consumeClips([msg({ kind: 'clips', vocabId: 'boom' }, QUEUE_MAX_RETRIES + 1)], deps);
    expect(failed).toEqual([['boom', 'boom', QUEUE_MAX_RETRIES + 1]]);
    await consumeClips([msg({ kind: 'clips', vocabId: 'cow', retry: true }), msg({ kind: 'clips', vocabId: 'dog' })], deps);
    expect(made).toEqual(['the cow']);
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
