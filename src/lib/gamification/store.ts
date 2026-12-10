import { berlinDate } from '../exam';
import { countedRounds, countsWhenFinished, examForKidSql, type Kid, kidById, kidExams, roundDoneKeys, roundOf, todayRecord, UserError } from '../db';
import { LEARNING_ANSWERS, loadCardStates } from '../answers';
import { doneKey } from '../plan';
import { masteryOf } from '../srs';
import { type Achievement, ACHIEVEMENTS, dateIndex, dayIndex, isPerfectRound, type KidStats, type Streak, streakOf, tage, timesEarned } from './rules';
import { dayLights, type DayLight, examStatus, type ExamStatus, kidStatus, type KidStatus } from './status';

/** Gamification data access: rounds, streak and achievements. */

type KidRef = { id: string; family_id?: string };
const now = () => Date.now();
const HOUR = 60 * 60 * 1000;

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
 * counts (at least half of its tasks answered, sessions.counted). "Heute zu
 * tun" follows from the counted rounds. */
export const recordRound = async (db: D1Database, kid: KidRef, r: RoundInput, t = now()) => {
  if (!/^[\w-]{8,64}$/.test(r.id)) throw new UserError('Ungültige Runde.');
  const before = await roundOf(db, kid.id, r.id);
  if (!before) return { counted: false, startedAt: t };
  if (before.finished_at == null)
    await db
      .prepare('UPDATE sessions SET finished_at = ?, counted = ? WHERE id = ? AND finished_at IS NULL')
      .bind(roundFinishedAt(before.started_at, r.durationMs, t), countsWhenFinished(before) ? 1 : 0, r.id)
      .run();
  const round = (await roundOf(db, kid.id, r.id))!;
  return { counted: !!round.counted, startedAt: before.started_at };
};

// ─────────────────────────────────── stats ────────────────────────────────────

const berlinHour = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Berlin' });
export const localHour = (t: number) => Number(berlinHour.format(t)) % 24;

/** Everything the achievement rules need, in a handful of aggregate queries.
 * Days are German calendar days (dayIndex). Whether a day was "geschafft"
 * comes from its required to-dos (day_tasks; today computed live) and the
 * counted rounds of the day; a day with any counted round of "Heute zu tun"
 * keeps the streak. */
export const loadStats = async (db: D1Database, kid: KidRef, opts: { oral?: boolean; t?: number } = {}): Promise<KidStats> => {
  const t = opts.t ?? now();
  const [cards, hours, langs, modes, roundRows, tests, exams, records, today] = await Promise.all([
    loadCardStates(db, kid.id),
    // Per hour: whole hours map to one German day in every offset of Germany.
    db
      .prepare(
        `SELECT CAST(at / ?2 AS INTEGER) AS h, COUNT(*) AS n
         FROM ${LEARNING_ANSWERS} WHERE student_id = ?1 GROUP BY h`,
      )
      .bind(kid.id, HOUR)
      .all<{ h: number; n: number }>(),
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
  const localHours = new Set<number>();
  let totalReviews = 0;
  for (const { h, n } of hours.results) {
    totalReviews += n;
    const day = dayIndex(h * HOUR + HOUR / 2);
    perDay.set(day, (perDay.get(day) ?? 0) + n);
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
    perfectRounds: rounds.filter((r) => isPerfectRound(r.answered, r.first_try_good)).length,
    testsFinished: tests?.n ?? 0,
    perfectTests: tests?.perfect ?? 0,
    practisedDays,
    streakDays: [...new Set([...practisedDays, ...streak])].sort((a, b) => a - b),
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

/** Unlocks every achievement whose rule now holds (or raises the count of a
 * repeatable one). Returns only what this call unlocked or raised. Earned
 * badges are never taken away: the stored count only ever grows. */
export const evaluateAchievements = async (db: D1Database, kid: KidRef, t = now(), oral = true) => {
  const s = await loadStats(db, kid, { oral, t });
  const have = new Map((await unlockedAchievements(db, kid)).map((r) => [r.code, r.times]));
  const fresh = ACHIEVEMENTS.map((a) => ({ a, times: timesEarned(a, s), had: have.get(a.code) ?? 0 })).filter((x) => x.times > x.had);
  if (!fresh.length) return [];
  const results = await db.batch(
    fresh.map(({ a, times, had }) =>
      had
        ? db
            .prepare('UPDATE student_achievements SET times = ?3, last_at = ?4 WHERE student_id = ?1 AND code = ?2 AND times < ?3')
            .bind(kid.id, a.code, times, t)
        : db
            .prepare('INSERT OR IGNORE INTO student_achievements (student_id, code, unlocked_at, last_at, times) VALUES (?1, ?2, ?3, ?3, ?4)')
            .bind(kid.id, a.code, t, times),
    ),
  );
  return fresh.filter((_, i) => results[i].meta.changes > 0).map(({ a, times }) => badgeInfo(a, times));
};

// ──────────────────────────────── celebration ─────────────────────────────────

/** What the tablet celebrates after a round or a test: only new badges, as a
 * surprise (src/scripts/celebrate.ts). */
export interface Celebration {
  newAchievements: BadgeInfo[];
}

/** After a finished round: book it, then look for new badges. */
export const finishRound = async (db: D1Database, kid: KidRef, r: RoundInput, t = now(), opts: { oral?: boolean } = {}): Promise<Celebration> => {
  await recordRound(db, kid, r, t);
  return { newAchievements: await evaluateAchievements(db, kid, t, opts.oral !== false) };
};

/** After a finished written test. */
export const afterTest = async (db: D1Database, kid: KidRef, t = now(), opts: { oral?: boolean } = {}): Promise<Celebration> => ({
  newAchievements: await evaluateAchievements(db, kid, t, opts.oral !== false),
});

// ─────────────────────────────────── summary ──────────────────────────────────

/** The streak ("Serie") of a kid (rules.ts#streakOf). */
export const kidStreak = async (db: D1Database, kid: KidRef, opts: { t?: number; oral?: boolean } = {}): Promise<Streak> => {
  const t = opts.t ?? now();
  const stats = await loadStats(db, kid, { oral: opts.oral !== false, t });
  return streakOf(stats.streakDays, dayIndex(t));
};

/** Text block for the MCP tool kid_progress: streak and earned badges. */
export const gamificationLines = async (db: D1Database, kid: KidRef, t = now()) => {
  const [streak, unlocked] = await Promise.all([kidStreak(db, kid, { t }), unlockedAchievements(db, kid)]);
  const byCode = new Map(ACHIEVEMENTS.map((a) => [a.code, a]));
  const earned = unlocked
    .flatMap((u) => {
      const a = byCode.get(u.code);
      return a ? [{ a, u }] : [];
    })
    .sort((x, y) => x.u.unlocked_at - y.u.unlocked_at);
  return [
    `Serie: aktuell ${tage(streak.current)}, beste ${tage(streak.best)} (zählt jeden Tag mit mindestens einer erledigten Aufgabe von „Heute zu tun“; ein verpasster Tag pro 7 Tage bricht sie nicht – Serienschutz)`,
    `Abzeichen (${earned.length}): ` +
      (earned.length
        ? earned.map(({ a, u }) => `${a.emoji} ${a.name}${u.times > 1 ? ` ×${u.times}` : ''} (${berlinDate(u.last_at ?? u.unlocked_at)})`).join(', ')
        : 'noch keine'),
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
  const [stats, created, exams] = await Promise.all([
    loadStats(db, kid, { oral: opts.oral !== false, t }),
    db.prepare('SELECT created_at FROM students WHERE id = ?').bind(kid.id).first<{ created_at: number }>(),
    kidExams(db, kid, { t }),
  ]);
  const today = dayIndex(t);
  const days = dayLights(today, stats.practisedDays, [...stats.reviewDays, ...stats.streakDays], Math.min(dayIndex(created?.created_at ?? 0), stats.reviewDays[0] ?? Infinity));
  const next = exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.daysLeft - b.daysLeft)[0];
  return { days, status: kidStatus(days), exam: next ? examStatus(next.exam.date, next.daysLeft, next.readiness) : null };
};
