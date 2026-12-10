import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { claudeDistractors, cleanDistractors, listDistractors, MC_TO_GRADUATE, mcOptions, MODEL, normOption } from '../src/lib/distractors';
import { DAY } from '../src/lib/srs';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

const T = Date.UTC(2026, 11, 6, 16);

describe('distractor helpers', () => {
  it('cleans: trimmed, unique, never the answer, at most 5', () => {
    expect(cleanDistractors([' the dog ', 'The dog', 'the cat', 'the cat!', 3, '', 'a', 'b', 'c', 'd', 'e'], 'the cat')).toEqual(['the dog', 'a', 'b', 'c', 'd']);
    expect(normOption('  „Hallo!“ ')).toBe('hallo');
  });

  it('falls back to words of the list: never the answer or a word with the same meaning, same article first', () => {
    const word = { foreign_text: 'le chien', native_text: 'der Hund' };
    const pool = [
      word,
      { foreign_text: 'la maison', native_text: 'das Haus' },
      { foreign_text: 'le chat', native_text: 'die Katze' },
      { foreign_text: 'le toutou', native_text: 'der Hund' },
      { foreign_text: 'le livre', native_text: 'das Buch' },
      { foreign_text: 'manger', native_text: 'essen' },
    ];
    const opts = listDistractors(word, pool, 'foreign');
    // Same article and closest length first.
    expect(opts).toEqual(['le livre', 'le chat', 'la maison']);
    expect(listDistractors(word, pool, 'native')).not.toContain('der Hund');
  });

  it('builds 4 shuffled options with the answer, or none without enough distractors', () => {
    const o = mcOptions('the dog', ['the cat', 'the cow'], ['the dog', 'the pig', 'the hen'], () => 0.3)!;
    expect(o).toHaveLength(4);
    expect(o).toContain('the dog');
    expect(new Set(o.map(normOption)).size).toBe(4);
    expect(mcOptions('the dog', [], ['the cat'])).toBeNull();
  });
});

let n = 0;
const setup = async (words = 6) => {
  const user = await data.upsertUserFromOidc(db, { sub: `mc${++n}`, name: 'Test Eltern' });
  const family = (await data.familyOf(db, user.id))!;
  const kid = await data.createKid(db, family.id, { name: `Kid${n}`, session_size: 10 });
  const list = await data.createList(db, family.id, { name: `Liste${n}`, foreign_lang: 'en' });
  const { added } = await data.addVocab(
    db,
    list,
    Array.from({ length: words }, (_, i) => ({ foreign: `the word${i + 1}`, native: `das Wort${i + 1}` })),
  );
  await data.assignList(db, kid, list, 'both');
  return { kid, list, added };
};
const answer = (kid: data.Kid, vocabId: string, grade: 'again' | 'hard' | 'good', style: data.PracticeStyle, t: number, direction: data.Direction = 'to_foreign', mode: data.ReviewMode = 'learn') =>
  data.recordReview(db, kid, { vocabId, direction, grade, mode, style }, t);
const isMc = async (kid: data.Kid, vocabId: string) => !(await data.knownWords(db, kid.id, [vocabId])).has(vocabId);

describe('multiple choice for new words', () => {
  it('stays MC until 2 right MC answers in a row (German → foreign)', async () => {
    const { kid, added } = await setup();
    const v = added[0].id;
    expect(MC_TO_GRADUATE).toBe(2);
    expect(await isMc(kid, v)).toBe(true);
    await answer(kid, v, 'hard', 'mc', T);
    expect(await isMc(kid, v)).toBe(true);
    // A wrong answer resets the run.
    await answer(kid, v, 'again', 'mc', T + 1000);
    await answer(kid, v, 'hard', 'mc', T + 2000);
    expect(await isMc(kid, v)).toBe(true);
    // In-round repeats do not count.
    await answer(kid, v, 'hard', 'mc', T + 3000, 'to_foreign', 'practice');
    expect(await isMc(kid, v)).toBe(true);
    await answer(kid, v, 'hard', 'mc', T + DAY);
    expect(await isMc(kid, v)).toBe(false);
  });

  it('any free-recall answer means free recall', async () => {
    const { kid, added } = await setup();
    await answer(kid, added[1].id, 'again', 'written', T);
    expect(await isMc(kid, added[1].id)).toBe(false);
    // Learned in the old flow: an answer in the other direction counts too (its card state has repetitions).
    await answer(kid, added[2].id, 'good', 'oral', T, 'to_native');
    expect(await isMc(kid, added[2].id)).toBe(false);
    // A wrong practice answer alone is no learning.
    await answer(kid, added[3].id, 'again', 'written', T, 'to_foreign', 'practice');
    expect(await isMc(kid, added[3].id)).toBe(true);
  });

  it('a round asks new words as MC (list words while none are stored, stored distractors when they fit)', async () => {
    const { kid, added } = await setup();
    const first = await data.buildPackage(db, kid, { mode: 'mc' }, T);
    const asked = first.cards.filter((c) => !c.intro);
    expect(asked.length).toBeGreaterThan(0);
    for (const c of asked) {
      expect(c.mc).toHaveLength(4);
      expect(c.mc).toContain(c.answer);
      expect(c.mc!.every((o) => o.startsWith('the '))).toBe(true);
    }
    expect(first.cards.filter((c) => c.intro).every((c) => !c.mc)).toBe(true);
    // Missing distractors are reported (to be made in the queue).
    expect(first.mcMissing.length).toBeGreaterThan(0);
    const v = added.find((a) => a.id === asked[0].vocabId)!;
    await data.saveDistractors(db, { id: v.id, foreign_text: 'the word' + (added.indexOf(v) + 1), native_text: 'das Wort' + (added.indexOf(v) + 1) }, { toForeign: ['the bird', 'the beard', 'the world'], toNative: ['der Vogel'] }, null);
    const ids = new Map(
      (await db.prepare("SELECT id, text FROM distractors WHERE vocab_id = ? AND direction = 'to_foreign'").bind(v.id).all<{ id: string; text: string }>()).results.map((r) => [r.text, r.id]),
    );
    const again = await data.buildPackage(db, kid, { mode: 'mc' }, T + 1);
    const card = again.cards.find((c) => c.vocabId === v.id && !c.intro)!;
    expect([...card.mc!].sort()).toEqual([card.answer, 'the beard', 'the bird', 'the world'].sort());
    // Each option knows what it is (for its clip): the answer side or a stored distractor (by id).
    expect(card.mcRefs).toHaveLength(4);
    card.mc!.forEach((o, i) =>
      expect(card.mcRefs![i]).toEqual(o === card.answer ? { vocabId: v.id, side: 'foreign' } : { distractorId: ids.get(o) }),
    );
    // Graduated cards are free recall.
    await answer(kid, v.id, 'hard', 'mc', T + 2);
    await answer(kid, v.id, 'hard', 'mc', T + 3);
    const later = await data.buildPackage(db, kid, { mode: 'oral', size: 20 }, T + 5 * DAY);
    expect(later.cards.find((c) => c.vocabId === v.id)?.mc).toBeUndefined();
    expect(later.cards.map((c) => c.vocabId)).toContain(v.id);
  });

  it('makes distractors in the queue job and marks words needing them', async () => {
    const { kid, added } = await setup(4);
    expect(await data.kidWordsWithoutDistractors(db, kid)).toHaveLength(4);
    const need = await data.markDistractorsNeeded(db, added.map((a) => a.id), T);
    expect(need).toHaveLength(4);
    // Pending ones are not enqueued again the same day.
    expect(await data.markDistractorsNeeded(db, added.map((a) => a.id), T + 1000)).toHaveLength(0);
    const calls: string[] = [];
    const gen = async (i: { foreign: string; native: string }) => {
      calls.push(i.foreign);
      return { toForeign: ['the bird', i.foreign, 'the beard', 'the world'], toNative: ['der Vogel', 'der Bart', 'die Welt'], model: 'claude-haiku-5-5' };
    };
    expect(await data.makeDistractors(db, gen, added[0].id, T)).toBe('made');
    expect(await data.makeDistractors(db, gen, added[0].id, T)).toBe('skipped');
    expect(calls).toEqual(['the word1']);
    const rows = (
      await db.prepare('SELECT direction, position, text, model FROM distractors WHERE vocab_id = ? ORDER BY direction, position').bind(added[0].id).all()
    ).results;
    expect(rows).toEqual([
      { direction: 'to_foreign', position: 0, text: 'the bird', model: 'claude-haiku-5-5' },
      { direction: 'to_foreign', position: 1, text: 'the beard', model: 'claude-haiku-5-5' },
      { direction: 'to_foreign', position: 2, text: 'the world', model: 'claude-haiku-5-5' },
      { direction: 'to_native', position: 0, text: 'der Vogel', model: 'claude-haiku-5-5' },
      { direction: 'to_native', position: 1, text: 'der Bart', model: 'claude-haiku-5-5' },
      { direction: 'to_native', position: 2, text: 'die Welt', model: 'claude-haiku-5-5' },
    ]);
    // The backfill only finds words without rows and without a job queued within the day.
    expect(await data.kidWordsWithoutDistractors(db, kid, 200, T + 1000)).toEqual([]);
    expect(await data.kidWordsWithoutDistractors(db, kid, 200, T + 2 * DAY)).toHaveLength(3);
  });
});

describe('claudeDistractors', () => {
  const fake = (reply: Record<string, unknown>) => {
    const calls: Record<string, unknown>[] = [];
    const client = { beta: { messages: { create: async (p: Record<string, unknown>) => (calls.push(p), reply) } } };
    return { calls, client: client as never };
  };
  const input = { foreign: 'the dog', native: 'der Hund', foreignLang: 'en', nativeLang: 'de' };

  it('asks Haiku 5.5 with thinking off and effort low, without any fallback', async () => {
    const { calls, client } = fake({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({ to_foreign: ['the dock', 'the dog', 'the cat'], to_native: ['die Katze', 'der Hut'] }) }],
    });
    expect(await claudeDistractors('k', { client })(input)).toEqual({ toForeign: ['the dock', 'the cat'], toNative: ['die Katze', 'der Hut'], model: MODEL });
    expect(MODEL).toBe('claude-haiku-5-5');
    expect(calls[0]).toMatchObject({ model: MODEL, thinking: { type: 'disabled' }, output_config: { effort: 'low' } });
    expect(calls[0]).not.toHaveProperty('fallbacks');
    expect(calls[0]).not.toHaveProperty('betas');
  });

  it('throws on a refusal (the queue logs and retries)', async () => {
    await expect(claudeDistractors('k', { client: fake({ stop_reason: 'refusal', content: [] }).client })(input)).rejects.toThrow();
  });
});
