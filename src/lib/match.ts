/**
 * Checking an answer (recognised speech or handwriting read from a photo)
 * against the expected one. One set of rules for spoken and written answers
 * (Levin's decisions, audit §3.1/3.2; conventions of phase6, Memrise, Quizlet
 * and Duolingo, see README):
 *
 *  - Three outcomes: "richtig" (exact), "fast richtig" (close: a small typo or
 *    missing/wrong accents; the correction is shown, it counts as right, FSRS
 *    "Hard") and "falsch" (wrong).
 *  - A wrong article (gender) is wrong: "le maison" for "la maison". A missing
 *    article is "fast richtig" (shown); English "the/a/an/to" are optional.
 *  - Another real word is wrong, not a typo: "mouse" for "house", "brother"
 *    for "bother". Written answers: the reader (transcribe.ts) tells whether
 *    the text is a real word, and other words of the kid's lists count as real
 *    words too; spoken answers: a recogniser only writes real words, so only
 *    long words get one letter of slack (near misses like a silent plural -s).
 *  - Separators: ";" or "/" separate alternatives (one is enough), "," parts
 *    that are all required, in any order ("to go, went, gone").
 *  - Vocabulary that is only an article or a function word ("à", "il", "the",
 *    "to") is compared as it is – it is never normalised away.
 */

export type Verdict = 'exact' | 'close' | 'wrong';

export interface Judgement {
  /** Right (exact or close). */
  correct: boolean;
  /** Matches exactly (case, punctuation and – when spoken – accents aside). */
  exact: boolean;
  verdict: Verdict;
  /** Why "fast richtig" / "falsch", for the kid ("Achte auf den Artikel."). */
  note?: string;
}

/** Leading articles (and the English infinitive "to") per language. */
const ARTICLES: Record<string, string[]> = {
  en: ['the', 'a', 'an', 'to'],
  fr: ['le', 'la', 'les', "l'", 'un', 'une', 'des'],
  de: ['der', 'die', 'das', 'ein', 'eine'],
  es: ['el', 'la', 'los', 'las', 'un', 'una'],
  it: ['il', 'lo', 'la', 'i', 'gli', 'le', "l'", 'un', 'uno', 'una', "un'"],
  pt: ['o', 'a', 'os', 'as', 'um', 'uma'],
  nl: ['de', 'het', 'een'],
};
const ALL_ARTICLES = [...new Set(Object.values(ARTICLES).flat())];
/** Articles whose absence or swap does not matter (English has no gender). */
const OPTIONAL = new Set(['en']);

/** Lower case, no parentheses or punctuation (apostrophes kept), single spaces. Accents stay. */
export const clean = (s: string): string =>
  s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’`´]/g, "'")
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Without accents (é → e, ü → u). */
export const plain = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');

/** Kept for callers that only need a loose comparison key. */
export const normalize = (s: string): string => plain(clean(s));

/** "der Hund; der Köter / Wauwau" → [["der hund"], ["der köter"], ["wauwau"]];
 * "to go, went, gone" → [["to go", "went", "gone"]]. */
export const alternatives = (answer: string): string[][] =>
  answer
    .replace(/\(.*?\)/g, ' ')
    .split(/[;/|]/)
    .map((alt) => alt.split(',').map(clean).filter(Boolean))
    .filter((parts) => parts.length > 0);

/** Splits a leading article off ("la maison" → ["la", "maison"], "l'école" → ["l'", "école"]).
 * A text that is only an article keeps it as its body ("le" → ["", "le"]). */
export const splitArticle = (s: string, lang?: string): [string, string] => {
  const arts = lang && ARTICLES[lang] ? ARTICLES[lang] : ALL_ARTICLES;
  const elided = s.match(/^([a-z]+')(\S.*)$/);
  if (elided && arts.includes(elided[1])) return [elided[1], elided[2]];
  const i = s.indexOf(' ');
  if (i > 0 && arts.includes(s.slice(0, i))) return [s.slice(0, i), s.slice(i + 1)];
  return ['', s];
};

export const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
};

export const similarity = (a: string, b: string): number => {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max;
};

/** Letters forgiven as a typo: none for short words, one up to 7 letters, two
 * for longer ones. Spoken: a recogniser writes real words, so only words of
 * 10 letters or more get one letter of slack. */
export const allowedSlips = (length: number, spoken = false): number =>
  spoken ? (length >= 10 ? 1 : 0) : length <= 3 ? 0 : length <= 7 ? 1 : 2;

export interface JudgeOptions {
  spoken?: boolean;
  /** Language of the expected answer (articles). */
  lang?: string;
  /** The reading is a real word or phrase of the language (then a near miss is another word, not a typo). */
  realWord?: (reading: string) => boolean;
}

const RANK: Record<Verdict, number> = { wrong: 0, close: 1, exact: 2 };
/** The better verdict; at the same level the one that says why. */
const better = (a: Judgement, b: Judgement) => (RANK[b.verdict] > RANK[a.verdict] || (RANK[b.verdict] === RANK[a.verdict] && !a.note && b.note) ? b : a);
const result = (verdict: Verdict, note?: string): Judgement => ({ correct: verdict !== 'wrong', exact: verdict === 'exact', verdict, note });
const WRONG = result('wrong');

/** One expected part against one written/spoken part. */
const judgePart = (reading: string, expected: string, o: JudgeOptions): Judgement => {
  if (!reading) return WRONG;
  if (reading === expected) return result('exact');
  const optional = !!o.lang && OPTIONAL.has(o.lang);
  const [ae, be] = splitArticle(expected, o.lang);
  const [ar, brRaw] = splitArticle(reading, o.lang);
  // The kid added an article the answer does not have ("the dog" for "dog"): not counted.
  const br = brRaw;
  let articleNote: string | undefined;
  if (ae && !optional) {
    if (ar && plain(ar) !== plain(ae)) return result('wrong', `Der Artikel ist „${ae}“.`);
    if (!ar) articleNote = `Mit Artikel: „${expected}“.`;
    else if (ar !== ae) articleNote = 'Achte auf die Akzente.';
  }
  const body = (): Judgement => {
    if (br === be) return result('exact');
    if (plain(br) === plain(be)) return o.spoken ? result('exact') : result('close', 'Achte auf die Akzente.');
    // Spoken: the answer said inside a longer sentence ("ich glaube Hund").
    if (o.spoken && br.split(' ').length > be.split(' ').length && ` ${plain(br)} `.includes(` ${plain(be)} `)) return result('exact');
    const d = levenshtein(plain(br), plain(be));
    if (d <= allowedSlips(plain(be).length, o.spoken) && !(o.realWord?.(reading) ?? false)) return result('close', 'Kleiner Fehler – so schreibt man es:');
    return WRONG;
  };
  const j = body();
  if (j.verdict === 'wrong') return j;
  return articleNote ? result('close', articleNote) : j;
};

/**
 * Right, fast richtig or wrong, given one or more readings (recogniser
 * alternatives) of the answer: the best verdict over the readings and the
 * accepted alternatives.
 */
export const judgeAnswer = (readings: string[], answer: string, o: JudgeOptions = {}): Judgement => {
  const alts = alternatives(answer);
  let best = WRONG;
  for (const raw of readings) {
    const whole = clean(raw);
    if (!whole) continue;
    const pieces = raw.split(/[,;/]/).map(clean).filter(Boolean);
    for (const parts of alts) {
      if (parts.length === 1) {
        // One part wanted: the whole reading, or one of several things written.
        for (const r of [whole, ...(pieces.length > 1 ? pieces : [])]) best = better(best, judgePart(r, parts[0], o));
        continue;
      }
      // Several parts wanted ("go, went, gone"): each must be there, in any order.
      const left = [...pieces];
      let worst: Judgement = result('exact');
      for (const p of parts) {
        let match: Judgement = WRONG;
        let at = -1;
        left.forEach((r, i) => {
          const j = judgePart(r, p, o);
          if (RANK[j.verdict] > RANK[match.verdict]) [match, at] = [j, i];
        });
        if (at < 0) {
          worst = result('wrong', `Gefragt sind alle Formen: ${parts.join(', ')}.`);
          break;
        }
        left.splice(at, 1);
        if (RANK[match.verdict] < RANK[worst.verdict]) worst = match;
      }
      best = better(best, worst);
    }
    if (best.verdict === 'exact') return best;
  }
  return best;
};
