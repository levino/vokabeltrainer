/**
 * Practice directions within a round. Pure functions; db.ts (buildPackage)
 * collects the cards.
 *
 * "Gemischt" (the default) is mostly productive (native → foreign), because
 * producing the foreign word is the harder skill, it is what school tests ask,
 * and productive practice builds most of the receptive knowledge along the
 * way (Webb 2009; Schneider, Healy & Bourne 2002: the retrieval direction
 * should match the later test):
 *  - Written rounds (paper): 100 % native → foreign – that also trains the
 *    spelling (Comunicar 2017).
 *  - Oral rounds: 70 % native → foreign, 30 % listening foreign → native.
 *  - Together about 85 % productive.
 * The share holds when the cards are *selected*, not only for the order:
 * receptive cards that are due beyond the share simply wait.
 *  - A new word is first met once without a grade (see it, hear it, copy it
 *    once: the "Kennenlernen" card), then asked productively at least
 *    INTRO_GAP cards later in the same round – nobody has to produce a word
 *    they never saw, and then retrieval does the work (testing effect).
 *
 * The kid may also pick one direction ("Deutsch → Französisch" /
 * "Französisch → Deutsch"); that choice is honoured as it is.
 */

export type Direction = 'to_native' | 'to_foreign';

/** The kid's choice on the start page: mixed (default) or one direction. */
export type DirectionChoice = 'mixed' | Direction;
export const DIRECTION_CHOICES: readonly DirectionChoice[] = ['mixed', 'to_foreign', 'to_native'];
export const isDirectionChoice = (s: unknown): s is DirectionChoice => DIRECTION_CHOICES.includes(s as DirectionChoice);

/** Share of productive (native → foreign) cards in a mixed oral round. */
export const ORAL_PRODUCTIVE_SHARE = 0.7;
/** …and in a mixed written round (on paper). */
export const WRITTEN_PRODUCTIVE_SHARE = 1;
/** Productive share of a mixed round of this style (no style yet = written, the main form). */
export const productiveShare = (style: 'oral' | 'written' | null | undefined) =>
  style === 'oral' ? ORAL_PRODUCTIVE_SHARE : WRITTEN_PRODUCTIVE_SHARE;
/** Receptive (foreign → native) tasks a round of `n` tasks may hold at most. */
export const receptiveSlots = (n: number, share: number) => Math.max(0, Math.round((1 - share) * n));
/** At least this many other cards between a new word's receptive
 * introduction and its first productive question in the same round. */
export const INTRO_GAP = 3;

/** Label of a choice, with the language names: "Deutsch → Französisch". */
export const directionLabel = (c: DirectionChoice, nativeName: string, foreignName: string) =>
  c === 'mixed' ? 'Gemischt' : c === 'to_foreign' ? `${nativeName} → ${foreignName}` : `${foreignName} → ${nativeName}`;

/** Query parameter names (?richtung=) → choice. */
export const DIRECTION_PARAM: Record<string, DirectionChoice> = { gemischt: 'mixed', hin: 'to_foreign', zurueck: 'to_native' };
export const directionParam = (c: DirectionChoice) => Object.entries(DIRECTION_PARAM).find(([, v]) => v === c)![0];

/** Which choices make sense for a set of allowed directions (from the lists
 * in the round): "Gemischt" only if both are possible. */
export const choicesFor = (allowed: ReadonlySet<Direction>): DirectionChoice[] =>
  allowed.size >= 2 ? ['mixed', 'to_foreign', 'to_native'] : [...allowed];

/** The choice that applies: the wanted one if the lists allow it, else mixed (= whatever the lists allow). */
export const effectiveChoice = (want: DirectionChoice | null | undefined, allowed: ReadonlySet<Direction>): DirectionChoice =>
  want && want !== 'mixed' && allowed.has(want) ? want : 'mixed';

export interface DirCard {
  vocabId: string;
  direction: Direction;
  isNew: boolean;
  /** "Kennenlernen" card of a new word that is then asked productively
   * (not graded, does not touch the schedule). */
  intro?: boolean;
}

/**
 * Picks up to `n` cards from one priority-ordered list so that at most
 * receptiveSlots(n, share) are receptive (to_native): the share is enforced
 * at selection – receptive cards beyond it wait for another round – while
 * missing receptive cards are made up with productive ones. Keeps the
 * priority order within each direction; returns them interleaved.
 */
export const pickByShare = <C extends { direction: Direction }>(cards: C[], n: number, share: number, receptiveCap = receptiveSlots(n, share)): C[] => {
  const f = cards.filter((c) => c.direction === 'to_foreign');
  const r = cards.filter((c) => c.direction !== 'to_foreign');
  const rTake = Math.max(0, Math.min(receptiveCap, r.length, n));
  const fTake = Math.min(f.length, n - rTake);
  // Interleave evenly: the receptive cards spread over the round, not in a block.
  const out: C[] = [];
  let i = 0;
  let j = 0;
  while (i < fTake || j < rTake) {
    if (j < rTake && (i >= fTake || (j + 0.5) / rTake <= (i + 0.5) / fTake)) out.push(r[j++]);
    else out.push(f[i++]);
  }
  return out;
};

/**
 * Orders a round. The cards are already selected (the share holds); here
 * the directions are interleaved at about `share` productive cards and a new
 * word's "Kennenlernen" card (intro) comes at least `gap` cards before its
 * productive question: introductions are spread over the start of the round
 * (never two in a row while other cards are left), a productive question
 * comes as soon as its word is ready, and if the round is too short, as
 * late as possible. Within each direction the given order is kept.
 */
export const mixDirections = <C extends DirCard>(cards: C[], share: number, gap = INTRO_GAP): C[] => {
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
