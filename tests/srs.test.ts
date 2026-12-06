import { describe, expect, it } from 'vitest';
import { DAY, type FsrsState, levelOf, levelOfStored, recallAt, retrievability, reviewCard, startOfDayPlus } from '../src/lib/srs';

const t0 = Date.UTC(2026, 0, 5, 15, 0); // a Monday afternoon

/** Reviews a card several times, each time on its due day. */
const learn = (grades: ('again' | 'good')[], start = t0) => {
  let stored: { algorithm: string; state: string } | null = null;
  let t = start;
  const gaps: number[] = [];
  for (const g of grades) {
    const r = reviewCard(stored, g, t);
    gaps.push(Math.round((r.dueAt - t) / DAY));
    stored = { algorithm: 'fsrs', state: r.state };
    t = r.dueAt;
  }
  return { stored: stored!, state: JSON.parse(stored!.state) as FsrsState, t, gaps };
};

describe('fsrs scheduling', () => {
  it('grows intervals for known cards and shrinks them after a lapse', () => {
    const { stored, t, gaps } = learn(['good', 'good', 'good', 'good']);
    expect(gaps[3]).toBeGreaterThan(gaps[1]);
    const lapse = reviewCard(stored, 'again', t);
    expect((lapse.dueAt - t) / DAY).toBeLessThanOrEqual(1.5);
  });

  it('schedules on the morning of the due day', () => {
    const r = reviewCard(null, 'again', t0);
    expect(new Date(r.dueAt).toISOString()).toBe('2026-01-06T03:00:00.000Z');
    expect(startOfDayPlus(t0, 0)).toBe(t0);
  });

  it('starts fresh when a stored state comes from an old method', () => {
    const r = reviewCard({ algorithm: 'leitner', state: JSON.stringify({ box: 5 }) }, 'good', t0);
    expect(JSON.parse(r.state)).toMatchObject({ reps: 1 });
    expect(levelOfStored({ algorithm: 'sm2', state: '{}' }, t0)).toBe('new');
  });
});

describe('retrievability', () => {
  it('is 0.9 after exactly the stability and falls with time', () => {
    expect(retrievability(10, 0)).toBeCloseTo(1);
    expect(retrievability(10, 10)).toBeCloseTo(0.9);
    expect(retrievability(10, 30)).toBeLessThan(0.85);
    expect(retrievability(0, 1)).toBe(0);
  });

  it('is computed from the last review of a stored card', () => {
    const { state } = learn(['good']);
    expect(recallAt(state, t0)).toBeCloseTo(1);
    expect(recallAt(state, t0 + state.stability * DAY)).toBeCloseTo(0.9);
  });
});

describe('levels', () => {
  it('goes neu → am Lernen → fast sicher → sicher with right answers on time', () => {
    expect(levelOf(null, t0)).toBe('new');
    const levels = [1, 2, 3].map((n) => {
      const { state, t } = learn(Array(n).fill('good'));
      return levelOf(state, t - 1); // just before the next due date
    });
    expect(levels).toEqual(['learning', 'almost', 'secure']);
  });

  it('falls back after a wrong answer', () => {
    const { state, t } = learn(['good', 'good', 'good', 'again']);
    expect(levelOf(state, t - 1)).toBe('learning');
  });

  it('drops one level when the word is long overdue', () => {
    const { state, t } = learn(['good', 'good', 'good']);
    expect(levelOf(state, t)).toBe('secure');
    expect(levelOf(state, t + 200 * DAY)).toBe('almost');
    const { state: one, t: t1 } = learn(['good']);
    expect(levelOf(one, t1 + 100 * DAY)).toBe('learning');
  });
});
