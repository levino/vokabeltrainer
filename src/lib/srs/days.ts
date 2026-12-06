import type { Level } from './fsrs';
import type { Grade } from './types';

/**
 * Calendar days in Germany, and the day-based progress of a card (word ×
 * direction). Pure, so the server, the browser (feedback after a round) and
 * the tests share it.
 */

const berlinFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' });

/** The calendar day (YYYY-MM-DD) in Germany at time t. */
export const berlinDate = (t: number): string => berlinFmt.format(t);

/** Start (epoch ms) of the German calendar day that contains t. */
export const berlinDayStart = (t: number): number => {
  const day = berlinDate(t);
  // Midnight in Berlin is 22:00 or 23:00 UTC of the previous day.
  let s = Date.parse(`${day}T00:00:00Z`) - 2 * 3_600_000;
  while (berlinDate(s) !== day) s += 3_600_000;
  return s;
};

/**
 * What the levels and the test readiness are built on (Levin's rule, audit
 * §2.1): a word is not known after one right answer minutes after meeting it.
 *  - introDay: the day of the card's first graded answer ("Kennenlern-Tag");
 *  - goodDays: different later days with a right answer (grade "good"; a right
 *    multiple-choice answer is "hard" and does not count);
 *  - last: the latest graded answer.
 * In-round repeats and introductions ("practice") are not graded answers.
 */
export interface DayProgress {
  last: Grade | null;
  introDay: string | null;
  goodDays: number;
  lastGoodDay: string | null;
}

export const NO_PROGRESS: DayProgress = { last: null, introDay: null, goodDays: 0, lastGoodDay: null };

/** The progress after one more graded answer at time t. */
export const withAnswer = (p: DayProgress, grade: Grade, t: number): DayProgress => {
  const day = berlinDate(t);
  const introDay = p.introDay ?? day;
  const counts = grade === 'good' && day > introDay && p.lastGoodDay !== day;
  return {
    last: grade,
    introDay,
    goodDays: p.goodDays + (counts ? 1 : 0),
    lastGoodDay: counts ? day : p.lastGoodDay,
  };
};

/** Progress from a card's graded answers (oldest first). */
export const progressOf = (answers: readonly { grade: Grade; at: number }[]): DayProgress =>
  answers.reduce((p, a) => withAnswer(p, a.grade, a.at), NO_PROGRESS);

/**
 * The level of a card, by days:
 *  - Noch nicht dran (new): never answered;
 *  - Wird geübt (learning): last answer wrong, or right only on the day it was met;
 *  - Fast sicher (almost): last answer right, right on one later day;
 *  - Sitzt (secure): last answer right, right on at least two later days.
 */
export const SECURE_DAYS = 2;
export const dayLevel = (p: Pick<DayProgress, 'last' | 'goodDays'> | null | undefined): Level => {
  if (!p || !p.last) return 'new';
  if (p.last !== 'good' || p.goodDays < 1) return 'learning';
  return p.goodDays >= SECURE_DAYS ? 'secure' : 'almost';
};

/**
 * The grade that counts for the days and levels: a "fast richtig" answer of
 * free recall (small typo, missing accent; FSRS "Hard") counts as right; a
 * right multiple-choice answer (also "Hard") does not – recognising is not
 * knowing (plan sections B and E).
 */
export const dayGrade = (grade: Grade, style: string | null | undefined): Grade => (grade === 'hard' && style !== 'mc' ? 'good' : grade);
