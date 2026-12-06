import { type Card, createEmptyCard, type Grade as FsrsGrade, fsrs as makeFsrs, Rating } from 'ts-fsrs';
import { type Grade, type Scheduler, startOfDayPlus } from './types';

/**
 * FSRS (Free Spaced Repetition Scheduler), the current default in Anki. It
 * models how stable each memory is and schedules the next review for when
 * the kid would recall it with 90 % probability.
 */
export type FsrsState = Omit<Card, 'due' | 'last_review'> & {
  due: string;
  last_review?: string;
};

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

export const fsrs: Scheduler<FsrsState> = {
  name: 'fsrs',
  label: 'FSRS (modern)',
  description:
    'Modernes, datengetriebenes Verfahren (Standard in Anki). Schätzt für jedes Wort, wie fest es im Gedächtnis sitzt, und fragt kurz bevor es vergessen wird. Am wenigsten Wiederholungen für dasselbe Ergebnis.',
  init: (now) => toJson(createEmptyCard(new Date(now))),
  review: (s, grade, now) => {
    const { card } = scheduler.next(fromJson(s), new Date(now), rating[grade]);
    // A forgotten word comes back tomorrow: children need the quick repeat,
    // even where FSRS' post-lapse stability would allow a longer gap.
    const days = grade === 'again' ? 1 : Math.max(1, card.scheduled_days);
    return { state: toJson(card), dueAt: startOfDayPlus(now, days) };
  },
  mastery: (s) => Math.min(1, s.stability / 60),
};
