/** Fuzzy comparison of an answer (recognised speech or handwriting read from
 * a photo) with the expected one. The result is binary – right or wrong –
 * because that is all the kid is asked; `exact` tells whether a small slip
 * (typo, recogniser near miss) was forgiven, so the UI can show the spelling. */

const ARTICLES = new Set([
  'der', 'die', 'das', 'ein', 'eine', 'the', 'a', 'an', 'to', 'le', 'la', 'les', "l'", 'un', 'une', 'el', 'los', 'las', 'il', 'lo', 'gli', 'uno',
]);

export const normalize = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !ARTICLES.has(w))
    .join(' ')
    .trim();

/** "the dog, the hound / doggy" → ["dog", "hound", "doggy"] */
export const alternatives = (answer: string): string[] =>
  answer
    .split(/[,;/|]| oder | or /)
    .map(normalize)
    .filter(Boolean);

export const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
};

export const similarity = (a: string, b: string): number => {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max;
};

/** Edits forgiven as a small slip in writing: none for very short words,
 * one up to 7 letters, two for longer ones. Spoken answers are stricter: a
 * recogniser writes real words, so one letter off is usually another word
 * ("mouse" for "house") rather than a slip; there only long words get one. */
export const allowedSlips = (length: number, spoken = false): number =>
  spoken ? (length <= 5 ? 0 : length <= 9 ? 1 : 2) : length <= 3 ? 0 : length <= 7 ? 1 : 2;

export interface Judgement {
  correct: boolean;
  /** Matches an accepted answer exactly (after normalising case, accents, articles). */
  exact: boolean;
}

/** Right or wrong, given one or more readings (recogniser alternatives) of the answer. */
export const judgeAnswer = (readings: string[], answer: string, opts: { spoken?: boolean } = {}): Judgement => {
  const wanted = [...new Set([normalize(answer), ...alternatives(answer)].filter(Boolean))];
  let correct = false;
  let exact = false;
  for (const t of readings.map(normalize)) {
    if (!t) continue;
    for (const w of wanted) {
      const d = levenshtein(t, w);
      if (d === 0) return { correct: true, exact: true };
      if (d <= allowedSlips(w.length, opts.spoken)) correct = true;
      // The child may say or write more than the answer ("dog, that's Hund").
      else if (t.split(' ').length > w.split(' ').length && ` ${t} `.includes(` ${w} `)) correct = true;
    }
  }
  return { correct, exact };
};
