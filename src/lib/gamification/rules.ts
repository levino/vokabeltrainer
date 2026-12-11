import { berlinDate } from '../srs/days';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Gamification rules as pure functions: streak and achievements. No
 * database access here (see ./store.ts), so everything is unit-testable. */

export const PERFECT_ROUND_MIN = 5;

export const isPerfectRound = (cards: number, firstTryGood: number) => cards >= PERFECT_ROUND_MIN && firstTryGood >= cards;

/** Day numbers count German calendar days (Europe/Berlin) since the epoch:
 * the day of t in Germany, as YYYY-MM-DD, over DAY. Day 0 (1970-01-01) was a
 * Thursday. Streak, week and statistics all use the German day (audit §4.3). */
export const dateIndex = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
export const dayIndex = (t: number) => dateIndex(berlinDate(t));
/** 0 = Monday … 6 = Sunday. */
export const weekday = (day: number) => (((day + 3) % 7) + 7) % 7;
/** Day number of the Monday of the week containing `day`. */
export const weekStart = (day: number) => day - weekday(day);

export const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'] as const;

/** Days per week (Mo–So) with everything of "Heute zu tun" done that make a
 * "starke Woche" (the week badges). */
export const STRONG_WEEK_DAYS = 5;

/** Monday day numbers of all weeks with at least `goal` practised days. */
export const weeksReached = (practisedDays: number[], goal: number) => {
  const perWeek = new Map<number, number>();
  for (const d of new Set(practisedDays)) perWeek.set(weekStart(d), (perWeek.get(weekStart(d)) ?? 0) + 1);
  return [...perWeek].filter(([, n]) => n >= goal).map(([w]) => w).sort((a, b) => a - b);
};

/** Longest run of consecutive weeks with at least `goal` practised days. */
export const bestWeekRun = (practisedDays: number[], goal: number) =>
  bestStreak(weeksReached(practisedDays, goal).map((w) => w / 7));

/** Two days bridged by the streak-saver must be at least this far apart:
 * one missed day per 7-day window. */
export const SAVER_WINDOW = 7;

export interface StreakRun {
  start: number;
  end: number;
  /** Practised days in the run (bridged days do not count). */
  days: number;
  /** Missed days bridged by the streak-saver ("Serienschutz"). */
  saved: number[];
}

export interface Streak {
  /** Days of the running streak (0 when it is broken). */
  current: number;
  /** Longest streak ever. */
  best: number;
  /** Every run, oldest first (a new run starts after a break): drives the
   * repeatable streak badges. */
  runs: StreakRun[];
  /** All days bridged by the streak-saver, for the day dots. */
  savedDays: number[];
}

/** Splits the streak days into runs. A single missed day does not break a
 * run when no other missed day was bridged in the 7-day window before it. */
export const streakRuns = (streakDays: number[]): StreakRun[] => {
  const runs: StreakRun[] = [];
  for (const d of [...new Set(streakDays)].sort((a, b) => a - b)) {
    const r = runs.at(-1);
    if (r && d === r.end + 1) {
      r.end = d;
      r.days++;
    } else if (r && d === r.end + 2 && saverFree(r, r.end + 1)) {
      r.saved.push(r.end + 1);
      r.end = d;
      r.days++;
    } else runs.push({ start: d, end: d, days: 1, saved: [] });
  }
  return runs;
};
const saverFree = (r: StreakRun, missed: number) => !r.saved.length || missed - r.saved.at(-1)! >= SAVER_WINDOW;

/** THE streak ("Serie"), the single rule for every place that shows one (kid
 * home, parent pages, MCP, streak badges). A day
 * counts once at least one to-do of "Heute zu tun" was done (see
 * KidStats.streakDays); one missed day per 7-day window is bridged by the
 * streak-saver. The streak runs up to today, or up to yesterday while today
 * is still open (also when yesterday was missed and the saver is free).
 * Load it with store.ts#kidStreak – never count review days directly. */
export const streakOf = (streakDays: number[], today: number): Streak => {
  const runs = streakRuns(streakDays.filter((d) => d <= today));
  const last = runs.at(-1);
  const alive = !!last && (today - last.end <= 1 || (today - last.end === 2 && saverFree(last, today - 1)));
  return {
    current: alive ? last!.days : 0,
    best: Math.max(0, ...runs.map((r) => r.days)),
    runs,
    savedDays: runs.flatMap((r) => r.saved),
  };
};

/** How often a streak of at least `n` days was reached (each new run counts). */
export const streaksReaching = (runs: StreakRun[], n: number) => runs.filter((r) => r.days >= n).length;

/*
 * Badge pacing (see tests/badge-pacing.test.ts, which simulates a kid
 * practising daily for a year): a handful of quick wins in the first days,
 * then every ladder grows roughly geometrically (×1.6–2.5 per step, like
 * Fibonacci), and the ladders are offset against each other so that a kid
 * practising daily gets a new badge about weekly in the first month and then
 * ever more rarely – with new ones still coming after 6–12 months.
 * Thresholds of existing codes never change; a step that no longer fits is
 * retired (kept for kids who earned it, never unlocked anew).
 */

/** Streak badges ("Tage am Stück"), repeatable. */
export const STREAK_STEPS = [3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377] as const;
/** Lifetime badges: days with everything of "Heute zu tun" done, never reset.
 * Offset against the streak steps (a kid practising daily would otherwise get
 * both on the same day). */
export const ALL_DONE_STEPS = [1, 10, 25, 50, 100, 175, 275, 365] as const;
/** Earlier "Alles geschafft" steps (same days as the streak): kept for kids who
 * earned them, never unlocked anew. */
export const RETIRED_ALL_DONE_STEPS = [2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233] as const;
/** Finished rounds (the first is "Erste Runde"). */
export const ROUND_STEPS = [40, 120, 250, 500, 1000] as const;
/** Cards that sit ("sicher"). */
export const MASTERED_STEPS = [50, 100, 250, 500, 1000, 2000] as const;
/** Perfect rounds (the first is "Perfekte Runde"). */
export const PERFECT_ROUND_STEPS = [25, 100] as const;
/** Strong weeks in a row (1 and 4 are their own badges). */
export const WEEK_RUN_STEPS = [12, 26, 52] as const;
/** Vokabeltests fully prepared (the first is "Testheld"). */
export const EXAM_STEPS = [3, 10] as const;

/** "1 Tag", "2 Tage", "0 Tage". */
export const tage = (n: number) => `${n} ${n === 1 ? 'Tag' : 'Tage'}`;

// ──────────────────────────────── achievements ────────────────────────────────

/** Everything the achievement rules look at. Built by store.ts#loadStats. */
export interface KidStats {
  /** Words the kid has seen. */
  cardsSeen: number;
  /** Cards the scheduler considers "sicher" (mastery ≥ 0.5), as on the kid home. */
  cardsMastered: number;
  totalReviews: number;
  /** Distinct UTC day numbers (epoch ms / DAY) with at least one answer, ascending. */
  reviewDays: number[];
  /** Most answers given on a single day. */
  maxReviewsInDay: number;
  /** Distinct local hours (Europe/Berlin, 0–23) at which the kid answered. */
  localHours: number[];
  /** Foreign languages of the words the kid answered. */
  languages: string[];
  /** Distinct answer formats and session kinds of the kid's answers
   * (answers.format, sessions.kind, e.g. "oral"). See classifyModes. */
  answerModes: string[];
  /** Answers marked as pronunciation practice that were right. */
  pronunciationGood: number;
  rounds: number;
  perfectRounds: number;
  testsFinished: number;
  perfectTests: number;
  /** Days (day numbers) with everything of "Heute zu tun" done: green
   * days for parents, the week and "Alles geschafft" badges. */
  practisedDays: number[];
  /** Days that count for the streak: at least one to-do of "Heute zu tun"
   * done (a finished round in some language and style), or a practised day. */
  streakDays: number[];
  /** Vokabeltests (today or over) for which the kid's last answer to every word was right. */
  examsPrepared: number;
}

/** Longest run of consecutive days. */
export const bestStreak = (days: number[]) => {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  for (let i = 0; i < sorted.length; i++) {
    run = i > 0 && sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
};

/** Longest pause (days without any answer) between two learning days. */
export const longestPause = (days: number[]) => {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  let gap = 0;
  for (let i = 1; i < sorted.length; i++) gap = Math.max(gap, sorted[i] - sorted[i - 1] - 1);
  return gap;
};

/** Answer modes are the values of answers.format and sessions.kind
 * (migration 0028): a written test or a typed answer is written. */
const WRITTEN_MODES = new Set(['written', 'typed', 'handwritten', 'daily_written', 'exam_training_test']);
const ORAL_MODES = new Set(['oral', 'daily_oral']);

export const classifyModes = (modes: string[]) => ({
  written: modes.some((m) => WRITTEN_MODES.has(m)),
  oral: modes.some((m) => ORAL_MODES.has(m)),
});

export const isEarlyBird = (hour: number) => hour >= 4 && hour < 8;
export const isNightOwl = (hour: number) => hour >= 19;

export interface Achievement {
  code: string;
  emoji: string;
  name: string;
  description: string;
  /** No longer unlocked (badge pacing); kids who earned it keep it. */
  retired?: boolean;
  unlocked: (s: KidStats) => boolean;
  /** Repeatable badges: how often it was earned (shown as ×2, ×3 …). */
  times?: (s: KidStats) => number;
}

const count = (target: number, value: (s: KidStats) => number) => ({
  unlocked: (s: KidStats) => value(s) >= target,
});

const STREAK_EMOJI: Record<(typeof STREAK_STEPS)[number], string> = {
  3: '🔥', 5: '🚀', 8: '⚡', 13: '🌈', 21: '🏅', 34: '💎', 55: '🌋', 89: '🦄', 144: '🌠', 233: '🐲', 377: '🌞',
};
const ALL_DONE_EMOJI: Record<(typeof ALL_DONE_STEPS | typeof RETIRED_ALL_DONE_STEPS)[number], string> = {
  1: '🎉', 2: '✌️', 3: '🍀', 5: '🖐️', 8: '🐙', 13: '🍩', 21: '🎲', 34: '🌳', 55: '🏰', 89: '🪐', 144: '🎆', 233: '🌌',
  10: '🔟', 25: '🧩', 50: '🎪', 100: '🥇', 175: '🗻', 275: '🛸', 365: '🎂',
};
/** A badge that is never unlocked anew (see `retired`). */
const retire = (a: Achievement): Achievement => ({ ...a, retired: true, unlocked: () => false, times: undefined });

/** "3 Tage am Stück" … "144 Tage am Stück": earned again with every new
 * streak that gets that far. */
const STREAK_BADGES: Achievement[] = STREAK_STEPS.map((n) => {
  const times = (s: KidStats) => streaksReaching(streakOf(s.streakDays, Infinity).runs, n);
  return {
    code: `streak-${n}`,
    emoji: STREAK_EMOJI[n],
    name: `${n} Tage am Stück`,
    description: `${n} Tage hintereinander geübt.`,
    times,
    unlocked: (s) => times(s) > 0,
  };
});

/** Days with everything of "Heute zu tun" done, in total (never reset). */
const allDone = (n: (typeof ALL_DONE_STEPS | typeof RETIRED_ALL_DONE_STEPS)[number]): Achievement => ({
  code: `all-done-${n}`,
  emoji: ALL_DONE_EMOJI[n],
  name: n === 1 ? 'Alles geschafft' : `${n} Tage alles geschafft`,
  description: n === 1 ? 'Einen Tag lang alles von „Heute zu tun“ geschafft.' : `An ${n} Tagen alles von „Heute zu tun“ geschafft.`,
  ...count(n, (s) => new Set(s.practisedDays).size),
});
const ALL_DONE_BADGES: Achievement[] = [...ALL_DONE_STEPS.map(allDone), ...RETIRED_ALL_DONE_STEPS.map((n) => retire(allDone(n)))];

const ROUND_EMOJI: Record<(typeof ROUND_STEPS)[number], string> = { 40: '🪁', 120: '🎡', 250: '🚂', 500: '🛶', 1000: '🏔️' };
const ROUND_BADGES: Achievement[] = ROUND_STEPS.map((n) => ({
  code: `rounds-${n}`,
  emoji: ROUND_EMOJI[n],
  name: `${n} Runden`,
  description: `${n} Lernrunden bis zum Ende geschafft.`,
  ...count(n, (s) => s.rounds),
}));

const MASTERED_INFO: Record<(typeof MASTERED_STEPS)[number], [string, string]> = {
  50: ['⭐', '50 Wörter sitzen richtig gut.'],
  100: ['🌟', '100 Wörter sitzen. Stark!'],
  250: ['✨', '250 Wörter sitzen – ein richtig großer Wortschatz!'],
  500: ['👑', '500 sichere Wörter – du bist ein echter Wortschatz-König!'],
  1000: ['🏛️', '1000 sichere Wörter – ein ganzes Wörterbuch im Kopf!'],
  2000: ['🔭', '2000 sichere Wörter – unglaublich!'],
};
const MASTERED_BADGES: Achievement[] = MASTERED_STEPS.map((n) => ({
  code: `mastered-${n}`,
  emoji: MASTERED_INFO[n][0],
  name: `${n} Wörter sicher`,
  description: MASTERED_INFO[n][1],
  ...count(n, (s) => s.cardsMastered),
}));

export const ACHIEVEMENTS: readonly Achievement[] = [
  {
    code: 'first-words',
    emoji: '🌱',
    name: 'Erste 10 Wörter',
    description: 'Du hast deine ersten 10 Wörter geübt.',
    ...count(10, (s) => s.cardsSeen),
  },
  {
    code: 'first-round',
    emoji: '🎈',
    name: 'Erste Runde',
    description: 'Deine erste Lernrunde ist geschafft.',
    ...count(1, (s) => s.rounds),
  },
  ...ROUND_BADGES,
  ...MASTERED_BADGES,
  ...STREAK_BADGES,
  ...ALL_DONE_BADGES,
  // "Tagesziel" is "Heute zu tun" now – the same as "Alles geschafft" (badge
  // pacing: retired, kept for kids who earned them).
  retire({
    code: 'daily-goal',
    emoji: '🎯',
    name: 'Tagesziel geschafft',
    description: 'Du hast dein Tagesziel erreicht.',
    unlocked: () => false,
  }),
  retire({
    code: 'daily-goal-10',
    emoji: '🏹',
    name: 'Zielsicher',
    description: 'An 10 Tagen das Tagesziel geschafft.',
    unlocked: () => false,
  }),
  {
    code: 'weekly-goal',
    emoji: '📅',
    name: 'Starke Woche',
    description: `In einer Woche an ${STRONG_WEEK_DAYS} Tagen alles von „Heute zu tun“ geschafft.`,
    ...count(1, (s) => weeksReached(s.practisedDays, STRONG_WEEK_DAYS).length),
  },
  {
    code: 'weekly-goal-4',
    emoji: '🗓️',
    name: '4 starke Wochen in Folge',
    description: 'Vier starke Wochen hintereinander!',
    ...count(4, (s) => bestWeekRun(s.practisedDays, STRONG_WEEK_DAYS)),
  },
  ...WEEK_RUN_STEPS.map((n): Achievement => ({
    code: `weekly-goal-${n}`,
    emoji: ({ 12: '🌻', 26: '🍂', 52: '🎇' } as const)[n],
    name: n === 52 ? 'Ein ganzes Jahr' : `${n} starke Wochen in Folge`,
    description: `${n} starke Wochen hintereinander!`,
    ...count(n, (s) => bestWeekRun(s.practisedDays, STRONG_WEEK_DAYS)),
  })),
  {
    code: 'perfect-round',
    emoji: '💯',
    name: 'Perfekte Runde',
    description: `Eine ganze Runde (mindestens ${PERFECT_ROUND_MIN} Karten) gleich beim ersten Mal gewusst.`,
    ...count(1, (s) => s.perfectRounds),
  },
  ...PERFECT_ROUND_STEPS.map((n): Achievement => ({
    code: `perfect-rounds-${n}`,
    emoji: ({ 25: '🎳', 100: '💠' } as const)[n],
    name: `${n} perfekte Runden`,
    description: `${n} Runden ganz ohne Fehler beim ersten Mal.`,
    ...count(n, (s) => s.perfectRounds),
  })),
  {
    code: 'first-test',
    emoji: '📝',
    name: 'Erster Test',
    description: 'Deinen ersten Test geschrieben.',
    ...count(1, (s) => s.testsFinished),
  },
  {
    code: 'perfect-test',
    emoji: '🏆',
    name: 'Perfekter Test',
    description: 'Ein Test mit allen Antworten richtig!',
    ...count(1, (s) => s.perfectTests),
  },
  {
    code: 'early-bird',
    emoji: '🌅',
    name: 'Frühaufsteher',
    description: 'Schon vor 8 Uhr morgens gelernt.',
    unlocked: (s) => s.localHours.some(isEarlyBird),
  },
  {
    code: 'night-owl',
    emoji: '🦉',
    name: 'Nachteule',
    description: 'Noch nach 19 Uhr abends gelernt.',
    unlocked: (s) => s.localHours.some(isNightOwl),
  },
  {
    code: 'multilingual',
    emoji: '🌍',
    name: 'Mehrsprachig',
    description: 'Wörter in zwei verschiedenen Sprachen geübt.',
    ...count(2, (s) => s.languages.length),
  },
  {
    code: 'both-modes',
    emoji: '✍️',
    name: 'Beide Modi',
    description: 'Antworten geschrieben und gesprochen.',
    unlocked: (s) => {
      const m = classifyModes(s.answerModes);
      return m.written && m.oral;
    },
  },
  {
    code: 'pronunciation-pro',
    emoji: '🗣️',
    name: 'Aussprache-Profi',
    description: '20 Wörter richtig ausgesprochen.',
    ...count(20, (s) => s.pronunciationGood),
  },
  {
    code: 'comeback',
    emoji: '💪',
    name: 'Comeback',
    description: 'Nach einer Pause von einer Woche oder mehr wieder losgelegt. Schön, dass du wieder da bist!',
    unlocked: (s) => longestPause(s.reviewDays) >= 7,
  },
  {
    code: 'busy-bee',
    emoji: '🐝',
    name: 'Fleißbiene',
    description: '100 Karten an einem Tag!',
    ...count(100, (s) => s.maxReviewsInDay),
  },
  {
    code: 'exam-hero',
    emoji: '🎓',
    name: 'Testheld',
    description: 'Dich komplett auf einen Vokabeltest vorbereitet: am Ende saß jedes Wort.',
    ...count(1, (s) => s.examsPrepared),
  },
  ...EXAM_STEPS.map((n): Achievement => ({
    code: `exam-hero-${n}`,
    emoji: ({ 3: '📚', 10: '🧑‍🎓' } as const)[n],
    name: `${n}× Testheld`,
    description: `Für ${n} Vokabeltests komplett vorbereitet.`,
    ...count(n, (s) => s.examsPrepared),
  })),
];

/** How often an achievement is earned by these stats (0, 1, or more for repeatable ones). */
export const timesEarned = (a: Achievement, s: KidStats) => (a.times ? a.times(s) : a.unlocked(s) ? 1 : 0);
