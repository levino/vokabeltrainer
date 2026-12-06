import { berlinDate, berlinDayStart } from '../exam';
import { ensureDailyPlan, examForKidSql, type Kid, kidExamDays, kidExams, markRoundInPlan, roundDoneKeys, roundsToday, UserError, visibleToFamilySql } from '../db';
import { roundCounts } from '../packages';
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
    .prepare('SELECT daily_goal, weekly_goal FROM kids WHERE id = ?')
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
  await db.prepare('UPDATE kids SET weekly_goal = ? WHERE id = ?').bind(goal, kid.id).run();
  return goal;
};

export const validateDailyGoal = (goal: number) => {
  if (!isValidDailyGoal(goal)) throw new UserError(`daily_goal muss eine ganze Zahl zwischen 1 und ${MAX_DAILY_GOAL} sein.`);
};

export const setDailyGoal = async (db: D1Database, kid: KidRef, goal: number) => {
  validateDailyGoal(goal);
  await db.prepare('UPDATE kids SET daily_goal = ? WHERE id = ?').bind(goal, kid.id).run();
  return goal;
};

/** Distinct cards (word × direction) answered on t's German day, before `before`. */
export const cardsOnDay = async (db: D1Database, kid: KidRef, t = now(), before = t + 1) => {
  const start = berlinDayStart(t);
  const end = berlinDayStart(start + DAY + 3 * HOUR);
  return (
    (
      await db
        .prepare(
          `SELECT COUNT(DISTINCT vocab_id || '|' || direction) AS n FROM reviews
           WHERE kid_id = ? AND reviewed_at >= ? AND reviewed_at < ?`,
        )
        .bind(kid.id, start, Math.min(before, end))
        .first<{ n: number }>()
    )?.n ?? 0
  );
};

export const kidDailyGoal = async (db: D1Database, kid: KidRef, t = now(), oral = true): Promise<DailyGoal> =>
  (await todoGoal(db, kid, t, oral)) ?? dailyGoal(await cardsOnDay(db, kid, t), await getDailyGoal(db, kid));

/**
 * The daily goal is "Heute zu tun": the required to-dos of today's plan
 * (daily-plan.ts; oral only where speech recognition is set up). Null when
 * the plan has none (no lists) – then the card goal (daily_goal) counts.
 * `excludeRound` leaves one round out (the state before it).
 */
export const todoGoal = async (db: D1Database, kid: KidRef, t = now(), oral = true, excludeRound?: string): Promise<DailyGoal | null> => {
  const [{ plan, done: planDone }, { rounds }] = await Promise.all([ensureDailyPlan(db, kid as Kid, t), roundsToday(db, kid.id, t)]);
  const required = plan.todos.filter((i) => !i.optional && (oral || i.style !== 'oral')).map((i) => i.key);
  if (!required.length) return null;
  const done = roundDoneKeys(rounds.filter((r) => r.id !== excludeRound));
  if (!excludeRound) for (const k of planDone) done.add(k);
  return dailyGoal(required.filter((k) => done.has(k)).length, required.length, 'Aufgaben');
};

// ─────────────────────────────────── points ───────────────────────────────────

export const totalPoints = async (db: D1Database, kid: KidRef) =>
  (await db.prepare('SELECT COALESCE(SUM(points), 0) AS p FROM points_ledger WHERE kid_id = ?').bind(kid.id).first<{ p: number }>())
    ?.p ?? 0;

export const pointsSince = async (db: D1Database, kid: KidRef, since: number) =>
  (
    await db
      .prepare('SELECT COALESCE(SUM(points), 0) AS p FROM points_ledger WHERE kid_id = ? AND created_at >= ?')
      .bind(kid.id, since)
      .first<{ p: number }>()
  )?.p ?? 0;

// ─────────────────────────────────── rounds ───────────────────────────────────

export interface RoundInput {
  /** Generated by the tablet; a repeated report of the same round counts once. */
  id: string;
  /** learn | exam | extra | mc */
  mode: string;
  /** Tasks answered (an introduction is no task). */
  cards: number;
  firstTryGood: number;
  startedAt: number;
  /** Visible time the round took (ms): the round is booked on the day it was played (offline). */
  durationMs?: number | null;
  /** Tasks the round had: it counts only with at least half of them answered (MIN_ANSWERED_SHARE). */
  tasks?: number | null;
  /** What the round was limited to ("Heute zu tun"); checked against the family/kid. */
  listId?: string | null;
  examId?: string | null;
  /** Foreign language(s) of the round's words, comma-separated (e.g. "fr"). */
  lang?: string | null;
  /** written | oral | mc: the kind of round. */
  style?: string | null;
}

export const MAX_ROUND_CARDS = 500;
/** A round reported later (offline) is booked on the day it was played, if that is plausible. */
const MAX_ROUND_AGE = 7 * DAY;
const MAX_ROUND_DURATION = 2 * HOUR;

/** When a reported round was finished: startedAt + duration from the tablet
 * (audit §4.2: an offline round counts for the day it was played), if
 * plausible – else now. */
export const roundFinishedAt = (startedAt: number, durationMs: number | null | undefined, t: number) => {
  // No duration (older clients): the time of the report, as before.
  if (!Number.isFinite(startedAt) || startedAt > t || startedAt < t - MAX_ROUND_AGE || !Number.isFinite(durationMs)) return t;
  return Math.min(t, startedAt + Math.max(0, Math.min(MAX_ROUND_DURATION, durationMs!)));
};

/** Books a finished learning round and its bonus points, and records it in the day's plan. */
export const recordRound = async (db: D1Database, kid: KidRef, r: RoundInput, t = now()) => {
  if (!/^[\w-]{8,64}$/.test(r.id)) throw new UserError('Ungültige Runde.');
  const cards = Math.max(0, Math.min(MAX_ROUND_CARDS, Math.floor(r.cards)));
  const firstTryGood = Math.max(0, Math.min(cards, Math.floor(r.firstTryGood)));
  const startedAt = Number.isFinite(r.startedAt) && r.startedAt <= t && r.startedAt > t - MAX_ROUND_AGE ? r.startedAt : t;
  const finishedAt = roundFinishedAt(r.startedAt, r.durationMs, t);
  const mode = /^[a-z_-]{1,20}$/.test(r.mode) ? r.mode : 'learn';
  const lang = r.lang && /^[a-z]{2,3}(-[a-z0-9]{2,8})?(,[a-z]{2,3}(-[a-z0-9]{2,8})?){0,9}$/.test(r.lang) ? r.lang : null;
  const style = r.style === 'oral' || r.style === 'written' || r.style === 'mc' ? r.style : null;
  if (!cards) return { counted: false, startedAt };
  // A round with fewer than half of its tasks answered does not count (audit §1.6).
  if (r.tasks != null && Number.isFinite(r.tasks) && !roundCounts(cards, Math.floor(r.tasks))) return { counted: false, startedAt };
  // list/exam are kept only if the kid may see them (else left empty).
  const ins = await db
    .prepare(
      `INSERT OR IGNORE INTO rounds (id, kid_id, mode, cards, first_try_good, started_at, finished_at, list_id, exam_id, lang, style)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
               (SELECT l.id FROM lists l WHERE l.id = ?8 AND ${visibleToFamilySql('l', '?12')}),
               (SELECT e.id FROM exams e WHERE e.id = ?9 AND ${examForKidSql('e', '?2')}),
               ?10, ?11)`,
    )
    .bind(r.id, kid.id, mode, cards, firstTryGood, startedAt, finishedAt, r.listId ?? null, r.examId ?? null, lang, style, kid.family_id ?? '')
    .run();
  if (!ins.meta.changes) return { counted: false, startedAt };
  const ledger = db.prepare(
    'INSERT OR IGNORE INTO points_ledger (kid_id, kind, ref, points, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  await db.batch([
    ledger.bind(kid.id, 'round', r.id, POINTS.round, t),
    ...(isPerfectRound(cards, firstTryGood) ? [ledger.bind(kid.id, 'perfect_round', r.id, POINTS.perfectRound, t)] : []),
  ]);
  if (lang && style)
    for (const l of lang.split(','))
      try {
        await markRoundInPlan(db, kid as Kid, doneKey(l, style), finishedAt);
      } catch (e) {
        console.error('recording the round in the day plan failed', kid.id, e);
      }
  return { counted: true, startedAt };
};

// ─────────────────────────────────── stats ────────────────────────────────────

const berlinHour = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Berlin' });
export const localHour = (t: number) => Number(berlinHour.format(t)) % 24;

/** For tests (kept for compatibility; the review columns are fixed now). */
export const resetSchemaCache = () => {};

/** Everything the achievement rules need, in a handful of aggregate queries.
 * Days are German calendar days (dayIndex). Whether a day was "geschafft"
 * comes from the fixed day records (daily_plans: required to-dos and the
 * rounds done that day); days before those records existed use the old rule. */
export const loadStats = async (
  db: D1Database,
  kid: KidRef,
  goal: number,
  weeklyGoal = DEFAULT_WEEKLY_GOAL,
  opts: { oral?: boolean; t?: number } = {},
): Promise<KidStats> => {
  const [cards, hours, langs, modes, rounds, tests, roundRows, kidLangs, exams, plans] = await Promise.all([
    db.prepare("SELECT algorithm, state FROM card_state WHERE kid_id = ? AND direction NOT LIKE 'conj:%'").bind(kid.id).all<{ algorithm: string; state: string }>(),
    // Per hour: whole hours map to one German day in every offset of Germany.
    db
      .prepare(
        `SELECT CAST(reviewed_at / ?2 AS INTEGER) AS h, COUNT(*) AS n, COUNT(DISTINCT vocab_id || '|' || direction) AS cards
         FROM reviews WHERE kid_id = ?1 GROUP BY h`,
      )
      .bind(kid.id, HOUR)
      .all<{ h: number; n: number; cards: number }>(),
    db
      .prepare(
        `SELECT DISTINCT l.foreign_lang AS lang FROM card_state cs JOIN vocab v ON v.id = cs.vocab_id
         JOIN lists l ON l.id = v.list_id WHERE cs.kid_id = ? AND cs.direction NOT LIKE 'conj:%'`,
      )
      .bind(kid.id)
      .all<{ lang: string }>(),
    db
      .prepare('SELECT mode, style, direction, grade, COUNT(*) AS n FROM reviews WHERE kid_id = ? GROUP BY mode, style, direction, grade')
      .bind(kid.id)
      .all<{ mode: string; style: string | null; direction: string; grade: string; n: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN cards >= ?2 AND first_try_good >= cards THEN 1 ELSE 0 END), 0) AS perfect
         FROM rounds WHERE kid_id = ?1 AND mode != 'test'`,
      )
      .bind(kid.id, PERFECT_ROUND_MIN)
      .first<{ n: number; perfect: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN total > 0 AND score = total THEN 1 ELSE 0 END), 0) AS perfect
         FROM tests WHERE kid_id = ? AND finished_at IS NOT NULL`,
      )
      .bind(kid.id)
      .first<{ n: number; perfect: number }>(),
    db.prepare('SELECT finished_at, lang, style FROM rounds WHERE kid_id = ?1').bind(kid.id).all<{ finished_at: number; lang: string | null; style: string | null }>(),
    // The languages of "Heute zu tun" (active lists with words), for days without a day record.
    db
      .prepare(
        `SELECT DISTINCT l.foreign_lang AS lang FROM kid_lists kl JOIN lists l ON l.id = kl.list_id
         WHERE kl.kid_id = ? AND kl.active = 1 AND EXISTS (SELECT 1 FROM vocab v WHERE v.list_id = l.id)`,
      )
      .bind(kid.id)
      .all<{ lang: string }>(),
    // Past exams: prepared = every exam word answered right (last real answer) before the exam day.
    db
      .prepare(
        `SELECT e.id, e.date,
                (SELECT COUNT(DISTINCT ev.vocab_id) FROM exam_vocab ev WHERE ev.exam_id = e.id) AS total,
                (SELECT COUNT(*) FROM (SELECT DISTINCT vocab_id FROM exam_vocab WHERE exam_id = e.id) ev WHERE
                   (SELECT r.grade FROM reviews r WHERE r.kid_id = ?1 AND r.vocab_id = ev.vocab_id AND r.direction = 'to_foreign'
                      AND r.mode != 'practice' ORDER BY r.reviewed_at DESC, r.id DESC LIMIT 1) IN ('good', 'hard')) AS good
         FROM exams e WHERE ${examForKidSql('e', '?1')}`,
      )
      .bind(kid.id)
      .all<{ id: string; date: string; total: number; good: number }>()
      .catch(() => ({ results: [] as { id: string; date: string; total: number; good: number }[] })),
    db
      .prepare('SELECT date, required, done FROM daily_plans WHERE kid_id = ?')
      .bind(kid.id)
      .all<{ date: string; required: string | null; done: string | null }>()
      .catch(() => ({ results: [] as { date: string; required: string | null; done: string | null }[] })),
  ]);

  const perDay = new Map<number, number>();
  const cardsPerDay = new Map<number, number>();
  const localHours = new Set<number>();
  let totalReviews = 0;
  for (const { h, n, cards: c } of hours.results) {
    totalReviews += n;
    const day = dayIndex(h * HOUR + HOUR / 2);
    perDay.set(day, (perDay.get(day) ?? 0) + n);
    // Distinct cards per hour, summed: a card answered in two hours of a day counts twice (close enough for the card goal).
    cardsPerDay.set(day, (cardsPerDay.get(day) ?? 0) + c);
    localHours.add(localHour(h * HOUR + HOUR / 2));
  }
  const answerModes = new Set<string>();
  let pronunciationGood = 0;
  for (const row of modes.results) {
    for (const v of [row.mode, row.style]) if (v) answerModes.add(v);
    // Said the foreign word right (spoken answers are checked with pronunciation assessment).
    if (row.grade === 'good' && row.style === 'oral' && row.direction === 'to_foreign') pronunciationGood += Number(row.n);
  }
  const oral = opts.oral !== false;
  const parse = (s: string | null): string[] => {
    try {
      const v = JSON.parse(s ?? '[]');
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  // Rounds per German day.
  const roundsByDay = new Map<number, { lang: string | null; style: string | null }[]>();
  for (const r of roundRows.results) {
    const d = dayIndex(r.finished_at);
    roundsByDay.set(d, [...(roundsByDay.get(d) ?? []), r]);
  }
  const todayIdx = dayIndex(opts.t ?? now());
  // Fixed day records: required to-dos and what was done that day.
  const recorded = new Map<number, { required: string[]; done: Set<string> }>();
  for (const p of plans.results) {
    const d = dateIndex(p.date);
    const done = new Set([...parse(p.done), ...roundDoneKeys(roundsByDay.get(d) ?? [])]);
    recorded.set(d, { required: parse(p.required).filter((k) => oral || !k.endsWith(':oral')), done });
  }
  // Days without a record (before the records existed): today's languages, test days count as done.
  const styles = oral ? ['written', 'oral'] : ['written'];
  const legacyRequired = kidLangs.results.flatMap((l) => styles.map((st) => doneKey(l.lang, st)));
  const examDays = new Map<number, string[]>();
  for (const e of await kidExamDays(db, kid.id)) {
    const d = dateIndex(e.date);
    if (d <= todayIdx) examDays.set(d, [...(examDays.get(d) ?? []), ...styles.map((st) => doneKey(e.lang, st))]);
  }
  const goalDays = practisedDaysOf(cardsPerDay, goal, [...roundsByDay.keys()]);
  const practised = new Set<number>();
  const streak = new Set<number>();
  const allDays = new Set([...recorded.keys(), ...roundsByDay.keys(), ...cardsPerDay.keys(), ...examDays.keys()]);
  for (const d of allDays) {
    const rec = recorded.get(d);
    if (rec && rec.required.length) {
      if (rec.required.every((k) => rec.done.has(k))) practised.add(d);
      if (rec.done.size) streak.add(d);
      continue;
    }
    const done = new Set([...roundDoneKeys(roundsByDay.get(d) ?? []), ...(examDays.get(d) ?? [])]);
    if (!rec && legacyRequired.length) {
      if (legacyRequired.every((k) => done.has(k))) practised.add(d);
      if (done.size) streak.add(d);
    } else if (goalDays.includes(d)) practised.add(d);
  }
  const practisedDays = [...practised].sort((a, b) => a - b);
  const today = berlinDate(opts.t ?? now());
  return {
    cardsSeen: cards.results.length,
    cardsMastered: cards.results.filter((c) => masteryOf(c) >= 0.5).length,
    totalReviews,
    reviewDays: [...perDay.keys()].sort((a, b) => a - b),
    maxReviewsInDay: Math.max(0, ...perDay.values()),
    localHours: [...localHours].sort((a, b) => a - b),
    languages: langs.results.map((l) => l.lang),
    answerModes: [...answerModes].sort(),
    pronunciationGood,
    rounds: rounds?.n ?? 0,
    perfectRounds: rounds?.perfect ?? 0,
    testsFinished: tests?.n ?? 0,
    perfectTests: tests?.perfect ?? 0,
    goalDays: [...cardsPerDay.values()].filter((n) => n >= goal).length,
    practisedDays,
    streakDays: [...new Set([...practisedDays, ...streak])].sort((a, b) => a - b),
    weeklyGoal,
    // Exams that are over (or today) with every word known at the end.
    examsPrepared: exams.results.filter((e) => e.date <= today && e.total > 0 && e.good >= e.total).length,
  };
};

// ──────────────────────────────── achievements ────────────────────────────────

/** Earned badges: first unlock, last time earned (again) and how often. */
export const unlockedAchievements = async (db: D1Database, kid: KidRef) =>
  (
    await db
      .prepare('SELECT code, unlocked_at, last_at, times FROM kid_achievements WHERE kid_id = ? ORDER BY unlocked_at, code')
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
  const ledger = db.prepare('INSERT OR IGNORE INTO points_ledger (kid_id, kind, ref, points, created_at) VALUES (?, ?, ?, ?, ?)');
  const results = await db.batch(
    fresh.flatMap(({ a, times, had }) => [
      had
        ? db
            .prepare('UPDATE kid_achievements SET times = ?3, last_at = ?4 WHERE kid_id = ?1 AND code = ?2 AND times < ?3')
            .bind(kid.id, a.code, times, t)
        : db
            .prepare('INSERT OR IGNORE INTO kid_achievements (kid_id, code, unlocked_at, last_at, times) VALUES (?1, ?2, ?3, ?3, ?4)')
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
  const { startedAt } = await recordRound(db, kid, r, t);
  return celebrationSince(db, kid, startedAt, t, isPerfectRound(r.cards, r.firstTryGood), { ...opts, roundId: r.id });
};

/** After a finished written test (its points are booked by a trigger). */
export const afterTest = async (db: D1Database, kid: KidRef, testId: string, t = now(), opts: { oral?: boolean } = {}) => {
  const row = await db
    .prepare('SELECT finished_at, score, total FROM tests WHERE id = ? AND kid_id = ?')
    .bind(testId, kid.id)
    .first<{ finished_at: number | null; score: number | null; total: number }>();
  const since = row?.finished_at ?? t;
  return celebrationSince(db, kid, since, t, !!row && row.total > 0 && row.score === row.total, opts);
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
    db.prepare('SELECT created_at FROM kids WHERE id = ?').bind(kid.id).first<{ created_at: number }>(),
    kidExams(db, kid, { t }),
  ]);
  const today = dayIndex(t);
  const days = dayLights(today, stats.practisedDays, [...stats.reviewDays, ...stats.streakDays], Math.min(dayIndex(created?.created_at ?? 0), stats.reviewDays[0] ?? Infinity));
  const next = exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.daysLeft - b.daysLeft)[0];
  return { days, status: kidStatus(days), exam: next ? examStatus(next.exam.date, next.daysLeft, next.readiness) : null };
};
