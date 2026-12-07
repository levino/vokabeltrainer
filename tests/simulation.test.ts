import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { berlinDate, examWordsPerRound } from '../src/lib/exam';
import { freshDb } from './helpers';

/**
 * Simulation of the learning logic over several weeks with a test: a kid
 * with 80 English words does every to-do of "Heute zu tun" each day (multiple
 * choice, oral, written test; about one answer in five wrong). Then a test with
 * 12 words, 10 of them never practised, is entered six days ahead. Checks:
 * the fixed to-dos, new test words introduced by 3 days before the test, test
 * words dominate the rounds in the week before, every round has full size.
 */
let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

const DAY = 86_400_000;
const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 15);
const log = process.env.SIM_LOG ? console.log : () => {};

describe('simulation', () => {
  it('fixed to-dos every day, test words introduced in time and dominating the week before', async () => {
    const user = await data.upsertUserFromOidc(db, { sub: 'sim', name: 'Sim' });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name: 'Kind' });
    const list = await data.createList(db, family.id, { name: 'Unit 1', foreign_lang: 'en' });
    await data.addVocab(db, list, Array.from({ length: 80 }, (_, i) => ({ foreign: `w${i + 1}`, native: `W${i + 1}`, tags: i >= 68 ? ['Test'] : [] })));
    // Ten days of normal practice: all three to-dos every day, always full rounds.
    const start = at(2026, 11, 25);
    await data.assignList(db, kid, list, 'both', start - 3_600_000);

    let answer = 0;
    const grade = () => (++answer % 5 === 0 ? 'again' : 'good');
    const day = async (t: number, examIds?: Set<string>) => {
      const todos = await data.kidTodos(db, kid, t, { oral: true });
      const out: { style: string; testWords: number; tasks: number; avail?: number }[] = [];
      for (const [k, item] of todos.items.entries()) {
        const tt = t + k * 3_600_000;
        if (item.style === 'written') {
          // Known test words that do not sit yet: what the test words' share can take.
          const ctx = await data.loadWordCandidates(db, kid, { lang: 'en' }, tt);
          const avail = ctx.cands.filter((c) => examIds?.has(c.vocabId) && c.known && !c.secure).length;
          const test = await data.createTest(db, kid, { lang: 'en' }, tt);
          await data.saveTestReading(db, test, data.gradeAnswers(test.items, test.items.map((it) => ({ number: it.n, text: grade() === 'good' ? it.expected : 'xyz', legible: true }))));
          const r = await data.finishTest(db, kid, await data.getTest(db, family.id, test.id), {}, tt + 60_000);
          expect(r.counted).toBe(true);
          out.push({ style: 'written', testWords: test.items.filter((it) => examIds?.has(it.vocab_id)).length, tasks: test.items.length, avail });
          continue;
        }
        const pkg = await data.buildPackage(db, kid, { mode: item.style === 'oral' ? 'oral' : 'mc', lang: 'en', size: 10 }, tt);
        for (const [i, c] of pkg.cards.entries()) {
          if (c.intro) continue;
          const g = item.style === 'mc' ? (grade() === 'good' ? 'hard' : 'again') : grade();
          await data.recordReview(db, kid, { vocabId: c.vocabId, direction: c.direction, grade: g, mode: c.practice ? 'practice' : 'learn', style: item.style === 'mc' ? 'mc' : 'oral' }, tt + i * 20_000);
        }
        out.push({ style: item.style, testWords: new Set(pkg.cards.filter((c) => !c.intro && examIds?.has(c.vocabId)).map((c) => c.vocabId)).size, tasks: pkg.tasks });
        log(berlinDate(t), item.style, pkg.tasks, pkg.cards.map((c) => `${c.answer}${c.intro ? 'i' : ''}${c.practice ? 'p' : ''}`).join(' '));
      }
      return { todos, rounds: out };
    };

    const first = await day(start);
    expect(first.rounds.map((r) => r.style).sort()).toEqual(['mc', 'oral', 'written']);
    for (const r of first.rounds) expect(r.tasks).toBe(10);
    for (let d = 1; d < 10; d++) {
      const { rounds } = await day(start + d * DAY);
      expect(rounds.map((r) => r.style).sort()).toEqual(['mc', 'oral', 'written']);
      for (const r of rounds) expect(r.tasks).toBe(10);
    }

    // A test on Friday 11.12. with w29–w40, entered on Saturday 5.12.
    const ex = await data.createExam(db, family.id, kid, { name: 'Vokabeltest', date: '2026-12-11', list: list.id, tags: ['Test'] }, at(2026, 12, 5));
    const examIds = new Set(ex.vocab.map((v) => v.id));
    const unseen = async () => {
      const known = await data.knownWords(db, kid.id, [...examIds]);
      return [...examIds].filter((id) => !known.has(id)).length;
    };
    log('test words not known yet', await unseen());
    for (let d = 0; d <= 6; d++) {
      const t = at(2026, 12, 5) + d * DAY;
      const daysLeft = 6 - d;
      const { todos, rounds } = await day(t, examIds);
      log(berlinDate(t), 'days left', daysLeft, rounds.map((r) => `${r.style}:${r.testWords}/${r.tasks}`).join(' '), 'not known', await unseen());
      if (daysLeft === 0) expect(todos.items.every((i) => i.optional)).toBe(true);
      // Once known, the test words (12 of 80) dominate the oral rounds and the test – until they sit.
      if (daysLeft > 0 && daysLeft <= 2) for (const r of rounds) if (r.style !== 'mc') expect(r.testWords).toBeGreaterThanOrEqual(4);
      if (daysLeft === 2) {
        const w = rounds.find((r) => r.style === 'written')!;
        expect(w.testWords).toBeGreaterThanOrEqual(Math.min(examWordsPerRound(2, 10), w.avail!));
      }
      // Every test word has met the kid 3 days before the test.
      if (daysLeft === 3) {
        const seen = await db.prepare('SELECT COUNT(DISTINCT vocab_id) AS n FROM reviews WHERE kid_id = ? AND vocab_id IN (SELECT value FROM json_each(?))').bind(kid.id, JSON.stringify([...examIds])).first<{ n: number }>();
        expect(seen?.n).toBe(examIds.size);
      }
    }
  }, 180_000);
});
