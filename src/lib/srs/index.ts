import { fsrs } from './fsrs';
import { leitner } from './leitner';
import { sm2 } from './sm2';
import type { AlgorithmName, Scheduler } from './types';

export * from './types';

export const schedulers: Record<AlgorithmName, Scheduler<any>> = { leitner, sm2, fsrs };

export const isAlgorithm = (s: unknown): s is AlgorithmName =>
  typeof s === 'string' && s in schedulers;

/** Review a card whose stored state may come from another algorithm (the
 * parent switched the kid's method): such cards start fresh in the new one. */
export const reviewCard = (
  algorithm: AlgorithmName,
  stored: { algorithm: string; state: string } | null,
  grade: import('./types').Grade,
  now: number,
) => {
  const s = schedulers[algorithm];
  const prev = stored && stored.algorithm === algorithm ? JSON.parse(stored.state) : s.init(now);
  const { state, dueAt } = s.review(prev, grade, now);
  return { state: JSON.stringify(state), dueAt, mastery: s.mastery(state) };
};

export const masteryOf = (stored: { algorithm: string; state: string }): number => {
  const s = schedulers[stored.algorithm as AlgorithmName];
  return s ? s.mastery(JSON.parse(stored.state)) : 0;
};
