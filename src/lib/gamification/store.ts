import { berlinDate, berlinDayStart } from '../exam';
import { countedRounds, countsWhenFinished, examForKidSql, type Kid, kidById, kidExams, roundDoneKeys, roundOf, todayRecord, UserError } from '../db';
import { LEARNING_ANSWERS, loadCardStates } from '../answers';
import { doneKey } from '../plan';
import { DAY, masteryOf } from '../srs';
import {
  type Achievement,
  ACHIEVEMENTS,
  type DailyGoal,
  DEFAULT_DAILY_GOAL,
  DEFAULT_WEEKLY_GOAL,
  dailyGoal,
  dateIndex,
  dayIndex,
  encouragement,
  type Streak,
  streakOf,
  tage,
  timesEarned,
  isValidWeeklyGoal,
  lastDays,
  practisedDaysOf,
  type WeekView,
  weekView,
  isPerfectRound,
  isValidDailyGoal,
  type KidStats,
  type LevelInfo,
  levelFor,
  MAX_DAILY_GOAL,
  PERFECT_ROUND_MIN,
  POINTS,
} from './rules';
import { dayLights, type DayLight, examStatus, type ExamStatus, kidStatus, type KidStatus } from './status';

/** Gamification data access: points ledger, rounds, achievements, daily goal.
 * Points for answers and tests are booked by SQL triggers
 * (migrations/0005_gamification.sql); rounds and achievements here. */

type KidRef = { id: string; family_id?: string };
const now = () => Date.now();
const HOUR = 60 * 60 * 1000;

// ───────────────────────────────── daily goal ─────────────────────────────────

export const getGoals = async (db: D1Database, kid: KidRef) => {
  const r = await db
    .prepare('SELECT daily_goal, weekly_goal FROM students WHERE id = ?')
    .bind(kid.id)
    .first<{ daily_goal: number; weekly_goal: number }>();
  return { daily: r?.daily_goal ?? DEFAULT_DAILY_GOAL, weekly: r?.weekly_goal ?? DEFAULT_WEEKLY_GOAL };
};
export const getDailyGoal = async (db: D1Database, kid: KidRef) => (await getGoals(db, kid)).daily;

export const validateWeeklyGoal = (goal: number) => {
  if (!isValidWeeklyGoal(goal)) throw new UserError('weekly_goal muss eine ganze Zahl zwischen 1 und 7 (Tage pro Woche) sein.');
};
export const setWeeklyGoal = async (db: D1Database, kid: KidRef, goal: number) => {
  validateWeeklyGoal(goal);
  await db.prepare('UPDATE students SET weekly_goal = ? WHERE id = ?').bind(goal, kid.id).run();
  return goal;
};

export const validateDailyGoal = (goal: number) => {
  if (!isValidDailyGoal(goal)) throw new UserError(`daily_goal muss eine ganze Zahl zwischen 1 und ${MAX_DAILY_GOAL} sein.`);
};

export const setDailyGoal = async (db: D1Database, kid: KidRef, goal: number) => {
  validateDailyGoal(goal);
  await db.prepare('UPDATE students SET daily_goal = ? WHERE id = ?').bind(goal, kid.id).run();
  return goal;
};

/** Distinct words answered on t's German day, before `before`. */
export const cardsOnDay = async (db: D1Database, kid: KidRef, t = now(), before = t + 1) => {
  const start = berlinDayStart(t);
  const end = berlinDayStart(start + DAY + 3 * HOUR);
  return (
    (
      await db
        .prepare(
          `SELECT COUNT(DISTINCT vocab_id) AS n FROM ${LEARNING_ANSWERS}
           WHERE student_id = ? AND at >= ? AND at < ?`,
        )
        .bind(kid.id, start, Math.min(before, end))
        .first<{ n: number }>()
    )?.n ?? 0
  );
};

export const kidDailyGoal = async (db: D1Database, kid: KidRef, t = now(), oral = true): Promise<DailyGoal> =>
  (await todoGoal(db, kid, t, oral)) ?? dailyGoal(await cardsOnDay(db, kid, t), await getDailyGoal(db, kid));

/**
 * The daily goal is "Heute zu tun": today's required to-dos, computed live
 * (plan.ts; oral only where speech recognition is set up). Null when there
 * are none (no lists) – then the card goal (daily_goal) counts.
 * `excludeRound` leaves one round out (the state before it).
 */
export const todoGoal = async (db: D1Database, kid: KidRef, t = now(), oral = true, excludeRound?: string): Promise<DailyGoal | null> => {
  const { todos, done: recorded, today } = await todayRecord(db, await kidById(db, kid.id), t);
  const required = todos.filter((i) => !i.optional && (oral || i.style !== 'oral')).map((i) => i.key);
  if (!required.length) return null;
  const done = excludeRound ? roundDoneKeys(today.rounds.filter((r) => r.id !== excludeRound)) : recorded;
  return dailyGoal(required.filter((k) => done.has(k)).length, required.length, 'Aufgaben');
};

// ─────────────────────────────────── points ───────────────────────────────────

export const totalPoints = async (db: D1Database, kid: KidRef) =>
  (await db.prepare('SELECT COALESCE(SUM(points), 0) AS p FROM points_ledger WHERE student_id = ?').bind(kid.id).first<{ p: number }>())
    ?.p ?? 0;

export const pointsSince = async (db: D1Database, kid: KidRef, since: number) =>
  (
    await db
      .prepare('SELECT COALESCE(SUM(points), 0) AS p FROM points_ledger WHERE student_id = ? AND created_at >= ?')
      .bind(kid.id, since)
      .first<{ p: number }>()
  )?.p ?? 0;

// ─────────────────────────────────── rounds ───────────────────────────────────

export interface RoundInput {
  /** The round (session id, given to the tablet with the round); a repeated report counts once. */
  id: string;
  /** Visible time the round took (ms): the round is booked on the day it was played. */
  durationMs?: number | null;
}

const MAX_ROUND_DURATION = 2 * HOUR;

/** When a reported round was finished: its start + the visible duration from
 * the tablet (audit §4.2: a round counts for the day it was played), if
 * plausible – else now. */
export const roundFinishedAt = (startedAt: number, durationMs: number | null | undefined, t: number) => {
  if (!Number.isFinite(startedAt) || startedAt > t || !Number.isFinite(durationMs)) return t;
  return Math.min(t, startedAt + Math.max(0, Math.min(MAX_ROUND_DURATION, durationMs!)));
};

/** A learning round is over: marks its session finished – and whether it
 * counts (at least half of its tasks answered, sessions.counted) – and books
 * its bonus points when it does. "Heute zu tun" follows from the counted rounds. */
export const recordRound = async (db: D1Database, kid: KidRef, r: RoundInput, t = now()) => {
  if (!/^[\w-]{8,64}$/.test(r.id)) throw new UserError('Ungültige Runde.');
  const before = await roundOf(db, kid.id, r.id);
  if (!before) return { counted: false, startedAt: t, perfect: false };
  if (before.finished_at == null)
    await db
      .prepare('UPDATE sessions SET finished_at = ?, counted = ? WHERE id = ? AND finished_at IS NULL')
      .bind(roundFinishedAt(before.started_at, r.durationMs, t), countsWhenFinished(before) ? 1 : 0, r.id)
      .run();
  const round = (await roundOf(db, kid.id, r.id))!;
  const perfect = isPerfectRound(round.answered, round.first_try_good);
  if (!round.counted) return { counted: false, startedAt: before.started_at, perfect: false };
  const ledger = db.prepare('INSERT OR IGNORE INTO points_ledger (student_id, kind, ref, points, created_at) VALUES (?, ?, ?, ?, ?)');
  await db.batch([
    ledger.bind(kid.id, 'round', r.id, POINTS.round, t),
    ...(perfect ? [ledger.bind(kid.id, 'perfect_round', r.id, POINTS.perfectRound, t)] : []),
  ]);
  return { counted: true, startedAt: before.started_at, perfect };
};

// ─────────────────────────────────── stats ────────────────────────────────────

const berlinHour = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Berlin' });
export const localHour = (t: number) => Number(berlinHour.format(t)) % 24;

/** Everything the achievement rules need, in a handful of aggregate queries.
 * Days are German calendar days (dayIndex). Whether a day was "geschafft"
 * comes from its required to-dos (day_tasks; today computed live) and the
 * counted rounds of the day; a day with any counted round of "Heute zu tun"
 * keeps the streak. */
export const loadStats = async (
  db: D1Database,
  kid: KidRef,
  goal: number,
  weeklyGoal = DEFAULT_WEEKLY_GOAL,
  opts: { oral?: boolean; t?: number } = {},
): Promise<KidStats> => {
  const t = opts.t ?? now();
  const [cards, hours, langs, modes, roundRows, tests, exams, records, today] = await Promise.all([
    loadCardStates(db, kid.id),
    // Per hour: whole hours map to one German day in every offset of Germany.
    db
      .prepare(
        `SELECT CAST(at / ?2 AS INTEGER) AS h, COUNT(*) AS n, COUNT(DISTINCT vocab_id) AS cards
         FROM ${LEARNING_ANSWERS} WHERE student_id = ?1 GROUP BY h`,
      )
      .bind(kid.id, HOUR)
      .all<{ h: number; n: number; cards: number }>(),
    db
      .prepare(
        `SELECT DISTINCT l.foreign_lang AS lang FROM ${LEARNING_ANSWERS} a JOIN vocab v ON v.id = a.vocab_id
         JOIN lists l ON l.id = v.list_id WHERE a.student_id = ? AND a.counts = 1`,
      )
      .bind(kid.id)
      .all<{ lang: string }>(),
    db
      .prepare(`SELECT format, kind, result, COUNT(*) AS n FROM ${LEARNING_ANSWERS} WHERE student_id = ? GROUP BY format, kind, result`)
      .bind(kid.id)
      .all<{ format: string | null; kind: string; result: string; n: number }>(),
    countedRounds(db, kid.id, 0, t),
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN (SELECT COUNT(*) FROM session_words w WHERE w.session_id = s.id) > 0
                  AND (SELECT COUNT(*) FROM answers a WHERE a.session_id = s.id AND a.result <> 'wrong') >= (SELECT COUNT(*) FROM session_words w WHERE w.session_id = s.id)
                THEN 1 ELSE 0 END), 0) AS perfect
         FROM sessions s WHERE s.student_id = ? AND s.kind = 'daily_written' AND s.finished_at IS NOT NULL`,
      )
      .bind(kid.id)
      .first<{ n: number; perfect: number }>(),
    // Past exams: prepared = every exam word answered right (last counted answer) before the exam day.
    db
      .prepare(
        `SELECT e.id, e.date,
                (SELECT COUNT(*) FROM exam_vocab ev WHERE ev.exam_id = e.id) AS total,
                (SELECT COUNT(*) FROM exam_vocab ev WHERE ev.exam_id = e.id AND
                   (SELECT a.result FROM ${LEARNING_ANSWERS} a WHERE a.student_id = ?1 AND a.vocab_id = ev.vocab_id AND a.counts = 1
                    ORDER BY a.at DESC, a.seq DESC LIMIT 1) IN ('correct', 'almost')) AS good
         FROM exams e WHERE ${examForKidSql('e', '?1')}`,
      )
      .bind(kid.id)
      .all<{ id: string; date: string; total: number; good: number }>(),
    db.prepare('SELECT date, lang, task_type FROM day_tasks WHERE student_id = ?').bind(kid.id).all<{ date: string; lang: string; task_type: string }>(),
    // Today: live (and written into today's record).
    kidById(db, kid.id).then((k) => todayRecord(db, k, t)),
  ]);

  const perDay = new Map<number, number>();
  const cardsPerDay = new Map<number, number>();
  const localHours = new Set<number>();
  let totalReviews = 0;
  for (const { h, n, cards: c } of hours.results) {
    totalReviews += n;
    const day = dayIndex(h * HOUR + HOUR / 2);
    perDay.set(day, (perDay.get(day) ?? 0) + n);
    // Distinct words per hour, summed: a word answered in two hours of a day counts twice (close enough for the card goal).
    cardsPerDay.set(day, (cardsPerDay.get(day) ?? 0) + c);
    localHours.add(localHour(h * HOUR + HOUR / 2));
  }
  const answerModes = new Set<string>();
  let pronunciationGood = 0;
  for (const row of modes.results) {
    for (const v of [row.format, row.kind]) if (v) answerModes.add(v);
    // Said the foreign word right (spoken answers are checked with pronunciation assessment).
    if (row.result === 'correct' && row.format === 'oral') pronunciationGood += Number(row.n);
  }
  const oral = opts.oral !== false;
  // Rounds per German day.
  const roundsByDay = new Map<number, typeof roundRows>();
  for (const r of roundRows) {
    const d = dayIndex(r.finished_at);
    roundsByDay.set(d, [...(roundsByDay.get(d) ?? []), r]);
  }
  const todayIdx = dayIndex(t);
  // Required to-dos per day (today live).
  const required = new Map<number, string[]>();
  for (const r of records.results) {
    const d = dateIndex(r.date);
    if (d === todayIdx || (!oral && r.task_type === 'oral')) continue;
    required.set(d, [...(required.get(d) ?? []), doneKey(r.lang, r.task_type)]);
  }
  required.set(todayIdx, today.required.filter((k) => oral || !k.endsWith(':oral')));
  const practised = new Set<number>();
  const streak = new Set<number>();
  for (const d of new Set([...required.keys(), ...roundsByDay.keys()])) {
    const done = d === todayIdx ? today.done : roundDoneKeys(roundsByDay.get(d) ?? []);
    const req = required.get(d) ?? [];
    if (req.length && req.every((k) => done.has(k))) practised.add(d);
    if (done.size) streak.add(d);
  }
  const practisedDays = [...practised].sort((a, b) => a - b);
  const todayDate = berlinDate(t);
  const states = [...cards.values()];
  const rounds = roundRows.filter((r) => r.kind !== 'daily_written');
  return {
    cardsSeen: states.length,
    cardsMastered: states.filter((c) => masteryOf(c) >= 0.5).length,
    totalReviews,
    reviewDays: [...perDay.keys()].sort((a, b) => a - b),
    maxReviewsInDay: Math.max(0, ...perDay.values()),
    localHours: [...localHours].sort((a, b) => a - b),
    languages: langs.results.map((l) => l.lang),
    answerModes: [...answerModes].sort(),
    pronunciationGood,
    rounds: rounds.length,
    perfectRounds: rounds.filter((r) => r.answered >= PERFECT_ROUND_MIN && r.first_try_good >= r.answered).length,
    testsFinished: tests?.n ?? 0,
    perfectTests: tests?.perfect ?? 0,
    goalDays: [...cardsPerDay.values()].filter((n) => n >= goal).length,
    practisedDays,
    streakDays: [...new Set([...practisedDays, ...streak])].sort((a, b) => a - b),
    weeklyGoal,
    // Exams that are over (or today) with every word known at the end.
    examsPrepared: exams.results.filter((e) => e.date <= todayDate && e.total > 0 && e.good >= e.total).length,
  };
};

// ──────────────────────────────── achievements ────────────────────────────────

/** Earned badges: first unlock, last time earned (again) and how often. */
export const unlockedAchievements = async (db: D1Database, kid: KidRef) =>
  (
    await db
      .prepare('SELECT code, unlocked_at, last_at, times FROM student_achievements WHERE student_id = ? ORDER BY unlocked_at, code')
      .bind(kid.id)
      .all<{ code: string; unlocked_at: number; last_at: number; times: number }>()
  ).results;

/** Public part of an achievement (what the tablet shows). `times` > 1 for a
 * repeatable badge earned again (shown as ×2, ×3 …). */
export type BadgeInfo = Pick<Achievement, 'code' | 'emoji' | 'name' | 'description'> & { times: number };
const badgeInfo = (a: Achievement, times = 1): BadgeInfo => ({ code: a.code, emoji: a.emoji, name: a.name, description: a.description, times });

/** Points ledger ref of the n-th time a badge is earned ("streak-5", "streak-5#2"). */
const achievementRef = (code: string, n: number) => (n <= 1 ? code : `${code}#${n}`);

/** Unlocks every achievement whose rule now holds (or raises the count of a
 * repeatable one) and books its points, once per time earned. Returns only
 * what this call unlocked or raised. Earned badges are never taken away: the
 * stored count only ever grows. */
export const evaluateAchievements = async (db: D1Database, kid: KidRef, t = now(), stats?: KidStats, oral = true) => {
  const goals = stats ? null : await getGoals(db, kid);
  const s = stats ?? (await loadStats(db, kid, goals!.daily, goals!.weekly, { oral, t }));
  const have = new Map((await unlockedAchievements(db, kid)).map((r) => [r.code, r.times]));
  const fresh = ACHIEVEMENTS.map((a) => ({ a, times: timesEarned(a, s), had: have.get(a.code) ?? 0 })).filter((x) => x.times > x.had);
  if (!fresh.length) return [];
  const ledger = db.prepare('INSERT OR IGNORE INTO points_ledger (student_id, kind, ref, points, created_at) VALUES (?, ?, ?, ?, ?)');
  const results = await db.batch(
    fresh.flatMap(({ a, times, had }) => [
      had
        ? db
            .prepare('UPDATE student_achievements SET times = ?3, last_at = ?4 WHERE student_id = ?1 AND code = ?2 AND times < ?3')
            .bind(kid.id, a.code, times, t)
        : db
            .prepare('INSERT OR IGNORE INTO student_achievements (student_id, code, unlocked_at, last_at, times) VALUES (?1, ?2, ?3, ?3, ?4)')
            .bind(kid.id, a.code, t, times),
      ...Array.from({ length: times - had }, (_, i) => ledger.bind(kid.id, 'achievement', achievementRef(a.code, had + i + 1), POINTS.achievement, t)),
    ]),
  );
  let i = 0;
  const out: BadgeInfo[] = [];
  for (const { a, times, had } of fresh) {
    if (results[i].meta.changes > 0) out.push(badgeInfo(a, times));
    i += 1 + times - had;
  }
  return out;
};

// ──────────────────────────────── celebration ─────────────────────────────────

/** What the tablet celebrates after a round or a test. */
export interface Celebration {
  /** Points earned since the round/test started (answers, bonus, badges). */
  gained: number;
  points: number;
  level: LevelInfo;
  /** Set when this round/test lifted the kid to a new level. */
  levelUp: boolean;
  newAchievements: BadgeInfo[];
  daily: DailyGoal & { justReached: boolean };
  perfect: boolean;
}

/** Evaluates achievements and sums up what happened since `since`. */
export const celebrationSince = async (
  db: D1Database,
  kid: KidRef,
  since: number,
  t = now(),
  perfect = false,
  opts: { oral?: boolean; roundId?: string } = {},
): Promise<Celebration> => {
  const oral = opts.oral !== false;
  const newAchievements = await evaluateAchievements(db, kid, t, undefined, oral);
  const [points, gained, todos, todosBefore] = await Promise.all([
    totalPoints(db, kid),
    pointsSince(db, kid, since),
    todoGoal(db, kid, t, oral),
    opts.roundId ? todoGoal(db, kid, t, oral, opts.roundId) : null,
  ]);
  const level = levelFor(points);
  let daily: DailyGoal;
  let justReached: boolean;
  if (todos) {
    daily = todos;
    justReached = todos.reached && !!todosBefore && !todosBefore.reached;
  } else {
    const [goal, doneNow, doneBefore] = await Promise.all([getDailyGoal(db, kid), cardsOnDay(db, kid, t), cardsOnDay(db, kid, t, since)]);
    daily = dailyGoal(doneNow, goal);
    justReached = daily.reached && doneBefore < goal;
  }
  return {
    gained,
    points,
    level,
    levelUp: level.level > levelFor(points - gained).level,
    newAchievements,
    daily: { ...daily, justReached },
    perfect,
  };
};

/** After a finished round: book it, then celebrate. */
export const finishRound = async (db: D1Database, kid: KidRef, r: RoundInput, t = now(), opts: { oral?: boolean } = {}) => {
  const { startedAt, perfect } = await recordRound(db, kid, r, t);
  return celebrationSince(db, kid, startedAt, t, perfect, { ...opts, roundId: r.id });
};

/** After a finished written test (its points are booked by a trigger). */
export const afterTest = async (db: D1Database, kid: KidRef, testId: string, t = now(), opts: { oral?: boolean } = {}) => {
  const row = await db
    .prepare(
      `SELECT s.finished_at, (SELECT COUNT(*) FROM session_words w WHERE w.session_id = s.id) AS total,
              (SELECT COUNT(*) FROM answers a WHERE a.session_id = s.id AND a.result <> 'wrong') AS score
       FROM sessions s WHERE s.id = ? AND s.student_id = ?`,
    )
    .bind(testId, kid.id)
    .first<{ finished_at: number | null; score: number; total: number }>();
  const since = row?.finished_at ?? t;
  return celebrationSince(db, kid, since, t, !!row && row.total > 0 && row.score >= row.total, opts);
};

// ─────────────────────────────────── summary ──────────────────────────────────

export interface BadgeView extends BadgeInfo {
  hint: string;
  unlockedAt: number | null;
  /** Last time earned (= unlockedAt unless earned again). */
  lastAt: number | null;
  progress: { value: number; target: number } | null;
}

export interface KidGamification {
  points: number;
  level: LevelInfo;
  daily: DailyGoal;
  /** Mo–So of this week with the weekly goal. */
  week: WeekView;
  /** Rolling last 7 days (oldest first), for parents. */
  last7: ReturnType<typeof lastDays>;
  streak: Streak;
  /** Friendly line about consistency for the kid. */
  message: string;
  /** All visible badges: unlocked ones (oldest first), then locked ones (of a
   * series only the next one). */
  badges: BadgeView[];
  /** Distinct badges earned (a badge earned ×3 counts once). */
  unlockedCount: number;
  /** All badges there are (not secret). */
  totalCount: number;
  newest: BadgeView | null;
}

/** Just the streak ("Serie") of a kid – the same numbers as
 * kidGamification().streak (rules.ts#streakOf). */
export const kidStreak = async (
  db: D1Database,
  kid: KidRef,
  opts: { t?: number; oral?: boolean } = {},
): Promise<Streak> => {
  const t = opts.t ?? now();
  const goals = await getGoals(db, kid);
  const stats = await loadStats(db, kid, goals.daily, goals.weekly, { oral: opts.oral !== false, t });
  return streakOf(stats.streakDays, dayIndex(t));
};

/** Level, points, daily goal and badges for one kid. With `evaluate`, newly
 * earned achievements are unlocked first (kid pages); parent pages and MCP
 * only read. */
export const kidGamification = async (
  db: D1Database,
  kid: KidRef,
  opts: { evaluate?: boolean; t?: number; oral?: boolean } = {},
): Promise<KidGamification> => {
  const t = opts.t ?? now();
  const oral = opts.oral !== false;
  const goals = await getGoals(db, kid);
  const goal = goals.daily;
  const stats = await loadStats(db, kid, goal, goals.weekly, { oral, t });
  if (opts.evaluate) await evaluateAchievements(db, kid, t, stats);
  const [points, daily, unlocked] = await Promise.all([totalPoints(db, kid), kidDailyGoal(db, kid, t, oral), unlockedAchievements(db, kid)]);
  const at = new Map(unlocked.map((u) => [u.code, u]));
  const view = (a: Achievement): BadgeView => {
    const u = at.get(a.code);
    return {
      ...badgeInfo(a, u?.times ?? 0),
      hint: a.hint,
      unlockedAt: u?.unlocked_at ?? null,
      lastAt: u ? (u.last_at ?? u.unlocked_at) : null,
      progress: a.progress && !u ? a.progress(stats) : null,
    };
  };
  const earned = ACHIEVEMENTS.filter((a) => at.has(a.code))
    .map(view)
    .sort((a, b) => a.unlockedAt! - b.unlockedAt!);
  // Of a series (streak, all-done) only the next locked step is shown.
  const seriesShown = new Set<string>();
  const locked = ACHIEVEMENTS.filter((a) => {
    if (at.has(a.code) || a.secret || a.retired) return false;
    if (!a.series) return true;
    if (seriesShown.has(a.series)) return false;
    seriesShown.add(a.series);
    return true;
  }).map(view);
  const newest = earned.reduce<BadgeView | null>((n, b) => (!n || b.lastAt! >= n.lastAt! ? b : n), null);
  const today = dayIndex(t);
  // A streak day: at least one to-do of "Heute zu tun" done (streakOf).
  const streak = streakOf(stats.streakDays, today);
  const week = weekView(today, stats.practisedDays, stats.reviewDays, goals.weekly, streak.savedDays);
  return {
    points,
    level: levelFor(points),
    daily,
    week,
    last7: lastDays(today, stats.practisedDays, stats.reviewDays, 7, streak.savedDays),
    streak,
    message: encouragement({ today, reviewDays: stats.reviewDays, week, streak: streak.current }),
    badges: [...earned, ...locked],
    unlockedCount: earned.length,
    totalCount: ACHIEVEMENTS.filter((a) => !a.secret && !a.retired).length,
    newest,
  };
};

/** Text block for the MCP tool kid_progress. */
export const gamificationLines = async (db: D1Database, kid: KidRef, t = now()) => {
  const g = await kidGamification(db, kid, { t });
  const day = (ms: number) => berlinDate(ms);
  const unlocked = g.badges.filter((b) => b.unlockedAt);
  return [
    `Level ${g.level.level} „${g.level.name}“ ${g.level.emoji} · ${g.points} Punkte` +
      (g.level.next ? ` (noch ${g.level.toNext} bis Level ${g.level.next.level} „${g.level.next.name}“)` : ''),
    `Tagesziel: ${g.daily.done}/${g.daily.goal} ${g.daily.unit} heute${g.daily.reached ? ' – geschafft' : ''}${g.daily.unit === 'Aufgaben' ? ' (Heute zu tun: je Sprache ein schriftlicher Test, eine mündliche Runde und, wenn es neue Wörter gibt, eine Multiple-Choice-Runde)' : ''}`,
    `Wochenziel: ${g.week.practised} von ${g.week.goal} Tagen diese Woche (Mo–So)${g.week.reached ? ' – geschafft' : ''}`,
    `Letzte 7 Tage: ${g.last7.map((d) => `${d.label} ${d.practised ? '✔' : d.some ? '·' : d.saved ? '🛡' : '–'}`).join(', ')} (✔ alles von „Heute zu tun“ erledigt, · ein bisschen, 🛡 Serienschutz genutzt)`,
    `Serie: aktuell ${tage(g.streak.current)}, beste ${tage(g.streak.best)} (zählt jeden Tag mit mindestens einer erledigten Aufgabe von „Heute zu tun“; ein verpasster Tag pro 7 Tage bricht sie nicht – Serienschutz)`,
    `Abzeichen (${g.unlockedCount}/${g.totalCount}): ` +
      (unlocked.length ? unlocked.map((b) => `${b.emoji} ${b.name}${b.times > 1 ? ` ×${b.times}` : ''} (${day(b.lastAt!)})`).join(', ') : 'noch keine'),
  ];
};

// ─────────────────────────────── parent overview ──────────────────────────────

export interface KidOverview {
  /** The last 14 days as traffic lights (oldest first). */
  days: DayLight[];
  status: KidStatus;
  /** The next Vokabeltest (today or later), if any. */
  exam: ExamStatus | null;
}

/** "Is the kid on track?" for parents (status.ts): day lights, overall
 * status and the next Vokabeltest. Read-only. */
export const kidOverview = async (db: D1Database, kid: Kid, opts: { t?: number; oral?: boolean } = {}): Promise<KidOverview> => {
  const t = opts.t ?? now();
  const goals = await getGoals(db, kid);
  const [stats, created, exams] = await Promise.all([
    loadStats(db, kid, goals.daily, goals.weekly, { oral: opts.oral !== false, t }),
    db.prepare('SELECT created_at FROM students WHERE id = ?').bind(kid.id).first<{ created_at: number }>(),
    kidExams(db, kid, { t }),
  ]);
  const today = dayIndex(t);
  const days = dayLights(today, stats.practisedDays, [...stats.reviewDays, ...stats.streakDays], Math.min(dayIndex(created?.created_at ?? 0), stats.reviewDays[0] ?? Infinity));
  const next = exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.daysLeft - b.daysLeft)[0];
  return { days, status: kidStatus(days), exam: next ? examStatus(next.exam.date, next.daysLeft, next.readiness) : null };
};
