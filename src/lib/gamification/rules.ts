const DAY_MS = 24 * 60 * 60 * 1000;

/** Gamification rules as pure functions: points, levels, daily goal and
 * achievements. No database access here (see ./store.ts), so everything is
 * unit-testable and usable in the browser. */

// ─────────────────────────────────── points ───────────────────────────────────

/** Points per event. The review and test values are applied by SQL triggers
 * (migrations/0005_gamification.sql) – keep them in sync. */
export const POINTS = {
  /** Per answered card: right / almost / trying is worth something too. */
  review: { good: 10, hard: 5, again: 2 },
  /** Finishing a learning round. */
  round: 20,
  /** Extra for a round of at least PERFECT_ROUND_MIN cards, all right the first time. */
  perfectRound: 30,
  /** Finishing a written (photo) test. */
  test: 30,
  /** Extra for a test with every answer right. */
  perfectTest: 50,
  /** Per unlocked achievement. */
  achievement: 25,
} as const;

export const PERFECT_ROUND_MIN = 5;

export const reviewPoints = (grade: 'good' | 'hard' | 'again') => POINTS.review[grade];

/** Points for finishing a round (bonus only; the answers earn their own). */
export const roundPoints = (cards: number, firstTryGood: number) =>
  cards <= 0 ? 0 : POINTS.round + (isPerfectRound(cards, firstTryGood) ? POINTS.perfectRound : 0);

export const isPerfectRound = (cards: number, firstTryGood: number) => cards >= PERFECT_ROUND_MIN && firstTryGood >= cards;

/** Points for a finished test (bonus only). */
export const testPoints = (score: number, total: number) =>
  POINTS.test + (total > 0 && score === total ? POINTS.perfectTest : 0);

// ─────────────────────────────────── levels ───────────────────────────────────

export interface LevelDef {
  level: number;
  name: string;
  emoji: string;
  /** Points needed to reach this level. */
  min: number;
}

export const LEVELS: readonly LevelDef[] = [
  { level: 1, name: 'Wortsucher', emoji: '🐣', min: 0 },
  { level: 2, name: 'Buchstabenjäger', emoji: '🐥', min: 100 },
  { level: 3, name: 'Vokabel-Entdecker', emoji: '🧭', min: 300 },
  { level: 4, name: 'Wörterfuchs', emoji: '🦊', min: 600 },
  { level: 5, name: 'Sprachdetektiv', emoji: '🔍', min: 1000 },
  { level: 6, name: 'Vokabel-Ritter', emoji: '🛡️', min: 1600 },
  { level: 7, name: 'Wortzauberer', emoji: '🧙', min: 2500 },
  { level: 8, name: 'Sprachheld', emoji: '🦸', min: 4000 },
  { level: 9, name: 'Vokabel-Meister', emoji: '🥋', min: 6000 },
  { level: 10, name: 'Wörter-Weltmeister', emoji: '🌍', min: 9000 },
  { level: 11, name: 'Sprachgenie', emoji: '🧠', min: 13000 },
  { level: 12, name: 'Vokabel-Legende', emoji: '🐉', min: 20000 },
];

export interface LevelInfo extends LevelDef {
  points: number;
  /** The next level, or null at the top. */
  next: LevelDef | null;
  /** Points still missing for the next level (0 at the top). */
  toNext: number;
  /** 0..1 within the current level (1 at the top). */
  progress: number;
}

export const levelFor = (points: number): LevelInfo => {
  const p = Math.max(0, Math.floor(points));
  let i = 0;
  while (i + 1 < LEVELS.length && LEVELS[i + 1].min <= p) i++;
  const cur = LEVELS[i];
  const next = LEVELS[i + 1] ?? null;
  return {
    ...cur,
    points: p,
    next,
    toNext: next ? next.min - p : 0,
    progress: next ? (p - cur.min) / (next.min - cur.min) : 1,
  };
};

// ───────────────────────────────── daily goal ─────────────────────────────────

export const DEFAULT_DAILY_GOAL = 20;
export const MAX_DAILY_GOAL = 500;

export const isValidDailyGoal = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_DAILY_GOAL;

export interface DailyGoal {
  goal: number;
  /** Cards (word × direction) answered today, or to-dos of "Heute zu tun" done (unit). */
  done: number;
  /** What is counted: "Aufgaben" (to-dos, the normal case) or "Karten" (no lists yet). */
  unit: 'Karten' | 'Aufgaben';
  reached: boolean;
  /** 0..1, for the progress ring. */
  progress: number;
}

export const dailyGoal = (done: number, goal: number, unit: DailyGoal['unit'] = 'Karten'): DailyGoal => {
  const g = Math.max(1, goal);
  return { goal: g, done, unit, reached: done >= g, progress: Math.min(1, done / g) };
};

// ───────────────────────────── week & streaks ─────────────────────────────

export const DEFAULT_WEEKLY_GOAL = 5;
export const isValidWeeklyGoal = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 7;

/** Day numbers are UTC days since the epoch (epoch ms / DAY), as in the
 * existing streak. Day 0 (1970-01-01) was a Thursday. */
export const dayIndex = (t: number) => Math.floor(t / DAY_MS);
/** 0 = Monday … 6 = Sunday. */
export const weekday = (day: number) => (((day + 3) % 7) + 7) % 7;
/** Day number of the Monday of the week containing `day`. */
export const weekStart = (day: number) => day - weekday(day);

export const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'] as const;

/** Which days count as practised: the daily goal was reached (distinct cards
 * ≥ goal) or at least one learning round was finished that day. A day with a
 * few answers but neither counts as "a bit" (half dot) and does not count. */
export const practisedDaysOf = (cardsPerDay: Map<number, number> | [number, number][], goal: number, roundDays: number[]) => {
  const out = new Set(roundDays);
  for (const [d, n] of cardsPerDay instanceof Map ? cardsPerDay.entries() : cardsPerDay) if (n >= goal) out.add(d);
  return [...out].sort((a, b) => a - b);
};

export interface WeekDay {
  day: number;
  label: (typeof WEEKDAYS)[number];
  /** Everything of "Heute zu tun" done (full dot). */
  practised: boolean;
  /** Answered something, but not everything of "Heute zu tun" (half dot). */
  some: boolean;
  /** Missed, but the streak-saver ("Serienschutz") kept the streak alive. */
  saved: boolean;
  today: boolean;
  future: boolean;
}

export interface WeekView {
  days: WeekDay[];
  practised: number;
  goal: number;
  reached: boolean;
}

/** Mo–So of the current week. Missed days are simply empty, never marked
 * (a day bridged by the streak-saver shows a shield). */
export const weekView = (today: number, practisedDays: number[], reviewDays: number[], goal: number, savedDays: number[] = []): WeekView => {
  const p = new Set(practisedDays);
  const r = new Set(reviewDays);
  const sv = new Set(savedDays);
  const start = weekStart(today);
  const days = WEEKDAYS.map((label, i) => {
    const day = start + i;
    return { day, label, practised: p.has(day), some: !p.has(day) && r.has(day), saved: sv.has(day), today: day === today, future: day > today };
  });
  const practised = days.filter((d) => d.practised).length;
  return { days, practised, goal, reached: practised >= goal };
};

/** The last 7 days (rolling, oldest first), for parents. */
export const lastDays = (today: number, practisedDays: number[], reviewDays: number[], n = 7, savedDays: number[] = []) => {
  const p = new Set(practisedDays);
  const r = new Set(reviewDays);
  const sv = new Set(savedDays);
  return Array.from({ length: n }, (_, i) => {
    const day = today - n + 1 + i;
    return { day, label: WEEKDAYS[weekday(day)], practised: p.has(day), some: !p.has(day) && r.has(day), saved: sv.has(day) };
  });
};

/** Monday day numbers of all weeks in which the weekly goal was reached. */
export const weeksReached = (practisedDays: number[], goal: number) => {
  const perWeek = new Map<number, number>();
  for (const d of new Set(practisedDays)) perWeek.set(weekStart(d), (perWeek.get(weekStart(d)) ?? 0) + 1);
  return [...perWeek].filter(([, n]) => n >= goal).map(([w]) => w).sort((a, b) => a - b);
};

/** Longest run of consecutive weeks with the weekly goal reached. */
export const bestWeekRun = (practisedDays: number[], goal: number) =>
  bestStreak(weeksReached(practisedDays, goal).map((w) => w / 7));

/** Days in a row up to today (or up to yesterday while today is still open). */
export const currentStreak = (days: number[], today: number) => {
  const set = new Set(days);
  let n = 0;
  for (let d = set.has(today) ? today : today - 1; set.has(d); d--) n++;
  return n;
};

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
 * home, week widget, badges page, parent pages, MCP, streak badges). A day
 * counts once at least one to-do of "Heute zu tun" was done (see
 * KidStats.streakDays); one missed day per 7-day window is bridged by the
 * streak-saver. The streak runs up to today, or up to yesterday while today
 * is still open (also when yesterday was missed and the saver is free).
 * Load it with store.ts#kidStreak or read kidGamification().streak – never
 * count review days directly. */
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

/** Streak badges ("Tage am Stück"), repeatable. */
export const STREAK_STEPS = [3, 5, 8, 13, 21, 34, 55, 89, 144] as const;
/** Lifetime badges: days with everything of "Heute zu tun" done, never reset. */
export const ALL_DONE_STEPS = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233] as const;

/** "1 Tag", "2 Tage", "0 Tage". */
export const tage = (n: number) => `${n} ${n === 1 ? 'Tag' : 'Tage'}`;

/** A friendly line about consistency. Never shaming: a pause is welcomed,
 * missed days are not mentioned. */
export const encouragement = (o: {
  today: number;
  reviewDays: number[];
  week: WeekView;
  /** Current streak (streakOf(...).current). */
  streak: number;
}): string => {
  const days = [...new Set(o.reviewDays)].filter((d) => d <= o.today).sort((a, b) => a - b);
  if (!days.length) return 'Los geht’s – deine erste Runde wartet auf dich! 🚀';
  const before = days.filter((d) => d < o.today);
  const last = before.at(-1);
  // Back after a pause of at least 3 days (today or about to start).
  if (last !== undefined && o.today - last - 1 >= 3) return 'Schön, dass du wieder da bist! Heute geht’s weiter. 🌈';
  if (o.streak >= 3) return `Du hast die letzten ${o.streak} Tage super durchgehalten! 🔥`;
  if (o.week.reached) return 'Wochenziel geschafft – super fleißig diese Woche! 🎉';
  if (o.week.practised >= 2) return `Super fleißig diese Woche – schon an ${o.week.practised} Tagen alles geschafft! 💪`;
  if (days.at(-1) === o.today) return 'Toll, dass du heute geübt hast! 🌟';
  return 'Jeder Tag zählt – schön, dass du da bist! 🌱';
};

// ──────────────────────────────── achievements ────────────────────────────────

/** Everything the achievement rules look at. Built by store.ts#loadStats. */
export interface KidStats {
  /** Cards (word × direction) the kid has seen. */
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
  /** Distinct answer modes/inputs found in the review log (reviews.mode and
   * similar columns other features may add, e.g. "oral"). See classifyModes. */
  answerModes: string[];
  /** Answers marked as pronunciation practice that were right. */
  pronunciationGood: number;
  rounds: number;
  perfectRounds: number;
  testsFinished: number;
  perfectTests: number;
  /** Days on which the daily goal (current goal) was reached. */
  goalDays: number;
  /** Days (UTC day numbers) with everything of "Heute zu tun" done (without
   * lists: daily goal reached or a round finished). Full week dots, the
   * weekly goal and the "Alles geschafft" badges. */
  practisedDays: number[];
  /** Days that count for the streak: at least one to-do of "Heute zu tun"
   * done (a finished round in some language and style), or a practised day. */
  streakDays: number[];
  /** The kid's weekly goal (practised days per week, Mo–So). */
  weeklyGoal: number;
  /** Vokabeltests (today or over) for which the kid's last answer to every word was right. */
  examsPrepared: number;
}

export const emptyStats = (): KidStats => ({
  cardsSeen: 0,
  cardsMastered: 0,
  totalReviews: 0,
  reviewDays: [],
  maxReviewsInDay: 0,
  localHours: [],
  languages: [],
  answerModes: [],
  pronunciationGood: 0,
  rounds: 0,
  perfectRounds: 0,
  testsFinished: 0,
  perfectTests: 0,
  goalDays: 0,
  practisedDays: [],
  streakDays: [],
  weeklyGoal: DEFAULT_WEEKLY_GOAL,
  examsPrepared: 0,
});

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

/** Answer modes are the values of reviews.mode and reviews.style ('written',
 * 'oral', 'photo', 'test', …), recognised by name. A written test is written. */
const WRITTEN = /writ|schreib|schrift|typ|tipp|test|paper|zettel|photo|foto/i;
const ORAL = /oral|speak|spoken|speech|voice|say|sprech|mündlich|muendlich/i;
export const PRONUNCIATION = /pronun|aussprache/i;

export const classifyModes = (modes: string[]) => ({
  written: modes.some((m) => WRITTEN.test(m) && !ORAL.test(m)),
  oral: modes.some((m) => ORAL.test(m) && !PRONUNCIATION.test(m)),
});

export const isEarlyBird = (hour: number) => hour >= 4 && hour < 8;
export const isNightOwl = (hour: number) => hour >= 19;

export interface Achievement {
  code: string;
  emoji: string;
  name: string;
  description: string;
  /** Shown on a locked badge. */
  hint: string;
  /** Not shown while locked (e.g. its feature does not exist yet). */
  secret?: boolean;
  /** A ladder of badges ("streak", "all-done"): of its locked ones only the
   * next is shown. */
  series?: string;
  unlocked: (s: KidStats) => boolean;
  /** Repeatable badges: how often it was earned (shown as ×2, ×3 …). */
  times?: (s: KidStats) => number;
  /** Progress towards a counting goal, shown on locked badges. */
  progress?: (s: KidStats) => { value: number; target: number };
}

const count = (target: number, value: (s: KidStats) => number) => ({
  unlocked: (s: KidStats) => value(s) >= target,
  progress: (s: KidStats) => ({ value: Math.min(target, value(s)), target }),
});

const STREAK_EMOJI: Record<(typeof STREAK_STEPS)[number], string> = {
  3: '🔥', 5: '🚀', 8: '⚡', 13: '🌈', 21: '🏅', 34: '💎', 55: '🌋', 89: '🦄', 144: '🌠',
};
const ALL_DONE_EMOJI: Record<(typeof ALL_DONE_STEPS)[number], string> = {
  1: '🎉', 2: '✌️', 3: '🍀', 5: '🖐️', 8: '🐙', 13: '🍩', 21: '🎲', 34: '🌳', 55: '🏰', 89: '🪐', 144: '🎆', 233: '🌌',
};

/** "3 Tage am Stück" … "144 Tage am Stück": earned again with every new
 * streak that gets that far. */
const STREAK_BADGES: Achievement[] = STREAK_STEPS.map((n) => {
  const times = (s: KidStats) => streaksReaching(streakOf(s.streakDays, Infinity).runs, n);
  return {
    code: `streak-${n}`,
    emoji: STREAK_EMOJI[n],
    name: `${n} Tage am Stück`,
    description: `${n} Tage hintereinander geübt.`,
    hint: `Übe ${n} Tage hintereinander.`,
    series: 'streak',
    times,
    unlocked: (s) => times(s) > 0,
    progress: (s) => ({ value: Math.min(n, streakOf(s.streakDays, Infinity).best), target: n }),
  };
});

/** Days with everything of "Heute zu tun" done, in total (never reset). */
const ALL_DONE_BADGES: Achievement[] = ALL_DONE_STEPS.map((n) => ({
  code: `all-done-${n}`,
  emoji: ALL_DONE_EMOJI[n],
  name: n === 1 ? 'Alles geschafft' : `${n} Tage alles geschafft`,
  description: n === 1 ? 'Einen Tag lang alles von „Heute zu tun“ geschafft.' : `An ${n} Tagen alles von „Heute zu tun“ geschafft.`,
  hint: n === 1 ? 'Schaffe an einem Tag alles von „Heute zu tun“.' : `Schaffe an ${n} Tagen alles von „Heute zu tun“.`,
  series: 'all-done',
  ...count(n, (s) => new Set(s.practisedDays).size),
}));

export const ACHIEVEMENTS: readonly Achievement[] = [
  {
    code: 'first-words',
    emoji: '🌱',
    name: 'Erste 10 Wörter',
    description: 'Du hast deine ersten 10 Wörter geübt.',
    hint: 'Übe 10 verschiedene Wörter.',
    ...count(10, (s) => s.cardsSeen),
  },
  {
    code: 'first-round',
    emoji: '🎈',
    name: 'Erste Runde',
    description: 'Deine erste Lernrunde ist geschafft.',
    hint: 'Lerne eine Runde bis zum Ende.',
    ...count(1, (s) => s.rounds),
  },
  {
    code: 'mastered-50',
    emoji: '⭐',
    name: '50 Wörter sicher',
    description: '50 Wörter sitzen richtig gut.',
    hint: 'Lerne 50 Wörter, bis sie sicher sitzen.',
    ...count(50, (s) => s.cardsMastered),
  },
  {
    code: 'mastered-100',
    emoji: '🌟',
    name: '100 Wörter sicher',
    description: '100 Wörter sitzen. Stark!',
    hint: 'Lerne 100 Wörter, bis sie sicher sitzen.',
    ...count(100, (s) => s.cardsMastered),
  },
  {
    code: 'mastered-500',
    emoji: '👑',
    name: '500 Wörter sicher',
    description: '500 sichere Wörter – du bist ein echter Wortschatz-König!',
    hint: 'Lerne 500 Wörter, bis sie sicher sitzen.',
    ...count(500, (s) => s.cardsMastered),
  },
  ...STREAK_BADGES,
  ...ALL_DONE_BADGES,
  {
    code: 'daily-goal',
    emoji: '🎯',
    name: 'Tagesziel geschafft',
    description: 'Du hast dein Tagesziel erreicht.',
    hint: 'Schaffe einmal dein Tagesziel.',
    ...count(1, (s) => s.goalDays),
  },
  {
    code: 'daily-goal-10',
    emoji: '🏹',
    name: 'Zielsicher',
    description: 'An 10 Tagen das Tagesziel geschafft.',
    hint: 'Schaffe an 10 Tagen dein Tagesziel.',
    ...count(10, (s) => s.goalDays),
  },
  {
    code: 'weekly-goal',
    emoji: '📅',
    name: 'Wochenziel geschafft',
    description: 'In einer Woche an genug Tagen geübt.',
    hint: 'Übe in einer Woche (Mo–So) an so vielen Tagen, wie dein Wochenziel sagt.',
    ...count(1, (s) => weeksReached(s.practisedDays, s.weeklyGoal).length),
  },
  {
    code: 'weekly-goal-4',
    emoji: '🗓️',
    name: '4 Wochen in Folge',
    description: 'Vier Wochen hintereinander das Wochenziel geschafft!',
    hint: 'Schaffe 4 Wochen hintereinander dein Wochenziel.',
    ...count(4, (s) => bestWeekRun(s.practisedDays, s.weeklyGoal)),
  },
  {
    code: 'perfect-round',
    emoji: '💯',
    name: 'Perfekte Runde',
    description: `Eine ganze Runde (mindestens ${PERFECT_ROUND_MIN} Karten) gleich beim ersten Mal gewusst.`,
    hint: `Wisse in einer Runde mit mindestens ${PERFECT_ROUND_MIN} Karten alles beim ersten Mal.`,
    ...count(1, (s) => s.perfectRounds),
  },
  {
    code: 'first-test',
    emoji: '📝',
    name: 'Erster Test',
    description: 'Deinen ersten Test geschrieben.',
    hint: 'Schreibe einen Test.',
    ...count(1, (s) => s.testsFinished),
  },
  {
    code: 'perfect-test',
    emoji: '🏆',
    name: 'Perfekter Test',
    description: 'Ein Test mit allen Antworten richtig!',
    hint: 'Schreibe einen Test ohne Fehler.',
    ...count(1, (s) => s.perfectTests),
  },
  {
    code: 'early-bird',
    emoji: '🌅',
    name: 'Frühaufsteher',
    description: 'Schon vor 8 Uhr morgens gelernt.',
    hint: 'Lerne einmal vor 8 Uhr morgens.',
    unlocked: (s) => s.localHours.some(isEarlyBird),
  },
  {
    code: 'night-owl',
    emoji: '🦉',
    name: 'Nachteule',
    description: 'Noch nach 19 Uhr abends gelernt.',
    hint: 'Lerne einmal nach 19 Uhr.',
    unlocked: (s) => s.localHours.some(isNightOwl),
  },
  {
    code: 'multilingual',
    emoji: '🌍',
    name: 'Mehrsprachig',
    description: 'Wörter in zwei verschiedenen Sprachen geübt.',
    hint: 'Übe Wörter in zwei Sprachen.',
    ...count(2, (s) => s.languages.length),
  },
  {
    code: 'both-modes',
    emoji: '✍️',
    name: 'Beide Modi',
    description: 'Antworten geschrieben und gesprochen.',
    hint: 'Antworte einmal schriftlich und einmal mündlich.',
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
    hint: 'Sprich 20 Wörter richtig aus.',
    ...count(20, (s) => s.pronunciationGood),
  },
  {
    code: 'comeback',
    emoji: '💪',
    name: 'Comeback',
    description: 'Nach einer Pause von einer Woche oder mehr wieder losgelegt. Schön, dass du wieder da bist!',
    hint: 'Auch nach einer langen Pause lohnt sich das Weiterlernen.',
    unlocked: (s) => longestPause(s.reviewDays) >= 7,
  },
  {
    code: 'busy-bee',
    emoji: '🐝',
    name: 'Fleißbiene',
    description: '100 Karten an einem Tag!',
    hint: 'Beantworte 100 Karten an einem Tag.',
    ...count(100, (s) => s.maxReviewsInDay),
  },
  {
    code: 'exam-hero',
    emoji: '🎓',
    name: 'Testheld',
    description: 'Dich komplett auf einen Vokabeltest vorbereitet: am Ende saß jedes Wort.',
    hint: 'Übe für einen Vokabeltest, bis du jedes Wort weißt.',
    ...count(1, (s) => s.examsPrepared),
  },
];

export const achievementByCode = (code: string) => ACHIEVEMENTS.find((a) => a.code === code);

/** Codes of all achievements whose rule holds for these stats. */
export const earnedAchievements = (s: KidStats) => ACHIEVEMENTS.filter((a) => a.unlocked(s)).map((a) => a.code);

/** How often an achievement is earned by these stats (0, 1, or more for repeatable ones). */
export const timesEarned = (a: Achievement, s: KidStats) => (a.times ? a.times(s) : a.unlocked(s) ? 1 : 0);
