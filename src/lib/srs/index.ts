import { fsrs, type FsrsState, levelOf } from './fsrs';
import type { Grade } from './types';

export * from './types';
export { FSRS_DESCRIPTION, FSRS_LABEL, type FsrsState, LEVEL_LABEL, LEVELS, type Level, levelOf, levelSummary, recallAt, retrievability } from './fsrs';

/** Everything is scheduled with FSRS. card_state.algorithm is always 'fsrs';
 * a stored state of anything else (older data) starts fresh. */
export const ALGORITHM = 'fsrs';

const parse = (stored: { algorithm: string; state: string } | null | undefined): FsrsState | null =>
  stored && stored.algorithm === ALGORITHM ? (JSON.parse(stored.state) as FsrsState) : null;

export const reviewCard = (stored: { algorithm: string; state: string } | null, grade: Grade, now: number) => {
  const { state, dueAt } = fsrs.review(parse(stored) ?? fsrs.init(now), grade, now);
  return { state: JSON.stringify(state), dueAt, mastery: fsrs.mastery(state) };
};

export const masteryOf = (stored: { algorithm: string; state: string }): number => {
  const s = parse(stored);
  return s ? fsrs.mastery(s) : 0;
};

/** The kid-facing level of a stored card (see levelOf); null = never asked. */
export const levelOfStored = (stored: { algorithm: string; state: string } | null | undefined, now: number) =>
  levelOf(parse(stored), now);

export const stateOfStored = parse;
