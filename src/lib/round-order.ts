/**
 * Only German → foreign is asked ("Deutsch → Englisch", Levin's decision,
 * plan section A). Producing the foreign word is the harder skill, it is what
 * school tests ask, and productive practice builds most of the receptive
 * knowledge along the way (Webb 2009; Schneider, Healy & Bourne 2002: the
 * retrieval direction should match the later test). There is no direction
 * anywhere any more; older answers of the other direction were kept as
 * practice when the data moved to `answers` (migration 0028).
 *  - A new word is first met once without a grade (see it, hear it: the
 *    "Kennenlernen" card, foreign word with its meaning), then asked at least
 *    INTRO_GAP cards later in the same round – nobody has to produce a word
 *    they never saw.
 */

/** At least this many other cards between a new word's introduction and its
 * first question in the same round. */
export const INTRO_GAP = 3;

export interface RoundCard {
  vocabId: string;
  isNew: boolean;
  /** "Kennenlernen" card of a new word that is then asked (not graded, not stored). */
  intro?: boolean;
}

/**
 * Orders a round. The cards are already selected; a new word's "Kennenlernen"
 * card comes at least `gap` cards before its question: introductions are
 * spread over the start of the round (never two in a row while other cards
 * are left), a question comes as soon as its word is ready, and if the round
 * is too short, as late as possible. Otherwise the given order is kept.
 */
export const orderRound = <C extends RoundCard>(cards: C[], gap = INTRO_GAP): C[] => {
  const intros = cards.filter((c) => c.intro);
  const introOf = new Set(intros.map((c) => c.vocabId));
  const paired = cards.filter((c) => !c.intro && introOf.has(c.vocabId));
  const regular = cards.filter((c) => !intros.includes(c) && !paired.includes(c));
  const placedAt = new Map<string, number>();
  const out: C[] = [];
  let lastIntro = false;
  const ready = (c: C) => placedAt.has(c.vocabId) && out.length - placedAt.get(c.vocabId)! > gap;
  const take = (q: C[], i: number) => q.splice(i, 1)[0];
  while (intros.length || paired.length || regular.length) {
    let c: C;
    const pi = paired.findIndex(ready);
    if (pi >= 0) c = take(paired, pi);
    else if (intros.length && (!lastIntro || !regular.length)) c = take(intros, 0);
    else if (regular.length) c = take(regular, 0);
    else {
      // Only questions whose introduction was too recent: the one introduced earliest.
      const at = (x: C) => placedAt.get(x.vocabId) ?? Infinity;
      c = take(paired, paired.reduce((best, x, j) => (at(x) < at(paired[best]) ? j : best), 0));
    }
    lastIntro = !!c.intro;
    if (c.intro) placedAt.set(c.vocabId, out.length);
    out.push(c);
  }
  return out;
};

/**
 * A word the kid has never practised is met once before it is asked: a
 * "Kennenlernen" card (`makeIntro`: the foreign word with its meaning, read
 * out, to copy once; not graded, only one task). The question follows a few
 * cards later.
 */
export const withIntros = <C extends RoundCard>(cards: C[], seen: (vocabId: string) => boolean, makeIntro: (c: C) => C): C[] =>
  cards.flatMap((c) => (!c.intro && c.isNew && !seen(c.vocabId) ? [{ ...makeIntro(c), intro: true }, c] : [c]));

/** One language per round: the first language in `order` that has cards. */
export const pickLanguage = (langs: string[], preferred?: string | null): string | null =>
  preferred && langs.includes(preferred) ? preferred : (langs[0] ?? null);
