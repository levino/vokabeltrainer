/**
 * „Für den Test üben“: extra training for one upcoming Vokabeltest, on top of
 * the daily plan and as often as the kid likes. A loop of
 *   Übung (multiple choice, Deutsch → Fremdsprache) → Test (typed) → Übung → …
 * The first Übung has all words of the test (rounds of PRACTICE_CHUNK), later
 * ones only the words that were wrong or „fast richtig“ in the latest test.
 * Like Anki's "Custom Study" without rescheduling: nothing here touches FSRS,
 * the card states or the plan (the multiple-choice rounds send no answers,
 * see learn.ts `training`). Only the typed tests are stored (exam_practice),
 * so parents can see how the training went.
 */
import { type Exam, getExamOfKid, type Kid } from './db';
import { judgeAnswer, type Verdict } from './match';

/** Words per multiple-choice round of the training. */
export const PRACTICE_CHUNK = 10;

export interface PracticeWord {
  vocabId: string;
  /** Asked: the German word. */
  prompt: string;
  /** Expected: the foreign word (match.ts rules: „;“/„/“ alternatives, „,“ all parts). */
  expected: string;
  lang: string;
}

export interface PracticeResult {
  vocabId: string;
  given: string;
  verdict: Verdict;
  note: string | null;
}

export interface ExamPractice {
  id: string;
  kid_id: string;
  exam_id: string;
  created_at: number;
  /** Exactly right. */
  correct: number;
  /** „Fast richtig“ (a typo or accents): shown, but practised again. */
  close: number;
  total: number;
  results: PracticeResult[];
}

/** Words to practise next: all words before the first test (or with `all`),
 * else those wrong or „fast richtig“ in the latest test – in the test's order. */
export const nextPracticeWords = (words: readonly string[], latest: Pick<ExamPractice, 'results'> | null, all = false): string[] => {
  if (!latest || all) return [...words];
  const again = new Set(latest.results.filter((r) => r.verdict !== 'exact').map((r) => r.vocabId));
  return words.filter((w) => again.has(w));
};

/** The words split into multiple-choice rounds of at most `size`, one language per round. */
export const practiceChunks = <W extends { lang: string }>(words: readonly W[], size = PRACTICE_CHUNK): W[][] => {
  const byLang = new Map<string, W[]>();
  for (const w of words) byLang.set(w.lang, [...(byLang.get(w.lang) ?? []), w]);
  const out: W[][] = [];
  for (const ws of byLang.values()) {
    // Even rounds (23 → 8/8/7, not 10/10/3).
    const n = Math.ceil(ws.length / size);
    const per = Math.ceil(ws.length / n);
    for (let i = 0; i < ws.length; i += per) out.push(ws.slice(i, i + per));
  }
  return out;
};

/** Fisher–Yates with the given random source (0 ≤ rng() < 1). */
export const shuffled = <T>(xs: readonly T[], rng: () => number = Math.random): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/** Checks the typed answers with the rules of match.ts (a wrong article is
 * wrong, a typo or accents „fast richtig“, another word of the test is not a
 * typo). An empty answer is wrong. */
export const gradeTyped = (words: readonly PracticeWord[], answers: ReadonlyMap<string, string>): PracticeResult[] => {
  const known = new Set(words.map((w) => w.expected.trim().toLowerCase()));
  return words.map((w) => {
    const given = (answers.get(w.vocabId) ?? '').trim();
    const j = given
      ? judgeAnswer([given], w.expected, { lang: w.lang, realWord: (r) => known.has(r.trim().toLowerCase()) && r.trim().toLowerCase() !== w.expected.trim().toLowerCase() })
      : null;
    return { vocabId: w.vocabId, given, verdict: j?.verdict ?? 'wrong', note: j?.note ?? null };
  });
};

export const tally = (results: readonly PracticeResult[]) => ({
  correct: results.filter((r) => r.verdict === 'exact').length,
  close: results.filter((r) => r.verdict === 'close').length,
  total: results.length,
});

// ───────────────────────────────────── database ─────────────────────────────────────

/** The test (one that applies to the kid, not hidden) with its words, Deutsch → Fremdsprache. */
export const examForPractice = async (db: D1Database, kid: Kid, examId: string): Promise<{ exam: Exam; words: PracticeWord[] }> => {
  const exam = await getExamOfKid(db, kid, examId);
  const rows = (
    await db
      .prepare(
        `SELECT DISTINCT v.id AS vocab_id, v.native_text, v.foreign_text, l.foreign_lang, l.created_at, v.position
         FROM exam_vocab ev JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE ev.exam_id = ? ORDER BY l.created_at, v.position`,
      )
      .bind(exam.id)
      .all<{ vocab_id: string; native_text: string; foreign_text: string; foreign_lang: string }>()
  ).results;
  return { exam, words: rows.map((r) => ({ vocabId: r.vocab_id, prompt: r.native_text, expected: r.foreign_text, lang: r.foreign_lang })) };
};

type PracticeRow = Omit<ExamPractice, 'results'> & { results: string };
const toPractice = (r: PracticeRow): ExamPractice => ({ ...r, results: JSON.parse(r.results) as PracticeResult[] });

export const saveExamPractice = async (db: D1Database, kid: Kid, exam: Exam, results: PracticeResult[], t = Date.now()): Promise<ExamPractice> => {
  const p: ExamPractice = { id: crypto.randomUUID(), kid_id: kid.id, exam_id: exam.id, created_at: t, ...tally(results), results };
  await db
    .prepare('INSERT INTO exam_practice (id, kid_id, exam_id, created_at, correct, close, total, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(p.id, p.kid_id, p.exam_id, p.created_at, p.correct, p.close, p.total, JSON.stringify(results))
    .run();
  return p;
};

/** The kid's training tests of a test, newest first. */
export const examPractices = async (db: D1Database, kidId: string, examId: string, limit = 50): Promise<ExamPractice[]> =>
  (
    await db
      .prepare('SELECT * FROM exam_practice WHERE kid_id = ? AND exam_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .bind(kidId, examId, limit)
      .all<PracticeRow>()
  ).results.map(toPractice);

export interface PracticeSummary {
  examId: string;
  count: number;
  last: { correct: number; close: number; total: number; at: number };
}

/** Per test: how often the kid did a training test, and the latest score (start page). */
export const practiceSummaries = async (db: D1Database, kidId: string): Promise<Map<string, PracticeSummary>> => {
  const rows = (
    await db
      .prepare(
        `SELECT p.exam_id, p.correct, p.close, p.total, p.created_at, c.n FROM exam_practice p
         JOIN (SELECT exam_id, COUNT(*) AS n, MAX(created_at) AS last FROM exam_practice WHERE kid_id = ?1 GROUP BY exam_id) c
           ON c.exam_id = p.exam_id AND c.last = p.created_at
         WHERE p.kid_id = ?1`,
      )
      .bind(kidId)
      .all<{ exam_id: string; correct: number; close: number; total: number; created_at: number; n: number }>()
  ).results;
  return new Map(rows.map((r) => [r.exam_id, { examId: r.exam_id, count: r.n, last: { correct: r.correct, close: r.close, total: r.total, at: r.created_at } }]));
};

/** „Training: 3× geübt, zuletzt 34/40“. */
export const summaryText = (s: Pick<PracticeSummary, 'count' | 'last'>) =>
  `Training: ${s.count}× geübt, zuletzt ${s.last.correct}/${s.last.total}${s.last.close ? ` (+${s.last.close} fast richtig)` : ''}`;
