import { berlinDate, dayGrade, type Grade, NO_PROGRESS, reviewCard, withAnswer } from './srs';

/**
 * Answers are the source of truth (table answers, migration 0028): one row per
 * answer to a word. Everything else – due dates, the FSRS state, the levels
 * ("Fast sicher", "Sitzt"), progress and statistics – is computed from them
 * when it is needed: FSRS is a pure function of a card's answer history, a
 * few thousand answers per kid replay in milliseconds.
 */

/** How the answer was given: multiple choice, typed (training test), spoken,
 * handwritten (photo of a written test); 'written' = older rounds on paper,
 * checked by the kid herself; null = older data, unknown. */
export type AnswerFormat = 'mc' | 'typed' | 'oral' | 'handwritten' | 'written';
export type AnswerResult = 'correct' | 'almost' | 'wrong';
export const ANSWER_FORMATS: readonly AnswerFormat[] = ['mc', 'typed', 'oral', 'handwritten', 'written'];

/** The style of a client (learn.ts, older rounds) as stored format. */
export const formatOfStyle = (style: string | null | undefined): AnswerFormat | null =>
  style === 'mc' ? 'mc' : style === 'oral' ? 'oral' : style === 'photo' ? 'handwritten' : style === 'written' ? 'written' : style === 'typed' ? 'typed' : null;

/** The result of a grade (the learning screen sends grades). A right
 * multiple-choice answer is graded "hard" (recognition only) – it is correct. */
export const resultOf = (grade: Grade, format: AnswerFormat | null): AnswerResult =>
  grade === 'again' ? 'wrong' : format === 'mc' || grade === 'good' ? 'correct' : 'almost';

/** The FSRS grade of an answer (the rules of the app, plan sections B and E):
 * multiple choice right = Hard (recognising is not knowing); otherwise
 * correct = Good, almost ("fast richtig") = Hard, wrong = Again. */
export const gradeOf = (format: AnswerFormat | null, result: AnswerResult): Grade =>
  result === 'wrong' ? 'again' : result === 'almost' || format === 'mc' ? 'hard' : 'good';

/** The grade that counts for the days and levels (srs/days.ts#dayGrade). */
export const dayGradeOf = (format: AnswerFormat | null, result: AnswerResult): Grade => dayGrade(gradeOf(format, result), format);

/** One answer as the replay needs it (oldest first: at, seq). */
export interface AnswerRow {
  vocab_id: string;
  at: number;
  format: AnswerFormat | null;
  result: AnswerResult;
  /** 1: moves the schedule (view learning_answers); 0: only "seen" (in-round repeat, practice). */
  counts: number;
}

/** The learning state of one word (asked German → foreign), computed from its answers. */
export interface CardState {
  vocab_id: string;
  /** FSRS state (JSON, srs/fsrs.ts). */
  state: string;
  due_at: number;
  reps: number;
  lapses: number;
  /** Time of the first counted answer ("Kennenlern-Tag"). */
  first_seen_at: number;
  /** Latest counted answer, as it counts for the days (dayGrade). */
  last_grade: Grade;
  last_reviewed_at: number;
  /** Latest answer of any kind (also in-round repeats). */
  last_seen_at: number;
  good_days: number;
  last_good_day: string | null;
}

/**
 * Replays answers into card states – exactly what recording them one by one
 * did before (audit §1.1): every counted answer is an FSRS review with the
 * real elapsed time (on the day a card is met only a learning step, srs
 * reviewCard), its latest grade, its days with right answers; other answers
 * (in-round repeats, practice) only move last_seen_at, and only once the word
 * has a counted answer.
 */
export const replayCards = (rows: readonly AnswerRow[]): Map<string, CardState> => {
  const out = new Map<string, CardState>();
  for (const a of rows) {
    const s = out.get(a.vocab_id);
    if (!a.counts) {
      if (s) s.last_seen_at = Math.max(s.last_seen_at, a.at);
      continue;
    }
    const grade = gradeOf(a.format, a.result);
    const next = reviewCard(s ?? null, grade, a.at, s?.first_seen_at ?? null);
    const counted = dayGrade(grade, a.format);
    const days = withAnswer(
      s ? { last: s.last_grade, introDay: berlinDate(s.first_seen_at), goodDays: s.good_days, lastGoodDay: s.last_good_day } : NO_PROGRESS,
      counted,
      a.at,
    );
    out.set(a.vocab_id, {
      vocab_id: a.vocab_id,
      state: next.state,
      due_at: next.dueAt,
      reps: (s?.reps ?? 0) + 1,
      lapses: (s?.lapses ?? 0) + (grade === 'again' ? 1 : 0),
      first_seen_at: s?.first_seen_at ?? a.at,
      last_grade: counted,
      last_reviewed_at: a.at,
      last_seen_at: Math.max(s?.last_seen_at ?? 0, a.at),
      good_days: days.goodDays,
      last_good_day: days.lastGoodDay,
    });
  }
  return out;
};

/** The answers that count for learning (view learning_answers, migration 0028:
 * no training tests, no reading of an unfinished photo test; column counts). */
export const LEARNING_ANSWERS = 'learning_answers';

/** The card states of a kid (all words, or only `vocabIds`), from the answers up to `until`. */
export const loadCardStates = async (db: D1Database, studentId: string, opts: { vocabIds?: string[]; until?: number } = {}) => {
  const rows = (
    await db
      .prepare(
        `SELECT vocab_id, at, format, result, counts FROM ${LEARNING_ANSWERS}
         WHERE student_id = ?1 AND (?2 IS NULL OR vocab_id IN (SELECT value FROM json_each(?2))) AND (?3 IS NULL OR at <= ?3)
         ORDER BY at, seq`,
      )
      .bind(studentId, opts.vocabIds ? JSON.stringify([...new Set(opts.vocabIds)]) : null, opts.until ?? null)
      .all<AnswerRow>()
  ).results;
  return replayCards(rows);
};
