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
const setup = async (words: [string, string][], direction: data.ListDirection = 'to_foreign') => {
  const user = await data.upsertUserFromOidc(db, { sub: `t${++n}`, name: 'Test Eltern' });
  const family = (await data.familyOf(db, user.id))!;
  const kid = await data.createKid(db, family.id, { name: `Kid${n}` });
  const list = await data.createList(db, family.id, { name: 'Unit', foreign_lang: 'en' });
  const { added } = await data.addVocab(db, list, words.map(([foreign, native]) => ({ foreign, native })));
  await data.assignList(db, kid, list, direction);
  return { family, kid, list, added };
};
const WORDS: [string, string][] = Array.from({ length: 12 }, (_, i) => [`word${i}`, `Wort${i}`]);
const T = Date.UTC(2026, 5, 1, 12);
/** Makes words "known" (a free-recall answer). */
const know = async (kid: data.Kid, ids: string[], t = T - 2 * DAY) => {
  for (const id of ids) await data.recordReview(db, kid, { vocabId: id, direction: 'to_foreign', grade: 'good', mode: 'learn', style: 'oral' }, t);
};
const read = (test: data.Test, texts: (string | null)[]): data.ReadAnswer[] =>
  test.items.map((it, i) => ({ number: it.n, text: texts[i] ?? '', legible: texts[i] != null }));

describe('creating a test', () => {
  it('asks 10 known words, German → foreign, numbered; too few known: filled with other words of the language', async () => {
    const { kid, added } = await setup(WORDS);
    await know(kid, added.slice(0, 4).map((v) => v.id));
    const few = await data.createTest(db, kid, { lang: 'en' }, T - 10_000);
    expect(few.items).toHaveLength(10);
    expect(few.items.slice(0, 4).map((it) => it.vocab_id).sort()).toEqual(added.slice(0, 4).map((v) => v.id).sort());
    await know(kid, added.slice(4, 11).map((v) => v.id));
    const test = await data.createTest(db, kid, { lang: 'en' }, T);
    expect(test.items).toHaveLength(10);
    expect(test.items.map((it) => it.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(test.items.every((it) => it.direction === 'to_foreign' && it.prompt.startsWith('Wort') && it.lang === 'en')).toBe(true);
    // The never practised word is not in it.
    expect(test.items.some((it) => it.vocab_id === added[11].id)).toBe(false);
    // Fewer only when the language has fewer words.
    const other = await setup(WORDS.slice(0, 3));
    expect((await data.createTest(db, other.kid, { lang: 'en' }, T)).items).toHaveLength(3);
    // An open test of the language is resumed.
    expect((await data.openTest(db, kid, T + 1000, 'en'))?.id).toBe(test.id);
  });

  it('keeps families apart', async () => {
    const a = await setup(WORDS);
    const b = await setup(WORDS);
    await know(a.kid, a.added.map((v) => v.id));
    const test = await data.createTest(db, a.kid, { lang: 'en' }, T);
    await expect(data.getTest(db, b.family.id, test.id)).rejects.toThrow(data.UserError);
  });
});

describe('grading a test', () => {
  it('richtig / fast richtig / falsch, with the correction and the reason', () => {
    const items: data.TestItem[] = [
      { n: 1, vocab_id: 'a', direction: 'to_foreign', prompt: 'das Haus', expected: 'la maison', lang: 'fr' },
      { n: 2, vocab_id: 'b', direction: 'to_foreign', prompt: 'das Haus', expected: 'la maison', lang: 'fr' },
      { n: 3, vocab_id: 'c', direction: 'to_foreign', prompt: 'das Haus', expected: 'the house', lang: 'en' },
      { n: 4, vocab_id: 'd', direction: 'to_foreign', prompt: 'das Haus', expected: 'the house', lang: 'en' },
      { n: 5, vocab_id: 'e', direction: 'to_foreign', prompt: 'die Schule', expected: "l'école", lang: 'fr' },
      { n: 6, vocab_id: 'f', direction: 'to_foreign', prompt: 'gehen', expected: 'to go', lang: 'en' },
    ];
    const r = data.gradeAnswers(items, [
      { number: 1, text: 'la maison', legible: true },
      { number: 2, text: 'le maison', legible: true },
      { number: 3, text: 'hous', legible: true, realWord: false },
      { number: 4, text: 'mouse', legible: true, realWord: true },
      { number: 5, text: "l'ecole", legible: true },
      { number: 6, text: '', legible: false },
    ]);
    expect(r.map((x) => x.grade)).toEqual(['good', 'again', 'hard', 'again', 'hard', 'again']);
    expect(r[1].note).toMatch(/Artikel/);
    expect(r[4].note).toMatch(/Akzente/);
  });

  it('finishes with the grades of the app only (no self-correction), books reviews and the written round', async () => {
    const { kid, family, added } = await setup(WORDS);
    await know(kid, added.map((v) => v.id));
    const created = await data.createTest(db, kid, { lang: 'en' }, T);
    // Not without a photo.
    await expect(data.finishTest(db, kid, created, {}, T + 1000)).rejects.toThrow(/Foto/);
    const texts = created.items.map((it, i) => (i < 6 ? it.expected : i < 8 ? `${it.expected}x` : null));
    await data.saveTestReading(db, created, data.gradeAnswers(created.items, read(created, texts)));
    const test = await data.getTest(db, family.id, created.id);
    // A grade sent by the client is ignored.
    const r = await data.finishTest(db, kid, test, { grades: test.items.map(() => 'good' as const) }, T + 1000);
    expect(r).toMatchObject({ score: 8, total: 10, alreadyFinished: false, counted: true });
    expect(r.wrong).toEqual(test.items.slice(8).map((it) => it.vocab_id));
    const reviews = (await db.prepare("SELECT grade, style FROM reviews WHERE kid_id = ? AND mode = 'test' ORDER BY id").bind(kid.id).all<{ grade: string; style: string }>()).results;
    expect(reviews.map((x) => x.grade)).toEqual(['good', 'good', 'good', 'good', 'good', 'good', 'hard', 'hard', 'again', 'again']);
    expect(reviews.every((x) => x.style === 'photo')).toBe(true);
    expect((await data.kidTodos(db, kid, T + 2000)).items.find((i) => i.key === 'en:written')?.done).toBe(true);
    // Twice is harmless.
    expect(await data.finishTest(db, kid, await data.getTest(db, family.id, test.id), {}, T + 3000)).toMatchObject({ alreadyFinished: true });
    // The practice round of the wrong words: multiple choice, practice only.
    const { words } = await data.testWrongWords(db, kid, test.id);
    const pkg = await data.buildPackage(db, kid, { mode: 'mc', words, lang: 'en' }, T + 4000);
    expect(pkg.cards.filter((c) => !c.intro).map((c) => c.vocabId).sort()).toEqual([...words].sort());
    expect(pkg.cards.every((c) => c.practice && c.mc?.length === 4)).toBe(true);
  });

  it('a test with less than half answered does not count as the written round', async () => {
    const { kid, family, added } = await setup(WORDS);
    await know(kid, added.map((v) => v.id));
    const created = await data.createTest(db, kid, { lang: 'en' }, T);
    await data.saveTestReading(db, created, data.gradeAnswers(created.items, read(created, created.items.map((it, i) => (i < 4 ? it.expected : null)))));
    const r = await data.finishTest(db, kid, await data.getTest(db, family.id, created.id), {}, T + 1000);
    expect(r).toMatchObject({ score: 4, counted: false });
    expect((await data.kidTodos(db, kid, T + 2000)).items.find((i) => i.key === 'en:written')?.done).toBe(false);
  });

  it('caps the number of photos per test', async () => {
    const { kid, added } = await setup(WORDS);
    await know(kid, added.map((v) => v.id));
    const test = await data.createTest(db, kid, { lang: 'en' }, T);
    for (let i = 0; i < data.MAX_TEST_READS; i++) expect(await data.claimTestRead(db, test)).toBe(true);
    expect(await data.claimTestRead(db, test)).toBe(false);
  });

  it('counts only photos that were graded; a failed read gives its photo back', async () => {
    const { kid, family, added } = await setup(WORDS);
    await know(kid, added.map((v) => v.id));
    const test = await data.createTest(db, kid, { lang: 'en' }, T);
    const down = new TranscribeError('Das hat gerade nicht geklappt, bitte später noch mal.', 'unavailable');
    for (let i = 0; i < data.MAX_TEST_READS + 2; i++)
      await expect(data.readTestSheet(db, test, async () => Promise.reject(down))).rejects.toBe(down);
    expect((await data.getTest(db, family.id, test.id)).reads).toBe(0);
    const good = async () => read(test, test.items.map((it) => it.expected));
    for (let i = 0; i < data.MAX_TEST_READS; i++) expect(await data.readTestSheet(db, test, good)).toHaveLength(test.items.length);
    expect(await data.readTestSheet(db, test, good)).toBeNull();
    expect((await data.getTest(db, family.id, test.id)).reads).toBe(data.MAX_TEST_READS);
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
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ number: 1, text: 'Hunt', legible: true, real_word: false }, { number: 2, text: '', legible: true, real_word: false }] }) }],
    });
    const out = await claudeTranscriber('k', { client })({ data: 'AAAA', mediaType: 'image/jpeg' }, items);
    expect(out).toMatchObject([
      { number: 1, text: 'Hunt', legible: true },
      { number: 2, text: '', legible: true },
    ]);
    const req = calls[0];
    expect(req).toMatchObject({
      model: 'claude-sonnet-5-5',
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    });
    expect(req).not.toHaveProperty('fallbacks');
    expect(req).not.toHaveProperty('betas');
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
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ number: 1, text: '', legible: false, real_word: false }, { number: 2, text: '', legible: false, real_word: false }] }) }],
    });
    await expect(claudeTranscriber('k', empty)({ data: 'A', mediaType: 'image/jpeg' }, items)).rejects.toMatchObject({ reason: 'unreadable' });
  });
});
