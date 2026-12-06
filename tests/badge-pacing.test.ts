import { describe, expect, it } from 'vitest';
import * as g from '../src/lib/gamification/rules';
import * as g2 from '../src/lib/gamification/status';

/**
 * Badge pacing: simulates a kid who practises (almost) every day with 2–4
 * rounds and records when each badge and level unlocks. Run with
 * `npx vitest run tests/badge-pacing.test.ts` to see the timeline.
 *
 * Model (deterministic pseudo-random, one language, speech recognition on):
 * - per day: 3 % nothing, 9 % one round (streak day, not "alles geschafft"),
 *   otherwise 2–4 rounds (one oral + one written = everything of "Heute zu tun");
 * - a round: ~12 answers (~9 distinct cards), 15 % perfect;
 * - ~6 new cards per practised day (10 on day 1), 70 % of the cards seen three
 *   weeks earlier are "sicher";
 * - a written test every 14 days (every third without a mistake), a
 *   Vokabeltest every 21 days, 80 % of them fully prepared;
 * - points: 8.5 per answer on average + the round/test/badge bonuses.
 */
export const simulateDailyKid = (days = 365) => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const MON = Math.floor(Date.UTC(2026, 2, 2) / (24 * 3600 * 1000));
  const s: g.KidStats = { ...g.emptyStats(), weeklyGoal: 5 };
  const seenAt: number[] = [];
  const have = new Map<string, number>();
  const events: { day: number; what: string }[] = [];
  let points = 0;
  let level = 1;
  for (let d = 0; d < days; d++) {
    const day = MON + d;
    const roll = rnd();
    const rounds = roll < 0.03 ? 0 : roll < 0.12 ? 1 : 2 + Math.floor(rnd() * 3);
    if (rounds) {
      s.reviewDays = [...s.reviewDays, day];
      s.streakDays = [...s.streakDays, day];
      if (rounds >= 2) s.practisedDays = [...s.practisedDays, day];
      s.rounds += rounds;
      for (let r = 0; r < rounds; r++) if (rnd() < 0.15) s.perfectRounds++;
      s.cardsSeen += d === 0 ? 10 : 6;
      const answers = rounds * 12;
      s.totalReviews += answers;
      s.maxReviewsInDay = Math.max(s.maxReviewsInDay, answers);
      if (rounds * 9 >= g.DEFAULT_DAILY_GOAL) s.goalDays++;
      s.pronunciationGood += Math.ceil(rounds / 2) * 4;
      s.answerModes = rounds >= 2 ? ['oral', 'written'] : s.answerModes.length ? s.answerModes : ['written'];
      s.localHours = d >= 4 ? [16, 17, 19] : [16, 17];
      s.languages = ['en'];
      points += answers * 8.5 + rounds * g.POINTS.round;
    }
    seenAt[d] = s.cardsSeen;
    s.cardsMastered = Math.floor(0.7 * (seenAt[d - 21] ?? 0));
    if (d % 14 === 13) {
      s.testsFinished++;
      if (s.testsFinished % 3 === 0) s.perfectTests++;
      points += g.POINTS.test;
    }
    if (d % 21 === 20 && rnd() < 0.8) s.examsPrepared++;
    for (const a of g.ACHIEVEMENTS) {
      const times = g.timesEarned(a, s);
      const had = have.get(a.code) ?? 0;
      if (times > had) {
        events.push({ day: d + 1, what: times > 1 ? `${a.code} ×${times}` : a.code });
        have.set(a.code, times);
        points += (times - had) * g.POINTS.achievement;
      }
    }
    const lv = g.levelFor(points).level;
    if (lv > level) events.push({ day: d + 1, what: `Level ${lv}` });
    level = lv;
  }
  return { events, points, badges: events.filter((e) => !e.what.startsWith('Level ') && !e.what.includes('×')) };
};

describe('badge pacing (a kid practising daily for a year)', () => {
  const { events, badges, points } = simulateDailyKid();
  const upTo = (d: number) => badges.filter((e) => e.day <= d).length;

  it('prints the timeline', () => {
    const lines = events.map((e) => `day ${String(e.day).padStart(3)}: ${e.what}`);
    const summary = [1, 3, 7, 14, 30, 60, 90, 180, 270, 365].map((d) => `≤ day ${d}: ${upTo(d)} badges`);
    console.log([...lines, '', ...summary, `points after a year: ${Math.round(points)}`].join('\n'));
  });

  it('gives a few quick wins in the first days, but not everything at once', () => {
    expect(upTo(3)).toBeGreaterThanOrEqual(3);
    expect(upTo(7)).toBeLessThanOrEqual(12);
    expect(upTo(30)).toBeLessThanOrEqual(22);
  });

  it('keeps new badges coming for a year, ever more rarely', () => {
    const between = (a: number, b: number) => upTo(b) - upTo(a);
    expect(between(30, 90)).toBeGreaterThanOrEqual(4);
    expect(between(90, 180)).toBeGreaterThanOrEqual(3);
    expect(between(180, 365)).toBeGreaterThanOrEqual(4);
    expect(between(180, 365)).toBeLessThan(upTo(30));
    // Something new (badge or level) at least every ~6 weeks.
    const days = [0, ...events.filter((e) => !e.what.includes('×')).map((e) => e.day), 365];
    for (let i = 1; i < days.length; i++) expect(days[i] - days[i - 1]).toBeLessThanOrEqual(45);
  });

  it('never unlocks a retired badge', () => {
    const retired = new Set(g.ACHIEVEMENTS.filter((a) => a.retired).map((a) => a.code));
    expect(retired.size).toBeGreaterThan(0);
    expect(badges.filter((e) => retired.has(e.what))).toEqual([]);
  });
});

describe('parent traffic lights', () => {
  const T = 20000; // a day number
  const lights = (green: number[], active: number[], first = 0) => g2.dayLights(T, green.map((d) => T - d), active.map((d) => T - d), first);
  it('marks each day green / yellow / red, today open, none before the kid existed', () => {
    const d = lights([1], [2], T - 3);
    expect(d).toHaveLength(14);
    expect(d.slice(-5).map((x) => x.light)).toEqual(['none', 'red', 'yellow', 'green', 'open']);
    expect(d.at(-1)!.today).toBe(true);
  });
  it('rates the last 7 days (an open today does not count)', () => {
    expect(g2.kidStatus(lights([1, 2, 3, 4], [5]))).toMatchObject({ level: 'green', label: 'Auf Kurs' });
    expect(g2.kidStatus(lights([1, 2, 3], [4]))).toMatchObject({ level: 'yellow', label: 'Etwas wenig' });
    expect(g2.kidStatus(lights([], [3]))).toMatchObject({ level: 'red', label: 'Braucht Anstoß' });
    // A new kid: scaled to the days it exists.
    expect(g2.kidStatus(lights([1], [], T - 1)).level).toBe('green');
    expect(g2.kidStatus(lights([], [], T)).level).toBe('new');
    // Today counts once something was done.
    expect(g2.kidStatus(lights([0, 1, 2, 3], [4])).detail).toBe('an 5 von 7 Tagen geübt, an 4 alles geschafft');
  });
  it('shows the next Vokabeltest as a traffic light', () => {
    const r = (secure: number, almost: number, shaky: number, unseen: number, level: string) =>
      ({ total: secure + almost + shaky + unseen, secure, almost, shaky, unseen, ratio: 0, level, message: '' }) as never;
    expect(g2.examStatus('2026-12-10', 4, r(5, 0, 1, 1, 'almost'))).toEqual({ light: 'yellow', text: 'Test Do 10.12.: 5 von 7 Wörtern sitzen' });
    expect(g2.examStatus('2026-12-10', 2, r(1, 0, 3, 3, 'work'))!.light).toBe('red');
    expect(g2.examStatus('2026-12-10', 0, r(6, 1, 0, 0, 'ready'))).toEqual({ light: 'green', text: 'Test heute: 6 von 7 Wörtern sitzen, 1 fast sicher' });
  });
});
