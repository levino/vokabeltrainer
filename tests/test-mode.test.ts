import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { DAY } from '../src/lib/srs';
import { claudeTranscriber, stubTranscriber, TranscribeError, type Transcriber } from '../src/lib/transcribe';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

let n = 0;
const setup = async (words: [string, string][], direction: data.ListDirection = 'to_native') => {
  const user = await data.upsertUserFromOidc(db, { sub: `t${++n}`, name: 'Test Eltern' });
  const family = (await data.familyOf(db, user.id))!;
  const kid = await data.createKid(db, family.id, { name: `Kid${n}` });
  const list = await data.createList(db, family.id, { name: 'Unit', foreign_lang: 'en' });
  const { added } = await data.addVocab(db, list, words.map(([foreign, native]) => ({ foreign, native })));
  await data.assignList(db, kid, list, direction);
  return { family, kid, list, added };
};
const WORDS: [string, string][] = Array.from({ length: 12 }, (_, i) => [`word${i}`, `Wort${i}`]);

describe('creating a test', () => {
  it('prefers words the kid has already seen and numbers the items', async () => {
    const { kid, added } = await setup(WORDS);
    const t = Date.UTC(2026, 5, 1, 12);
    for (const v of added.slice(0, 5))
      await data.recordReview(db, kid, { vocabId: v.id, direction: 'to_native', grade: 'good', mode: 'learn' }, t);
    const test = await data.createTest(db, kid, t + DAY);
    expect(test.items).toHaveLength(8);
    expect(test.items.map((i) => i.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const seen = new Set(added.slice(0, 5).map((v) => v.id));
    expect(test.items.filter((i) => seen.has(i.vocab_id))).toHaveLength(5);
    expect(new Set(test.items.map((i) => i.vocab_id)).size).toBe(8);
    const first = test.items.find((i) => i.vocab_id === added[0].id)!;
    expect(first).toMatchObject({ direction: 'to_native', prompt: 'word0', expected: 'Wort0', lang: 'de' });

    const stored = await data.getTest(db, kid.family_id, test.id);
    expect(stored).toMatchObject({ items: test.items, finished_at: null, total: 8, reads: 0 });
    expect((await data.openTest(db, kid, t + DAY + 1000))?.id).toBe(test.id);
  });

  it('respects the list direction and picks one direction for "both"', async () => {
    const foreign = await setup([['the dog', 'der Hund']], 'to_foreign');
    const [item] = (await data.createTest(db, foreign.kid)).items;
    expect(item).toMatchObject({ direction: 'to_foreign', prompt: 'der Hund', expected: 'the dog', lang: 'en' });

    const both = await setup([['the cat', 'die Katze'], ['the cow', 'die Kuh']], 'both');
    await data.recordReview(db, both.kid, { vocabId: both.added[0].id, direction: 'to_foreign', grade: 'good', mode: 'learn' });
    const items = (await data.createTest(db, both.kid)).items;
    expect(items).toHaveLength(2);
    // The seen word comes in its seen direction, the new one from the foreign side.
    expect(items.find((i) => i.vocab_id === both.added[0].id)!.direction).toBe('to_foreign');
    expect(items.find((i) => i.vocab_id === both.added[1].id)!.direction).toBe('to_native');
  });

  it('needs assigned words', async () => {
    const { kid, list } = await setup([['a', 'b']]);
    await data.setAssignmentActive(db, kid, list, false);
    await expect(data.createTest(db, kid)).rejects.toThrow(data.UserError);
  });

  it('keeps families apart', async () => {
    const a = await setup([['a', 'b']]);
    const b = await setup([['c', 'd']]);
    const test = await data.createTest(db, a.kid);
    await expect(data.getTest(db, b.family.id, test.id)).rejects.toThrow(data.UserError);
  });
});

describe('grading', () => {
  const items: data.TestItem[] = [
    { n: 1, vocab_id: 'v1', direction: 'to_native', prompt: 'the dog', expected: 'der Hund', lang: 'de' },
    { n: 2, vocab_id: 'v2', direction: 'to_foreign', prompt: 'die Katze', expected: 'the cat', lang: 'en' },
    { n: 3, vocab_id: 'v3', direction: 'to_native', prompt: 'to run', expected: 'rennen, laufen', lang: 'de' },
    { n: 4, vocab_id: 'v4', direction: 'to_native', prompt: 'the house', expected: 'das Haus', lang: 'de' },
    { n: 5, vocab_id: 'v5', direction: 'to_native', prompt: 'the tree', expected: 'der Baum', lang: 'de' },
    { n: 6, vocab_id: 'v6', direction: 'to_native', prompt: 'green', expected: 'grün', lang: 'de' },
  ];
  it('is binary: articles, alternatives and a small typo are right (spelling shown), the rest wrong', () => {
    const r = data.gradeAnswers(items, [
      { number: 1, text: 'Hund', legible: true },
      { number: 2, text: 'cat', legible: true },
      { number: 3, text: 'laufen', legible: true },
      { number: 4, text: 'das Haut', legible: true },
      { number: 5, text: 'Baum', legible: false },
      // number 6 missing on the sheet
    ]);
    expect(r.map((x) => x.auto)).toEqual(['good', 'good', 'good', 'good', 'again', 'again']);
    expect(r.map((x) => x.exact)).toEqual([true, true, true, false, false, false]);
    expect(r.map((x) => x.grade)).toEqual(r.map((x) => x.auto));
    expect(r[4]).toMatchObject({ read: 'Baum', legible: false });
    expect(r[5]).toMatchObject({ read: '', legible: false });
  });
});

describe('finishing a test', () => {
  it('grades a stubbed photo, lets the kid overrule and feeds the schedule', async () => {
    const { kid, family } = await setup([
      ['the dog', 'der Hund'],
      ['the cat', 'die Katze'],
      ['the house', 'das Haus'],
    ]);
    const test = await data.createTest(db, kid);
    // Any transcriber with the same signature can be injected.
    const transcribe: Transcriber = stubTranscriber(test);
    const answers = await transcribe({ data: '', mediaType: 'image/jpeg' }, test.items.map((i) => ({ n: i.n, lang: i.lang })));
    const results = data.gradeAnswers(test.items, answers);
    // The stub's typo in no. 1 counts as right, but not exact (the sheet shows the spelling).
    expect(results.map((r) => [r.auto, r.exact])).toEqual([['good', false], ['good', true], ['good', true]]);
    expect(await data.claimTestRead(db, test)).toBe(true);
    await data.saveTestReading(db, test, results);

    const reloaded = await data.getTest(db, family.id, test.id);
    expect(reloaded).toMatchObject({ source: 'photo', reads: 1 });
    // The kid says no. 3 was actually wrong (misread).
    const t = Date.now();
    const r = await data.finishTest(db, kid, reloaded, { grades: ['good', 'good', 'again'], source: 'photo' }, t);
    expect(r).toEqual({ score: 2, total: 3, alreadyFinished: false });

    const done = await data.getTest(db, family.id, test.id);
    expect(done.finished_at).toBe(t);
    expect(done.results![0]).toMatchObject({ n: 1, auto: 'good', exact: false, grade: 'good' });
    expect(done.results![0].read).not.toBe('der Hund');

    const reviews = (
      await db.prepare('SELECT vocab_id, grade, mode FROM reviews WHERE kid_id = ?').bind(kid.id).all<{ vocab_id: string; grade: string; mode: string }>()
    ).results;
    expect(reviews.map((x) => x.mode)).toEqual(['test', 'test', 'test']);
    const states = (await db.prepare('SELECT vocab_id, last_grade FROM card_state WHERE kid_id = ?').bind(kid.id).all()).results;
    expect(states).toHaveLength(3);
    const wrong = test.items[2];
    const sess = await data.buildSession(db, kid, t + 2 * DAY);
    expect(sess.cards.some((c) => c.vocabId === wrong.vocab_id && !c.isNew)).toBe(true);

    // Finishing twice records nothing new.
    expect((await data.finishTest(db, kid, reloaded, { grades: ['good', 'good', 'good'], source: 'photo' })).alreadyFinished).toBe(true);
    expect((await db.prepare('SELECT COUNT(*) AS c FROM reviews WHERE kid_id = ?').bind(kid.id).first<{ c: number }>())!.c).toBe(3);
    expect(await data.claimTestRead(db, done)).toBe(false);

    const list = await data.kidTests(db, kid.id);
    expect(list.map((x) => [x.score, x.total])).toEqual([[2, 3]]);
  });

  it('accepts a self-corrected test and validates the grades', async () => {
    const { kid } = await setup([['a', 'b'], ['c', 'd']]);
    const test = await data.createTest(db, kid);
    await expect(data.finishTest(db, kid, test, { grades: ['good'], source: 'self' })).rejects.toThrow(data.UserError);
    await expect(data.finishTest(db, kid, test, { grades: ['good', 'nope' as data.TestResult['grade']], source: 'self' })).rejects.toThrow(
      data.UserError,
    );
    // "hard" is no longer offered but still accepted (pages loaded before the update).
    const r = await data.finishTest(db, kid, test, { grades: ['hard', 'good'], source: 'self' });
    expect(r.score).toBe(1);
    const [done] = await data.kidTests(db, kid.id);
    expect(done.source).toBe('self');
    expect(done.results![0]).toEqual({ n: 1, read: null, legible: null, auto: null, grade: 'hard' });
  });

  it('caps the number of photos per test', async () => {
    const { kid } = await setup([['a', 'b']]);
    const test = await data.createTest(db, kid);
    for (let i = 0; i < data.MAX_TEST_READS; i++) expect(await data.claimTestRead(db, test)).toBe(true);
    expect(await data.claimTestRead(db, test)).toBe(false);
  });
});

describe('claude transcriber', () => {
  const items = [
    { n: 1, lang: 'de' },
    { n: 2, lang: 'en' },
  ];
  /** A fake SDK client that records the request and returns `reply`. */
  const fakeClient = (reply: Record<string, unknown>) => {
    const calls: any[] = [];
    const client = { beta: { messages: { create: async (p: unknown) => (calls.push(p), reply) } } };
    return { calls, client: client as never };
  };

  it('sends the image, numbers and languages – never the expected answers', async () => {
    const { calls, client } = fakeClient({
      stop_reason: 'end_turn',
      model: 'claude-sonnet-5-5',
      usage: {},
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ number: 1, text: 'Hunt', legible: true }, { number: 2, text: '', legible: true }] }) }],
    });
    const out = await claudeTranscriber('k', { client })({ data: 'AAAA', mediaType: 'image/jpeg' }, items);
    expect(out).toEqual([
      { number: 1, text: 'Hunt', legible: true },
      { number: 2, text: '', legible: true },
    ]);
    const req = calls[0];
    expect(req).toMatchObject({
      model: 'claude-sonnet-5-5',
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    });
    expect(req.messages[0].content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } });
    expect(req.messages[0].content[1].text).toContain('1: Deutsch (de)');
    expect(req.messages[0].content[1].text).toContain('2: Englisch (en)');
  });

  it('turns a refusal or an empty sheet into a friendly error', async () => {
    const refusal = fakeClient({ stop_reason: 'refusal', stop_details: { category: null }, content: [] });
    await expect(claudeTranscriber('k', refusal)({ data: 'A', mediaType: 'image/jpeg' }, items)).rejects.toThrow(TranscribeError);
    const empty = fakeClient({
      stop_reason: 'end_turn',
      usage: {},
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ number: 1, text: '', legible: false }, { number: 2, text: '', legible: false }] }) }],
    });
    await expect(claudeTranscriber('k', empty)({ data: 'A', mediaType: 'image/jpeg' }, items)).rejects.toMatchObject({ reason: 'unreadable' });
  });
});
