import { examWordsPerRound, MAX_NEW_PER_ROUND } from './exam';
import type { Grade } from './srs/types';

/**
 * The rounds of the three modes (plan sections B, C, G). Pure filling rules;
 * db.ts collects the candidates (one card per word: native → foreign).
 *
 * A round is limited by effort, not by outcome: a fixed number of tasks
 * (default 10) and at most ROUND_TIME_MS of *visible* time (src/scripts/learn.ts);
 * the words answered wrong come back once at the end ("Zum Schluss nochmal",
 * practice only). A round counts as done when at least MIN_ANSWERED_SHARE of
 * its tasks were answered. Why short rounds with one repeat:
 *  - Short spaced sessions beat one long session for children's word
 *    learning (https://parentingscience.com/spaced-learning/), and retrieval
 *    across several sessions predicts retention
 *    (https://www.cambridge.org/core/journals/journal-of-child-language/article/fostering-retention-of-word-learning-the-number-of-training-sessions-children-retrieve-words-positively-relates-to-posttraining-retention/CAD724BCD77EB45BE82D698F6B832E6C).
 *  - Duolingo lessons are about 12–15 exercises
 *    (https://research.duolingo.com/papers/portnoff.edm21.pdf), mistakes are
 *    reviewed once at the end (https://blog.duolingo.com/spaced-repetition-for-learning).
 *
 * Modes ("Erkennen → Auswählen → selbst Abrufen", phase6/Duolingo, see README):
 *  - Multiple choice (pickMcRound): new words (met once, "Kennenlernen", then
 *    picked from four) and words still in the multiple-choice phase (fewer
 *    than MC_TO_GRADUATE right MC answers, distractors.ts). Planned new test
 *    words first (front-loading, day-record.ts), then up to
 *    NEW_WORDS_PER_ROUND new words of the normal vocabulary (round-robin over
 *    the lists, newest assignment first), then the words still in the MC
 *    phase. Free places: known words as practice (weak and long unseen
 *    first; does not touch the schedule), then more new words: a round is
 *    always full while the language has words.
 *  - Oral round and written test (pickKnownRound): words past the MC
 *    phase (too few: filled with recently seen, then new words). Due first (most overdue first), then a weighted random pick of
 *    the others (restWeight: weak and long unseen words more often; words
 *    seen today only if nothing else is left). With a test coming, its words
 *    take their share first (examWordsPerRound: the majority in the 7 days
 *    before it) until they sit.
 * Every word at most once per round.
 */
export const PACKAGE_SIZES = [10, 15, 20] as const;
/** Default answers per round (kids.session_size default). */
export const DEFAULT_ROUND_SIZE = 10;
/** Most answers a round may ever take. */
export const MAX_ROUND_SIZE = 20;
/** Soft time cap: the round ends after the current card once this is over. */
export const ROUND_TIME_MS = 6 * 60_000;
/** "Zum Schluss nochmal": at most this many wrong words come back at the end of a round. */
export const END_REPEAT_MAX = 5;
/** …and at most this many once the time cap is reached (the rewarding part is kept, but short). */
export const END_REPEAT_MAX_TIME_UP = 3;
/** Words repeated at the end of a round with `wrong` wrong answers (the most recent ones). */
export const endRepeatCount = (wrong: number, timeUp: boolean) =>
  Math.max(0, Math.min(wrong, timeUp ? END_REPEAT_MAX_TIME_UP : END_REPEAT_MAX));
/** Chosen package size (tasks). */
export type PackageSize = number;

/** Parses the n= query parameter: 1..MAX_ROUND_SIZE (larger is clamped, old
 * links with 50 or "all" become the biggest round); anything else = no explicit choice. */
export const parsePackageSize = (s: string | null | undefined): PackageSize | null => {
  if (s === 'all') return MAX_ROUND_SIZE;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_ROUND_SIZE) : null;
};

/** Answers in this round: the chosen package, else the kid's round size; never above MAX_ROUND_SIZE. */
export const roundCap = (size: PackageSize | null, sessionSize: number) =>
  Math.max(1, Math.min(MAX_ROUND_SIZE, size == null ? sessionSize || DEFAULT_ROUND_SIZE : size));

/** New words of the normal vocabulary per multiple-choice round (a school
 * handout for year 5: 7–10 new words at a time; test words may add up to
 * MAX_NEW_PER_ROUND in all, exam.ts). Not before a test (NO_NEW_BEFORE_EXAM_DAYS). */
export const NEW_WORDS_PER_ROUND = 5;
/** Multiple-choice rounds of "Heute zu tun" per language and day, for estimates. */
export const TODO_ROUNDS_PER_DAY = 1;
/** A round counts as done ("Heute zu tun", points) with at least this share of its tasks answered. */
export const MIN_ANSWERED_SHARE = 0.5;
export const roundCounts = (answered: number, tasks: number) => tasks > 0 && answered >= Math.ceil(tasks * MIN_ANSWERED_SHARE);

/** New words (of the normal vocabulary) allowed in this round. */
export const newWordBudget = (o: { examSoon?: boolean }): number => (o.examSoon ? 0 : NEW_WORDS_PER_ROUND);

export interface RestCandidate<C> {
  card: C;
  lastGrade: Grade | null;
  /** Latest time the word was on screen (any answer, also repeats; card_state.last_seen_at). */
  lastSeenAt: number | null;
  /** 0..1 from the scheduler. */
  mastery: number;
}

/** A small deterministic random generator (FNV-1a seed, xorshift-multiply);
 * seeded per kid and time in production, fixed in tests. */
export const seededRand = (seed: string) => {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h >>>= 0) % 1_000_000) / 1_000_000;
  };
};

const DAY_MS = 24 * 60 * 60 * 1000;
const WEAKNESS: Record<string, number> = { again: 1, hard: 0.6, good: 0 };

/**
 * How strongly a word that is not due is favoured in free practice: weak
 * words (last answer wrong or multiple choice, low FSRS stability) and words
 * not seen for a long time (days since last seen, capped at 30) come more
 * often; a word seen yesterday has a small chance, one seen today none
 * unless nothing else is left (fillPackage).
 */
export const restWeight = (r: { lastGrade: Grade | null; lastSeenAt: number | null; mastery: number }, now: number) => {
  const days = r.lastSeenAt == null ? 30 : Math.min(30, Math.max(0, (now - r.lastSeenAt) / DAY_MS));
  return (1 + 3 * (WEAKNESS[r.lastGrade ?? 'hard'] ?? 0.6) + 2 * (1 - r.mastery)) * (1 + days);
};

/** Weighted random order without replacement (Efraimidis–Spirakis):
 * an item comes first with probability proportional to its weight. */
export const weightedOrder = <T>(items: readonly T[], weight: (x: T) => number, rng: () => number): T[] =>
  items
    .map((x) => ({ x, k: -Math.log(1 - rng()) / Math.max(1e-9, weight(x)) }))
    .sort((a, b) => a.k - b.k)
    .map((e) => e.x);

/** Round-robin over groups (e.g. the kid's lists): one item of each group in
 * turn, groups in order of their first item, items in their order. */
export const roundRobin = <T>(items: readonly T[], group: (x: T) => string): T[] => {
  const groups = new Map<string, T[]>();
  for (const x of items) groups.set(group(x), [...(groups.get(group(x)) ?? []), x]);
  const lists = [...groups.values()];
  const out: T[] = [];
  for (let i = 0; out.length < items.length; i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
};


/** Spreads `a` evenly into `b` (the test words into the rest of the round). */
export const interleave = <T>(a: T[], b: T[]): T[] => {
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && (j >= b.length || i / a.length <= j / b.length)) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out;
};

/** One word of the kid's vocabulary (its native → foreign card) as a round candidate. */
export interface WordCandidate<C> extends RestCandidate<C> {
  vocabId: string;
  listId: string;
  /** Never asked (no answer at all). */
  isNew: boolean;
  /** Past the multiple-choice phase: asked freely (oral, written test). */
  known: boolean;
  due: boolean;
  dueAt: number;
  /** Days to the nearest upcoming test containing the word, null = none. */
  examDays: number | null;
  /** "Sitzt" (then test words lose their priority). */
  secure: boolean;
}

interface PickOptions {
  now?: number;
  /** Start of today (Berlin): words seen today only if nothing else is left. */
  todayStart?: number;
  rng?: () => number;
}

/** Due first (most overdue first), then weighted (not seen today), then today's. */
const byPriority = <C>(cs: WordCandidate<C>[], o: PickOptions) => {
  const now = o.now ?? 0;
  const todayStart = o.todayStart ?? Infinity;
  const rng = o.rng ?? seededRand('rest');
  const today = (c: WordCandidate<C>) => (c.lastSeenAt ?? 0) >= todayStart;
  const rest = cs.filter((c) => !c.due);
  return [
    ...cs.filter((c) => c.due).sort((a, b) => a.dueAt - b.dueAt),
    ...weightedOrder(rest.filter((c) => !today(c)), (c) => restWeight(c, now), rng),
    ...weightedOrder(rest.filter(today), (c) => restWeight(c, now), rng),
  ];
};

/**
 * Oral round and written test: `n` known words. Words of an upcoming test
 * that do not sit yet take their share first (examWordsPerRound by the
 * nearest test), then the rest of the known vocabulary; both due first.
 * Too few known words (Levin's decision: every language gets its test and
 * oral round every day): filled with the most recently seen words still in
 * the multiple-choice phase, then with new words (in the given order).
 */
export const pickKnownRound = <C>(cands: WordCandidate<C>[], n: number, o: PickOptions = {}): WordCandidate<C>[] => {
  const known = cands.filter((c) => c.known);
  const exam = known.filter((c) => c.examDays != null && c.examDays >= 0 && !c.secure);
  const nearest = Math.min(...exam.map((c) => c.examDays!));
  const share = exam.length ? Math.min(n, examWordsPerRound(nearest, n)) : 0;
  const examPicked = byPriority(exam, o).slice(0, share);
  const taken = new Set(examPicked.map((c) => c.vocabId));
  const rest = byPriority(known.filter((c) => !taken.has(c.vocabId)), o).slice(0, n - examPicked.length);
  // A short list of test words leaves room: more test words before other words is not needed.
  const out = interleave(examPicked, rest);
  if (out.length >= n) return out;
  const seen = cands.filter((c) => !c.known && !c.isNew).sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  const fresh = cands.filter((c) => !c.known && c.isNew);
  return [...out, ...[...seen, ...fresh].slice(0, n - out.length)];
};

export interface McPick<C> {
  cand: WordCandidate<C>;
  /** A known word asked as practice: logged, does not touch the schedule. */
  practice: boolean;
}

/**
 * Multiple-choice round of `n` questions (the "Kennenlernen" card of a new
 * word comes on top): planned new test words, then new words of the normal
 * vocabulary (in the given order, up to `newBudget`), then words still in the
 * MC phase (test words first), then more new words (test words first; normal
 * ones only with `overflowNew`), then known words as practice, then – if the
 * round is still not full – more new words. `maxNew` (what is left of the
 * kid's new words per day) caps the new words of the normal vocabulary, but
 * never the last step: a round is always full (Levin's rule).
 */
export const pickMcRound = <C>(
  cands: WordCandidate<C>[],
  n: number,
  o: PickOptions & { introduce?: readonly string[]; newBudget: number; overflowNew?: boolean; maxNew?: number } = { newBudget: NEW_WORDS_PER_ROUND },
): McPick<C>[] => {
  const out: McPick<C>[] = [];
  const used = new Set<string>();
  let newNormal = 0;
  const add = (cs: WordCandidate<C>[], max: number, practice = false, fill = false) => {
    for (const c of cs) {
      if (out.length >= n || max <= 0) break;
      if (used.has(c.vocabId)) continue;
      const normalNew = c.isNew && c.examDays == null;
      if (normalNew && !fill && newNormal >= (o.maxNew ?? Infinity)) continue;
      if (normalNew) newNormal++;
      used.add(c.vocabId);
      out.push({ cand: c, practice });
      max--;
    }
  };
  const fresh = cands.filter((c) => c.isNew);
  const planned = (o.introduce ?? []).map((id) => fresh.find((c) => c.vocabId === id)).filter((c): c is WordCandidate<C> => !!c);
  add(planned, n);
  add(fresh.filter((c) => c.examDays == null), o.newBudget);
  const inMc = cands.filter((c) => !c.isNew && !c.known);
  add([...byPriority(inMc.filter((c) => c.examDays != null), o), ...byPriority(inMc.filter((c) => c.examDays == null), o)], n);
  // More new test words, at most MAX_NEW_PER_ROUND new test words in a round.
  add(fresh.filter((c) => c.examDays != null), Math.max(0, MAX_NEW_PER_ROUND - planned.length));
  if (o.overflowNew) add(fresh, n);
  add(byPriority(cands.filter((c) => c.known), o), n, true);
  // Levin's decision: a round always has its full number of tasks while the
  // language has words – still free places take more new words (also beyond the day's limit).
  add(fresh, n, false, true);
  return out;
};

/** Picks a round while keeping clear of words already in another of today's
 * to-dos of the language (the test and the rounds are made together when the
 * kid page downloads them for offline use): first from the other words; only
 * when they don't fill the round, the rest comes from the avoided ones. */
export const pickAvoiding = <C, P>(
  cands: WordCandidate<C>[],
  n: number,
  avoid: ReadonlySet<string> | undefined,
  pick: (cands: WordCandidate<C>[], n: number) => P[],
  idOf: (p: P) => string,
): P[] => {
  if (!avoid?.size) return pick(cands, n);
  const first = pick(cands.filter((c) => !avoid.has(c.vocabId)), n);
  if (first.length >= n) return first;
  const have = new Set(first.map(idOf));
  return [...first, ...pick(cands.filter((c) => avoid.has(c.vocabId) && !have.has(c.vocabId)), n - first.length)];
};
