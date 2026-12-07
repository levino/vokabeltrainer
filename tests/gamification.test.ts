import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import * as g from '../src/lib/gamification';
import { handleMcp } from '../src/lib/mcp/handler';
import { DAY } from '../src/lib/srs';
import { freshDb } from './helpers';

const stats = (patch: Partial<g.KidStats> = {}): g.KidStats => ({ ...g.emptyStats(), ...patch });
const rule = (code: string) => g.achievementByCode(code)!;
/** 2026-03-02 is a Monday. */
const MON = Math.floor(Date.UTC(2026, 2, 2) / DAY);

describe('points', () => {
  it('rewards right answers most and trying a little', () => {
    expect(g.reviewPoints('good')).toBeGreaterThan(g.reviewPoints('hard'));
    expect(g.reviewPoints('hard')).toBeGreaterThan(g.reviewPoints('again'));
    expect(g.reviewPoints('again')).toBeGreaterThan(0);
  });
  it('gives a round bonus, more for a perfect round of at least 5 cards', () => {
    expect(g.roundPoints(0, 0)).toBe(0);
    expect(g.roundPoints(4, 4)).toBe(g.POINTS.round);
    expect(g.roundPoints(5, 4)).toBe(g.POINTS.round);
    expect(g.roundPoints(5, 5)).toBe(g.POINTS.round + g.POINTS.perfectRound);
    expect(g.isPerfectRound(20, 20)).toBe(true);
  });
  it('gives a test bonus, more for a perfect test', () => {
    expect(g.testPoints(7, 8)).toBe(g.POINTS.test);
    expect(g.testPoints(8, 8)).toBe(g.POINTS.test + g.POINTS.perfectTest);
  });
});

describe('levels', () => {
  it('starts at level 1 and climbs at the thresholds', () => {
    expect(g.levelFor(0)).toMatchObject({ level: 1, name: 'Wortsucher', toNext: 100, progress: 0 });
    expect(g.levelFor(99).level).toBe(1);
    expect(g.levelFor(100).level).toBe(2);
    expect(g.levelFor(200)).toMatchObject({ level: 2, progress: 0.5, toNext: 100 });
    expect(g.levelFor(-5).level).toBe(1);
  });
  it('tops out at the last level', () => {
    const top = g.levelFor(1e9);
    expect(top.level).toBe(g.LEVELS.length);
    expect(top).toMatchObject({ next: null, toNext: 0, progress: 1 });
  });
  it('has strictly increasing thresholds with German names', () => {
    for (let i = 1; i < g.LEVELS.length; i++) expect(g.LEVELS[i].min).toBeGreaterThan(g.LEVELS[i - 1].min);
    expect(new Set(g.LEVELS.map((l) => l.name)).size).toBe(g.LEVELS.length);
  });
});

describe('daily goal', () => {
  it('reports progress and caps the ring at 100 %', () => {
    expect(g.dailyGoal(5, 20)).toEqual({ goal: 20, done: 5, reached: false, progress: 0.25, unit: 'Karten' });
    expect(g.dailyGoal(1, 2, 'Aufgaben').unit).toBe('Aufgaben');
    expect(g.dailyGoal(25, 20)).toMatchObject({ reached: true, progress: 1 });
    expect(g.dailyGoal(0, 0).goal).toBe(1);
  });
  it('validates goals', () => {
    expect(g.isValidDailyGoal(20)).toBe(true);
    expect(g.isValidDailyGoal(0)).toBe(false);
    expect(g.isValidDailyGoal(2.5)).toBe(false);
    expect(g.isValidWeeklyGoal(7)).toBe(true);
    expect(g.isValidWeeklyGoal(8)).toBe(false);
  });
});

describe('streaks and weeks', () => {
  it('computes best and current streaks', () => {
    expect(g.bestStreak([])).toBe(0);
    expect(g.bestStreak([1, 2, 3, 5, 6])).toBe(3);
    expect(g.currentStreak([1, 2, 3], 3)).toBe(3);
    expect(g.currentStreak([1, 2, 3], 4)).toBe(3); // today still open
    expect(g.currentStreak([1, 2, 3], 5)).toBe(0);
    expect(g.longestPause([1, 2, 10])).toBe(7);
  });
  it('has one streak rule and a German plural', () => {
    expect(g.streakOf([1, 2, 3, 7, 8], 8)).toMatchObject({ current: 2, best: 3, savedDays: [] });
    expect(g.streakOf([], 8)).toMatchObject({ current: 0, best: 0, runs: [] });
    expect([0, 1, 2].map(g.tage)).toEqual(['0 Tage', '1 Tag', '2 Tage']);
  });
  it('knows weekdays (Monday first)', () => {
    expect(g.weekday(MON)).toBe(0);
    expect(g.weekday(MON + 6)).toBe(6);
    expect(g.weekStart(MON + 4)).toBe(MON);
    expect(g.dayIndex(Date.UTC(2026, 2, 2, 13))).toBe(MON);
  });
  it('bridges one missed day per 7-day window (Serienschutz)', () => {
    // 1 2 _ 4 5: one gap bridged, 4 days.
    expect(g.streakOf([1, 2, 4, 5], 5)).toMatchObject({ current: 4, best: 4, savedDays: [3] });
    // Two gaps 4 days apart: the second one breaks the streak.
    expect(g.streakOf([1, 2, 4, 5, 6, 8], 8)).toMatchObject({ current: 1, best: 5, savedDays: [3] });
    // Gaps 7 days apart are both bridged.
    expect(g.streakOf([1, 3, 4, 5, 6, 7, 8, 9, 11], 11)).toMatchObject({ current: 9, savedDays: [2, 10] });
    // Two days missed in a row always break it.
    expect(g.streakOf([1, 2, 5], 5)).toMatchObject({ current: 1, best: 2 });
    // Yesterday missed, today still open: the saver keeps the streak alive …
    expect(g.streakOf([1, 2, 3], 5).current).toBe(3);
    // … but not when it was used within the last 7 days, or after two missed days.
    expect(g.streakOf([1, 3, 4], 6).current).toBe(0);
    expect(g.streakOf([1, 2, 3], 6).current).toBe(0);
    // Future days are ignored.
    expect(g.streakOf([1, 2, 3, 9], 3).current).toBe(3);
  });

  it('counts how often a streak got that far (repeatable badges)', () => {
    const runs = g.streakOf([1, 2, 3, 10, 11, 12, 13, 14, 20, 21], 21).runs;
    expect(runs.map((r) => r.days)).toEqual([3, 5, 2]);
    expect(g.streaksReaching(runs, 3)).toBe(2);
    expect(g.streaksReaching(runs, 5)).toBe(1);
    expect(g.streaksReaching(runs, 8)).toBe(0);
  });

  it('counts a day as practised with the daily goal or a finished round', () => {
    const days = g.practisedDaysOf(
      [
        [MON, 25],
        [MON + 1, 3],
        [MON + 2, 3],
      ],
      20,
      [MON + 2],
    );
    expect(days).toEqual([MON, MON + 2]);
  });
  it('builds the week view Mo–So without marking missed days', () => {
    const w = g.weekView(MON + 3, [MON, MON + 2], [MON, MON + 1, MON + 2], 5);
    expect(w.days.map((d) => d.label)).toEqual(['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']);
    expect(w.days.map((d) => (d.practised ? 'x' : d.some ? '.' : '-')).join('')).toBe('x.x----');
    expect(w.days[3].today).toBe(true);
    expect(w.days[4].future).toBe(true);
    expect(w).toMatchObject({ practised: 2, goal: 5, reached: false });
    expect(g.weekView(MON + 6, [MON, MON + 1, MON + 2, MON + 3, MON + 4], [], 5).reached).toBe(true);
  });
  it('lists the last 7 days, oldest first', () => {
    const l = g.lastDays(MON + 2, [MON + 2], [MON + 1, MON + 2]);
    expect(l).toHaveLength(7);
    expect(l.at(-1)).toMatchObject({ day: MON + 2, label: 'Mi', practised: true });
    expect(l.at(-2)).toMatchObject({ label: 'Di', practised: false, some: true });
  });
  it('finds weeks with the weekly goal and runs of them', () => {
    const week = (start: number, n: number) => Array.from({ length: n }, (_, i) => start + i);
    const days = [...week(MON, 5), ...week(MON + 7, 5), ...week(MON + 14, 2), ...week(MON + 21, 6)];
    expect(g.weeksReached(days, 5)).toEqual([MON, MON + 7, MON + 21]);
    expect(g.bestWeekRun(days, 5)).toBe(2);
    expect(g.bestWeekRun(days, 2)).toBe(4);
  });
});

describe('encouraging messages', () => {
  const msg = (today: number, reviewDays: number[], practised = reviewDays, goal = 5) =>
    g.encouragement({ today, reviewDays, week: g.weekView(today, practised, reviewDays, goal), streak: g.streakOf(practised, today).current });
  it('invites a beginner', () => {
    expect(msg(MON, [])).toContain('erste Runde');
  });
  it('welcomes the kid back after a pause, never shaming', () => {
    expect(msg(MON + 10, [MON, MON + 1])).toBe('Schön, dass du wieder da bist! Heute geht’s weiter. 🌈');
    expect(msg(MON + 10, [MON, MON + 10])).toContain('wieder da');
  });
  it('praises a streak', () => {
    expect(msg(MON + 5, [MON, MON + 1, MON + 2, MON + 3, MON + 4, MON + 5])).toBe('Du hast die letzten 6 Tage super durchgehalten! 🔥');
    // Today not yet practised: yesterday's streak still counts.
    expect(msg(MON + 4, [MON + 1, MON + 2, MON + 3])).toContain('3 Tage');
  });
  it('praises the week', () => {
    expect(msg(MON + 4, [MON, MON + 2])).toContain('Super fleißig diese Woche');
    expect(msg(MON + 6, [MON, MON + 2, MON + 4], undefined, 3)).toContain('Wochenziel geschafft');
  });
  it('has something nice for a single day', () => {
    expect(msg(MON + 1, [MON + 1])).toContain('heute geübt');
    expect(msg(MON + 1, [MON])).toContain('Jeder Tag zählt');
  });
  it('never mentions missing a day', () => {
    for (const m of [msg(MON + 20, [MON]), msg(MON + 3, [MON]), msg(MON + 2, [MON, MON + 1])])
      expect(m).not.toMatch(/verpasst|vergessen|schade|leider|nicht geübt/i);
  });
});

describe('achievement rules', () => {
  const cases: [string, Partial<g.KidStats>, Partial<g.KidStats>][] = [
    ['first-words', { cardsSeen: 10 }, { cardsSeen: 9 }],
    ['first-round', { rounds: 1 }, {}],
    ...g.ROUND_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [`rounds-${n}`, { rounds: n }, { rounds: n - 1 }]),
    ...g.MASTERED_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [`mastered-${n}`, { cardsMastered: n }, { cardsMastered: n - 1 }]),
    ...g.STREAK_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [
      `streak-${n}`,
      { streakDays: Array.from({ length: n }, (_, i) => i + 1) },
      { streakDays: Array.from({ length: n - 1 }, (_, i) => i + 1) },
    ]),
    ...g.ALL_DONE_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [
      `all-done-${n}`,
      { practisedDays: Array.from({ length: n }, (_, i) => i * 3) },
      { practisedDays: Array.from({ length: n - 1 }, (_, i) => i * 3), streakDays: Array.from({ length: 300 }, (_, i) => i) },
    ]),
    ['weekly-goal', { practisedDays: [MON, MON + 1, MON + 2, MON + 3, MON + 4], weeklyGoal: 5 }, { practisedDays: [MON, MON + 1, MON + 2, MON + 3, MON + 7], weeklyGoal: 5 }],
    [
      'weekly-goal-4',
      { practisedDays: [MON, MON + 7, MON + 14, MON + 21], weeklyGoal: 1 },
      { practisedDays: [MON, MON + 7, MON + 21, MON + 28], weeklyGoal: 1 },
    ],
    ...g.WEEK_RUN_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [
      `weekly-goal-${n}`,
      { practisedDays: Array.from({ length: n }, (_, i) => MON + 7 * i), weeklyGoal: 1 },
      { practisedDays: Array.from({ length: n }, (_, i) => MON + 7 * i + (i === 2 ? 7 * n : 0)), weeklyGoal: 1 },
    ]),
    ['perfect-round', { perfectRounds: 1 }, { rounds: 5 }],
    ...g.PERFECT_ROUND_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [`perfect-rounds-${n}`, { perfectRounds: n }, { perfectRounds: n - 1 }]),
    ['first-test', { testsFinished: 1 }, {}],
    ['perfect-test', { perfectTests: 1 }, { testsFinished: 3 }],
    ['early-bird', { localHours: [7] }, { localHours: [8, 2] }],
    ['night-owl', { localHours: [19] }, { localHours: [18] }],
    ['multilingual', { languages: ['en', 'fr'] }, { languages: ['en'] }],
    ['both-modes', { answerModes: ['learn', 'test', 'oral'] }, { answerModes: ['learn', 'test', 'practice'] }],
    ['pronunciation-pro', { pronunciationGood: 20 }, { pronunciationGood: 19 }],
    ['comeback', { reviewDays: [1, 9] }, { reviewDays: [1, 8] }],
    ['busy-bee', { maxReviewsInDay: 100 }, { maxReviewsInDay: 99 }],
    ['exam-hero', { examsPrepared: 1 }, {}],
    ...g.EXAM_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [`exam-hero-${n}`, { examsPrepared: n }, { examsPrepared: n - 1 }]),
  ];
  it.each(cases)('%s', (code, yes, no) => {
    expect(rule(code).unlocked(stats(yes))).toBe(true);
    expect(rule(code).unlocked(stats(no))).toBe(false);
  });
  it('covers every achievement exactly once, with emoji, name, description and hint', () => {
    expect(cases.map((c) => c[0]).sort()).toEqual(g.ACHIEVEMENTS.filter((a) => !a.retired).map((a) => a.code).sort());
    for (const a of g.ACHIEVEMENTS) expect(a.emoji && a.name && a.description && a.hint).toBeTruthy();
    expect(new Set(g.ACHIEVEMENTS.map((a) => a.code)).size).toBe(g.ACHIEVEMENTS.length);
    expect(new Set(g.ACHIEVEMENTS.filter((a) => !a.retired).map((a) => a.emoji)).size).toBe(g.ACHIEVEMENTS.filter((a) => !a.retired).length);
    expect(g.ACHIEVEMENTS.length).toBeGreaterThanOrEqual(15);
  });
  it('never unlocks retired badges again (kept only for kids who earned them)', () => {
    const retired = g.ACHIEVEMENTS.filter((a) => a.retired).map((a) => a.code);
    expect(retired).toEqual(expect.arrayContaining(['all-done-2', 'all-done-233', 'daily-goal', 'daily-goal-10']));
    const all = stats({ goalDays: 500, practisedDays: Array.from({ length: 400 }, (_, i) => i), streakDays: Array.from({ length: 400 }, (_, i) => i) });
    for (const code of retired) expect(g.timesEarned(rule(code), all)).toBe(0);
  });
  it('lists every ladder by rising threshold (only the next locked step is shown)', () => {
    const bySeries = new Map<string, number[]>();
    for (const a of g.ACHIEVEMENTS.filter((x) => x.series && !x.retired && x.progress))
      bySeries.set(a.series!, [...(bySeries.get(a.series!) ?? []), a.progress!(stats()).target]);
    for (const [, targets] of bySeries) expect(targets).toEqual([...targets].sort((a, b) => a - b));
  });
  it('recognises written and oral modes by name (hook for new learning modes)', () => {
    expect(g.classifyModes(['written', 'spoken'])).toEqual({ written: true, oral: true });
    expect(g.classifyModes(['test', 'voice'])).toEqual({ written: true, oral: true });
    expect(g.classifyModes(['oral_test'])).toEqual({ written: false, oral: true });
    expect(g.classifyModes(['pronunciation'])).toEqual({ written: false, oral: false });
  });
  it('counts repeatable streak badges per new streak', () => {
    const s = stats({ streakDays: [1, 2, 3, 4, 5, 10, 11, 12, 20, 21, 22, 24, 25] });
    expect(g.timesEarned(rule('streak-3'), s)).toBe(3);
    expect(g.timesEarned(rule('streak-5'), s)).toBe(2);
    expect(g.timesEarned(rule('streak-8'), s)).toBe(0);
    expect(g.timesEarned(rule('first-round'), stats({ rounds: 4 }))).toBe(1);
    expect(rule('streak-8').progress!(s)).toEqual({ value: 5, target: 8 });
  });
  it('has short kid-friendly hints', () => {
    expect(rule('streak-8').hint).toBe('Übe 8 Tage hintereinander.');
    expect(rule('all-done-25').hint).toBe('Schaffe an 25 Tagen alles von „Heute zu tun“.');
  });
  it('shows progress for counting badges', () => {
    expect(rule('mastered-50').progress!(stats({ cardsMastered: 12 }))).toEqual({ value: 12, target: 50 });
    expect(rule('mastered-50').progress!(stats({ cardsMastered: 70 }))).toEqual({ value: 50, target: 50 });
  });
  it('early bird and night owl use the hour in Germany', () => {
    expect(g.localHour(Date.UTC(2026, 0, 15, 6, 30))).toBe(7); // CET
    expect(g.localHour(Date.UTC(2026, 6, 15, 5, 30))).toBe(7); // CEST
  });
});

// ─────────────────────────────── with the database ───────────────────────────────

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

const setup = async (sub: string, n = 6) => {
  const user = await data.upsertUserFromOidc(db, { sub, email: `${sub}@example.test`, name: 'Anna Beispiel' });
  const family = (await data.familyOf(db, user.id))!;
  const kid = await data.createKid(db, family.id, { name: 'Mia', session_size: 30, daily_new_limit: 30 });
  const list = await data.createList(db, family.id, { name: 'Unit 1', foreign_lang: 'en' });
  const { added } = await data.addVocab(
    db,
    list,
    Array.from({ length: n }, (_, i) => ({ foreign: `word${i}`, native: `Wort${i}` })),
  );
  await data.assignList(db, kid, list, 'to_native');
  return { user, family, kid, list, words: added };
};
const answer = (kid: data.Kid, vocabId: string, grade: 'good' | 'hard' | 'again', t: number, mode: data.ReviewMode = 'learn') =>
  data.recordReview(db, kid, { vocabId, direction: 'to_foreign', grade, mode, style: mode === 'test' ? 'photo' : 'oral' }, t);

describe('points ledger', () => {
  it('books every answer via trigger with the values from POINTS', async () => {
    const { kid, words } = await setup('ledger');
    const t = Date.UTC(2026, 2, 2, 15);
    await answer(kid, words[0].id, 'good', t);
    await answer(kid, words[1].id, 'hard', t);
    await answer(kid, words[2].id, 'again', t, 'practice');
    expect(await g.totalPoints(db, kid)).toBe(g.POINTS.review.good + g.POINTS.review.hard + g.POINTS.review.again);
  });

  it('books test points via trigger, perfect tests extra', async () => {
    const { kid, family, words } = await setup('ledger-test', 5);
    const t = Date.UTC(2026, 2, 2, 15);
    for (const w of words) await answer(kid, w.id, 'good', t - 2 * DAY);
    const before = await g.totalPoints(db, kid);
    const created = await data.createTest(db, kid, { lang: 'en', n: 5 }, t);
    await data.saveTestReading(db, created, data.gradeAnswers(created.items, created.items.map((it) => ({ number: it.n, text: it.expected, legible: true }))));
    const test = await data.getTest(db, family.id, created.id);
    const r = await data.finishTest(db, kid, test, {}, t + 1000);
    expect(r).toMatchObject({ score: 5, total: 5, counted: true, wrong: [] });
    const answers = 5 * g.POINTS.review.good;
    expect((await g.totalPoints(db, kid)) - before).toBe(answers + g.testPoints(5, 5));
    const c = await g.afterTest(db, kid, test.id, t + 2000);
    expect(c.perfect).toBe(true);
    expect(c.newAchievements.map((a) => a.code)).toEqual(expect.arrayContaining(['first-test', 'perfect-test']));
  });

  it('keeps points and badges when words are deleted or days are missed', async () => {
    const { kid, family, list, words } = await setup('keep');
    const t = Date.UTC(2026, 2, 2, 15);
    for (const w of words) await answer(kid, w.id, 'good', t);
    await g.finishRound(db, kid, { id: 'round-keep-1', mode: 'learn', cards: words.length, firstTryGood: words.length, startedAt: t - 1000 }, t);
    const before = await g.kidGamification(db, kid, { t });
    expect(before.unlockedCount).toBeGreaterThan(0);
    await data.deleteList(db, (await data.findList(db, family.id, list.id))!);
    const later = await g.kidGamification(db, kid, { t: t + 30 * DAY, evaluate: true });
    expect(later.points).toBeGreaterThanOrEqual(before.points);
    expect(later.unlockedCount).toBeGreaterThanOrEqual(before.unlockedCount);
    expect(later.streak.current).toBe(0);
  });
});

describe('rounds and celebrations', () => {
  it('books a round once, with a perfect bonus, and celebrates new badges and the daily goal', async () => {
    const { kid, words } = await setup('round', 6);
    await g.setDailyGoal(db, kid, 5);
    const start = Date.UTC(2026, 2, 2, 15);
    for (const [i, w] of words.entries()) await answer(kid, w.id, 'good', start + i * 1000);
    const t = start + 10_000;
    // The daily goal is "Heute zu tun": here (no speech recognition) the English
    // multiple-choice round (known words as practice) and the written test.
    const round = { id: 'round-abc-123', mode: 'learn', cards: 6, firstTryGood: 6, startedAt: start, lang: 'en', style: 'written' };
    const mc = await g.finishRound(db, kid, { id: 'round-abc-mc', mode: 'learn', cards: 6, firstTryGood: 6, startedAt: start - 1000, lang: 'en', style: 'mc' }, t - 1, { oral: false });
    expect(mc.daily).toMatchObject({ done: 1, goal: 2, reached: false });
    const c = await g.finishRound(db, kid, round, t, { oral: false });
    const codes = [...mc.newAchievements, ...c.newAchievements].map((a) => a.code);
    expect(codes).toEqual(expect.arrayContaining(['first-round', 'perfect-round', 'all-done-1']));
    expect(c.newAchievements.map((a) => a.code)).toContain('all-done-1');
    expect(codes).not.toContain('daily-goal');
    expect(codes).not.toContain('first-words');
    expect(c.perfect).toBe(true);
    expect(c.daily).toMatchObject({ done: 2, goal: 2, unit: 'Aufgaben', reached: true, justReached: true });
    expect(c.points).toBe(mc.points + g.roundPoints(6, 6) + c.newAchievements.length * g.POINTS.achievement);

    // Reporting the same round again (a retry) books nothing new.
    const again = await g.finishRound(db, kid, round, t + 1000, { oral: false });
    expect(again.points).toBe(c.points);
    expect(again.gained).toBe(c.gained);
    expect(again.newAchievements).toEqual([]);
    const g2 = await g.kidGamification(db, kid, { t, oral: false });
    expect(g2.week.practised).toBe(1);
    expect(g2.newest).not.toBeNull();
    expect(g2.badges.filter((b) => b.unlockedAt).map((b) => b.code)).toEqual(expect.arrayContaining(codes));
    // Testheld is hooked up to exams now: visible, but not yet earned.
    expect(g2.badges.find((b) => b.code === 'exam-hero')?.unlockedAt).toBeNull();
  });

  it('earns streak badges again with every new streak and never takes them away', async () => {
    const { kid } = await setup('repeat', 2);
    const d0 = Date.UTC(2026, 2, 2, 15);
    let n = 0;
    // A day is done with both to-dos (no speech recognition): multiple choice and the written test.
    const roundOn = async (day: number) => {
      for (const style of ['mc', 'written'])
        await g.recordRound(db, kid, { id: `round-rep-${++n}x`, mode: 'learn', cards: 2, firstTryGood: 2, startedAt: d0 + day * DAY, lang: 'en', style }, d0 + day * DAY + 1000 + n);
    };
    // Days 0, 1, 3 (day 2 bridged by the saver), then a break, then 10, 11, 12.
    for (const d of [0, 1, 3]) await roundOn(d);
    let gm = await g.kidGamification(db, kid, { t: d0 + 3 * DAY + 2000, evaluate: true, oral: false });
    expect(gm.streak).toMatchObject({ current: 3, savedDays: [Math.floor(d0 / DAY) + 2] });
    expect(gm.week.days.find((d) => d.saved)?.label).toBe('Mi');
    expect(gm.badges.find((b) => b.code === 'streak-3')).toMatchObject({ times: 1 });
    expect(gm.badges.find((b) => b.code === 'all-done-1')?.unlockedAt).toBeTruthy();
    expect(gm.badges.find((b) => b.code === 'all-done-3')).toBeUndefined();
    // Only the next locked step of a series is shown.
    expect(gm.badges.filter((b) => !b.unlockedAt && b.code.startsWith('streak-')).map((b) => b.code)).toEqual(['streak-5']);
    for (const d of [10, 11, 12]) await roundOn(d);
    const t = d0 + 12 * DAY + 2000;
    const fresh = await g.evaluateAchievements(db, kid, t, undefined, false);
    expect(fresh).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'streak-3', times: 2 })]));
    gm = await g.kidGamification(db, kid, { t, oral: false });
    expect(gm.badges.find((b) => b.code === 'streak-3')).toMatchObject({ times: 2, lastAt: t });
    const refs = (await db.prepare("SELECT ref FROM points_ledger WHERE kid_id = ? AND kind = 'achievement'").bind(kid.id).all<{ ref: string }>()).results.map((r) => r.ref);
    expect(refs).toEqual(expect.arrayContaining(['streak-3', 'streak-3#2']));
    // Deleting the rounds does not take the badge (or its count) away.
    await db.prepare('DELETE FROM rounds WHERE kid_id = ?').bind(kid.id).run();
    expect(await g.evaluateAchievements(db, kid, t + DAY, undefined, false)).toEqual([]);
    gm = await g.kidGamification(db, kid, { t: t + DAY, oral: false });
    expect(gm.badges.find((b) => b.code === 'streak-3')).toMatchObject({ times: 2 });
    // MCP text and parent page read the same numbers.
    const lines = (await g.gamificationLines(db, kid, t + DAY)).join('\n');
    expect(lines).toContain('3 Tage am Stück ×2');
  });

  it('rejects malformed round ids and clamps counts', async () => {
    const { kid } = await setup('round-bad');
    await expect(g.recordRound(db, kid, { id: 'x', mode: 'learn', cards: 1, firstTryGood: 1, startedAt: 0 })).rejects.toThrow(data.UserError);
    const t = Date.UTC(2026, 2, 2, 15);
    expect((await g.recordRound(db, kid, { id: 'round-zero-0', mode: 'learn', cards: 0, firstTryGood: 0, startedAt: t }, t)).counted).toBe(false);
    await g.recordRound(db, kid, { id: 'round-big-01', mode: 'learn', cards: 9999, firstTryGood: 99999, startedAt: t }, t);
    const r = await db.prepare('SELECT cards, first_try_good FROM rounds WHERE id = ?').bind('round-big-01').first();
    expect(r).toEqual({ cards: g.MAX_ROUND_CARDS, first_try_good: g.MAX_ROUND_CARDS });
  });

  it('loads stats: hours, days, languages, modes, comeback', async () => {
    const { kid, words, family } = await setup('stats', 3);
    const fr = await data.createList(db, family.id, { name: 'Französisch', foreign_lang: 'fr' });
    const { added } = await data.addVocab(db, fr, [{ foreign: 'chat', native: 'Katze' }]);
    await data.assignList(db, kid, fr, 'to_native');
    const d0 = Date.UTC(2026, 0, 12, 6); // 07:00 in Berlin
    await answer(kid, words[0].id, 'good', d0);
    await answer(kid, words[1].id, 'good', d0 + 9 * DAY + 13 * 3600_000); // 20:00 in Berlin, after a pause
    await answer(kid, added[0].id, 'good', d0 + 9 * DAY + 13 * 3600_000, 'test');
    const s = await g.loadStats(db, kid, 20);
    expect(s.totalReviews).toBe(3);
    expect(s.reviewDays).toHaveLength(2);
    expect(s.localHours).toEqual([7, 20]);
    expect(s.languages.sort()).toEqual(['en', 'fr']);
    expect(s.answerModes).toEqual(['learn', 'oral', 'photo', 'test']);
    const earned = g.earnedAchievements(s);
    expect(earned).toEqual(expect.arrayContaining(['early-bird', 'night-owl', 'multilingual', 'comeback']));
    expect(earned).toContain('both-modes'); // oral + photo
  });

  it('counts a new oral mode via a mode column (tolerant hook)', async () => {
    const { kid, words } = await setup('oral', 2);
    const t = Date.UTC(2026, 2, 2, 15);
    await answer(kid, words[0].id, 'good', t, 'test');
    // A future learning mode may log reviews.mode = 'oral' (or add an input column).
    await db
      .prepare("INSERT INTO reviews (kid_id, vocab_id, direction, grade, mode, reviewed_at) VALUES (?, ?, 'to_native', 'good', 'oral', ?)")
      .bind(kid.id, words[1].id, t)
      .run();
    expect(g.earnedAchievements(await g.loadStats(db, kid, 20))).toContain('both-modes');
  });
});

describe('MCP', () => {
  it('sets daily and weekly goal via update_kid and reports gamification in kid_progress', async () => {
    const { kid, words, user } = await setup('mcp-gami', 4);
    await answer(kid, words[0].id, 'good', Date.now());
    let id = 0;
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await handleMcp(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
        }),
        db,
        user.id,
      );
      const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
      return body.result;
    };
    const upd = await call('update_kid', { kid: kid.id, daily_goal: 30, weekly_goal: 4 });
    expect(upd.content[0].text).toContain('Tagesziel 30 Karten · Wochenziel 4 Tage');
    expect(await g.getGoals(db, kid)).toEqual({ daily: 30, weekly: 4 });
    expect((await call('update_kid', { kid: kid.id, daily_goal: 0 })).isError).toBe(true);
    expect((await call('update_kid', { kid: kid.id, weekly_goal: 8 })).isError).toBe(true);

    const prog = (await call('kid_progress', { kid: kid.id })).content[0].text;
    expect(prog).toMatch(/Level 1 „Wortsucher“ 🐣 · 10 Punkte/);
    expect(prog).toMatch(/Tagesziel: 0\/\d Aufgaben heute \(Heute zu tun/);
    expect(prog).toContain('Wochenziel: 0 von 4 Tagen');
    expect(prog).toContain('Letzte 7 Tage:');
    // A single answer without a finished round does not complete the day's to-dos.
    expect(prog).toContain('Serie: aktuell 0 Tage, beste 0 Tage');
    expect(prog).toContain('Abzeichen (0/');
  });
});
