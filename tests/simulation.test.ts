import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { berlinDate, examWordsPerRound } from '../src/lib/exam';
import { freshDb } from './helpers';

/**
 * Simulation of the learning logic over several weeks with a test: a kid
 * with 40 English words (both directions) does both to-dos every day
 * (oral and written, 10 tasks each; about one answer in five wrong). Then a
 * test with 7 of the words is entered six days ahead. Checks the rules of
 * README "Abfragerichtung" and "Vokabeltests": the test-word share per day
 * (Testmischung), no backlog while the test is coming, ~85 % productive.
 */
let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

const DAY = 86_400_000;
const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 15);
const log = process.env.SIM_LOG ? console.log : () => {};

describe('simulation', () => {
  it('mixes test words by the table, keeps the backlog flat and asks ~85 % productively', async () => {
    const user = await data.upsertUserFromOidc(db, { sub: 'sim', name: 'Sim' });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name: 'Kind' });
    const list = await data.createList(db, family.id, { name: 'Unit 1', foreign_lang: 'en' });
    await data.addVocab(db, list, Array.from({ length: 40 }, (_, i) => ({ foreign: `w${i + 1}`, native: `W${i + 1}`, tags: i >= 14 && i < 21 ? ['Test'] : [] })));
    await data.assignList(db, kid, list, 'both');

    let asked = 0;
    let productive = 0;
    let answer = 0;
    const play = async (cards: data.SessionCard[], tasks: number, t: number) => {
      const shown = cards.slice(0, tasks);
      for (const [i, c] of shown.entries()) {
        if (c.intro) continue; // "Kennenlernen": nothing is stored
        asked++;
        if (c.direction === 'to_foreign') productive++;
        const grade = ++answer % 5 === 0 ? 'again' : 'good';
        await data.recordReview(db, kid, { vocabId: c.vocabId, direction: c.direction, grade, mode: c.extra ? 'extra' : 'learn' }, t + i * 20_000);
      }
      return shown;
    };
    const dueNow = async (t: number) => (await data.kidLanguages(db, kid, t))[0].due;
    const day = async (t: number, examIds?: Set<string>) => {
      const todos = await data.kidTodos(db, kid, t, { oral: true });
      const out: { style: string; kind?: string; testWords: number; tasks: number; todoDone: boolean }[] = [];
      for (const item of todos.items) {
        if (item.examKind === 'warmup') {
          out.push({ style: item.style, kind: 'warmup', testWords: 0, tasks: 0, todoDone: item.done });
          continue;
        }
        const style = item.style;
        const pkg = await data.buildPackage(db, kid, { size: item.params.n, lang: item.params.lang, examId: item.params.exam, style }, t);
        const tasks = pkg.examKind === 'probe' ? Math.min(20, pkg.cards.length) : item.params.n;
        expect(pkg.cards.length).toBeLessThanOrEqual(tasks);
        const shown = await play(pkg.cards, tasks, t + (style === 'oral' ? 0 : 3_600_000));
        const testWords = new Set(shown.filter((c) => examIds?.has(c.vocabId)).map((c) => c.vocabId)).size;
        out.push({ style, kind: pkg.examKind ?? undefined, testWords, tasks: shown.length, todoDone: item.done });
        log(berlinDate(t), style, pkg.examKind ?? '', `test ${testWords}`, shown.map((c) => `${c.prompt}${c.direction === 'to_foreign' ? '>' : '<'}${c.intro ? 'i' : ''}${c.extra ? 'x' : ''}`).join(' '));
      }
      return out;
    };

    // Two weeks of normal practice.
    for (let d = 0; d < 12; d++) {
      const rounds = await day(at(2026, 11, 23) + d * DAY);
      if (d > 0) expect(rounds.every((r) => r.tasks === 10)).toBe(true); // day 1: only 3 new words to meet
    }
    const share0 = productive / asked;
    const words0 = await db.prepare('SELECT COUNT(DISTINCT vocab_id) AS n FROM card_state WHERE kid_id = ?').bind(kid.id).first<{ n: number }>();
    log('after 12 days: productive', share0.toFixed(2), 'words started', words0?.n);
    // 5 new words a day at most.
    expect(words0!.n).toBeLessThanOrEqual(12 * 5);

    // A test on Friday 11.12. with w15–w21 (direction: default = German → English), entered on Saturday.
    const ex = await data.createExam(db, family.id, kid, { name: 'Vokabeltest', date: '2026-12-11', list: list.id, tags: ['Test'] }, at(2026, 12, 5));
    expect(ex.direction).toBe('to_foreign');
    const examIds = new Set(ex.vocab.map((v) => v.id));
    const dueStart = await dueNow(at(2026, 12, 5));
    const dues: number[] = [];
    for (let d = 0; d <= 6; d++) {
      const t = at(2026, 12, 5) + d * DAY;
      const daysLeft = 6 - d;
      const rounds = await day(t, examIds);
      dues.push(await dueNow(t + 2 * 3_600_000));
      log(berlinDate(t), 'days left', daysLeft, rounds.map((r) => `${r.style}:${r.kind}:${r.testWords}/${r.tasks}`).join(' '), 'due after', dues.at(-1));
      for (const r of rounds) {
        if (daysLeft === 0) {
          // Test day: both to-dos count as done, the warm-up is optional.
          expect(r).toMatchObject({ kind: 'warmup', todoDone: true });
        } else if (r.kind === 'probe') {
          expect(daysLeft).toBe(1);
          expect(r.style).toBe('written');
          expect(r.testWords).toBe(7);
        } else {
          expect(r.kind).toBe('mix');
          expect(r.testWords).toBe(Math.min(7, examWordsPerRound(daysLeft, 10)));
          expect(r.tasks).toBe(10); // always a full round
        }
      }
    }
    // No backlog explosion during the test week (before: 7 → 35 due cards).
    log('due at start', dueStart, 'during the week', dues.join(' '));
    // While the kid practises, nothing piles up; on the test day (no round needed) one day's reviews come due.
    expect(Math.max(...dues.slice(0, -1))).toBeLessThanOrEqual(dueStart);
    expect(dues.at(-1)!).toBeLessThanOrEqual(2 * dueStart);

    // Overall about 85 % productive (written 100 %, oral 70 %).
    const share = productive / asked;
    log('productive share', share.toFixed(3), `${productive}/${asked}`);
    expect(share).toBeGreaterThan(0.8);
    expect(share).toBeLessThan(0.9);
  }, 120_000);
});
