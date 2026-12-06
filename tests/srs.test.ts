import { describe, expect, it } from 'vitest';
import { berlinDate, berlinDayStart, DAY, dayLevel, type FsrsState, progressOf, recallAt, retrievability, reviewCard, startOfDayPlus, withAnswer, NO_PROGRESS } from '../src/lib/srs';

const t0 = Date.UTC(2026, 0, 5, 15, 0); // a Monday afternoon

/** Reviews a card several times, each time on its due day (the first answer is the day the card is met). */
const learn = (grades: ('again' | 'good')[], start = t0) => {
  let stored: { algorithm: string; state: string } | null = null;
  let t = start;
  const gaps: number[] = [];
  for (const g of grades) {
    const r = reviewCard(stored, g, t, stored ? start : null);
    gaps.push(Math.round((r.dueAt - t) / DAY));
    stored = { algorithm: 'fsrs', state: r.state };
    t = r.dueAt;
  }
  return { stored: stored!, state: JSON.parse(stored!.state) as FsrsState, t, gaps };
};

describe('fsrs scheduling', () => {
  it('grows intervals for known cards and shrinks them after a lapse', () => {
    const { stored, t, gaps } = learn(['good', 'good', 'good', 'good', 'good']);
    expect(gaps[0]).toBe(1); // the day it is met: a learning step, back tomorrow
    expect(gaps[4]).toBeGreaterThan(gaps[2]);
    const lapse = reviewCard(stored, 'again', t, t0);
    expect((lapse.dueAt - t) / DAY).toBeLessThanOrEqual(1.5);
  });

  it('treats the day a card is met as a learning step, the first FSRS review is on a later day (audit §6.2)', () => {
    const first = reviewCard(null, 'good', t0);
    expect(JSON.parse(first.state).reps).toBe(0);
    expect(new Date(first.dueAt).toISOString()).toBe('2026-01-06T03:00:00.000Z');
    // Again minutes later: still the learning step, no inflated stability.
    const again = reviewCard({ algorithm: 'fsrs', state: first.state }, 'good', t0 + 600_000, t0);
    expect(JSON.parse(again.state)).toMatchObject({ reps: 0, stability: 0 });
    expect(again.dueAt).toBe(first.dueAt);
    // Next day: the first FSRS review.
    const next = reviewCard({ algorithm: 'fsrs', state: again.state }, 'good', t0 + DAY, t0);
    expect(JSON.parse(next.state).reps).toBe(1);
    expect(JSON.parse(next.state).stability).toBeGreaterThan(1);
  });

  it('counts an early (not due) review with the real elapsed time: little growth, no inflation', () => {
    const { stored, state, t } = learn(['good', 'good', 'good']);
    const early = reviewCard(stored, 'good', t - 0.9 * state.stability * DAY, t0);
    const onTime = reviewCard(stored, 'good', t, t0);
    expect(JSON.parse(early.state).stability).toBeLessThan(JSON.parse(onTime.state).stability);
    expect(JSON.parse(early.state).stability).toBeGreaterThanOrEqual(state.stability);
  });

  it('schedules on the morning of the due day', () => {
    const r = reviewCard(null, 'again', t0);
    expect(new Date(r.dueAt).toISOString()).toBe('2026-01-06T03:00:00.000Z');
    expect(startOfDayPlus(t0, 0)).toBe(t0);
  });

  it('starts fresh when a stored state comes from an old method', () => {
    const r = reviewCard({ algorithm: 'leitner', state: JSON.stringify({ box: 5 }) }, 'good', t0);
    expect(JSON.parse(r.state)).toMatchObject({ reps: 0 });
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
    const { state, t } = learn(['good', 'good']);
    const last = Date.parse(state.last_review!);
    expect(recallAt(state, last)).toBeCloseTo(1);
    expect(recallAt(state, last + state.stability * DAY)).toBeCloseTo(0.9);
    expect(t).toBeGreaterThan(last);
  });
});

describe('Berlin days', () => {
  it('starts the day at midnight in Germany, summer and winter', () => {
    expect(new Date(berlinDayStart(Date.UTC(2026, 11, 6, 23, 30))).toISOString()).toBe('2026-12-06T23:00:00.000Z');
    expect(new Date(berlinDayStart(Date.UTC(2026, 6, 6, 12))).toISOString()).toBe('2026-07-05T22:00:00.000Z');
    expect(berlinDate(berlinDayStart(Date.UTC(2026, 2, 29, 12)))).toBe('2026-03-29');
  });
});

describe('levels by days', () => {
  const day = (d: number, h = 15) => Date.UTC(2026, 11, d, h);

  it('goes Noch nicht dran → Wird geübt → Fast sicher → Sitzt with right answers on different days', () => {
    expect(dayLevel(NO_PROGRESS)).toBe('new');
    const met = progressOf([{ grade: 'good', at: day(1) }, { grade: 'good', at: day(1, 16) }]);
    expect(met).toMatchObject({ introDay: '2026-12-01', goodDays: 0 });
    expect(dayLevel(met)).toBe('learning'); // right only on the day it was met
    const once = withAnswer(met, 'good', day(2));
    expect(dayLevel(once)).toBe('almost');
    expect(dayLevel(withAnswer(once, 'good', day(2, 18)))).toBe('almost'); // same day counts once
    expect(dayLevel(withAnswer(once, 'good', day(4)))).toBe('secure');
  });

  it('falls back after a wrong answer and needs the last answer right', () => {
    const p = progressOf([{ grade: 'good', at: day(1) }, { grade: 'good', at: day(2) }, { grade: 'good', at: day(3) }]);
    expect(dayLevel(p)).toBe('secure');
    const wrong = withAnswer(p, 'again', day(4));
    expect(dayLevel(wrong)).toBe('learning');
    expect(dayLevel(withAnswer(wrong, 'good', day(5)))).toBe('secure');
    // A right multiple-choice answer ("hard") is not a right answer for the levels.
    expect(dayLevel(progressOf([{ grade: 'hard', at: day(1) }, { grade: 'hard', at: day(2) }]))).toBe('learning');
  });

  it('uses German days, not UTC', () => {
    // 23:30 UTC on Dec 1 is already Dec 2 in Germany.
    const p = progressOf([{ grade: 'good', at: Date.UTC(2026, 11, 1, 18) }, { grade: 'good', at: Date.UTC(2026, 11, 1, 23, 30) }]);
    expect(p).toMatchObject({ goodDays: 1, lastGoodDay: '2026-12-02' });
  });
});
