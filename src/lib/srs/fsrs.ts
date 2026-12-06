import { type Card, createEmptyCard, FSRS6_DEFAULT_DECAY, type Grade as FsrsGrade, fsrs as makeFsrs, Rating } from 'ts-fsrs';
import { DAY, type Grade, startOfDayPlus } from './types';

/**
 * FSRS (Free Spaced Repetition Scheduler), the current default in Anki and
 * the only method of this app. It models how stable each memory is and
 * schedules the next review for when the kid would recall it with 90 %
 * probability.
 */
export type FsrsState = Omit<Card, 'due' | 'last_review'> & {
  due: string;
  last_review?: string;
};

export const FSRS_LABEL = 'FSRS';
export const FSRS_DESCRIPTION =
  'Modernes, datengetriebenes Verfahren (Standard in Anki). Schätzt für jedes Wort, wie fest es im Gedächtnis sitzt, und fragt kurz bevor es vergessen wird.';

const scheduler = makeFsrs({ enable_fuzz: false, enable_short_term: false, request_retention: 0.9 });
const rating: Record<Grade, FsrsGrade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
};

const toJson = (c: Card): FsrsState => ({
  ...c,
  due: c.due.toISOString(),
  last_review: c.last_review ? c.last_review.toISOString() : undefined,
});
const fromJson = (s: FsrsState): Card => ({
  ...s,
  due: new Date(s.due),
  last_review: s.last_review ? new Date(s.last_review) : undefined,
});

export const fsrs = {
  init: (now: number): FsrsState => toJson(createEmptyCard(new Date(now))),
  /** One FSRS review with the real elapsed time (an early review of a card
   * that is not due yet grows its stability only a little; a same-day review
   * leaves it unchanged – FSRS' long-term model). */
  review: (s: FsrsState, grade: Grade, now: number) => {
    const { card } = scheduler.next(fromJson(s), new Date(now), rating[grade]);
    // A forgotten word comes back tomorrow: children need the quick repeat,
    // even where FSRS' post-lapse stability would allow a longer gap.
    const days = grade === 'again' ? 1 : Math.max(1, card.scheduled_days);
    return { state: toJson(card), dueAt: startOfDayPlus(now, days) };
  },
  /** 0..1, how far the card has come (sorting "weakest first"). */
  mastery: (s: FsrsState) => Math.min(1, s.stability / 60),
};

/**
 * Probability (0..1) that a memory of the given stability (days) is recalled
 * after `elapsedDays` – FSRS-6's forgetting curve with the default decay.
 * By definition it is 0.9 when elapsedDays equals the stability.
 */
export const retrievability = (stabilityDays: number, elapsedDays: number, decay = FSRS6_DEFAULT_DECAY): number => {
  if (stabilityDays <= 0) return 0;
  const factor = 0.9 ** (-1 / decay) - 1;
  return (1 + (factor * Math.max(0, elapsedDays)) / stabilityDays) ** -decay;
};

/** Recall probability of a stored card at time `at`. */
export const recallAt = (s: FsrsState, at: number): number => {
  if (!s.last_review || !s.reps) return 0;
  return retrievability(s.stability, (at - Date.parse(s.last_review)) / DAY);
};

/**
 * The four levels kids and parents see instead of numbers ("Noch nicht dran /
 * Wird geübt / Fast sicher / Sitzt"). They count days, not FSRS numbers (see
 * dayLevel in days.ts): Sitzt = right on two later days than the day the word
 * was met, last answer right. These are per card (word × direction); counts
 * shown to people are per word (db.ts#wordLevel).
 */
export type Level = 'new' | 'learning' | 'almost' | 'secure';
export const LEVELS: readonly Level[] = ['new', 'learning', 'almost', 'secure'];
export const LEVEL_LABEL: Record<Level, string> = { new: 'Noch nicht dran', learning: 'Wird geübt', almost: 'Fast sicher', secure: 'Sitzt' };
/** "Sitzt: 12 · Fast sicher: 4 · Wird geübt: 3 · Noch nicht dran: 41" (word counts). */
export const levelSummary = (l: Record<Level, number>, sep = ' · ') =>
  (['secure', 'almost', 'learning', 'new'] as const).map((k) => `${LEVEL_LABEL[k]}: ${l[k]}`).join(sep);
