import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDayPlan, examIntroToday, extendPlan, prunePlan, type PlanExamInput, type PlanLangInput } from '../src/lib/daily-plan';
import * as data from '../src/lib/db';
import * as g from '../src/lib/gamification';
import { DAY } from '../src/lib/srs';
import { freshDb } from './helpers';

// Sunday 2026-12-06, 10:00 in Germany.
const T = Date.UTC(2026, 11, 6, 9);
const word = (id: string) => ({ id, foreign: id, native: id.toUpperCase() });
const lang = (code: string, fresh: number, o: Partial<PlanLangInput> = {}): PlanLangInput => ({
  lang: code,
  name: code === 'fr' ? 'Französisch' : 'Englisch',
  words: 40,
  known: 10,
  due: 0,
  mcOpen: fresh,
  lastPracticedAt: T - DAY,
  freshWords: Array.from({ length: fresh }, (_, i) => word(`${code}${i}`)),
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
  it('plans to-dos and new words per language, independently; words are copied', () => {
    const p = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('en', 20), lang('fr', 2)], exams: [] });
    expect(p.todos.map((x) => x.key)).toEqual(['en:written', 'en:oral', 'en:mc', 'fr:written', 'fr:oral', 'fr:mc']);
    expect(p.langs[0]).toMatchObject({ lang: 'en', exams: [] });
    expect(p.langs[0].newWords.map((w) => w.id)).toEqual(['en0', 'en1', 'en2', 'en3', 'en4']);
    expect(p.langs[0].newWords[0]).toEqual({ id: 'en0', foreign: 'en0', native: 'EN0' });
    // A French test changes nothing for English.
    const withExam = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('en', 20), lang('fr', 2)], exams: [exam({ daysLeft: 3, unintroduced: [{ lang: 'fr', word: word('x') }] })] });
    expect(withExam.langs.find((l) => l.lang === 'en')).toEqual(p.langs[0]);
    // 3 days before the test one word can still be introduced: no warning.
    expect(withExam.langs.find((l) => l.lang === 'fr')).toMatchObject({ newWords: [], exams: [{ id: 'e1', introduce: [word('x')], fits: true }] });
    const late = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('fr', 2)], exams: [exam({ daysLeft: 2, unintroduced: [{ lang: 'fr', word: word('x') }] })] });
    expect(late.langs[0].exams[0]).toMatchObject({ introduce: [word('x')], fits: false });
    // Entered in time: no warning.
    const early = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('fr', 2)], exams: [exam({ daysLeft: 6, unintroduced: [{ lang: 'fr', word: word('x') }] })] });
    expect(early.langs[0].exams[0]).toMatchObject({ introduce: [word('x')], fits: true });
  });

  it('introduces all test words at least 3 days before the test, front-loaded, at most 10 a day', () => {
    expect(examIntroToday(14, 10)).toBe(2);
    expect(examIntroToday(20, 5)).toBe(7);
    expect(examIntroToday(40, 5)).toBe(10);
    expect(examIntroToday(5, 3)).toBe(5);
    expect(examIntroToday(50, 4)).toBe(10);
    for (const [words, days] of [
      [7, 10],
      [30, 6],
      [12, 5],
    ]) {
      let left = words;
      for (let d = days; d >= 3 && left > 0; d--) left -= examIntroToday(left, d);
      expect(left).toBe(0);
    }
  });

  it('extends a stored plan: new to-dos and languages are added, nothing removed', () => {
    const stored = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('en', 3)], exams: [] });
    const fresh = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('en', 0, { known: 2 }), lang('fr', 3)], exams: [] });
    const ext = extendPlan(stored, fresh);
    expect(ext.todos.map((x) => x.key)).toEqual(['en:written', 'en:oral', 'en:mc', 'fr:written', 'fr:oral', 'fr:mc']);
    expect(ext.langs.map((l) => l.lang)).toEqual(['en', 'fr']);
    expect(ext.langs[0]).toEqual(stored.langs[0]);
  });

  it('prunes a stored plan: open required to-dos of a removed list go, done ones stay', () => {
    const stored = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('en', 3), lang('fr', 3)], exams: [] });
    const fresh = buildDayPlan({ date: '2026-12-06', t: T, langs: [lang('en', 3)], exams: [] });
    const p = prunePlan(stored, fresh, new Set(['fr:oral']));
    expect(p.todos.map((x) => x.key)).toEqual(['en:written', 'en:oral', 'en:mc', 'fr:oral']);
    expect(p.langs.map((l) => l.lang)).toEqual(['en', 'fr']);
    expect(prunePlan(stored, fresh, new Set()).langs.map((l) => l.lang)).toEqual(['en']);
  });
});

describe('day plan (stored)', () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  beforeAll(async () => ({ db, dispose } = await freshDb()));
  afterAll(() => dispose());

  it('is stored once a day, fixed, extended by a hook during the day; the history survives deletions', async () => {
    const user = await data.upsertUserFromOidc(db, { sub: 'plan', name: 'P' });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name: 'Jesse' });
    const en = await data.createList(db, family.id, { name: 'En', foreign_lang: 'en' });
    await data.addVocab(db, en, Array.from({ length: 20 }, (_, i) => ({ foreign: `w${i}`, native: `W${i}` })));
    await data.assignList(db, kid, en, 'both', T);
    const rows = async () => (await db.prepare('SELECT date, plan, required, done FROM daily_plans WHERE kid_id = ?').bind(kid.id).all<{ date: string; plan: string; required: string; done: string }>()).results;

    expect(await data.planAllKids(db, T)).toBeGreaterThanOrEqual(1);
    const first = await rows();
    expect(first).toHaveLength(1);
    // Every language with words: all three to-dos, also with nothing known yet.
    expect(first[0]).toMatchObject({ date: '2026-12-06', required: '["en:written","en:oral","en:mc"]', done: '[]' });
    await data.planAllKids(db, T + 3_600_000); // the cron again: nothing changes
    expect(await rows()).toEqual(first);
    const todos = await data.kidTodos(db, kid, T);
    expect(todos.items.map((i) => i.key)).toEqual(['en:written', 'en:oral', 'en:mc']);
    expect(todos.plan.langs[0].newWords).toHaveLength(5);

    // A French list and a test during the day: appended by the hook.
    const fr = await data.createList(db, family.id, { name: 'Fr', foreign_lang: 'fr' });
    await data.addVocab(db, fr, Array.from({ length: 12 }, (_, i) => ({ foreign: `m${i}`, native: `M${i}` })));
    await data.assignList(db, kid, fr, 'both', T);
    const { exam: ex } = await data.createExam(db, family.id, kid, { name: 'Contrôle', date: '2026-12-12', list: fr.id }, T);
    const { plan } = await data.ensureDailyPlan(db, kid, T + 1000);
    expect(plan.todos.map((x) => x.key).sort()).toEqual(['en:mc', 'en:oral', 'en:written', 'fr:mc', 'fr:oral', 'fr:written']);
    expect(plan.langs.find((l) => l.lang === 'en')).toEqual(todos.plan.langs[0]);

    // A round finished: recorded in the snapshot; the day counts for the streak.
    await g.recordRound(db, kid, { id: 'round-plan-1', mode: 'learn', cards: 4, firstTryGood: 4, tasks: 5, startedAt: T + 2000, lang: 'en', style: 'mc' }, T + 60_000);
    expect(JSON.parse((await rows())[0].done)).toEqual(['en:mc']);
    for (const [i, style] of (['oral', 'written'] as const).entries())
      await g.recordRound(db, kid, { id: `round-plan-en-${style}`, mode: 'learn', cards: 5, firstTryGood: 5, tasks: 5, startedAt: T + 3000 + i, lang: 'en', style }, T + 61_000 + i);
    // Too short (less than half the tasks): not counted.
    const short = await g.recordRound(db, kid, { id: 'round-plan-2', mode: 'learn', cards: 2, firstTryGood: 2, tasks: 10, startedAt: T + 70_000, lang: 'fr', style: 'mc' }, T + 90_000);
    expect(short.counted).toBe(false);

    // Deleting the French list during the day: its open to-do leaves today's
    // plan, the day can still be finished ("geschafft").
    await data.deleteList(db, fr, T + 95_000);
    expect((await data.ensureDailyPlan(db, kid, T + 100_000)).plan.todos.map((x) => x.key).sort()).toEqual(['en:mc', 'en:oral', 'en:written']);
    expect((await data.kidTodos(db, kid, T + 100_000)).allDone).toBe(true);
    expect(ex.id).toBeTruthy();
    // Next day: a new plan; unassigning there leaves the past day untouched.
    await data.ensureDailyPlan(db, kid, T + DAY);
    expect((await rows()).map((r) => r.date).sort()).toEqual(['2026-12-06', '2026-12-07']);
    const day1 = (await rows()).find((r) => r.date === '2026-12-06');
    await data.unassignList(db, kid, en, T + DAY);
    expect((await rows()).find((r) => r.date === '2026-12-06')).toEqual(day1);
    expect(JSON.parse((await rows()).find((r) => r.date === '2026-12-07')!.plan).todos).toEqual([]);
  });

  it('Jesse: a plan built with the older rules gains the missing tasks on the next load (old-flow words count as known)', async () => {
    const user = await data.upsertUserFromOidc(db, { sub: 'jesse', name: 'J' });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name: 'Jesse2' });
    const fr = await data.createList(db, family.id, { name: 'Fr', foreign_lang: 'fr' });
    const en = await data.createList(db, family.id, { name: 'En', foreign_lang: 'en' });
    await data.addVocab(db, fr, Array.from({ length: 10 }, (_, i) => ({ foreign: `m${i}`, native: `M${i}` })));
    const { added: enWords } = await data.addVocab(db, en, Array.from({ length: 22 }, (_, i) => ({ foreign: `w${i}`, native: `W${i}` })));
    await data.assignList(db, kid, fr, 'both', T);
    await data.assignList(db, kid, en, 'both', T);
    // English learned in the old flow: right answers foreign → German.
    for (const v of enWords.slice(0, 3)) await data.recordReview(db, kid, { vocabId: v.id, direction: 'to_native', grade: 'good', mode: 'learn', style: 'oral' }, T - DAY);
    expect((await data.knownWords(db, kid.id, enWords.map((v) => v.id))).size).toBe(3);
    // Today's plan as stored by the old rules (prod, 2026-12-07): English only multiple choice.
    const fresh = (await data.ensureDailyPlan(db, kid, T)).plan;
    const old = { ...fresh, rules: undefined, todos: fresh.todos.filter((x) => x.lang === 'fr' || x.style === 'mc') };
    await db.prepare("UPDATE daily_plans SET plan = ?, required = ?, done = '[\"en:mc\"]' WHERE kid_id = ? AND date = '2026-12-06'").bind(JSON.stringify(old), JSON.stringify(old.todos.map((x) => x.key)), kid.id).run();
    // The next page load extends it; done stays.
    const { plan, done } = await data.ensureDailyPlan(db, kid, T + 1000);
    expect(plan.todos.map((x) => x.key).sort()).toEqual(['en:mc', 'en:oral', 'en:written', 'fr:mc', 'fr:oral', 'fr:written']);
    expect(plan.rules).toBe(2);
    expect([...done]).toEqual(['en:mc']);
    const row = await db.prepare("SELECT required FROM daily_plans WHERE kid_id = ? AND date = '2026-12-06'").bind(kid.id).first<{ required: string }>();
    expect(JSON.parse(row!.required).sort()).toEqual(['en:mc', 'en:oral', 'en:written', 'fr:mc', 'fr:oral', 'fr:written']);
    // The English test is full: the 3 known words, then practised and new ones.
    const test = await data.createTest(db, kid, { lang: 'en' }, T + 2000);
    expect(test.items).toHaveLength(10);
    expect(test.items.slice(0, 3).map((it) => it.vocab_id).sort()).toEqual(enWords.slice(0, 3).map((v) => v.id).sort());
    const oral = await data.buildPackage(db, kid, { mode: 'oral', lang: 'en', size: 10 }, T + 3000);
    expect(oral.tasks).toBe(10);
  });

  it('an offline round counts for the day it was played', async () => {
    const user = await data.upsertUserFromOidc(db, { sub: 'offline', name: 'O' });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name: 'Ida' });
    const en = await data.createList(db, family.id, { name: 'En', foreign_lang: 'en' });
    await data.addVocab(db, en, Array.from({ length: 6 }, (_, i) => ({ foreign: `w${i}`, native: `W${i}` })));
    await data.assignList(db, kid, en, 'both', T);
    // Played Sunday evening, reported Monday morning.
    const played = Date.UTC(2026, 11, 6, 19);
    await g.recordRound(db, kid, { id: 'round-off-1', mode: 'learn', cards: 5, firstTryGood: 5, tasks: 5, startedAt: played, durationMs: 300_000, lang: 'en', style: 'mc' }, played + DAY / 2);
    const r = await db.prepare('SELECT finished_at FROM rounds WHERE id = ?').bind('round-off-1').first<{ finished_at: number }>();
    expect(r!.finished_at).toBe(played + 300_000);
    const day = await db.prepare("SELECT done FROM daily_plans WHERE kid_id = ? AND date = '2026-12-06'").bind(kid.id).first<{ done: string }>();
    expect(JSON.parse(day!.done)).toEqual(['en:mc']);
  });
});
