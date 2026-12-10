import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import * as g from '../src/lib/gamification';
import { handleMcp } from '../src/lib/mcp/handler';
import { DAY } from '../src/lib/srs';
import { answer as answerAs, freshDb } from './helpers';

const stats = (patch: Partial<g.KidStats> = {}): g.KidStats => ({
  cardsSeen: 0, cardsMastered: 0, totalReviews: 0, reviewDays: [], maxReviewsInDay: 0, localHours: [], languages: [], answerModes: [],
  pronunciationGood: 0, rounds: 0, perfectRounds: 0, testsFinished: 0, perfectTests: 0, practisedDays: [], streakDays: [], examsPrepared: 0,
  ...patch,
});
const rule = (code: string) => g.ACHIEVEMENTS.find((a) => a.code === code)!;
const earned = (s: g.KidStats) => g.ACHIEVEMENTS.filter((a) => a.unlocked(s)).map((a) => a.code);
/** 2026-03-02 is a Monday. */
const MON = Math.floor(Date.UTC(2026, 2, 2) / DAY);

describe('streaks and weeks', () => {
  it('computes best and current streaks', () => {
    expect(g.bestStreak([])).toBe(0);
    expect(g.bestStreak([1, 2, 3, 5, 6])).toBe(3);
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

  it('finds weeks with enough practised days and runs of them', () => {
    const week = (start: number, n: number) => Array.from({ length: n }, (_, i) => start + i);
    const days = [...week(MON, 5), ...week(MON + 7, 5), ...week(MON + 14, 2), ...week(MON + 21, 6)];
    expect(g.weeksReached(days, 5)).toEqual([MON, MON + 7, MON + 21]);
    expect(g.bestWeekRun(days, 5)).toBe(2);
    expect(g.bestWeekRun(days, 2)).toBe(4);
  });
});

describe('achievement rules', () => {
  /** Weeks (0 = the week of MON) with STRONG_WEEK_DAYS practised days each. */
  const strong = (weeks: number[]) => weeks.flatMap((w) => Array.from({ length: g.STRONG_WEEK_DAYS }, (_, i) => MON + 7 * w + i));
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
    ['weekly-goal', { practisedDays: strong([0]) }, { practisedDays: [MON, MON + 1, MON + 2, MON + 3, MON + 7] }],
    ['weekly-goal-4', { practisedDays: strong([0, 1, 2, 3]) }, { practisedDays: strong([0, 1, 3, 4]) }],
    ...g.WEEK_RUN_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [
      `weekly-goal-${n}`,
      { practisedDays: strong(Array.from({ length: n }, (_, i) => i)) },
      { practisedDays: strong(Array.from({ length: n }, (_, i) => i + (i === 2 ? n : 0))) },
    ]),
    ['perfect-round', { perfectRounds: 1 }, { rounds: 5 }],
    ...g.PERFECT_ROUND_STEPS.map((n): [string, Partial<g.KidStats>, Partial<g.KidStats>] => [`perfect-rounds-${n}`, { perfectRounds: n }, { perfectRounds: n - 1 }]),
    ['first-test', { testsFinished: 1 }, {}],
    ['perfect-test', { perfectTests: 1 }, { testsFinished: 3 }],
    ['early-bird', { localHours: [7] }, { localHours: [8, 2] }],
    ['night-owl', { localHours: [19] }, { localHours: [18] }],
    ['multilingual', { languages: ['en', 'fr'] }, { languages: ['en'] }],
    ['both-modes', { answerModes: ['daily_written', 'oral'] }, { answerModes: ['mc', 'practice', 'written'] }],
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
  it('covers every achievement exactly once, with emoji, name and description', () => {
    expect(cases.map((c) => c[0]).sort()).toEqual(g.ACHIEVEMENTS.filter((a) => !a.retired).map((a) => a.code).sort());
    for (const a of g.ACHIEVEMENTS) expect(a.emoji && a.name && a.description).toBeTruthy();
    expect(new Set(g.ACHIEVEMENTS.map((a) => a.code)).size).toBe(g.ACHIEVEMENTS.length);
    expect(new Set(g.ACHIEVEMENTS.filter((a) => !a.retired).map((a) => a.emoji)).size).toBe(g.ACHIEVEMENTS.filter((a) => !a.retired).length);
    expect(g.ACHIEVEMENTS.length).toBeGreaterThanOrEqual(15);
  });
  it('never unlocks retired badges again (kept only for kids who earned them)', () => {
    const retired = g.ACHIEVEMENTS.filter((a) => a.retired).map((a) => a.code);
    expect(retired).toEqual(expect.arrayContaining(['all-done-2', 'all-done-233', 'daily-goal', 'daily-goal-10']));
    const all = stats({ practisedDays: Array.from({ length: 400 }, (_, i) => i), streakDays: Array.from({ length: 400 }, (_, i) => i) });
    for (const code of retired) expect(g.timesEarned(rule(code), all)).toBe(0);
  });
  it('recognises written and oral answer formats and session kinds', () => {
    expect(g.classifyModes(['written', 'oral'])).toEqual({ written: true, oral: true });
    expect(g.classifyModes(['handwritten', 'daily_oral'])).toEqual({ written: true, oral: true });
    expect(g.classifyModes(['typed', 'exam_training_test'])).toEqual({ written: true, oral: false });
    expect(g.classifyModes(['mc', 'practice', 'round'])).toEqual({ written: false, oral: false });
  });
  it('counts repeatable streak badges per new streak', () => {
    const s = stats({ streakDays: [1, 2, 3, 4, 5, 10, 11, 12, 20, 21, 22, 24, 25] });
    expect(g.timesEarned(rule('streak-3'), s)).toBe(3);
    expect(g.timesEarned(rule('streak-5'), s)).toBe(2);
    expect(g.timesEarned(rule('streak-8'), s)).toBe(0);
    expect(g.timesEarned(rule('first-round'), stats({ rounds: 4 }))).toBe(1);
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
  await data.assignList(db, kid, list);
  return { user, family, kid, list, words: added };
};
const answer = (kid: data.Kid, vocabId: string, grade: 'good' | 'hard' | 'again', t: number, mode: 'learn' | 'practice' | 'written' = 'learn') =>
  answerAs(db, kid, { vocabId, grade, format: mode === 'written' ? 'written' : 'oral', practice: mode === 'practice' }, t);
/** A finished round of `kind` over `words`, every word answered right; its id. */
const playRound = async (kid: data.Kid, kind: string, lang: string, words: string[], startedAt: number) => {
  const id = crypto.randomUUID();
  await db.prepare('INSERT INTO sessions (id, student_id, kind, lang, started_at) VALUES (?, ?, ?, ?, ?)').bind(id, kid.id, kind, lang, startedAt).run();
  for (const [i, w] of words.entries()) {
    await db.prepare('INSERT INTO session_words (session_id, position, vocab_id) VALUES (?, ?, ?)').bind(id, i + 1, w).run();
    await data.recordAnswer(db, kid, { id: crypto.randomUUID(), sessionId: id, vocabId: w, format: kind === 'mc' ? 'mc' : kind === 'oral' ? 'oral' : 'written', result: 'correct', given: 'x' }, startedAt + 100 + i);
  }
  return id;
};

describe('tests and rounds', () => {
  it('celebrates the badges of a finished written test', async () => {
    const { kid, family, words } = await setup('test-badges', 5);
    const t = Date.UTC(2026, 2, 2, 15);
    for (const w of words) await answer(kid, w.id, 'good', t - 2 * DAY);
    const created = await data.createTest(db, kid, { lang: 'en', n: 5 }, t);
    await data.saveTestReading(db, created, data.gradeAnswers(created.items, created.items.map((it) => ({ number: it.n, text: it.expected, legible: true }))));
    const test = await data.getTest(db, family.id, created.id);
    expect(await data.finishTest(db, kid, test, t + 1000)).toMatchObject({ score: 5, total: 5, counted: true, wrong: [] });
    const c = await g.afterTest(db, kid, t + 2000);
    expect(Object.keys(c)).toEqual(['newAchievements']);
    expect(c.newAchievements.map((a) => a.code)).toEqual(expect.arrayContaining(['first-test', 'perfect-test']));
  });

  it('keeps badges when words are deleted or days are missed', async () => {
    const { kid, family, list, words } = await setup('keep');
    const t = Date.UTC(2026, 2, 2, 15);
    const id = await playRound(kid, 'oral', 'en', words.map((w) => w.id), t - 1000);
    await g.finishRound(db, kid, { id }, t);
    const before = (await g.unlockedAchievements(db, kid)).length;
    expect(before).toBeGreaterThan(0);
    await data.deleteList(db, (await data.findList(db, family.id, list.id))!);
    await g.evaluateAchievements(db, kid, t + 30 * DAY);
    expect((await g.unlockedAchievements(db, kid)).length).toBeGreaterThanOrEqual(before);
    expect((await g.kidStreak(db, kid, { t: t + 30 * DAY })).current).toBe(0);
  });

  it('books a round once and celebrates only new badges', async () => {
    const { kid, words } = await setup('round', 6);
    const start = Date.UTC(2026, 2, 2, 15);
    const ids = words.map((w) => w.id);
    const t = start + 10_000;
    // "Heute zu tun" here (no speech recognition): the English multiple-choice round and the written round.
    const mcId = await playRound(kid, 'mc', 'en', ids, start - 1000);
    const round = { id: await playRound(kid, 'written', 'en', ids, start) };
    const mc = await g.finishRound(db, kid, { id: mcId }, t - 1, { oral: false });
    const c = await g.finishRound(db, kid, round, t, { oral: false });
    expect(Object.keys(c)).toEqual(['newAchievements']);
    const codes = [...mc.newAchievements, ...c.newAchievements].map((a) => a.code);
    expect(codes).toEqual(expect.arrayContaining(['first-round', 'perfect-round', 'all-done-1']));
    expect(c.newAchievements.map((a) => a.code)).toContain('all-done-1');
    expect(codes).not.toContain('daily-goal');
    expect(codes).not.toContain('first-words');
    // Reporting the same round again (a retry) unlocks nothing new.
    expect((await g.finishRound(db, kid, round, t + 1000, { oral: false })).newAchievements).toEqual([]);
    expect((await g.unlockedAchievements(db, kid)).map((b) => b.code)).toEqual(expect.arrayContaining(codes));
  });

  it('earns streak badges again with every new streak and never takes them away', async () => {
    const { kid, words } = await setup('repeat', 2);
    const ids = words.map((w) => w.id);
    const d0 = Date.UTC(2026, 2, 2, 15);
    let n = 0;
    // A day is done with both to-dos (no speech recognition): multiple choice and the written test.
    const roundOn = async (day: number) => {
      for (const kind of ['mc', 'written']) {
        const id = await playRound(kid, kind, 'en', ids, d0 + day * DAY);
        await g.recordRound(db, kid, { id }, d0 + day * DAY + 1000 + ++n);
      }
    };
    const times = async (code: string) => (await g.unlockedAchievements(db, kid)).find((b) => b.code === code);
    // Days 0, 1, 3 (day 2 bridged by the saver), then a break, then 10, 11, 12.
    for (const d of [0, 1, 3]) await roundOn(d);
    await g.evaluateAchievements(db, kid, d0 + 3 * DAY + 2000, false);
    expect(await g.kidStreak(db, kid, { t: d0 + 3 * DAY + 2000, oral: false })).toMatchObject({ current: 3, savedDays: [Math.floor(d0 / DAY) + 2] });
    expect(await times('streak-3')).toMatchObject({ times: 1 });
    expect(await times('all-done-1')).toBeTruthy();
    for (const d of [10, 11, 12]) await roundOn(d);
    const t = d0 + 12 * DAY + 2000;
    const fresh = await g.evaluateAchievements(db, kid, t, false);
    expect(fresh).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'streak-3', times: 2 })]));
    expect(await times('streak-3')).toMatchObject({ times: 2, last_at: t });
    // Deleting the rounds does not take the badge (or its count) away.
    await db.prepare('DELETE FROM sessions WHERE student_id = ?').bind(kid.id).run();
    expect(await g.evaluateAchievements(db, kid, t + DAY, false)).toEqual([]);
    expect(await times('streak-3')).toMatchObject({ times: 2 });
    // MCP text reads the same numbers.
    const lines = (await g.gamificationLines(db, kid, t + DAY)).join('\n');
    expect(lines).toContain('3 Tage am Stück ×2');
  });

  it('rejects malformed and unknown round ids, and rounds of another kid', async () => {
    const { kid, words } = await setup('round-bad');
    const other = await setup('round-bad-2');
    await expect(g.recordRound(db, kid, { id: 'x' })).rejects.toThrow(data.UserError);
    const t = Date.UTC(2026, 2, 2, 15);
    expect((await g.recordRound(db, kid, { id: 'round-zero-0' }, t)).counted).toBe(false);
    const id = await playRound(kid, 'oral', 'en', words.map((w) => w.id), t);
    expect((await g.recordRound(db, other.kid, { id }, t + 1000)).counted).toBe(false);
    expect((await g.recordRound(db, kid, { id }, t + 1000)).counted).toBe(true);
  });

  it('loads stats: hours, days, languages, modes, comeback', async () => {
    const { kid, words, family } = await setup('stats', 3);
    const fr = await data.createList(db, family.id, { name: 'Französisch', foreign_lang: 'fr' });
    const { added } = await data.addVocab(db, fr, [{ foreign: 'chat', native: 'Katze' }]);
    await data.assignList(db, kid, fr);
    const d0 = Date.UTC(2026, 0, 12, 6); // 07:00 in Berlin
    await answer(kid, words[0].id, 'good', d0);
    await answer(kid, words[1].id, 'good', d0 + 9 * DAY + 13 * 3600_000); // 20:00 in Berlin, after a pause
    await answer(kid, added[0].id, 'good', d0 + 9 * DAY + 13 * 3600_000, 'written');
    const s = await g.loadStats(db, kid);
    expect(s.totalReviews).toBe(3);
    expect(s.reviewDays).toHaveLength(2);
    expect(s.localHours).toEqual([7, 20]);
    expect(s.languages.sort()).toEqual(['en', 'fr']);
    expect(s.answerModes).toEqual(['oral', 'written']);
    expect(earned(s)).toEqual(expect.arrayContaining(['early-bird', 'night-owl', 'multilingual', 'comeback']));
    expect(earned(s)).toContain('both-modes'); // oral + written
  });
});

describe('MCP', () => {
  it('reports streak and badges in kid_progress', async () => {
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
    const prog = (await call('kid_progress', { kid: kid.id })).content[0].text;
    expect(prog).not.toMatch(/Punkte|Level|Tagesziel|Wochenziel/);
    // A single answer without a finished round does not complete the day's to-dos.
    expect(prog).toContain('Serie: aktuell 0 Tage, beste 0 Tage');
    expect(prog).toContain('Abzeichen (0): noch keine');
  });
});
