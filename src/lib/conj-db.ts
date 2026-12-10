/**
 * Verbformen üben (experimentell): data access. Pure rules live in
 * conjugation.ts; the plan in docs/plans/konjugation.md.
 *
 * Forms hang on a vocab entry (the verb) in verb_forms. Answers go to
 * conj_answers (one row per answered form; not answers), so verb practice
 * earns no points and does not count for daily goal, streak or badges while
 * the feature is experimental. The learning state per form is replayed from
 * them (FSRS, like answers.ts).
 */
import {
  buildConjTasks,
  checkForms,
  type ConjVerbInput,
  conjKey,
  defaultCue,
  type FormWarning,
  isConjKey,
  isRowKey,
  NEW_PAIRS_PER_DAY,
  normalizeInfinitive,
  normalizeTense,
  parseConjKey,
  rowOfPronoun,
  roundTasks,
} from './conjugation';
import { queuedWords, queueNewWords } from './vocab-queue';
import { assertCanModifyList, getVocabInFamily, type Kid, type List, listVocab, UserError, type Vocab } from './db';
import { berlinDate } from './exam';
import { roundCap } from './packages';
import { type Grade, reviewCard } from './srs';

export type FormSource = 'photo' | 'parent' | 'ai';
export const FORM_SOURCES: readonly FormSource[] = ['photo', 'parent', 'ai'];

export interface VerbForm {
  vocab_id: string;
  tense: string;
  row: string;
  position: number;
  text: string;
  cue: string;
  source: FormSource;
  verified_at: number | null;
  notes: string | null;
  created_at: number;
}

export interface ConjRowInput {
  row?: string | null;
  cue?: string | null;
  text: string;
  notes?: string | null;
}
export interface PreparedRow {
  row: string;
  cue: string;
  text: string;
  notes: string | null;
  position: number;
}

const tenseOrThrow = (s: string) => {
  const t = normalizeTense(s);
  if (!t) throw new UserError(`Zeit „${s}“ nicht verstanden. Beispiele: present, past, passe_compose, futur_proche, present_progressive.`);
  return t;
};

/** Row keys (given, or from the pronoun: "nous …" → 1p, else r<n>) and cues (given, or the pronoun). */
export const prepareRows = (lang: string, rows: ConjRowInput[]): PreparedRow[] => {
  if (!rows.length) throw new UserError('Bitte mindestens eine Form angeben.');
  const taken = new Set<string>();
  return rows.map((r, i) => {
    const text = r.text?.trim().replace(/\s+/g, ' ');
    if (!text) throw new UserError('Jede Form braucht einen Text, z. B. „nous sommes“.');
    let row = r.row?.trim().toLowerCase() || rowOfPronoun(text, lang, taken) || `r${i + 1}`;
    if (!isRowKey(row)) throw new UserError(`Zeilenschlüssel „${r.row}“ ungültig (z. B. 1s, 3p, neg_3s).`);
    if (taken.has(row)) {
      if (r.row) throw new UserError(`Zeile „${row}“ kommt doppelt vor.`);
      row = `r${i + 1}`;
    }
    taken.add(row);
    const cue = r.cue?.trim() || defaultCue(text, lang);
    if (!cue) throw new UserError(`Für „${text}“ bitte cue angeben (was das Kind als Aufgabe sieht, z. B. „nous“).`);
    return { row, cue, text, notes: r.notes?.trim() || null, position: i + 1 };
  });
};

/** A verb of the list by ID or by its foreign text ("être", "to be" = "be"). */
export const findVerb = async (db: D1Database, list: List, ref: string): Promise<Vocab | null> => {
  const want = normalizeInfinitive(ref);
  return (await listVocab(db, list.id)).find((v) => v.id === ref.trim() || normalizeInfinitive(v.foreign_text) === want) ?? null;
};

const verbOrThrow = async (db: D1Database, list: List, ref: string) => {
  const v = await findVerb(db, list, ref);
  if (!v) throw new UserError(`Kein Verb „${ref}“ in „${list.name}“.`);
  return v;
};

export const tenseForms = async (db: D1Database, vocabId: string, tense: string) =>
  (await db.prepare('SELECT * FROM verb_forms WHERE vocab_id = ? AND tense = ? ORDER BY position').bind(vocabId, tense).all<VerbForm>()).results;

export interface AddConjugationInput {
  verb: string;
  /** German meaning, needed when the verb is not in the list yet. */
  native?: string | null;
  tense: string;
  rows: ConjRowInput[];
}
export type AddConjugationResult =
  | { status: 'added' | 'preview'; verb: string; native: string | null; tense: string; rows: PreparedRow[]; warnings: FormWarning[]; createdVerb: boolean }
  | { status: 'exists'; verb: string; tense: string };

/**
 * Adds the forms of one verb in one tense. source "photo"/"parent": stored and
 * confirmed at once (like add_vocab). source "ai": without confirm only a
 * preview (nothing stored); with confirm the parent has seen the table.
 * Existing verb × tense pairs are left alone (update_conjugation changes them).
 */
export const addConjugation = async (
  db: D1Database,
  familyId: string,
  list: List,
  input: AddConjugationInput,
  source: FormSource,
  opts: { confirm?: boolean; t?: number; userId?: string | null } = {},
): Promise<AddConjugationResult> => {
  const t = opts.t ?? Date.now();
  await assertCanModifyList(db, familyId, list);
  const tense = tenseOrThrow(input.tense);
  // The verb: a word of the list, else one waiting in the word queue (its forms wait with it).
  const word = await findVerb(db, list, input.verb);
  const want = normalizeInfinitive(input.verb);
  const waiting = word
    ? null
    : ((await queuedWords(db, list.id)).find((q) => !q.vocab_id && normalizeInfinitive(q.foreign_text) === want) ?? null);
  const verb = word ?? (waiting && { id: waiting.id, foreign_text: waiting.foreign_text, native_text: waiting.native_text });
  const infinitive = verb?.foreign_text ?? input.verb.trim();
  if (!verb && !input.native?.trim())
    throw new UserError(`„${input.verb}“ steht noch nicht in „${list.name}“. Bitte native (deutsche Bedeutung, z. B. „sein“) angeben, dann lege ich das Verb an.`);
  const formsTable = word ? 'verb_forms' : 'vocab_queue_verb_forms';
  const owner = word ? 'vocab_id' : 'queue_id';
  if (verb && (await db.prepare(`SELECT 1 FROM ${formsTable} WHERE ${owner} = ? AND tense = ? LIMIT 1`).bind(verb.id, tense).first()))
    return { status: 'exists', verb: verb.foreign_text, tense };
  const rows = prepareRows(list.foreign_lang, input.rows);
  const warnings = checkForms(list.foreign_lang, infinitive, tense, rows);
  const base = { verb: infinitive, native: verb?.native_text ?? input.native?.trim() ?? null, tense, rows, warnings };
  if (source === 'ai' && opts.confirm !== true) return { status: 'preview', ...base, createdVerb: !verb };
  let ownerId = verb?.id;
  if (!ownerId) {
    // A new verb is a new word: through the word queue like every word (distractors, clips).
    const { queued } = await queueNewWords(db, list.id, [{ foreign: infinitive, native: input.native!.trim() }], opts.userId ?? null, t);
    if (!queued.length) throw new UserError(`„${infinitive}“ steht schon in „${list.name}“.`);
    ownerId = queued[0].id;
  }
  const stmt = db.prepare(
    `INSERT INTO ${formsTable} (${owner}, tense, row, position, text, cue, source, verified_at, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  await db.batch(rows.map((r) => stmt.bind(ownerId, tense, r.row, r.position, r.text, r.cue, source, t, r.notes, t)));
  return { status: 'added', ...base, createdVerb: !verb };
};

export interface ConjTable {
  vocab: Vocab;
  tense: string;
  forms: VerbForm[];
}

/** All tables of a list (optionally one verb / tense), in list order. */
export const listConjugations = async (db: D1Database, list: List, opts: { verb?: string; tense?: string } = {}): Promise<ConjTable[]> => {
  const verb = opts.verb ? await verbOrThrow(db, list, opts.verb) : null;
  const tense = opts.tense ? tenseOrThrow(opts.tense) : null;
  const rows = (
    await db
      .prepare(
        `SELECT f.* FROM verb_forms f JOIN vocab v ON v.id = f.vocab_id
         WHERE v.list_id = ?1 AND (?2 IS NULL OR v.id = ?2) AND (?3 IS NULL OR f.tense = ?3)
         ORDER BY v.position, f.tense, f.position`,
      )
      .bind(list.id, verb?.id ?? null, tense)
      .all<VerbForm>()
  ).results;
  const vocab = new Map((await listVocab(db, list.id)).map((v) => [v.id, v]));
  const out: ConjTable[] = [];
  for (const f of rows) {
    const last = out.at(-1);
    if (last && last.vocab.id === f.vocab_id && last.tense === f.tense) last.forms.push(f);
    else out.push({ vocab: vocab.get(f.vocab_id)!, tense: f.tense, forms: [f] });
  }
  return out;
};

/** Learning state of a kid per form key (vocabId|key). */
export const conjStates = async (db: D1Database, kidId: string) => {
  const rows = (
    await db
      .prepare('SELECT vocab_id, tense, row, at, result FROM conj_answers WHERE student_id = ? ORDER BY at, id')
      .bind(kidId)
      .all<{ vocab_id: string; tense: string; row: string; at: number; result: 'correct' | 'wrong' }>()
  ).results;
  type ConjState = { vocab_id: string; direction: string; state: string; due_at: number; first_seen_at: number; last_grade: Grade; reps: number; lapses: number };
  const out = new Map<string, ConjState>();
  for (const a of rows) {
    const key = conjKey(a.tense, a.row);
    const id = `${a.vocab_id}|${key}`;
    const s = out.get(id);
    const grade: Grade = a.result === 'wrong' ? 'again' : 'good';
    const next = reviewCard(s ?? null, grade, a.at, s?.first_seen_at ?? null);
    out.set(id, {
      vocab_id: a.vocab_id,
      direction: key,
      state: next.state,
      due_at: next.dueAt,
      first_seen_at: s?.first_seen_at ?? a.at,
      last_grade: grade,
      reps: (s?.reps ?? 0) + 1,
      lapses: (s?.lapses ?? 0) + (grade === 'again' ? 1 : 0),
    });
  }
  return out;
};

/** Corrects or adds single rows of an existing table (identified by row key, else by the pronoun of the new text). */
export const updateConjugation = async (
  db: D1Database,
  familyId: string,
  list: List,
  input: { verb: string; tense: string; rows: ConjRowInput[] },
  t = Date.now(),
) => {
  await assertCanModifyList(db, familyId, list);
  const verb = await verbOrThrow(db, list, input.verb);
  const tense = tenseOrThrow(input.tense);
  const existing = await tenseForms(db, verb.id, tense);
  if (!existing.length) throw new UserError(`„${verb.foreign_text}“ hat noch keine Formen in dieser Zeit (add_conjugation).`);
  const stmts: D1PreparedStatement[] = [];
  let position = existing.reduce((m, f) => Math.max(m, f.position), 0);
  for (const r of input.rows) {
    const text = r.text?.trim().replace(/\s+/g, ' ') || null;
    const key = r.row?.trim().toLowerCase() || (text ? rowOfPronoun(text, list.foreign_lang) : null);
    if (!key) throw new UserError('Bitte row angeben (z. B. 1p), welche Zeile geändert wird.');
    const old = existing.find((f) => f.row === key);
    if (old) {
      stmts.push(
        db
          .prepare("UPDATE verb_forms SET text = ?, cue = ?, notes = ?, source = 'parent', verified_at = ? WHERE vocab_id = ? AND tense = ? AND row = ?")
          .bind(text ?? old.text, r.cue?.trim() || old.cue, r.notes === undefined ? old.notes : r.notes?.trim() || null, t, verb.id, tense, key),
      );
    } else {
      if (!text || !isRowKey(key)) throw new UserError(`Zeile „${key}“ gibt es nicht; für eine neue Zeile bitte row und text angeben.`);
      const cue = r.cue?.trim() || defaultCue(text, list.foreign_lang);
      if (!cue) throw new UserError(`Für „${text}“ bitte cue angeben.`);
      stmts.push(
        db
          .prepare(
            "INSERT INTO verb_forms (vocab_id, tense, row, position, text, cue, source, verified_at, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, 'parent', ?, ?, ?)",
          )
          .bind(verb.id, tense, key, ++position, text, cue, t, r.notes?.trim() || null, t),
      );
    }
  }
  await db.batch(stmts);
  const forms = await tenseForms(db, verb.id, tense);
  return { verb, tense, forms, warnings: checkForms(list.foreign_lang, verb.foreign_text, tense, forms) };
};

/** Removes a verb's forms (one tense or all) and the kids' learning state of these forms; the verb itself stays a vocab entry. */
export const deleteConjugation = async (
  db: D1Database,
  familyId: string,
  list: List,
  input: { verb: string; tense?: string | null },
  confirm: boolean,
) => {
  await assertCanModifyList(db, familyId, list);
  const verb = await verbOrThrow(db, list, input.verb);
  const tense = input.tense ? tenseOrThrow(input.tense) : null;
  const tables = await listConjugations(db, list, { verb: verb.id, tense: tense ?? undefined });
  if (!tables.length) throw new UserError(`„${verb.foreign_text}“ hat ${tense ? 'in dieser Zeit ' : ''}keine Formen.`);
  if (confirm) {
    // The kids' answers of these forms go with them (conj_answers: ON DELETE CASCADE).
    await db.prepare('DELETE FROM verb_forms WHERE vocab_id = ?1 AND (?2 IS NULL OR tense = ?2)').bind(verb.id, tense).run();
  }
  return { verb, tables };
};

// ──────────────────────────────── kids ────────────────────────────────────

interface KidFormRow extends VerbForm {
  foreign_text: string;
  native_text: string;
  foreign_lang: string;
}

/** Confirmed forms of the kid's active lists. */
const kidForms = async (db: D1Database, kidId: string) =>
  (
    await db
      .prepare(
        `SELECT f.*, v.foreign_text, v.native_text, l.foreign_lang
         FROM student_lists kl JOIN lists l ON l.id = kl.list_id JOIN vocab v ON v.list_id = l.id JOIN verb_forms f ON f.vocab_id = v.id
         WHERE kl.student_id = ? AND kl.active = 1 AND f.verified_at IS NOT NULL
         ORDER BY kl.created_at, v.position, f.tense, f.position`,
      )
      .bind(kidId)
      .all<KidFormRow>()
  ).results;

/** Languages in which the kid has confirmed verbs (active assigned lists). Empty = no verb practice to show. */
export const conjLanguages = async (db: D1Database, kidId: string) =>
  (
    await db
      .prepare(
        `SELECT DISTINCT l.foreign_lang AS lang FROM student_lists kl JOIN lists l ON l.id = kl.list_id JOIN vocab v ON v.list_id = l.id
         JOIN verb_forms f ON f.vocab_id = v.id WHERE kl.student_id = ? AND kl.active = 1 AND f.verified_at IS NOT NULL`,
      )
      .bind(kidId)
      .all<{ lang: string }>()
  ).results.map((r) => r.lang);

/** A verb round for a kid: one language (the asked one, else the one with most due forms), tasks per conjugation.ts. */
export const buildConjRound = async (db: D1Database, kid: Kid, opts: { lang?: string | null; t?: number } = {}) => {
  const t = opts.t ?? Date.now();
  const [forms, states] = await Promise.all([kidForms(db, kid.id), conjStates(db, kid.id)]);
  const langs = [...new Set(forms.map((f) => f.foreign_lang))];
  const dueIn = (lang: string) =>
    forms.filter((f) => f.foreign_lang === lang && (states.get(`${f.vocab_id}|${conjKey(f.tense, f.row)}`)?.due_at ?? Infinity) <= t).length;
  const lang = opts.lang && langs.includes(opts.lang) ? opts.lang : ([...langs].sort((a, b) => dueIn(b) - dueIn(a))[0] ?? null);
  const verbs = new Map<string, ConjVerbInput>();
  for (const f of forms.filter((x) => x.foreign_lang === lang)) {
    const id = `${f.vocab_id}|${f.tense}`;
    const v = verbs.get(id) ?? { vocabId: f.vocab_id, infinitive: f.foreign_text, native: f.native_text, tense: f.tense, forms: [] };
    const key = conjKey(f.tense, f.row);
    v.forms.push({ row: f.row, key, text: f.text, cue: f.cue, notes: f.notes, dueAt: states.get(`${f.vocab_id}|${key}`)?.due_at ?? null });
    verbs.set(id, v);
  }
  // New verb × tense pairs started today (first form seen today, German day).
  const firstSeen = new Map<string, number>();
  for (const s of states.values()) {
    const k = parseConjKey(s.direction);
    if (!k) continue;
    const id = `${s.vocab_id}|${k.tense}`;
    firstSeen.set(id, Math.min(firstSeen.get(id) ?? Infinity, s.first_seen_at));
  }
  const today = berlinDate(t);
  const newToday = [...firstSeen.values()].filter((at) => berlinDate(at) === today).length;
  const cap = roundCap(null, kid.session_size);
  const tasks = buildConjTasks({ verbs: [...verbs.values()], t, cap, newPairsBudget: NEW_PAIRS_PER_DAY - newToday });
  return { lang, langs, tasks, total: roundTasks(tasks), cap, newToday };
};

export type ConjReviewMode = 'learn' | 'extra';

/** Records one answered form (conj_answers); the form's state is replayed
 * from its answers (conjStates). The mode ("extra" = a form that was not due,
 * asked with its table) is only kept in the log. */
export const recordConjReview = async (
  db: D1Database,
  kid: Kid,
  input: { vocabId: string; key: string; grade: Grade; mode: ConjReviewMode },
  t = Date.now(),
) => {
  const parsed = isConjKey(input.key) ? parseConjKey(input.key) : null;
  if (!parsed) throw new UserError('Unbekannte Form.');
  const v = await getVocabInFamily(db, kid.family_id, input.vocabId);
  const form = await db
    .prepare('SELECT 1 AS ok FROM verb_forms WHERE vocab_id = ? AND tense = ? AND row = ?')
    .bind(v.id, parsed.tense, parsed.row)
    .first<{ ok: number }>();
  if (!form) throw new UserError('Diese Form gibt es nicht mehr.');
  await db
    .prepare('INSERT INTO conj_answers (student_id, vocab_id, tense, row, at, result, mode) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(kid.id, v.id, parsed.tense, parsed.row, t, input.grade === 'again' ? 'wrong' : 'correct', input.mode)
    .run();
  return { dueAt: (await conjStates(db, kid.id)).get(`${v.id}|${input.key}`)?.due_at ?? null };
};

/** Per form of a table: the kid's state, for list_conjugations. */
export const formStatus = (s: { due_at: number; last_grade: string | null; reps: number } | undefined, t: number) =>
  !s ? 'neu' : s.last_grade === 'again' ? 'falsch zuletzt' : s.due_at <= t ? 'fällig' : 'sitzt gerade';

