import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import * as p from '../src/lib/exam-practice';
import { freshDb } from './helpers';
import { gradeTyped, nextPracticeWords, practiceChunks, type PracticeResult, type PracticeWord, shuffled, summaryText, tally } from '../src/lib/exam-practice';

const r = (vocabId: string, verdict: PracticeResult['verdict']): PracticeResult => ({ vocabId, given: '', verdict, note: null });

describe('nextPracticeWords', () => {
  const words = ['a', 'b', 'c', 'd'];
  it('all words before the first training test', () => {
    expect(nextPracticeWords(words, null)).toEqual(words);
  });
  it('only wrong and „fast richtig“ words of the latest test, in test order', () => {
    const latest = { results: [r('d', 'wrong'), r('a', 'exact'), r('b', 'close'), r('c', 'exact')] };
    expect(nextPracticeWords(words, latest)).toEqual(['b', 'd']);
  });
  it('nothing left after a perfect test, unless all words are wanted', () => {
    const latest = { results: words.map((w) => r(w, 'exact')) };
    expect(nextPracticeWords(words, latest)).toEqual([]);
    expect(nextPracticeWords(words, latest, true)).toEqual(words);
  });
});

describe('practiceChunks', () => {
  const w = (n: number, lang = 'en') => Array.from({ length: n }, (_, i) => ({ id: `${lang}${i}`, lang }));
  it('one round up to 10 words', () => {
    expect(practiceChunks(w(10)).map((c) => c.length)).toEqual([10]);
    expect(practiceChunks(w(3)).map((c) => c.length)).toEqual([3]);
  });
  it('even rounds of at most 10', () => {
    expect(practiceChunks(w(23)).map((c) => c.length)).toEqual([8, 8, 7]);
    expect(practiceChunks(w(40)).map((c) => c.length)).toEqual([10, 10, 10, 10]);
    expect(practiceChunks(w(11)).map((c) => c.length)).toEqual([6, 5]);
  });
  it('one language per round', () => {
    const chunks = practiceChunks([...w(3, 'en'), ...w(2, 'fr')]);
    expect(chunks.map((c) => c.map((x) => x.lang))).toEqual([['en', 'en', 'en'], ['fr', 'fr']]);
  });
  it('no words, no rounds', () => {
    expect(practiceChunks([])).toEqual([]);
  });
});

describe('shuffled', () => {
  it('keeps every word exactly once', () => {
    const xs = Array.from({ length: 30 }, (_, i) => i);
    const out = shuffled(xs);
    expect([...out].sort((a, b) => a - b)).toEqual(xs);
    expect(xs[0]).toBe(0);
  });
});

describe('gradeTyped (match.ts rules)', () => {
  const words: PracticeWord[] = [
    { vocabId: 'h', prompt: 'das Haus', expected: 'la maison', lang: 'fr' },
    { vocabId: 'g', prompt: 'gehen', expected: 'aller', lang: 'fr' },
    { vocabId: 'e', prompt: 'Schule', expected: 'école', lang: 'fr' },
    { vocabId: 'v', prompt: 'Auto', expected: 'la voiture; l’auto', lang: 'fr' },
    { vocabId: 's', prompt: 'Formen von „sein“', expected: 'be, was, been', lang: 'en' },
  ];
  const grade = (answers: Record<string, string>) => Object.fromEntries(gradeTyped(words, new Map(Object.entries(answers))).map((x) => [x.vocabId, x.verdict]));
  it('wrong article is wrong, accents are „fast richtig“, alternatives, all parts', () => {
    expect(grade({ h: 'le maison', g: 'aller', e: 'ecole', v: 'la voiture', s: 'been, be, was' })).toEqual({ h: 'wrong', g: 'exact', e: 'close', v: 'exact', s: 'exact' });
  });
  it('missing parts and empty answers are wrong, a typo is „fast richtig“', () => {
    expect(grade({ h: 'la maisn', s: 'be, was' })).toEqual({ h: 'close', g: 'wrong', e: 'wrong', v: 'wrong', s: 'wrong' });
  });
  it('counts and summary', () => {
    const t = tally(gradeTyped(words, new Map([['g', 'aller'], ['e', 'ecole']])));
    expect(t).toEqual({ correct: 1, close: 1, total: 5 });
    expect(summaryText({ count: 3, last: { correct: 34, close: 0, total: 40, at: 0 } })).toBe('Training: 3× geübt, zuletzt 34/40');
  });
});

describe('exam_practice (database)', () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  beforeAll(async () => ({ db, dispose } = await freshDb()));
  afterAll(() => dispose());

  it('stores training tests as their own sessions; they do not move the cards', async () => {
    const user = await data.upsertUserFromOidc(db, { sub: 'ep1', name: 'Eltern' });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name: 'Kid' });
    const list = await data.createList(db, family.id, { name: 'Unit 1', foreign_lang: 'en' });
    await data.addVocab(db, list, [
      { foreign: 'house', native: 'Haus' },
      { foreign: 'dog', native: 'Hund' },
      { foreign: 'cat', native: 'Katze' },
    ]);
    await data.assignList(db, kid, list);
    const { exam } = await data.createExam(db, family.id, kid, { name: 'Test 1', date: '2099-01-01', list: list.id }, Date.UTC(2026, 11, 9));
    const { words } = await p.examForPractice(db, kid, exam.id);
    expect(words.map((w) => w.prompt)).toEqual(['Haus', 'Hund', 'Katze']);
    const answers = new Map([[words[0].vocabId, 'house'], [words[1].vocabId, 'dgo']]);
    await p.saveExamPractice(db, kid, exam, p.gradeTyped(words, answers), 1000);
    await p.saveExamPractice(db, kid, exam, p.gradeTyped(words, new Map(words.map((w) => [w.vocabId, w.expected]))), 2000);
    const history = await p.examPractices(db, kid.id, exam.id);
    expect(history.map((h) => [h.correct, h.close, h.total])).toEqual([[3, 0, 3], [1, 0, 3]]);
    expect(p.nextPracticeWords(words.map((w) => w.vocabId), history[1])).toEqual([words[1].vocabId, words[2].vocabId]);
    // Typed answers are stored (with their session), but not for learning: no card moves.
    const stored = await db.prepare("SELECT COUNT(*) AS n FROM answers WHERE student_id = ? AND format = 'typed'").bind(kid.id).first<{ n: number }>();
    expect(stored?.n).toBe(6);
    const learning = await db.prepare('SELECT COUNT(*) AS n FROM learning_answers WHERE student_id = ?').bind(kid.id).first<{ n: number }>();
    expect(learning?.n).toBe(0);
    expect((await data.kidProgress(db, kid)).lists[0].seen).toBe(0);
  });
});
