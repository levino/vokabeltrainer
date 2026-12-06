import type { Grade } from './srs/types';

/**
 * Lernpakete: before a round the kid picks a size (10 / 20 / 50 or "alles
 * Fällige"). Pure filling rules; db.ts collects the candidates.
 *
 *  1. Due cards first (oldest due first).
 *  2. Then new words, within the new-word budget (see newWordBudget).
 *  3. Free slots of an explicitly chosen package are filled with an
 *     "Extra-Runde": the weakest / longest-unseen words that are not due.
 *     Extra answers are logged as mode "extra" and barely touch the schedule
 *     (see recordReview): a miss makes the word due tomorrow at the latest,
 *     anything else changes nothing.
 * "Alles Fällige" (size "all") is exactly the due cards, nothing else.
 */
export const PACKAGE_SIZES = [10, 20, 50] as const;
export type PackageSize = number | 'all';

/** Parses the n= query parameter: 1..100 or "all"; anything else = no explicit choice. */
export const parsePackageSize = (s: string | null | undefined): PackageSize | null => {
  if (s === 'all') return 'all';
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
};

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
