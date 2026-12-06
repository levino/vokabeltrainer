import { type Grade, type Scheduler, startOfDayPlus } from './types';

/**
 * SuperMemo-2 (1987), the algorithm behind early Anki: every word has its
 * own ease factor, intervals grow multiplicatively (1, 6, then ×EF days).
 */
export interface Sm2State {
  reps: number;
  ease: number;
  intervalDays: number;
}

const quality: Record<Grade, number> = { again: 1, hard: 3, good: 4 };

export const sm2: Scheduler<Sm2State> = {
  name: 'sm2',
  label: 'SuperMemo 2',
  description:
    'Jede Vokabel bekommt einen eigenen Leichtigkeits-Faktor; die Abstände wachsen (1 Tag, 6 Tage, dann immer länger). Effizienter als die Kartei, wenn viele Wörter sitzen.',
  init: () => ({ reps: 0, ease: 2.5, intervalDays: 0 }),
  review: (s, grade, now) => {
    const q = quality[grade];
    const ease = Math.max(1.3, s.ease + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
    if (q < 3) {
      const state = { reps: 0, ease, intervalDays: 1 };
      return { state, dueAt: startOfDayPlus(now, 1) };
    }
    const reps = s.reps + 1;
    const intervalDays = reps === 1 ? 1 : reps === 2 ? 6 : Math.round(s.intervalDays * ease);
    return { state: { reps, ease, intervalDays }, dueAt: startOfDayPlus(now, intervalDays) };
  },
  mastery: (s) => Math.min(1, s.intervalDays / 60),
};
