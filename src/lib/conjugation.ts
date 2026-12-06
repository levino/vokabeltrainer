/**
 * Verbformen üben ("Konjugation", experimentell). Pure helpers, no DB – see
 * docs/plans/konjugation.md and src/lib/conj-db.ts.
 *
 *  - A verb is a normal vocab entry ("être" – "sein"); its forms live in
 *    verb_forms, one row per person/line of the table.
 *  - Learning state per form lives in card_state with
 *    direction = 'conj:<tense>:<row>' (conjKey).
 *  - Parents enter forms via MCP; a rule checker (regular French -er, English
 *    3rd person -s) and a small hand-written table of the most common
 *    irregular verbs warn about likely mistakes (never block).
 *  - A round asks either the whole table (verb new in this tense, or at least
 *    TABLE_MIN_DUE forms due) or single forms; a table weighs TABLE_WEIGHT tasks.
 */

// ─────────────────────────────── keys and labels ──────────────────────────────

export const CONJ_PREFIX = 'conj:';
/** card_state.direction / conj_reviews.key of one form. */
export const conjKey = (tense: string, row: string) => `${CONJ_PREFIX}${tense}:${row}`;
export const isConjKey = (s: string) => s.startsWith(CONJ_PREFIX);
export const parseConjKey = (s: string): { tense: string; row: string } | null => {
  const m = /^conj:([a-z][a-z0-9_]*):([a-z0-9_]+)$/.exec(s);
  return m ? { tense: m[1], row: m[2] } : null;
};

/** Persons in table order. */
export const STANDARD_ROWS = ['1s', '2s', '3s', '1p', '2p', '3p'] as const;
export type StandardRow = (typeof STANDARD_ROWS)[number];
export const isStandardRow = (r: string): r is StandardRow => (STANDARD_ROWS as readonly string[]).includes(r);

const TENSE_ALIASES: Record<string, string> = {
  présent: 'present',
  praesens: 'present',
  präsens: 'present',
  simple_present: 'present',
  presente: 'present',
  simple_past: 'past',
  passé_composé: 'passe_compose',
  passe_composé: 'passe_compose',
  passé_compose: 'passe_compose',
  futur_composé: 'futur_proche',
  futur_compose: 'futur_proche',
  going_to_future: 'going_to',
};

/** Normalises a tense name to its key ("Présent" → "present"); null if not usable as a key. */
export const normalizeTense = (s: string): string | null => {
  const t = s.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const k = TENSE_ALIASES[t] ?? t;
  return /^[a-z][a-z0-9_]{0,30}$/.test(k) ? k : null;
};

/** Kid-facing name of a tense (German, like school books say it). */
export const tenseLabel = (tense: string, lang: string): string => {
  const en = lang.startsWith('en');
  switch (tense) {
    case 'present':
      return en ? 'simple present' : 'Präsens';
    case 'past':
      return en ? 'simple past' : 'Vergangenheit';
    case 'passe_compose':
      return 'passé composé';
    case 'futur_proche':
      return 'futur composé';
    case 'imparfait':
      return 'imparfait';
    case 'present_progressive':
      return 'present progressive';
    case 'going_to':
      return 'going-to-future';
    default:
      return tense.replace(/_/g, ' ');
  }
};

/** Row keys may be given explicitly (1s … 3p, or free like neg_3s). */
export const isRowKey = (s: string) => /^[a-z0-9_]{1,20}$/.test(s);

// ─────────────────────────────── pronouns ──────────────────────────────────

const FR_PRON = '(?:je|tu|il|elle|on|nous|vous|ils|elles)';
const EN_PRON = '(?:i|you|he|she|it|we|they)';
const FR_SPLIT = new RegExp(`^(?:(j['’])|(${FR_PRON}(?:/${FR_PRON})*)\\s+)(.*)$`, 'i');
const EN_SPLIT = new RegExp(`^(${EN_PRON}(?:/${EN_PRON})*)(?:\\s+|(?=['’]))(.*)$`, 'i');

/** Splits "nous sommes" into pronoun "nous" and verb part "sommes" ("j'ai" → "j'" + "ai", "he's got" → "he" + "'s got"). */
export const splitPronoun = (text: string, lang: string): { pronoun: string; verb: string } | null => {
  const s = text.trim();
  if (lang.startsWith('fr')) {
    const m = FR_SPLIT.exec(s);
    return m ? { pronoun: m[1] ?? m[2], verb: m[3] } : null;
  }
  if (lang.startsWith('en')) {
    const m = EN_SPLIT.exec(s);
    return m ? { pronoun: m[1], verb: m[2] } : null;
  }
  return null;
};

const FR_ROW: Record<string, StandardRow> = { je: '1s', tu: '2s', il: '3s', elle: '3s', on: '3s', nous: '1p', vous: '2p', ils: '3p', elles: '3p' };
const EN_ROW: Record<string, StandardRow> = { i: '1s', he: '3s', she: '3s', it: '3s', we: '1p', they: '3p' };

/** The standard row a form belongs to, from its pronoun ("nous sommes" → 1p);
 * English "you" is 2s, or 2p when 2s is taken. null = no single person. */
export const rowOfPronoun = (text: string, lang: string, taken: ReadonlySet<string> = new Set()): StandardRow | null => {
  const p = splitPronoun(text, lang);
  if (!p) return null;
  const parts = p.pronoun.toLowerCase().replace(/[’']$/, '').split('/');
  const rows = new Set(
    parts.map((w) => {
      if (lang.startsWith('fr')) return FR_ROW[w === 'j' ? 'je' : w];
      if (w === 'you') return taken.has('2s') ? '2p' : '2s';
      return EN_ROW[w];
    }),
  );
  return rows.size === 1 ? ([...rows][0] ?? null) : null;
};

/** What a single-form task shows when the parent gave no cue: the pronoun ("j'ai" → "je"). */
export const defaultCue = (text: string, lang: string): string | null => {
  const p = splitPronoun(text, lang);
  if (!p) return null;
  return /^j['’]$/i.test(p.pronoun) ? 'je' : p.pronoun;
};

// ─────────────────────────────── comparing forms ─────────────────────────────

export const normalizeForm = (s: string) => s.trim().toLowerCase().replace(/[’`´]/g, "'").replace(/\s+/g, ' ');
/** Equivalent alternatives: "he has got / he's got" (slash with blanks; "il/elle/on" stays one). */
export const alternatives = (text: string) =>
  text
    .split(/\s+\/\s+/)
    .map((a) => a.trim())
    .filter(Boolean);
/** The verb parts of a form's alternatives (without pronoun), normalised. */
const verbParts = (text: string, lang: string) =>
  alternatives(text).map((a) => normalizeForm(splitPronoun(a, lang)?.verb ?? a));

/** Normalised infinitive: lowercase, without English "to ". */
export const normalizeInfinitive = (s: string) => normalizeForm(s).replace(/^to\s+/, '');

// ─────────────────────── built-in check table (hand-written) ────────────────────

type Paradigm = Record<StandardRow, string[]>;
const p = (...rows: string[][]): Paradigm => Object.fromEntries(STANDARD_ROWS.map((r, i) => [r, rows[i]])) as Paradigm;
const same = (forms: string[]) => p(forms, forms, forms, forms, forms, forms);

/** The most common irregular verbs of grade 5, written by hand (no copied
 * database). Verb parts only, alternatives as arrays. Key: lang|infinitive|tense. */
export const CHECK_TABLE: Record<string, Paradigm> = {
  'fr|être|present': p(['suis'], ['es'], ['est'], ['sommes'], ['êtes'], ['sont']),
  'fr|avoir|present': p(['ai'], ['as'], ['a'], ['avons'], ['avez'], ['ont']),
  'fr|aller|present': p(['vais'], ['vas'], ['va'], ['allons'], ['allez'], ['vont']),
  'fr|faire|present': p(['fais'], ['fais'], ['fait'], ['faisons'], ['faites'], ['font']),
  'en|be|present': p(['am', "'m"], ['are', "'re"], ['is', "'s"], ['are', "'re"], ['are', "'re"], ['are', "'re"]),
  'en|have got|present': {
    ...same(['have got', "'ve got"]),
    '3s': ['has got', "'s got"],
  },
};

const frEr = (inf: string): Paradigm | null => {
  if (!/^[a-zàâçéèêëîïôûùüÿœ]+er$/.test(inf) || inf === 'aller') return null;
  const stem = inf.slice(0, -2);
  const nous = stem.endsWith('g') ? `${stem}eons` : stem.endsWith('c') ? `${stem.slice(0, -1)}çons` : `${stem}ons`;
  return p([`${stem}e`], [`${stem}es`], [`${stem}e`], [nous], [`${stem}ez`], [`${stem}ent`]);
};

/** English 3rd person singular: plays, watches, goes, tries; have → has. */
export const thirdPersonS = (verb: string) => {
  if (verb === 'have') return 'has';
  if (/(s|sh|ch|x|z|o)$/.test(verb)) return `${verb}es`;
  if (/[^aeiou]y$/.test(verb)) return `${verb.slice(0, -1)}ies`;
  return `${verb}s`;
};

const enPresent = (inf: string): Paradigm | null => {
  if (!/^[a-z]+( [a-z]+)*$/.test(inf) || inf === 'be' || inf.startsWith('be ')) return null;
  const [first, ...rest] = inf.split(' ');
  const tail = rest.length ? ` ${rest.join(' ')}` : '';
  return { ...same([inf]), '3s': [`${thirdPersonS(first)}${tail}`] };
};

export interface FormWarning {
  row: string;
  given: string;
  expected: string;
  /** Where the expectation comes from. */
  by: 'Prüftabelle' | 'Regel';
}

/** The expected verb parts per standard row: the check table, else a regular rule; null = nothing to check. */
export const expectedParadigm = (lang: string, infinitive: string, tense: string): { forms: Paradigm; by: FormWarning['by'] } | null => {
  const l = lang.slice(0, 2);
  const inf = normalizeInfinitive(infinitive);
  const table = CHECK_TABLE[`${l}|${inf}|${tense}`];
  if (table) return { forms: table, by: 'Prüftabelle' };
  if (tense !== 'present') return null;
  const rule = l === 'fr' ? frEr(inf) : l === 'en' ? enPresent(inf) : null;
  return rule ? { forms: rule, by: 'Regel' } : null;
};

/** Warnings for forms that differ from the check table or the regular rule (never blocking: irregular verbs differ on purpose). */
export const checkForms = (lang: string, infinitive: string, tense: string, rows: { row: string; text: string }[]): FormWarning[] => {
  const exp = expectedParadigm(lang, infinitive, tense);
  if (!exp) return [];
  const out: FormWarning[] = [];
  for (const r of rows) {
    if (!isStandardRow(r.row)) continue;
    const want = exp.forms[r.row].map(normalizeForm);
    if (!verbParts(r.text, lang).some((v) => want.includes(v))) out.push({ row: r.row, given: r.text, expected: exp.forms[r.row][0], by: exp.by });
  }
  return out;
};

export const warningText = (w: FormWarning) =>
  `„${w.given}“? ${w.by === 'Prüftabelle' ? 'Die Prüftabelle' : 'Die Regel'} ergibt „…${w.expected}“.`;

// ─────────────────────────────── rounds ───────────────────────────────────

/** A table counts as this many tasks of a round (a single form as 1). */
export const TABLE_WEIGHT = 3;
/** A known verb is asked as a whole table when at least this many of its forms are due. */
export const TABLE_MIN_DUE = 3;
/** At most this many new verb × tense pairs per day (separate from the new-word limit). */
export const NEW_PAIRS_PER_DAY = 2;
/** The table of a new verb comes back from memory after this many other tasks (or at the end). */
export const INTRO_GAP = 2;

export interface ConjFormInput {
  row: string;
  key: string;
  text: string;
  cue: string;
  notes: string | null;
  /** null = never asked. */
  dueAt: number | null;
}
export interface ConjVerbInput {
  vocabId: string;
  infinitive: string;
  native: string;
  tense: string;
  forms: ConjFormInput[];
}

export interface ConjTaskForm {
  key: string;
  row: string;
  text: string;
  cue: string;
  notes: string | null;
  /** learn: due or new; extra: written along, not due. Both move the schedule (recordConjReview); the mode is kept in the log. */
  mode: 'learn' | 'extra';
}
export type ConjTask =
  | { type: 'intro'; vocabId: string; infinitive: string; native: string; tense: string; forms: ConjTaskForm[] }
  | { type: 'table'; vocabId: string; infinitive: string; native: string; tense: string; forms: ConjTaskForm[]; isNew: boolean }
  | { type: 'single'; vocabId: string; infinitive: string; native: string; tense: string; form: ConjTaskForm };

/** Tasks a task counts for the round cap (an intro is a short copying step: 1). */
export const taskWeight = (t: ConjTask) => (t.type === 'table' ? TABLE_WEIGHT : 1);

/**
 * Builds a round: due work first (oldest due first; a verb with ≥ TABLE_MIN_DUE
 * due forms as a table, else its due forms singly), then new verb × tense
 * pairs within the daily budget (an intro to copy, the table from memory
 * INTRO_GAP tasks later). Stops at `cap` tasks (table = TABLE_WEIGHT).
 */
export const buildConjTasks = (o: { verbs: ConjVerbInput[]; t: number; cap: number; newPairsBudget: number }): ConjTask[] => {
  const due: { task: ConjTask; at: number }[] = [];
  const fresh: ConjVerbInput[] = [];
  for (const v of o.verbs) {
    if (!v.forms.length) continue;
    if (v.forms.every((f) => f.dueAt === null)) {
      fresh.push(v);
      continue;
    }
    // A form added to a known verb later counts as due.
    const isDue = (f: ConjFormInput) => f.dueAt === null || f.dueAt <= o.t;
    const dueForms = v.forms.filter(isDue);
    if (!dueForms.length) continue;
    const at = Math.min(...dueForms.map((f) => f.dueAt ?? o.t));
    const base = { vocabId: v.vocabId, infinitive: v.infinitive, native: v.native, tense: v.tense };
    const asForm = (f: ConjFormInput, mode: ConjTaskForm['mode']): ConjTaskForm => ({ key: f.key, row: f.row, text: f.text, cue: f.cue, notes: f.notes, mode });
    if (dueForms.length >= TABLE_MIN_DUE)
      due.push({ task: { type: 'table', ...base, isNew: false, forms: v.forms.map((f) => asForm(f, isDue(f) ? 'learn' : 'extra')) }, at });
    else for (const f of dueForms) due.push({ task: { type: 'single', ...base, form: asForm(f, 'learn') }, at: f.dueAt ?? o.t });
  }
  due.sort((a, b) => a.at - b.at);

  const out: ConjTask[] = [];
  let used = 0;
  for (const { task } of due) {
    if (used + taskWeight(task) > o.cap) continue;
    out.push(task);
    used += taskWeight(task);
  }
  // New pairs: intro + table (1 + TABLE_WEIGHT), the table a little later.
  const pending: { task: ConjTask }[] = [];
  for (const v of fresh.slice(0, Math.max(0, o.newPairsBudget))) {
    if (used + 1 + TABLE_WEIGHT > o.cap) break;
    const base = { vocabId: v.vocabId, infinitive: v.infinitive, native: v.native, tense: v.tense };
    const forms = v.forms.map((f): ConjTaskForm => ({ key: f.key, row: f.row, text: f.text, cue: f.cue, notes: f.notes, mode: 'learn' }));
    pending.push({ task: { type: 'intro', ...base, forms } }, { task: { type: 'table', ...base, forms, isNew: true } });
    used += 1 + TABLE_WEIGHT;
  }
  // Intros early (after the first due task), each new table INTRO_GAP tasks after its intro (or at the end).
  const result = [...out];
  const intros = pending.filter((x) => x.task.type === 'intro').map((x) => x.task);
  const tables = pending.filter((x) => x.task.type === 'table').map((x) => x.task);
  result.splice(Math.min(1, result.length), 0, ...intros);
  tables.forEach((table, i) => result.splice(Math.min(result.indexOf(intros[i]) + 1 + INTRO_GAP, result.length), 0, table));
  return result;
};

/** Sum of task weights (for the counter "0 / N"). */
export const roundTasks = (tasks: ConjTask[]) => tasks.reduce((n, t) => n + taskWeight(t), 0);
