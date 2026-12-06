/**
 * Practice directions within a round. Pure functions; db.ts (buildPackage)
 * collects the cards.
 *
 * "Gemischt" (the default) follows the research on receptive vs. productive
 * vocabulary learning:
 *  - A new word is met receptively first (foreign → native, with the audio
 *    read out), and only then asked productively (native → foreign) – later
 *    in the *same* round, a few cards apart, not on another day
 *    (Mondria & Wiersma 2004; Webb 2009: receptive first exposures help
 *    productive recall, productive practice gives both kinds of knowledge).
 *  - After that most retrievals are productive, because producing the
 *    foreign word is the harder skill and what school tests ask; but some
 *    receptive retrievals stay, interleaved rather than in blocks
 *    (Schneider, Healy & Bourne 2002: the retrieval direction should match
 *    the later test, and mixed practice transfers better than blocked).
 *
 * Exam rounds ask in the exam's direction; the kid may also pick one
 * direction ("Deutsch → Französisch" / "Französisch → Deutsch").
 */

export type Direction = 'to_native' | 'to_foreign';

/** The kid's choice on the start page: mixed (default) or one direction. */
export type DirectionChoice = 'mixed' | Direction;
export const DIRECTION_CHOICES: readonly DirectionChoice[] = ['mixed', 'to_foreign', 'to_native'];
export const isDirectionChoice = (s: unknown): s is DirectionChoice => DIRECTION_CHOICES.includes(s as DirectionChoice);

/** Share of productive (native → foreign) cards in a mixed round, ~70–80 %
 * (Schneider/Healy/Bourne 2002; Mondria & Wiersma 2004; Webb 2009). */
export const PRODUCTIVE_SHARE = 0.75;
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
  /** Receptive introduction of a new word that is then asked productively
   * (only logged, does not touch the schedule). */
  intro?: boolean;
}

/**
 * Picks `n` cards from two priority-ordered queues so that about `share` of
 * them are to_foreign (as far as the queues allow); keeps the order within
 * each queue. Returns them in the order picked (interleaved).
 */
export const pickByShare = <C extends { direction: Direction }>(cards: C[], n: number, share = PRODUCTIVE_SHARE): C[] => {
  const f = cards.filter((c) => c.direction === 'to_foreign');
  const r = cards.filter((c) => c.direction !== 'to_foreign');
  const out: C[] = [];
  let nf = 0;
  while (out.length < n && (f.length || r.length)) {
    const wantF = nf < share * (out.length + 1);
    const c = (wantF ? f.shift() : r.shift()) ?? (wantF ? r.shift() : f.shift())!;
    if (c.direction === 'to_foreign') nf++;
    out.push(c);
  }
  return out;
};

/**
 * Orders a round: directions interleaved at about `share` productive cards,
 * each direction in its given priority order. The productive card of a word
 * whose receptive card is also in the round comes at least `gap` cards after
 * it (or as late as possible if the round is too short). With share 0 or 1
 * (one direction) the order is kept, apart from that rule.
 */
export const mixDirections = <C extends DirCard>(cards: C[], share = PRODUCTIVE_SHARE, gap = INTRO_GAP): C[] => {
  const pairs = new Set(cards.filter((c) => c.direction === 'to_native').map((c) => c.vocabId));
  const f = cards.filter((c) => c.direction === 'to_foreign');
  const r = cards.filter((c) => c.direction !== 'to_foreign');
  const placedAt = new Map<string, number>();
  const out: C[] = [];
  let nf = 0;
  const ready = (c: C) => !pairs.has(c.vocabId) || (placedAt.has(c.vocabId) && out.length - placedAt.get(c.vocabId)! > gap);
  const take = (q: C[], i: number) => q.splice(i, 1)[0];
  while (f.length || r.length) {
    const wantF = nf < share * (out.length + 1);
    const fi = f.findIndex(ready);
    let c: C;
    if (wantF && fi >= 0) c = take(f, fi);
    else if (r.length) c = take(r, 0);
    else if (fi >= 0) c = take(f, fi);
    else {
      // Only productive cards whose introduction was too recent: take the one introduced earliest.
      const intro = (x: C) => placedAt.get(x.vocabId) ?? Infinity;
      const i = f.reduce((best, x, j) => (intro(x) < intro(f[best]) ? j : best), 0);
      c = take(f, i);
    }
    if (c.direction === 'to_native') placedAt.set(c.vocabId, out.length);
    else nf++;
    out.push(c);
  }
  return out;
};

/**
 * For rounds that ask only native → foreign (exam direction or the kid's
 * choice): a word the kid has never seen in either direction gets a
 * receptive introduction card first (`makeIntro`), so nobody has to produce
 * a word they never met.
 */
export const withIntros = <C extends DirCard>(cards: C[], seenReceptive: (vocabId: string) => boolean, makeIntro: (c: C) => C): C[] =>
  cards.flatMap((c) =>
    c.direction === 'to_foreign' && c.isNew && !seenReceptive(c.vocabId) && !cards.some((x) => x.vocabId === c.vocabId && x.direction === 'to_native')
      ? [{ ...makeIntro(c), intro: true }, c]
      : [c],
  );

/** One language per round: the first language in `order` that has cards. */
export const pickLanguage = (langs: string[], preferred?: string | null): string | null =>
  preferred && langs.includes(preferred) ? preferred : (langs[0] ?? null);
