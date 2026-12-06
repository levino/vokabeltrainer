/**
 * Direction of the questions: only native → foreign ("Deutsch → Englisch",
 * Levin's decision, plan section A). Producing the foreign word is the
 * harder skill, it is what school tests ask, and productive practice builds
 * most of the receptive knowledge along the way (Webb 2009; Schneider, Healy
 * & Bourne 2002: the retrieval direction should match the later test).
 * There is no direction choice any more – not for the kid, not in the
 * assignment. Older card states of the other direction (to_native) stay in
 * the database and are ignored.
 *  - A new word is first met once without a grade (see it, hear it: the
 *    "Kennenlernen" card), then asked at least INTRO_GAP cards later in the
 *    same round – nobody has to produce a word they never saw.
 */

export type Direction = 'to_native' | 'to_foreign';
/** The only direction that is asked. */
export const ASKED: Direction = 'to_foreign';

/** At least this many other cards between a new word's introduction and its
 * first question in the same round. */
export const INTRO_GAP = 3;

export interface DirCard {
  vocabId: string;
  direction: Direction;
  isNew: boolean;
  /** "Kennenlernen" card of a new word that is then asked productively
   * (not graded, does not touch the schedule). */
  intro?: boolean;
}

/**
 * Orders a round. The cards are already selected (the share holds); here
 * the directions are interleaved at about `share` productive cards and a new
 * word's "Kennenlernen" card (intro) comes at least `gap` cards before its
 * productive question: introductions are spread over the start of the round
 * (never two in a row while other cards are left), a productive question
 * comes as soon as its word is ready, and if the round is too short, as
 * late as possible. Within each direction the given order is kept.
 */
export const mixDirections = <C extends DirCard>(cards: C[], share = 1, gap = INTRO_GAP): C[] => {
  const intros = cards.filter((c) => c.intro);
  const introOf = new Set(intros.map((c) => c.vocabId));
  const paired = cards.filter((c) => !c.intro && c.direction === 'to_foreign' && introOf.has(c.vocabId));
  const regular = cards.filter((c) => !intros.includes(c) && !paired.includes(c));
  const f = regular.filter((c) => c.direction === 'to_foreign');
  const r = regular.filter((c) => c.direction !== 'to_foreign');
  const placedAt = new Map<string, number>();
  const out: C[] = [];
  let nf = 0;
  let lastIntro = false;
  const ready = (c: C) => placedAt.has(c.vocabId) && out.length - placedAt.get(c.vocabId)! > gap;
  const take = (q: C[], i: number) => q.splice(i, 1)[0];
  while (intros.length || paired.length || f.length || r.length) {
    let c: C;
    const pi = paired.findIndex(ready);
    if (pi >= 0) c = take(paired, pi);
    else if (intros.length && (!lastIntro || !(f.length || r.length))) c = take(intros, 0);
    else if (f.length || r.length) {
      const wantF = nf < share * (out.length + 1);
      c = wantF && f.length ? take(f, 0) : r.length ? take(r, 0) : take(f, 0);
    } else {
      // Only productive questions whose introduction was too recent: the one introduced earliest.
      const at = (x: C) => placedAt.get(x.vocabId) ?? Infinity;
      c = take(paired, paired.reduce((best, x, j) => (at(x) < at(paired[best]) ? j : best), 0));
    }
    lastIntro = !!c.intro;
    if (c.intro) placedAt.set(c.vocabId, out.length);
    if (c.direction === 'to_foreign') nf++;
    out.push(c);
  }
  return out;
};

/**
 * A word the kid has never practised (no card in any direction) is met once
 * before it is asked productively: a "Kennenlernen" card (`makeIntro`: the
 * foreign word with its meaning, read out, to copy once; not graded, only
 * one task). Then the productive card follows a few cards later.
 */
export const withIntros = <C extends DirCard>(cards: C[], seen: (vocabId: string) => boolean, makeIntro: (c: C) => C): C[] =>
  cards.flatMap((c) => (c.direction === 'to_foreign' && c.isNew && !seen(c.vocabId) ? [{ ...makeIntro(c), intro: true }, c] : [c]));

/** One language per round: the first language in `order` that has cards. */
export const pickLanguage = (langs: string[], preferred?: string | null): string | null =>
  preferred && langs.includes(preferred) ? preferred : (langs[0] ?? null);
