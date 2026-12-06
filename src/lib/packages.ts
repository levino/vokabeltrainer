import { type Direction, pickByShare, receptiveSlots } from './directions';
import type { Grade } from './srs/types';

/**
 * Lernpakete: before a round the kid picks a size (10 / 15 / 20). Pure
 * filling rules; db.ts collects the candidates.
 *
 * A round is limited by effort, not by outcome: it ends after `roundCap`
 * answers (right or wrong) or after ROUND_TIME_MS, whichever comes first
 * (src/scripts/learn.ts); the regular tasks are always different cards.
 * Then "Zum Schluss nochmal": the words answered wrong come back exactly once
 * at the end of the round (see endRepeatCount), right or wrong – no loop. That
 * is for motivation ("jetzt weiß ich es") and one extra retrieval; only the
 * first answer counts for FSRS (the repeat is logged as practice), so the
 * word stays a lapse and is due again soon – next round or tomorrow. Why:
 *  - Short spaced sessions beat one long session for children's word
 *    learning (https://parentingscience.com/spaced-learning/), and retrieval
 *    across several sessions predicts retention
 *    (https://www.cambridge.org/core/journals/journal-of-child-language/article/fostering-retention-of-word-learning-the-number-of-training-sessions-children-retrieve-words-positively-relates-to-posttraining-retention/CAD724BCD77EB45BE82D698F6B832E6C).
 *  - Duolingo lessons are about 12–15 exercises
 *    (https://research.duolingo.com/papers/portnoff.edm21.pdf), mistakes are
 *    reviewed once at the end of the lesson
 *    (https://blog.duolingo.com/spaced-repetition-for-learning); we do the
 *    same, capped so that a bad round stays short.
 *  - FSRS has no real short-term model; same-day repeats only mildly help its
 *    long-term prediction (Anki forum, FSRS developers:
 *    https://forums.ankiweb.net/t/fsrs-5-1d-scheduling-and-learning-steps/50242),
 *    so "repeat until right" loops are not needed: one Again per card is enough.
 *
 *  0. With a test coming (exam to-do): its words take their share of the
 *     round first (see examWordsPerRound in exam.ts and pickExamWords).
 *  1. Due cards (oldest due first), with the productive share enforced at
 *     selection: receptive cards beyond it wait (directions.ts).
 *  2. Then new words, within the new-word budget (see newWordBudget); a new
 *     word takes two tasks: "Kennenlernen" and the productive question.
 *  2a. New words come round-robin from the kid's lists (newest assigned
 *     list first, see roundRobin): a new unit does not wait until an older,
 *     bigger list is through.
 *  3. Free slots of an explicitly chosen package (the to-dos always choose
 *     one) are filled from the other words that are not due: a weighted
 *     random pick favouring weak words and words not seen for a long time
 *     (restWeight, weightedOrder). Every answer to them is an ordinary FSRS
 *     answer (an early review; see recordReview in db.ts), so a word just
 *     answered moves back and the next round brings other words.
 *     Every word at most once per round; words seen today only if nothing
 *     else is left; if due, new and other words cannot fill the round, more
 *     new words beyond the budget do (except just before a test).
 * The package never holds more tasks than the round has.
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

/**
 * New words are counted in words, not cards (a word learned in both
 * directions is one new word). There is no daily limit: only a round
 * ("Lerneinheit") is limited – at most NEW_WORDS_PER_ROUND brand-new words
 * (three introductions plus three questions are six tasks, four stay for
 * reviews; a school handout for year 5: at most 7–10 new words at a time),
 * NEW_WORDS_MORE_ROUND in a round the kid asked for ("Weiter üben") – and by
 * the test planning (no new words of the normal vocabulary just before a
 * test; test words follow examIntroPace). With two to-dos a day per language
 * that is about 6 new words a day; a kid who wants more gets more. A round is
 * never filled with the same few words again (fillPackage).
 * The old kid setting daily_new_limit is no longer used.
 */
export const NEW_WORDS_PER_ROUND = 3;
export const NEW_WORDS_MORE_ROUND = 4;
/** Rounds of "Heute zu tun" per language and day (oral + written), for estimates. */
export const TODO_ROUNDS_PER_DAY = 2;

/** New words (of the normal vocabulary) allowed in this round. */
export const newWordBudget = (o: { examSoon?: boolean; more?: boolean }): number =>
  o.examSoon ? 0 : o.more ? NEW_WORDS_MORE_ROUND : NEW_WORDS_PER_ROUND;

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

export type PackageKind = 'due' | 'new' | 'extra';

export interface FilledPackage<C> {
  cards: { card: C; kind: PackageKind }[];
  /** Only extra cards: nothing due, nothing new. */
  extraRound: boolean;
}

/**
 * Fills `n` tasks from the normal vocabulary (rules above). `fresh` holds
 * one card per new word (its first question); `newCost` is how many tasks
 * that word takes (2 with its "Kennenlernen" card). `freshKnown` are
 * cards never asked of words the kid already knows (e.g. the listening
 * direction of a word learned productively): they come after the due cards
 * and count towards the receptive share like them, but not as new words.
 */
export const fillPackage = <C extends { direction: Direction; vocabId: string }>(o: {
  /** Due cards, sorted oldest due first. */
  due: C[];
  /** New words in introduction order (one card each). */
  fresh: C[];
  freshKnown?: C[];
  /** Seen, not due. */
  rest: RestCandidate<C>[];
  /** Tasks to fill. */
  n: number;
  /** Fill free tasks with extras (explicitly chosen package). */
  extras: boolean;
  /** Productive share of the round (directions.ts). */
  share: number;
  /** New words allowed (newWordBudget). */
  newBudget: number;
  newCost?: (c: C) => number;
  /** Receptive tasks allowed (default: by the share of n; a test mix passes what is left of the whole round's). */
  receptiveCap?: number;
  /** With extras: if due, new and distinct extra words cannot fill the round,
   * more new words beyond the budget fill it (never the same words again). */
  overflowNew?: boolean;
  /** Start of today (Berlin): words seen today only if nothing else is left. */
  todayStart?: number;
  /** Now (for "days since last seen"); default: todayStart, else 0. */
  now?: number;
  /** Random source for the weighted pick (default: fixed seed). */
  rng?: () => number;
}): FilledPackage<C> => {
  const n = Math.max(0, o.n);
  const cap = Math.max(0, o.receptiveCap ?? receptiveSlots(n, o.share));
  const fr = o.freshKnown ?? [];
  const picked = pickByShare([...o.due, ...fr], n, o.share, cap);
  const isFreshR = new Set(fr);
  let left = n - picked.length;
  const fresh: C[] = [];
  for (const c of o.fresh) {
    if (fresh.length >= o.newBudget) break;
    const cost = o.newCost?.(c) ?? 1;
    if (cost > left) break;
    fresh.push(c);
    left -= cost;
  }
  let receptive = picked.filter((c) => c.direction !== 'to_foreign').length;
  const extra: C[] = [];
  // Each word at most once per round: extras only for words not asked yet;
  // words practised today only if nothing else is left (not even new words).
  const words = new Set([...picked, ...fresh].map((c) => c.vocabId));
  const today = (r: RestCandidate<C>) => (r.lastSeenAt ?? 0) >= (o.todayStart ?? Infinity);
  const now = o.now ?? (Number.isFinite(o.todayStart) ? o.todayStart! : 0);
  const ordered = weightedOrder(o.rest, (r) => restWeight(r, now), o.rng ?? seededRand('rest'));
  const addExtras = (cands: RestCandidate<C>[]) => {
    if (!o.extras) return;
    for (const r of cands) {
      if (left <= 0) break;
      if (words.has(r.card.vocabId)) continue;
      if (r.card.direction !== 'to_foreign') {
        if (receptive >= cap) continue;
        receptive++;
      }
      words.add(r.card.vocabId);
      extra.push(r.card);
      left--;
    }
  };
  addExtras(ordered.filter((r) => !today(r)));
  // Still room: more new words rather than the same few words again.
  if (o.extras && o.overflowNew)
    for (const c of o.fresh) {
      if (left <= 0) break;
      if (words.has(c.vocabId)) continue;
      const cost = o.newCost?.(c) ?? 1;
      if (cost > left) continue;
      words.add(c.vocabId);
      fresh.push(c);
      left -= cost;
    }
  // The list is exhausted: today's words once more (each once), else the round ends early.
  addExtras(ordered.filter(today));
  const due = picked.filter((c) => !isFreshR.has(c));
  return {
    cards: [
      ...picked.map((card) => ({ card, kind: isFreshR.has(card) ? ('new' as const) : ('due' as const) })),
      ...fresh.map((card) => ({ card, kind: 'new' as const })),
      ...extra.map((card) => ({ card, kind: 'extra' as const })),
    ],
    extraRound: extra.length > 0 && !due.length && !fresh.length && !picked.length,
  };
};

export interface ExamCandidate<C> {
  /** The card to ask for this word (one per word and round). */
  card: C;
  /** Due now (with the compressed exam intervals). */
  due: boolean;
  dueAt: number;
  /** Never asked (in any of the test's directions). */
  isNew: boolean;
  /** Latest time the word was on screen, null = never. */
  lastSeenAt: number | null;
  /** Weakest latest answer over the test's directions (again < hard < good). */
  lastGrade: Grade | null;
  /** 0..1, lowest over the test's directions. */
  mastery: number;
  /** Tasks it takes (2 for a new word with its "Kennenlernen" card). */
  cost: number;
}

/**
 * The test words of a round, the same rules as the normal vocabulary: first
 * the due ones (most overdue first), then the new ones (in list order), then
 * a weighted random pick of the others (restWeight: weak and long unseen
 * words more often; words seen today only if nothing else is left). Each
 * word at most once (plus the end repeat after a miss). Up to `words` words
 * within `maxTasks` tasks; `minNew` new words go first (front-loading, see
 * examIntroPace in exam.ts).
 */
export const pickExamWords = <C>(
  cands: ExamCandidate<C>[],
  words: number,
  maxTasks: number,
  minNew = 0,
  o: { now?: number; todayStart?: number; rng?: () => number } = {},
): ExamCandidate<C>[] => {
  const now = o.now ?? 0;
  const todayStart = o.todayStart ?? Infinity;
  const rng = o.rng ?? seededRand('exam');
  const due = cands.filter((c) => c.due).sort((a, b) => a.dueAt - b.dueAt);
  const fresh = cands.filter((c) => !c.due && c.isNew);
  const rest = cands.filter((c) => !c.due && !c.isNew);
  const today = (c: ExamCandidate<C>) => (c.lastSeenAt ?? 0) >= todayStart;
  const weighted = (cs: ExamCandidate<C>[]) => weightedOrder(cs, (c) => restWeight(c, now), rng);
  // Words not introduced yet first, as many as the plan needs today (examIntroPace).
  const order = [
    ...fresh.slice(0, minNew),
    ...due,
    ...fresh.slice(minNew),
    ...weighted(rest.filter((c) => !today(c))),
    ...weighted(rest.filter(today)),
  ];
  const out: ExamCandidate<C>[] = [];
  let tasks = 0;
  for (const c of order) {
    if (out.length >= words) break;
    if (tasks + c.cost > maxTasks) continue;
    out.push(c);
    tasks += c.cost;
  }
  return out;
};
