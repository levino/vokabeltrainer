import { describe, expect, it } from 'vitest';
import { DAY, reviewCard, schedulers } from '../src/lib/srs';
import { leitner } from '../src/lib/srs/leitner';
import { sm2 } from '../src/lib/srs/sm2';

const t0 = Date.UTC(2026, 0, 5, 15, 0); // a Monday afternoon
const daysUntil = (due: number) => Math.round((due - t0) / DAY);

describe('leitner', () => {
  it('moves up one box when known, falls back to box 1 when not', () => {
    let s = leitner.init(t0);
    for (const box of [1, 2, 3]) {
      s = leitner.review(s, 'good', t0).state;
      expect(s.box).toBe(box);
    }
    expect(leitner.review(s, 'hard', t0).state.box).toBe(3);
    expect(leitner.review(s, 'again', t0).state.box).toBe(1);
  });

  it('schedules on the morning of the due day', () => {
    const r = leitner.review({ box: 2 }, 'good', t0); // → box 3, 4 days
    expect(new Date(r.dueAt).toISOString()).toBe('2026-01-09T03:00:00.000Z');
  });

  it('never goes beyond the last box', () => {
    expect(leitner.review({ box: 6 }, 'good', t0).state.box).toBe(6);
  });
});

describe('sm2', () => {
  it('uses 1, 6, then ease-multiplied intervals', () => {
    let s = sm2.init(t0);
    const intervals: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = sm2.review(s, 'good', t0);
      s = r.state;
      intervals.push(s.intervalDays);
    }
    expect(intervals.slice(0, 2)).toEqual([1, 6]);
    expect(intervals[2]).toBe(15);
    expect(s.ease).toBeCloseTo(2.5);
  });

  it('resets repetitions and lowers ease on a lapse', () => {
    const r = sm2.review({ reps: 3, ease: 2.5, intervalDays: 15 }, 'again', t0);
    expect(r.state.reps).toBe(0);
    expect(r.state.ease).toBeLessThan(2.5);
    expect(daysUntil(r.dueAt)).toBe(1);
  });
});

describe('fsrs', () => {
  it('grows intervals for known cards and shrinks them after a lapse', () => {
    const f = schedulers.fsrs;
    let s = f.init(t0);
    let t = t0;
    const gaps: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = f.review(s, 'good', t);
      gaps.push(Math.round((r.dueAt - t) / DAY));
      s = r.state;
      t = r.dueAt;
    }
    expect(gaps[3]).toBeGreaterThan(gaps[1]);
    const lapse = f.review(s, 'again', t);
    expect((lapse.dueAt - t) / DAY).toBeLessThanOrEqual(1.5);
  });
});

describe('reviewCard', () => {
  it('starts fresh when the stored state belongs to another algorithm', () => {
    const r = reviewCard('leitner', { algorithm: 'sm2', state: JSON.stringify({ reps: 5, ease: 2, intervalDays: 40 }) }, 'good', t0);
    expect(JSON.parse(r.state)).toEqual({ box: 1 });
  });
});
