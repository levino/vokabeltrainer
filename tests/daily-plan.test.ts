import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDayPlan, examIntroToday, type PlanExamInput, type PlanLangInput } from '../src/lib/daily-plan';
import * as data from '../src/lib/db';
import { DAY } from '../src/lib/srs';
import { freshDb } from './helpers';

// Sunday 2026-12-06, 10:00 in Germany.
const T = Date.UTC(2026, 11, 6, 9);
const lang = (code: string, fresh: number, o: Partial<PlanLangInput> = {}): PlanLangInput => ({
  lang: code,
  name: code === 'fr' ? 'Französisch' : 'Englisch',
  cards: 40,
  due: 0,
  fresh,
  lastPracticedAt: T - DAY,
  freshWords: Array.from({ length: fresh }, (_, i) => `${code}${i}`),
  ...o,
});
const exam = (o: Partial<PlanExamInput> & { daysLeft: number; unintroduced: PlanExamInput['unintroduced'] }): PlanExamInput => ({
  id: 'e1',
  name: 'Test',
  date: '2026-12-11',
  langs: ['fr'],
  ...o,
});

describe('day plan (pure)', () => {
  it('plans to-dos and new words per language, independently', () => {
    const p = buildDayPlan({ date: '2026-12-06', t: T, sessionSize: 10, langs: [lang('en', 20), lang('fr', 2)], exams: [] });
    expect(p.todos.map((x) => x.key)).toEqual(['en:oral', 'en:written', 'fr:oral', 'fr:written']);
    expect(p.langs).toEqual([
      { lang: 'en', newWords: ['en0', 'en1', 'en2', 'en3', 'en4', 'en5'], exam: null },
      { lang: 'fr', newWords: ['fr0', 'fr1'], exam: null },
    ]);
    // A French test changes nothing for English.
    const withExam = buildDayPlan({
      date: '2026-12-06',
      t: T,
      sessionSize: 10,
      langs: [lang('en', 20), lang('fr', 2)],
      exams: [exam({ daysLeft: 2, unintroduced: [{ lang: 'fr', vocabId: 'x' }] })],
    });
    expect(withExam.langs.find((l) => l.lang === 'en')).toEqual(p.langs[0]);
    expect(withExam.langs.find((l) => l.lang === 'fr')).toMatchObject({ newWords: [], exam: { introduce: ['x'] } });
  });

  it('introduces all test words at least 3 days before the test, front-loaded', () => {
    expect(examIntroToday(14, 10)).toBe(2);
    expect(examIntroToday(20, 5)).toBe(10);
    expect(examIntroToday(5, 3)).toBe(5);
    expect(examIntroToday(5, 1)).toBe(5);
    // Simulated: the planned words are introduced each day → done by 3 days before.
    for (const [words, days] of [
      [7, 10],
      [30, 6],
      [12, 4],
    ]) {
      let left = words;
      for (let d = days; d > 3 && left > 0; d--) left -= examIntroToday(left, d);
      expect(left).toBe(0);
    }
  });
});

describe('day plan (stored)', () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  beforeAll(async () => ({ db, dispose } = await freshDb()));
  afterAll(() => dispose());

  it('is built lazily, stored once a day, idempotent, and rebuilt when lists or tests change', async () => {
    const user = await data.upsertUserFromOidc(db, { sub: 'plan', name: 'P' });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name: 'Jesse' });
    const en = await data.createList(db, family.id, { name: 'En', foreign_lang: 'en' });
    await data.addVocab(db, en, Array.from({ length: 20 }, (_, i) => ({ foreign: `w${i}`, native: `W${i}` })));
    await data.assignList(db, kid, en, 'both');
    const rows = async () => (await db.prepare('SELECT date, plan FROM daily_plans WHERE kid_id = ?').bind(kid.id).all<{ date: string; plan: string }>()).results;

    expect(await data.planAllKids(db, T)).toBeGreaterThanOrEqual(1);
    const first = await rows();
    expect(first).toHaveLength(1);
    expect(first[0].date).toBe('2026-12-06');
    await data.planAllKids(db, T + 3_600_000); // the cron again: nothing changes
    expect(await rows()).toEqual(first);
    const todos = await data.kidTodos(db, kid, T);
    expect(todos.items.map((i) => i.key)).toEqual(['en:oral', 'en:written']);
    expect(todos.plan.langs[0].newWords).toHaveLength(6);

    // A French list and a test during the day: the plan is rebuilt.
    const fr = await data.createList(db, family.id, { name: 'Fr', foreign_lang: 'fr' });
    await data.addVocab(db, fr, Array.from({ length: 12 }, (_, i) => ({ foreign: `m${i}`, native: `M${i}` })));
    await data.assignList(db, kid, fr, 'both');
    const { exam: ex } = await data.createExam(db, family.id, kid, { name: 'Contrôle', date: '2026-12-12', list: fr.id }, T);
    const { plan } = await data.ensureDailyPlan(db, kid, T + 1000);
    expect(plan.todos.map((x) => x.key)).toEqual(['fr:oral', 'fr:written', 'en:oral', 'en:written']);
    const frPlan = plan.langs.find((l) => l.lang === 'fr')!;
    expect(frPlan.exam).toMatchObject({ id: ex.id, daysLeft: 6, stillNew: 12, introduce: expect.any(Array) });
    expect(frPlan.exam!.introduce).toHaveLength(4); // 12 words over 3 days
    // English is the same as before.
    expect(plan.langs.find((l) => l.lang === 'en')).toEqual(todos.plan.langs[0]);
    // The test round brings today's planned test words first.
    const pkg = await data.buildPackage(db, kid, { examId: ex.id, size: 10, style: 'written' }, T + 2000);
    const asked = pkg.cards.filter((c) => !c.intro).map((c) => c.vocabId);
    for (const id of frPlan.exam!.introduce) expect(asked).toContain(id);
    // Next day: a new plan.
    await data.ensureDailyPlan(db, kid, T + DAY);
    expect((await rows()).map((r) => r.date).sort()).toEqual(['2026-12-06', '2026-12-07']);
  });
});
