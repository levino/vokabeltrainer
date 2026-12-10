import { berlinDate } from './days';
import { fsrs, type FsrsState } from './fsrs';
import { type Grade, startOfDayPlus } from './types';

export * from './days';
export * from './types';
export { FSRS_DESCRIPTION, FSRS_LABEL, type FsrsState, LEVEL_LABEL, LEVELS, type Level, levelSummary, recallAt, retrievability } from './fsrs';

/** Everything is scheduled with FSRS (the state is replayed from the answers, answers.ts). */
const parse = (stored: { state: string } | null | undefined): FsrsState | null => (stored ? (JSON.parse(stored.state) as FsrsState) : null);

/**
 * One graded answer – every first answer of a card in a round, due or not
 * (the one rule; see learning_answers and answers.ts#replayCards).
 *  - On the day a card is first answered (usually minutes after its
 *    "Kennenlernen"), answers are a learning step, not a long-term retrieval:
 *    the card stays an FSRS "new" card (reps 0) and is due tomorrow. Its first
 *    real FSRS review happens on a later day (audit §6.2; like Anki's
 *    learning step of one day).
 *  - Afterwards every answer is an FSRS review with the real elapsed time.
 * `firstSeenAt` is the time of the card's first graded answer (null = this one).
 */
export const reviewCard = (stored: { state: string } | null, grade: Grade, now: number, firstSeenAt: number | null = null) => {
  const s = parse(stored);
  const learningStep = !s || (!s.reps && (firstSeenAt == null || berlinDate(firstSeenAt) === berlinDate(now)));
  if (learningStep) {
    const state = s && !s.reps ? s : fsrs.init(now);
    return { state: JSON.stringify(state), dueAt: startOfDayPlus(now, 1), mastery: 0 };
  }
  const { state, dueAt } = fsrs.review(s, grade, now);
  return { state: JSON.stringify(state), dueAt, mastery: fsrs.mastery(state) };
};

export const masteryOf = (stored: { state: string }): number => {
  const s = parse(stored);
  return s ? fsrs.mastery(s) : 0;
};

