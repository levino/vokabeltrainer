/** Fuzzy comparison of a spoken (recognised) answer with the expected one. */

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

/** Best similarity (0..1) of any recognised transcript to any accepted answer. */
export const matchScore = (transcripts: string[], answer: string): number => {
  const wanted = [normalize(answer), ...alternatives(answer)].filter(Boolean);
  let best = 0;
  for (const t of transcripts.map(normalize))
    for (const w of wanted) {
      best = Math.max(best, similarity(t, w));
      // The child may say more than the answer ("dog, that's Hund").
      if (t.split(' ').length > w.split(' ').length && ` ${t} `.includes(` ${w} `)) best = Math.max(best, 0.95);
    }
  return best;
};

export type Verdict = 'good' | 'hard' | 'again';
export const verdictOf = (score: number): Verdict => (score >= 0.85 ? 'good' : score >= 0.6 ? 'hard' : 'again');
