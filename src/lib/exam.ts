import { berlinDate, type DayProgress, dayLevel } from './srs/days';
import { DAY, startOfDayPlus } from './srs/types';

/**
 * Vokabeltests (exams) as goals: pure date, scheduling and readiness rules.
 * No database access here, so the same code runs on the server, in the
 * browser (feedback after an exam round) and in unit tests.
 */

// ─────────────────────────────────── dates ───────────────────────────────────

export { berlinDate, berlinDayStart } from './srs/days';

export const isIsoDate = (s: unknown): s is string => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** Whole days from day a to day b (both YYYY-MM-DD); negative if b is earlier. */
export const daysBetween = (a: string, b: string): number => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
export const weekdayOf = (date: string) => WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
/** "18.12." */
export const shortDate = (date: string) => `${Number(date.slice(8, 10))}.${Number(date.slice(5, 7))}.`;

/** How a day ahead is named for a kid: the weekday within the next week, else the date. */
export const dayName = (date: string, daysLeft: number) => (daysLeft <= 6 ? weekdayOf(date) : shortDate(date));

/** "Test am Freitag – noch 3 Tage" / "Test morgen!" / "Test heute – viel Glück!" */
export const countdown = (date: string, daysLeft: number) =>
  daysLeft <= 0
    ? 'Test heute – viel Glück!'
    : daysLeft === 1
      ? 'Test morgen!'
      : `Test am ${dayName(date, daysLeft)} – noch ${daysLeft} Tage`;

// ─────────────────────────────── exam scheduling ───────────────────────────────

/**
 * Compressed intervals before an exam. A word of an upcoming exam that was
 * reviewed with `daysLeft` days to go is due again after at most half of the
 * remaining days (at least 1 day): with 8 days to go the kid sees it again
 * after 4, 2, 1 and 1 day, i.e. four or five times before the test, however
 * long the normal interval would be. On the test day itself nothing is capped.
 */
export const examCapDays = (daysLeft: number): number | null => (daysLeft <= 0 ? null : Math.max(1, Math.floor(daysLeft / 2)));

/**
 * Due time of a card under the exam rule: min(normal due, last review +
 * capped interval). Applied when reading the schedule, never stored, so the
 * algorithm's own state is untouched and after the test (or when the exam is
 * deleted) the normal due date applies again.
 */
export const examDueAt = (dueAt: number, lastReviewedAt: number | null, examDate: string): number => {
  if (lastReviewedAt == null) return dueAt;
  const cap = examCapDays(daysBetween(berlinDate(lastReviewedAt), examDate));
  return cap == null ? dueAt : Math.min(dueAt, startOfDayPlus(lastReviewedAt, cap));
};

/**
 * Testmischung: how many of a round's words go to the words of upcoming tests
 * of the language, by days left to the nearest one (out of 10; scaled to the
 * round size). In the EXAM_FOCUS_DAYS days before a test its words are the
 * majority of every round (oral and written test; Levin's decision), as long
 * as they do not sit yet; the rest is the kid's normal vocabulary, so nothing
 * piles up. Earlier, a small share keeps them spaced (Cepeda et al. 2008:
 * gaps of 20–40 % of the time to the test; Kornell 2009: spacing beats
 * cramming). New test words are introduced in the multiple-choice rounds
 * (examIntroToday in daily-plan.ts). After the test the words simply follow
 * the normal schedule.
 */
export const EXAM_FOCUS_DAYS = 7;
export const EXAM_MIX: readonly { minDays: number; of10: number }[] = [
  { minDays: EXAM_FOCUS_DAYS + 1, of10: 2 },
  { minDays: 4, of10: 6 },
  { minDays: 2, of10: 7 },
  { minDays: 1, of10: 8 },
];
/** Marker: every test word (test day). */
export const EXAM_ALL = Infinity;
/** Test words in a round of `n` words with `daysLeft` days to the test
 * (0 = test day → all; negative = over → none). */
export const examWordsPerRound = (daysLeft: number, n = 10): number => {
  if (daysLeft < 0) return 0;
  if (daysLeft === 0) return EXAM_ALL;
  const row = EXAM_MIX.find((r) => daysLeft >= r.minDays)!;
  return Math.max(1, Math.round((row.of10 * n) / 10));
};
/**
 * Front-loading: every test word must be introduced (multiple-choice round)
 * early enough to be practised freely a few times before the test – all at
 * least EXAM_INTRO_DONE_DAYS days before it. The words not introduced yet are
 * spread over the days until then, at most MAX_NEW_PER_ROUND a day (one
 * multiple-choice round). If that is not enough the parents get a warning
 * (examCoverage); nothing is raised automatically.
 */
export const EXAM_INTRO_DONE_DAYS = 3;
/** New words a multiple-choice round may introduce at most (test words). */
export const MAX_NEW_PER_ROUND = 10;
/** Days left to introduce new test words: today up to and including the day
 * EXAM_INTRO_DONE_DAYS before the test (0 = that day is past). */
export const examIntroDays = (daysLeft: number) => Math.max(0, daysLeft - EXAM_INTRO_DONE_DAYS + 1);
export const examIntroPerDay = (stillNew: number, daysLeft: number) =>
  stillNew <= 0 ? 0 : Math.ceil(stillNew / Math.max(1, examIntroDays(daysLeft)));
/** Can the still-new words of a test be introduced in time at MAX_NEW_PER_ROUND a
 * day, all by EXAM_INTRO_DONE_DAYS before the test? Only then the parents get no
 * warning – a test less than 4 days away alone is no reason for one. */
export const examCoverage = (stillNew: number, daysLeft: number) => {
  const perDay = examIntroPerDay(stillNew, daysLeft);
  const fits = stillNew <= 0 || (examIntroDays(daysLeft) > 0 && perDay <= MAX_NEW_PER_ROUND);
  return { stillNew, perDay, fits };
};
/** No new words from the normal vocabulary this many days before a test
 * (test words themselves are introduced right away). */
export const NO_NEW_BEFORE_EXAM_DAYS = 3;

// ────────────────────────────────── readiness ──────────────────────────────────

/** One exam card (word × direction) with the kid's graded answers to it,
 * by days (srs/days.ts: last answer, day it was met, later days right). */
export interface ExamItemState extends DayProgress {
  vocabId: string;
  direction: string;
}

export type ReadinessLevel = 'ready' | 'almost' | 'work' | 'start' | 'empty';

export interface Readiness {
  /** Words (a word asked in both directions counts once). */
  total: number;
  /** "sicher" (Sitzt): every asked direction right on two later days than the day it was met, last answer right. */
  secure: number;
  /** "fast sicher": last answer right, right on one later day. */
  almost: number;
  /** "am Lernen" (Wird geübt): last answer wrong, or right only on the day the word was met. */
  shaky: number;
  /** Never asked yet. */
  unseen: number;
  /** 0..1 for the readiness bar. */
  ratio: number;
  level: ReadinessLevel;
  message: string;
}

const words = (n: number) => `${n} ${n === 1 ? 'Wort' : 'Wörtern'}`;

/** "Bis Freitag sind es noch 3 Tage" (for daysLeft >= 1). */
const timeLeft = (date: string, daysLeft: number) =>
  daysLeft === 1
    ? 'Der Test ist schon morgen'
    : `Bis ${daysLeft <= 6 ? weekdayOf(date) : `zum ${shortDate(date)}`} sind es noch ${daysLeft} Tage`;

/** "Bis Freitag sind es noch 3 Tage – übe am besten jeden Tag eine Runde." */
const timeTip = (date: string, daysLeft: number) =>
  daysLeft <= 0
    ? 'Der Test ist heute – schau dir die Wörter noch einmal in Ruhe an.'
    : daysLeft === 1
      ? `${timeLeft(date, 1)} – mach heute am besten noch zwei Runden.`
      : `${timeLeft(date, daysLeft)} – übe am besten jeden Tag eine Runde.`;

/**
 * How ready the kid is for an exam, with a kid-friendly sentence.
 * `daysLeft` null means the exam is over (the parent view shows the
 * readiness at the exam date then).
 */
export const examReadiness = (items: ExamItemState[], date: string, daysLeft: number | null): Readiness => {
  const byWord = new Map<string, ExamItemState[]>();
  for (const it of items) byWord.set(it.vocabId, [...(byWord.get(it.vocabId) ?? []), it]);
  let secure = 0;
  let almost = 0;
  let shaky = 0;
  let unseen = 0;
  for (const dirs of byWord.values()) {
    const levels = dirs.map(dayLevel);
    if (levels.includes('learning')) shaky++;
    else if (levels.every((l) => l === 'secure')) secure++;
    else if (levels.every((l) => l !== 'new')) almost++;
    else unseen++;
  }
  const total = byWord.size;
  const ratio = total ? secure / total : 0;
  const open = shaky + unseen;
  const base = { total, secure, almost, shaky, unseen, ratio };
  if (!total) return { ...base, level: 'empty', message: 'Für diesen Test sind noch keine Wörter eingetragen.' };
  if (daysLeft == null || daysLeft < 0)
    return {
      ...base,
      level: open === 0 ? 'ready' : open <= Math.max(2, Math.ceil(total / 4)) ? 'almost' : 'work',
      message: `Zum Test saßen ${secure + almost} von ${total} Wörtern${shaky ? `, bei ${words(shaky)} hakte es` : ''}${unseen ? `, ${unseen} waren noch nie geübt` : ''}.`,
    };
  if (open === 0)
    return {
      ...base,
      level: 'ready',
      message:
        (total === 1 ? 'Super vorbereitet! Das Wort hattest du zuletzt richtig.' : `Super vorbereitet! Alle ${total} Wörter hattest du zuletzt richtig.`) +
        (almost && daysLeft > 0 ? ' Eine kurze Runde vor dem Test frischt sie noch einmal auf.' : ''),
    };
  if (unseen === total)
    return {
      ...base,
      level: 'start',
      message:
        daysLeft <= 0
          ? `Du hast noch keins der ${total} Wörter geübt. Schau sie dir jetzt noch schnell an!`
          : `Du hast noch keins der ${total} Wörter geübt. ${timeLeft(date, daysLeft)} – fang am besten gleich heute an!`,
    };
  if (open <= Math.max(2, Math.ceil(total / 4)))
    return {
      ...base,
      level: 'almost',
      message: `Fast geschafft. Bei ${words(open)} hakt es noch – übe ${open === 1 ? 'es' : 'sie'} heute noch einmal.`,
    };
  return {
    ...base,
    level: 'work',
    message: `${open} Wörter sitzen noch nicht. ${timeTip(date, daysLeft)}`,
  };
};
