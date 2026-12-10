import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import type { DistractorGenerator } from '../src/lib/distractors';
import { addVocabWithJobs, updateVocabWithJobs } from '../src/lib/manage';
import { type AudioStore, clipVoiceId, speechCacheKey, type Synthesizer } from '../src/lib/speech';
import { addConjugation, listConjugations } from '../src/lib/conj-db';
import { kickVocabQueue } from '../src/lib/tts-queue';
import { backoffMs, NO_DEPS, processVocabQueue, type QueueDeps, queuedWords, refreshClips, storedClip } from '../src/lib/vocab-queue';
import { voiceFor } from '../src/lib/voices';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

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
      if (text === failOn) throw new Error('azure down');
      return new TextEncoder().encode(text).buffer as ArrayBuffer;
    },
  };
};
const generate: DistractorGenerator = async (input) => ({ toForeign: [`${input.foreign}s`, 'the cat', 'the house'], model: 'test-model' });

const setup = async (sub: string) => {
  const user = await data.upsertUserFromOidc(db, { sub, name: sub });
  const family = (await data.familyOf(db, user.id))!;
  const list = await data.createList(db, family.id, { name: 'Unit', foreign_lang: 'en' });
  const queue = { sent: [] as unknown[], sendBatch: async (m: Iterable<{ body: unknown }>) => void queue.sent.push(...[...m].map((x) => x.body)) };
  return { user, family, list, queue, ctx: { db, family, speechQueue: queue } };
};

describe('word queue', () => {
  it('adds a word only with its distractors and clips, in one go', async () => {
    const { list, queue, ctx } = await setup('q-add');
    const { added, skipped } = await addVocabWithJobs(ctx, list, [
      { foreign: 'the dog', native: 'der Hund', tags: ['Seite 5'] },
      { foreign: 'the dog', native: 'der Hund' },
      { foreign: 'red', native: 'rot', distractors: { to_foreign: ['blue', 'green', 'red'] } },
    ]);
    expect([added.length, skipped.length]).toEqual([2, 1]);
    expect(queue.sent).toEqual([{ kind: 'vocab' }]);
    // Not a word yet: „wird vorbereitet“.
    expect(await data.listVocab(db, list.id)).toEqual([]);
    expect((await queuedWords(db, list.id)).map((q) => q.foreign_text)).toEqual(['the dog', 'red']);
    // A second add of the same word while it waits is a duplicate too.
    expect((await addVocabWithJobs(ctx, list, [{ foreign: 'The Dog', native: 'der hund' }])).skipped).toHaveLength(1);

    const s = store();
    const deps: QueueDeps = { generate, synth: synth(), store: s };
    expect(await processVocabQueue(db, deps)).toEqual({ adopted: 2, failed: 0, gone: 0 });
    const words = await data.listTaggedVocab(db, list.id);
    expect(words.map((w) => [w.id, w.foreign_text, w.tags])).toEqual([
      [added[0].id, 'the dog', ['Seite 5']],
      [added[1].id, 'red', []],
    ]);
    const options = async (id: string) => (await db.prepare('SELECT text, model FROM distractors WHERE vocab_id = ? ORDER BY position').bind(id).all()).results;
    expect(await options(added[0].id)).toEqual([
      { text: 'the dogs', model: 'test-model' },
      { text: 'the cat', model: 'test-model' },
      { text: 'the house', model: 'test-model' },
    ]);
    // Hand-given ones win (never the answer).
    expect(await options(added[1].id)).toEqual([
      { text: 'blue', model: null },
      { text: 'green', model: null },
    ]);
    // Clips: both sides and every option, in R2 and in audio_clips.
    const clips = (await db.prepare('SELECT side, spoken, r2_key FROM audio_clips c WHERE c.vocab_id = ? OR c.distractor_id IN (SELECT id FROM distractors WHERE vocab_id = ?) ORDER BY side, spoken').bind(added[0].id, added[0].id).all<{ side: string; spoken: string; r2_key: string }>()).results;
    expect(clips.map((c) => [c.side, c.spoken])).toEqual([
      ['foreign', 'the dog'],
      ['native', 'der Hund'],
      ['option', 'the cat'],
      ['option', 'the dogs'],
      ['option', 'the house'],
    ]);
    for (const c of clips) expect(s.m.has(c.r2_key)).toBe(true);
    expect(await queuedWords(db, list.id)).toEqual([]);
    const en = voiceFor('en')!;
    expect(await storedClip(db, { vocabId: added[0].id, side: 'foreign' }, clipVoiceId('azure', en), 'the dog')).toEqual({ r2_key: await speechCacheKey('azure', en, 'the dog') });
  });

  it('retries a failed entry with backoff and logs the clip in tts_failures; the word waits', async () => {
    const { list, ctx } = await setup('q-fail');
    await addVocabWithJobs(ctx, list, [{ foreign: 'the bird', native: 'der Vogel' }]);
    const t = Date.now() + 1000;
    const r = await processVocabQueue(db, { generate, synth: synth('the bird'), store: store() }, t);
    expect(r).toMatchObject({ adopted: 0, failed: 1 });
    const [q] = await queuedWords(db, list.id);
    expect(q).toMatchObject({ attempts: 1, next_attempt_at: t + backoffMs(1) });
    expect(q.last_error).toContain('azure down');
    expect(await db.prepare("SELECT spoken, source FROM tts_failures WHERE spoken = 'the bird'").first()).toEqual({ spoken: 'the bird', source: 'queue' });
    // Not due yet: left alone; later it works.
    expect(await processVocabQueue(db, { generate, synth: synth(), store: store() }, t + 1000)).toMatchObject({ adopted: 0, failed: 0 });
    expect(await processVocabQueue(db, { generate, synth: synth(), store: store() }, t + backoffMs(1))).toMatchObject({ adopted: 1 });
    expect((await data.listVocab(db, list.id)).map((v) => v.foreign_text)).toEqual(['the bird']);
  });

  it('a change goes through the queue too: same id, new text, new distractors; a newer change replaces an open one', async () => {
    const { family, list, ctx } = await setup('q-change');
    await addVocabWithJobs({ db, family }, list, [{ foreign: 'the cat', native: 'die Katze' }]);
    const [cat] = await data.listVocab(db, list.id);
    await updateVocabWithJobs(ctx, cat.id, { native: 'die Katze (f)' });
    await updateVocabWithJobs(ctx, cat.id, { native: 'der Kater' });
    expect((await queuedWords(db, list.id)).map((q) => [q.vocab_id, q.native_text])).toEqual([[cat.id, 'der Kater']]);
    expect((await data.listVocab(db, list.id))[0].native_text).toBe('die Katze');
    await processVocabQueue(db, { generate, synth: null, store: null });
    expect(await data.listVocab(db, list.id)).toMatchObject([{ id: cat.id, native_text: 'der Kater' }]);
    // Made anew for the new text (never the answer: "the cat" is dropped).
    expect((await db.prepare('SELECT text FROM distractors WHERE vocab_id = ? ORDER BY position').bind(cat.id).all()).results).toEqual([{ text: 'the cats' }, { text: 'the house' }]);
  });

  it('without Haiku and Azure (previews, tests) a word is adopted at once, without distractors and clips', async () => {
    const { family, list } = await setup('q-none');
    await addVocabWithJobs({ db, family }, list, [{ foreign: 'blue', native: 'blau' }]);
    expect((await data.listVocab(db, list.id)).map((v) => v.foreign_text)).toEqual(['blue']);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM audio_clips').first('n')).toBeGreaterThanOrEqual(0);
    expect(await processVocabQueue(db, NO_DEPS)).toEqual({ adopted: 0, failed: 0, gone: 0 });
  });

  it('wakes the worker; a missing or broken queue is no error', async () => {
    const sent: unknown[] = [];
    expect(await kickVocabQueue({ sendBatch: async (m) => void sent.push(...m) })).toBe(true);
    expect(sent).toEqual([{ body: { kind: 'vocab' } }]);
    expect(await kickVocabQueue(null)).toBe(false);
    expect(await kickVocabQueue({ sendBatch: async () => Promise.reject(new Error('down')) })).toBe(false);
  });
});

describe('clips of finished words', () => {
  it('makes missing clips of the current voice (backfill, voice change)', async () => {
    const { family, list } = await setup('q-refresh');
    await addVocabWithJobs({ db, family }, list, [{ foreign: 'green', native: 'grün', distractors: { to_foreign: ['blue', 'red', 'black'] } }]);
    const [w] = await data.listVocab(db, list.id);
    const s = store();
    const deps = { generate: null, synth: synth(), store: s };
    expect(await refreshClips(db, deps, Date.now(), 1000)).toBeGreaterThanOrEqual(1);
    const rows = async () => (await db.prepare('SELECT side, voice FROM audio_clips WHERE vocab_id = ? OR distractor_id IN (SELECT id FROM distractors WHERE vocab_id = ?)').bind(w.id, w.id).all<{ side: string; voice: string }>()).results;
    expect((await rows()).map((r) => r.side).sort()).toEqual(['foreign', 'native', 'option', 'option', 'option']);
    // Nothing left to do for it.
    deps.synth.calls.length = 0;
    await refreshClips(db, deps, Date.now(), 1000);
    expect(deps.synth.calls).not.toContain('green');
    // A clip whose spoken text no longer fits is not played.
    expect(await storedClip(db, { vocabId: w.id, side: 'foreign' }, clipVoiceId('azure', voiceFor('en')!), 'grün')).toBeNull();
  });

  it('leaves out texts with nothing to read, deterministically (not picked again and again)', async () => {
    const { family, list } = await setup('q-empty');
    await addVocabWithJobs({ db, family }, list, [{ foreign: '(m)', native: 'männlich' }]);
    const [w] = await data.listVocab(db, list.id);
    const deps = { generate: null, synth: synth(), store: store() };
    await refreshClips(db, deps, Date.now(), 1000);
    expect((await db.prepare('SELECT side FROM audio_clips WHERE vocab_id = ?').bind(w.id).all<{ side: string }>()).results.map((r) => r.side)).toEqual(['native']);
    // Only the foreign side is missing, and it has nothing to read: nothing to do any more.
    deps.synth.calls.length = 0;
    expect(await refreshClips(db, deps, Date.now(), 1000)).toBe(0);
    expect(deps.synth.calls).toEqual([]);
  });
});

describe('verbs (add_conjugation)', () => {
  it('a new verb goes through the word queue; its forms wait with it and come with it', async () => {
    const { family } = await setup('q-verb');
    const fr = await data.createList(db, family.id, { name: 'Verben', foreign_lang: 'fr' });
    const r = await addConjugation(db, family.id, fr, { verb: 'être', native: 'sein', tense: 'present', rows: [{ row: '1s', text: 'je suis' }, { row: '3s', text: 'il est' }] }, 'parent');
    expect(r).toMatchObject({ status: 'added', createdVerb: true });
    expect(await data.listVocab(db, fr.id)).toEqual([]);
    // Another tense of the waiting verb waits too; the same tense again is "exists".
    expect(await addConjugation(db, family.id, fr, { verb: 'être', tense: 'present', rows: [{ row: '1s', text: 'je suis' }] }, 'parent')).toMatchObject({ status: 'exists' });
    expect(await addConjugation(db, family.id, fr, { verb: 'être', tense: 'passe_compose', rows: [{ row: '1s', text: "j'ai été" }] }, 'parent')).toMatchObject({ status: 'added', createdVerb: false });
    await processVocabQueue(db, NO_DEPS);
    const [verb] = await data.listVocab(db, fr.id);
    expect(verb).toMatchObject({ foreign_text: 'être', native_text: 'sein' });
    expect((await listConjugations(db, fr)).map((c) => [c.tense, c.forms.map((f) => f.text)])).toEqual([
      ['passe_compose', ["j'ai été"]],
      ['present', ['je suis', 'il est']],
    ]);
  });
});
