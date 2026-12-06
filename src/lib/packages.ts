import type { Grade } from './srs/types';

/**
 * Lernpakete: before a round the kid picks a size (10 / 15 / 20). Pure
 * filling rules; db.ts collects the candidates.
 *
 * A round is limited by effort, not by outcome: it ends after `roundCap`
 * answers (right or wrong) or after ROUND_TIME_MS, whichever comes first
 * (src/scripts/learn.ts); the regular tasks are always different cards.
 * Then "Zum Schluss nochmal": the words answered wrong come back exactly once
 * at the end of the round (see endRepeatCount), right or wrong – no loop. That
 * is for motivation ("jetzt weiß ich es") and one extra retrieval; only the
 * first answer counts for FSRS (the repeat is logged as practice), so the
 * word stays a lapse and is due again soon – next round or tomorrow. Why:
 *  - Short spaced sessions beat one long session for children's word
 *    learning (https://parentingscience.com/spaced-learning/), and retrieval
 *    across several sessions predicts retention
 *    (https://www.cambridge.org/core/journals/journal-of-child-language/article/fostering-retention-of-word-learning-the-number-of-training-sessions-children-retrieve-words-positively-relates-to-posttraining-retention/CAD724BCD77EB45BE82D698F6B832E6C).
 *  - Duolingo lessons are about 12–15 exercises
 *    (https://research.duolingo.com/papers/portnoff.edm21.pdf), mistakes are
 *    reviewed once at the end of the lesson
 *    (https://blog.duolingo.com/spaced-repetition-for-learning); we do the
 *    same, capped so that a bad round stays short.
 *  - FSRS has no real short-term model; same-day repeats only mildly help its
 *    long-term prediction (Anki forum, FSRS developers:
 *    https://forums.ankiweb.net/t/fsrs-5-1d-scheduling-and-learning-steps/50242),
 *    so "repeat until right" loops are not needed: one Again per card is enough.
 *
 *  1. Due cards first (oldest due first).
 *  2. Then new words, within the new-word budget (see newWordBudget).
 *  3. Free slots of an explicitly chosen package are filled with an
 *     "Extra-Runde": the weakest / longest-unseen words that are not due.
 *     Extra answers are logged as mode "extra" and barely touch the schedule
 *     (see recordReview): a miss makes the word due tomorrow at the latest,
 *     anything else changes nothing.
 * Size "all" (server-side only) takes every due card as candidates; the round is still capped by roundCap.
 */
export const PACKAGE_SIZES = [10, 15, 20] as const;
/** Default answers per round (kids.session_size default). */
export const DEFAULT_ROUND_SIZE = 10;
/** Most answers a round may ever take. */
export const MAX_ROUND_SIZE = 20;
/** Soft time cap: the round ends after the current card once this is over. */
export const ROUND_TIME_MS = 6 * 60_000;
/** "Zum Schluss nochmal": at most this many wrong words come back at the end of a round. */
export const END_REPEAT_MAX = 5;
/** …and at most this many once the time cap is reached (the rewarding part is kept, but short). */
export const END_REPEAT_MAX_TIME_UP = 3;
/** Words repeated at the end of a round with `wrong` wrong answers (the most recent ones). */
export const endRepeatCount = (wrong: number, timeUp: boolean) =>
  Math.max(0, Math.min(wrong, timeUp ? END_REPEAT_MAX_TIME_UP : END_REPEAT_MAX));
/** "all" = every due card as candidates (server-side only); the round is still capped. */
export type PackageSize = number | 'all';

/** Parses the n= query parameter: 1..MAX_ROUND_SIZE (larger is clamped, old
 * links with 50 or "all" become the biggest round); anything else = no explicit choice. */
export const parsePackageSize = (s: string | null | undefined): PackageSize | null => {
  if (s === 'all') return MAX_ROUND_SIZE;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_ROUND_SIZE) : null;
};

/** Answers in this round: the chosen package, else the kid's round size; never above MAX_ROUND_SIZE. */
export const roundCap = (size: PackageSize | null, sessionSize: number) =>
  Math.max(1, Math.min(MAX_ROUND_SIZE, size === 'all' || size == null ? sessionSize || DEFAULT_ROUND_SIZE : size));

/** How far an explicitly chosen big package may stretch the daily new-word limit. */
export const NEW_STRETCH = 1.5;

/**
 * New words allowed in this round. Normally the kid's daily limit minus the
 * words already introduced today. If the kid explicitly asks for a package
 * bigger than the normal round, the limit may be exceeded modestly: up to
 * 1.5 × the daily limit per day (limit 10 → at most 15 new words that day).
 * Exam packages are not limited by the daily limit at all – the exam words
 * are a goal set by the parents – only by the package size.
 */
export const newWordBudget = (o: {
  dailyLimit: number;
  introducedToday: number;
  sessionSize: number;
  size: PackageSize | null;
  exam?: boolean;
}): number => {
  if (o.size === 'all') return 0;
  if (o.exam) return Infinity;
  const stretched = o.size != null && o.size > o.sessionSize;
  const limit = stretched ? Math.ceil(o.dailyLimit * NEW_STRETCH) : o.dailyLimit;
  return Math.max(0, limit - o.introducedToday);
};

export interface RestCandidate<C> {
  card: C;
  lastGrade: Grade | null;
  lastReviewedAt: number | null;
  /** 0..1 from the scheduler. */
  mastery: number;
}

const GRADE_RANK: Record<string, number> = { again: 0, hard: 1, good: 2 };

/** Weakest first: last answer wrong, then "fast", then lowest mastery, then longest unseen. */
export const weakestFirst = <C>(a: RestCandidate<C>, b: RestCandidate<C>) =>
  (GRADE_RANK[a.lastGrade ?? 'hard'] ?? 1) - (GRADE_RANK[b.lastGrade ?? 'hard'] ?? 1) ||
  a.mastery - b.mastery ||
  (a.lastReviewedAt ?? 0) - (b.lastReviewedAt ?? 0);

export type PackageKind = 'due' | 'new' | 'extra';

export interface FilledPackage<C> {
  cards: { card: C; kind: PackageKind }[];
  /** Only extra cards: nothing due, nothing new. */
  extraRound: boolean;
}

export const fillPackage = <C>(o: {
  /** Due cards, sorted oldest due first. */
  due: C[];
  /** Unseen cards in introduction order. */
  fresh: C[];
  /** Seen, not due. */
  rest: RestCandidate<C>[];
  /** Explicit choice, or null for the default round (session size, no extras). */
  size: PackageSize | null;
  sessionSize: number;
  newBudget: number;
}): FilledPackage<C> => {
  if (o.size === 'all') return { cards: o.due.map((card) => ({ card, kind: 'due' })), extraRound: false };
  const n = o.size ?? o.sessionSize;
  const due = o.due.slice(0, n);
  const fresh = o.fresh.slice(0, Math.max(0, Math.min(o.newBudget, n - due.length)));
  const free = o.size == null ? 0 : n - due.length - fresh.length;
  const extra = free > 0 ? [...o.rest].sort(weakestFirst).slice(0, free) : [];
  return {
    cards: [
      ...due.map((card) => ({ card, kind: 'due' as const })),
      ...fresh.map((card) => ({ card, kind: 'new' as const })),
      ...extra.map((r) => ({ card: r.card, kind: 'extra' as const })),
    ],
    extraRound: extra.length > 0 && !due.length && !fresh.length,
  };
};
