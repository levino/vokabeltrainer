import { newId } from './crypto';
import { judgeAnswer } from './match';
import {
  type AlgorithmName,
  DAY,
  type Grade,
  GRADES,
  isAlgorithm,
  masteryOf,
  reviewCard,
} from './srs';

/** All data access. Every function takes the D1 handle explicitly so the
 * module runs unchanged in the Worker and in tests (Miniflare's D1). */

export type Direction = 'to_native' | 'to_foreign';
export type ListDirection = Direction | 'both';
export const LIST_DIRECTIONS: readonly ListDirection[] = ['to_native', 'to_foreign', 'both'];
export const isListDirection = (s: unknown): s is ListDirection =>
  typeof s === 'string' && (LIST_DIRECTIONS as readonly string[]).includes(s);

export interface User {
  id: string;
  oidc_sub: string;
  email: string | null;
  name: string | null;
}
export interface Family {
  id: string;
  name: string;
}
export interface Kid {
  id: string;
  family_id: string;
  name: string;
  emoji: string;
  color: string;
  algorithm: AlgorithmName;
  daily_new_limit: number;
  session_size: number;
}
export interface List {
  id: string;
  family_id: string;
  name: string;
  foreign_lang: string;
  native_lang: string;
  created_at: number;
}
export interface ListWithCount extends List {
  word_count: number;
}
export interface Vocab {
  id: string;
  list_id: string;
  foreign_text: string;
  native_text: string;
  example: string | null;
  notes: string | null;
  position: number;
}
export interface Assignment {
  kid_id: string;
  list_id: string;
  direction: ListDirection;
  active: number;
}

const now = () => Date.now();

// ───────────────────────────── users & families ─────────────────────────────

export const getUser = (db: D1Database, id: string) =>
  db.prepare('SELECT id, oidc_sub, email, name FROM users WHERE id = ?').bind(id).first<User>();

/** Called after a successful OIDC login: creates or refreshes the user,
 * accepts pending family invitations and makes sure the user has a family. */
export const upsertUserFromOidc = async (
  db: D1Database,
  claims: { sub: string; email?: string | null; name?: string | null },
): Promise<User> => {
  const t = now();
  const email = claims.email?.toLowerCase() ?? null;
  let existing = await db
    .prepare('SELECT id, oidc_sub, email, name FROM users WHERE oidc_sub = ?')
    .bind(claims.sub)
    .first<User>();
  // Moving to another identity provider (e.g. the school's Zitadel) gives
  // everyone a new `sub`. A verified e-mail address (callers pass only
  // verified ones) re-links the existing account, so families, kids and
  // progress stay with the person.
  if (!existing && email) {
    const byEmail = await db
      .prepare('SELECT id, oidc_sub, email, name FROM users WHERE lower(email) = ? ORDER BY created_at LIMIT 1')
      .bind(email)
      .first<User>();
    if (byEmail) {
      await db.prepare('UPDATE users SET oidc_sub = ? WHERE id = ?').bind(claims.sub, byEmail.id).run();
      existing = { ...byEmail, oidc_sub: claims.sub };
    }
  }
  const user: User = existing
    ? { ...existing, email: email ?? existing.email, name: claims.name ?? existing.name }
    : { id: newId(), oidc_sub: claims.sub, email, name: claims.name ?? null };
  await db
    .prepare(
      `INSERT INTO users (id, oidc_sub, email, name, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(oidc_sub) DO UPDATE SET email = excluded.email, name = excluded.name`,
    )
    .bind(user.id, user.oidc_sub, user.email, user.name, t)
    .run();
  if (user.email) {
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO family_members (family_id, user_id, created_at)
           SELECT family_id, ?, ? FROM family_invites WHERE email = ?`,
        )
        .bind(user.id, t, user.email),
      db.prepare('DELETE FROM family_invites WHERE email = ?').bind(user.email),
    ]);
  }
  if (!(await familyOf(db, user.id))) {
    const fid = newId();
    const name = user.name ? `Familie ${user.name.split(' ').slice(-1)[0]}` : 'Meine Familie';
    await db.batch([
      db.prepare('INSERT INTO families (id, name, created_at) VALUES (?, ?, ?)').bind(fid, name, t),
      db
        .prepare('INSERT INTO family_members (family_id, user_id, created_at) VALUES (?, ?, ?)')
        .bind(fid, user.id, t),
    ]);
  }
  return user;
};

/** The family a user acts in: the first one they joined. */
export const familyOf = (db: D1Database, userId: string) =>
  db
    .prepare(
      `SELECT f.id, f.name FROM families f
       JOIN family_members m ON m.family_id = f.id
       WHERE m.user_id = ? ORDER BY m.created_at LIMIT 1`,
    )
    .bind(userId)
    .first<Family>();

export const familyParents = async (db: D1Database, familyId: string) => {
  const members = await db
    .prepare(
      `SELECT u.id, u.email, u.name FROM users u JOIN family_members m ON m.user_id = u.id
       WHERE m.family_id = ? ORDER BY m.created_at`,
    )
    .bind(familyId)
    .all<{ id: string; email: string | null; name: string | null }>();
  const invites = await db
    .prepare('SELECT email FROM family_invites WHERE family_id = ? ORDER BY created_at')
    .bind(familyId)
    .all<{ email: string }>();
  return { members: members.results, invites: invites.results.map((r) => r.email) };
};

export const inviteParent = async (db: D1Database, familyId: string, email: string) => {
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new UserError(`"${email}" ist keine E-Mail-Adresse.`);
  const t = now();
  const user = await db.prepare('SELECT id FROM users WHERE email = ?').bind(e).first<{ id: string }>();
  if (user) {
    // The person may already have an (auto-created, still empty) family of
    // their own; drop it so they act in the family they were invited to.
    await db.batch([
      db
        .prepare(
          `DELETE FROM families WHERE id IN (
             SELECT m.family_id FROM family_members m WHERE m.user_id = ?1 AND m.family_id != ?2
               AND NOT EXISTS (SELECT 1 FROM kids k WHERE k.family_id = m.family_id)
               AND NOT EXISTS (SELECT 1 FROM lists l WHERE l.family_id = m.family_id)
               AND (SELECT COUNT(*) FROM family_members o WHERE o.family_id = m.family_id) = 1)`,
        )
        .bind(user.id, familyId),
      db
        .prepare('INSERT OR IGNORE INTO family_members (family_id, user_id, created_at) VALUES (?, ?, ?)')
        .bind(familyId, user.id, t),
    ]);
    return 'added' as const;
  }
  await db
    .prepare('INSERT OR IGNORE INTO family_invites (family_id, email, created_at) VALUES (?, ?, ?)')
    .bind(familyId, e, t)
    .run();
  return 'invited' as const;
};

export const updateFamily = async (db: D1Database, familyId: string, patch: { name?: string }) => {
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw new UserError('Der Familienname darf nicht leer sein.');
    await db.prepare('UPDATE families SET name = ? WHERE id = ?').bind(name, familyId).run();
  }
};

/** An error whose message is meant for the person (or AI) using the app. */
export class UserError extends Error {}

// ─────────────────────────────────── kids ───────────────────────────────────

const KID_COLS = 'id, family_id, name, emoji, color, algorithm, daily_new_limit, session_size';

export const listKids = async (db: D1Database, familyId: string) =>
  (
    await db
      .prepare(`SELECT ${KID_COLS} FROM kids WHERE family_id = ? ORDER BY created_at`)
      .bind(familyId)
      .all<Kid>()
  ).results;

/** Look a kid up by id or (case-insensitive) name, scoped to the family. */
export const findKid = async (db: D1Database, familyId: string, ref: string): Promise<Kid> => {
  const kid = await db
    .prepare(
      `SELECT ${KID_COLS} FROM kids WHERE family_id = ?1 AND (id = ?2 OR lower(name) = lower(?2)) LIMIT 1`,
    )
    .bind(familyId, ref.trim())
    .first<Kid>();
  if (!kid) throw new UserError(`Kein Kind „${ref}“ in dieser Familie.`);
  return kid;
};

export const KID_COLORS = ['#f59e0b', '#10b981', '#3b82f6', '#ec4899', '#8b5cf6', '#ef4444', '#14b8a6', '#84cc16'];

export interface KidInput {
  name?: string;
  emoji?: string;
  color?: string;
  algorithm?: string;
  daily_new_limit?: number;
  session_size?: number;
}

const validateKid = (k: KidInput) => {
  if (k.name !== undefined && !k.name.trim()) throw new UserError('Der Name darf nicht leer sein.');
  if (k.algorithm !== undefined && !isAlgorithm(k.algorithm))
    throw new UserError(`Unbekannter Algorithmus „${k.algorithm}“. Erlaubt: leitner, sm2, fsrs.`);
  if (k.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(k.color))
    throw new UserError('Farbe bitte als #rrggbb angeben.');
  for (const key of ['daily_new_limit', 'session_size'] as const) {
    const v = k[key];
    if (v !== undefined && (!Number.isInteger(v) || v < 0 || v > 200))
      throw new UserError(`${key} muss eine ganze Zahl zwischen 0 und 200 sein.`);
  }
};

export const createKid = async (db: D1Database, familyId: string, input: KidInput & { name: string }) => {
  validateKid(input);
  const existing = await listKids(db, familyId);
  if (existing.some((k) => k.name.toLowerCase() === input.name.trim().toLowerCase()))
    throw new UserError(`Es gibt schon ein Kind namens „${input.name}“.`);
  const kid: Kid = {
    id: newId(),
    family_id: familyId,
    name: input.name.trim(),
    emoji: input.emoji?.trim() || '🦊',
    color: input.color ?? KID_COLORS[existing.length % KID_COLORS.length],
    algorithm: (input.algorithm as AlgorithmName) ?? 'leitner',
    daily_new_limit: input.daily_new_limit ?? 10,
    session_size: input.session_size ?? 20,
  };
  await db
    .prepare(
      `INSERT INTO kids (id, family_id, name, emoji, color, algorithm, daily_new_limit, session_size, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(kid.id, familyId, kid.name, kid.emoji, kid.color, kid.algorithm, kid.daily_new_limit, kid.session_size, now())
    .run();
  return kid;
};

export const updateKid = async (db: D1Database, kid: Kid, patch: KidInput) => {
  validateKid(patch);
  const next: Kid = {
    ...kid,
    ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
  } as Kid;
  next.name = next.name.trim();
  await db
    .prepare(
      `UPDATE kids SET name = ?, emoji = ?, color = ?, algorithm = ?, daily_new_limit = ?, session_size = ?
       WHERE id = ?`,
    )
    .bind(next.name, next.emoji, next.color, next.algorithm, next.daily_new_limit, next.session_size, kid.id)
    .run();
  return next;
};

export const deleteKid = (db: D1Database, kid: Kid) => db.prepare('DELETE FROM kids WHERE id = ?').bind(kid.id).run();

// ─────────────────────────────────── lists ──────────────────────────────────

export { LANGUAGES, languageName } from './langs';
const normLang = (code: string) => {
  const c = code.trim().toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(c))
    throw new UserError(`„${code}“ ist kein Sprachcode (z. B. en, fr, la).`);
  return c;
};

export const listLists = async (db: D1Database, familyId: string) =>
  (
    await db
      .prepare(
        `SELECT l.*, (SELECT COUNT(*) FROM vocab v WHERE v.list_id = l.id) AS word_count
         FROM lists l WHERE l.family_id = ? ORDER BY l.foreign_lang, l.created_at`,
      )
      .bind(familyId)
      .all<ListWithCount>()
  ).results;

export const findList = async (db: D1Database, familyId: string, ref: string): Promise<List> => {
  const list = await db
    .prepare('SELECT * FROM lists WHERE family_id = ?1 AND (id = ?2 OR lower(name) = lower(?2)) LIMIT 1')
    .bind(familyId, ref.trim())
    .first<List>();
  if (!list) throw new UserError(`Keine Vokabelliste „${ref}“ in dieser Familie.`);
  return list;
};

export const createList = async (
  db: D1Database,
  familyId: string,
  input: { name: string; foreign_lang: string; native_lang?: string },
) => {
  const name = input.name.trim();
  if (!name) throw new UserError('Die Liste braucht einen Namen.');
  const dupe = await db
    .prepare('SELECT id FROM lists WHERE family_id = ? AND lower(name) = lower(?)')
    .bind(familyId, name)
    .first();
  if (dupe) throw new UserError(`Es gibt schon eine Liste „${name}“.`);
  const list: List = {
    id: newId(),
    family_id: familyId,
    name,
    foreign_lang: normLang(input.foreign_lang),
    native_lang: normLang(input.native_lang ?? 'de'),
    created_at: now(),
  };
  await db
    .prepare('INSERT INTO lists (id, family_id, name, foreign_lang, native_lang, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(list.id, familyId, list.name, list.foreign_lang, list.native_lang, list.created_at)
    .run();
  return list;
};

export const updateList = async (
  db: D1Database,
  list: List,
  patch: { name?: string; foreign_lang?: string; native_lang?: string },
) => {
  const next = {
    ...list,
    name: patch.name?.trim() || list.name,
    foreign_lang: patch.foreign_lang ? normLang(patch.foreign_lang) : list.foreign_lang,
    native_lang: patch.native_lang ? normLang(patch.native_lang) : list.native_lang,
  };
  await db
    .prepare('UPDATE lists SET name = ?, foreign_lang = ?, native_lang = ? WHERE id = ?')
    .bind(next.name, next.foreign_lang, next.native_lang, list.id)
    .run();
  return next;
};

export const deleteList = (db: D1Database, list: List) =>
  db.prepare('DELETE FROM lists WHERE id = ?').bind(list.id).run();

// ─────────────────────────────────── vocab ──────────────────────────────────

export const listVocab = async (db: D1Database, listId: string) =>
  (await db.prepare('SELECT * FROM vocab WHERE list_id = ? ORDER BY position, created_at').bind(listId).all<Vocab>())
    .results;

export interface VocabInput {
  foreign: string;
  native: string;
  example?: string | null;
  notes?: string | null;
}

/** Adds words to a list, skipping exact duplicates already in it. */
export const addVocab = async (db: D1Database, list: List, items: VocabInput[]) => {
  const existing = await listVocab(db, list.id);
  const key = (f: string, n: string) => `${f.trim().toLowerCase()}\u0000${n.trim().toLowerCase()}`;
  const seen = new Set(existing.map((v) => key(v.foreign_text, v.native_text)));
  let position = existing.reduce((m, v) => Math.max(m, v.position), 0);
  const t = now();
  const added: Vocab[] = [];
  const skipped: VocabInput[] = [];
  for (const it of items) {
    const foreign = it.foreign?.trim();
    const native = it.native?.trim();
    if (!foreign || !native) throw new UserError('Jede Vokabel braucht Fremdwort und Übersetzung.');
    if (seen.has(key(foreign, native))) {
      skipped.push(it);
      continue;
    }
    seen.add(key(foreign, native));
    added.push({
      id: newId(),
      list_id: list.id,
      foreign_text: foreign,
      native_text: native,
      example: it.example?.trim() || null,
      notes: it.notes?.trim() || null,
      position: ++position,
    });
  }
  const stmt = db.prepare(
    'INSERT INTO vocab (id, list_id, foreign_text, native_text, example, notes, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (let i = 0; i < added.length; i += 50) {
    await db.batch(
      added
        .slice(i, i + 50)
        .map((v) => stmt.bind(v.id, v.list_id, v.foreign_text, v.native_text, v.example, v.notes, v.position, t)),
    );
  }
  return { added, skipped };
};

/** Parses pasted lines like "dog = Hund", "dog ; Hund", "dog<TAB>Hund" or "dog - Hund". */
export const parseVocabLines = (text: string): VocabInput[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const m = line.split(/\s*(?:\t|=|;|\s[-–—]\s)\s*/);
      if (m.length < 2 || !m[0] || !m[1]) throw new UserError(`Zeile nicht verstanden: „${line}“ (Format: Fremdwort = Übersetzung)`);
      return { foreign: m[0], native: m[1], example: m[2] || null };
    });

export const getVocabInFamily = async (db: D1Database, familyId: string, vocabId: string) => {
  const v = await db
    .prepare(
      `SELECT v.* FROM vocab v JOIN lists l ON l.id = v.list_id WHERE v.id = ? AND l.family_id = ?`,
    )
    .bind(vocabId, familyId)
    .first<Vocab>();
  if (!v) throw new UserError(`Keine Vokabel mit der ID ${vocabId}.`);
  return v;
};

/** What a spoken answer is checked against: the card's answer or, for
 * pronunciation practice after revealing (target "foreign"), the foreign
 * word. `native` = the kid's own language (no pronunciation scores). */
export const spokenTarget = async (db: D1Database, familyId: string, vocabId: string, direction: string, target: string) => {
  const v = await getVocabInFamily(db, familyId, vocabId);
  const list = await findList(db, familyId, v.list_id);
  return target === 'foreign' || direction === 'to_foreign'
    ? { expected: v.foreign_text, lang: list.foreign_lang, native: false }
    : { expected: v.native_text, lang: list.native_lang, native: true };
};

export const updateVocab = async (
  db: D1Database,
  familyId: string,
  vocabId: string,
  patch: Partial<VocabInput>,
) => {
  const v = await getVocabInFamily(db, familyId, vocabId);
  const next = {
    ...v,
    foreign_text: patch.foreign?.trim() || v.foreign_text,
    native_text: patch.native?.trim() || v.native_text,
    example: patch.example === undefined ? v.example : patch.example?.trim() || null,
    notes: patch.notes === undefined ? v.notes : patch.notes?.trim() || null,
  };
  await db
    .prepare('UPDATE vocab SET foreign_text = ?, native_text = ?, example = ?, notes = ? WHERE id = ?')
    .bind(next.foreign_text, next.native_text, next.example, next.notes, v.id)
    .run();
  return next;
};

export const deleteVocab = async (db: D1Database, familyId: string, ids: string[]) => {
  const found = await Promise.all(ids.map((id) => getVocabInFamily(db, familyId, id)));
  await db.batch(found.map((v) => db.prepare('DELETE FROM vocab WHERE id = ?').bind(v.id)));
  return found;
};

// ──────────────────────────────── assignments ───────────────────────────────

export const assignList = (db: D1Database, kid: Kid, list: List, direction: ListDirection = 'both') => {
  if (!isListDirection(direction)) throw new UserError('Richtung muss to_native, to_foreign oder both sein.');
  return db
    .prepare(
      `INSERT INTO kid_lists (kid_id, list_id, direction, active, created_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(kid_id, list_id) DO UPDATE SET direction = excluded.direction, active = 1`,
    )
    .bind(kid.id, list.id, direction, now())
    .run();
};

export const unassignList = (db: D1Database, kid: Kid, list: List) =>
  db.prepare('DELETE FROM kid_lists WHERE kid_id = ? AND list_id = ?').bind(kid.id, list.id).run();

export const setAssignmentActive = (db: D1Database, kid: Kid, list: List, active: boolean) =>
  db
    .prepare('UPDATE kid_lists SET active = ? WHERE kid_id = ? AND list_id = ?')
    .bind(active ? 1 : 0, kid.id, list.id)
    .run();

export const kidAssignments = async (db: D1Database, kidId: string) =>
  (
    await db
      .prepare(
        `SELECT kl.kid_id, kl.list_id, kl.direction, kl.active, l.name, l.foreign_lang, l.native_lang
         FROM kid_lists kl JOIN lists l ON l.id = kl.list_id WHERE kl.kid_id = ? ORDER BY kl.created_at`,
      )
      .bind(kidId)
      .all<Assignment & { name: string; foreign_lang: string; native_lang: string }>()
  ).results;

/** Which kids learn a list (read-only view for the parent area). */
export const listAssignments = async (db: D1Database, listId: string) =>
  (
    await db
      .prepare(
        `SELECT kl.kid_id, kl.list_id, kl.direction, kl.active, k.name, k.emoji, k.color
         FROM kid_lists kl JOIN kids k ON k.id = kl.kid_id WHERE kl.list_id = ? ORDER BY k.created_at`,
      )
      .bind(listId)
      .all<Assignment & { name: string; emoji: string; color: string }>()
  ).results;

// ───────────────────────────────── learning ─────────────────────────────────

interface CardRow {
  vocab_id: string;
  list_id: string;
  list_name: string;
  foreign_text: string;
  native_text: string;
  example: string | null;
  notes: string | null;
  foreign_lang: string;
  native_lang: string;
  list_direction: ListDirection;
  position: number;
  list_created: number;
}
interface StateRow {
  vocab_id: string;
  direction: Direction;
  algorithm: string;
  state: string;
  due_at: number;
  reps: number;
  lapses: number;
  first_seen_at: number;
  last_grade: string | null;
}

/** One question as the tablet shows it. */
export interface SessionCard {
  vocabId: string;
  direction: Direction;
  listName: string;
  prompt: string;
  answer: string;
  promptLang: string;
  answerLang: string;
  example: string | null;
  notes: string | null;
  isNew: boolean;
}

const toCard = (r: CardRow, direction: Direction, isNew: boolean): SessionCard =>
  direction === 'to_native'
    ? {
        vocabId: r.vocab_id,
        direction,
        listName: r.list_name,
        prompt: r.foreign_text,
        answer: r.native_text,
        promptLang: r.foreign_lang,
        answerLang: r.native_lang,
        example: r.example,
        notes: r.notes,
        isNew,
      }
    : {
        vocabId: r.vocab_id,
        direction,
        listName: r.list_name,
        prompt: r.native_text,
        answer: r.foreign_text,
        promptLang: r.native_lang,
        answerLang: r.foreign_lang,
        example: r.example,
        notes: r.notes,
        isNew,
      };

const directionsOf = (d: ListDirection): Direction[] => (d === 'both' ? ['to_native', 'to_foreign'] : [d]);

const loadKidCards = async (db: D1Database, kidId: string, opts: { listId?: string; activeOnly: boolean }) => {
  const rows = (
    await db
      .prepare(
        `SELECT v.id AS vocab_id, v.list_id, l.name AS list_name, v.foreign_text, v.native_text, v.example, v.notes,
                l.foreign_lang, l.native_lang, kl.direction AS list_direction, v.position, l.created_at AS list_created
         FROM kid_lists kl JOIN lists l ON l.id = kl.list_id JOIN vocab v ON v.list_id = l.id
         WHERE kl.kid_id = ?1 AND (?2 = 0 OR kl.active = 1) AND (?3 IS NULL OR kl.list_id = ?3)
         ORDER BY kl.created_at, v.position`,
      )
      .bind(kidId, opts.activeOnly ? 1 : 0, opts.listId ?? null)
      .all<CardRow>()
  ).results;
  const states = (
    await db
      .prepare(
        'SELECT vocab_id, direction, algorithm, state, due_at, reps, lapses, first_seen_at, last_grade FROM card_state WHERE kid_id = ?',
      )
      .bind(kidId)
      .all<StateRow>()
  ).results;
  const byKey = new Map(states.map((s) => [`${s.vocab_id}|${s.direction}`, s]));
  return { rows, stateOf: (vocabId: string, d: Direction) => byKey.get(`${vocabId}|${d}`) };
};

const startOfToday = (t: number) => {
  const d = new Date(t);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
};

/**
 * Builds today's learning session for a kid: first every card that is due
 * (oldest first), then new words up to the kid's daily limit. A word learned
 * in both directions is introduced foreign→native first; the reverse
 * direction becomes "new" from the day after the first one was seen.
 */
export const buildSession = async (db: D1Database, kid: Kid, t = now(), listId?: string) => {
  const { rows, stateOf } = await loadKidCards(db, kid.id, { listId, activeOnly: !listId });
  const due: { card: SessionCard; dueAt: number }[] = [];
  const fresh: SessionCard[] = [];
  let introducedToday = 0;
  const today = startOfToday(t);
  for (const r of rows) {
    for (const d of directionsOf(r.list_direction)) {
      const s = stateOf(r.vocab_id, d);
      if (s) {
        if (s.first_seen_at >= today) introducedToday++;
        if (s.due_at <= t) due.push({ card: toCard(r, d, false), dueAt: s.due_at });
      } else if (d === 'to_native' || r.list_direction !== 'both' || (stateOf(r.vocab_id, 'to_native')?.first_seen_at ?? t) < today) {
        fresh.push(toCard(r, d, true));
      }
    }
  }
  due.sort((a, b) => a.dueAt - b.dueAt);
  const size = kid.session_size;
  const dueCards = due.slice(0, size).map((d) => d.card);
  const newBudget = Math.max(0, Math.min(kid.daily_new_limit - introducedToday, size - dueCards.length));
  const newCards = fresh.slice(0, newBudget);
  return {
    cards: [...dueCards, ...newCards],
    dueTotal: due.length,
    newAvailable: fresh.length,
    newToday: introducedToday,
  };
};

/** "Pauken" before a test: every word of one list, shuffled, regardless of
 * the schedule. Answers are logged as practice and do not move the schedule. */
export const buildCramSession = async (db: D1Database, kid: Kid, listId: string, direction?: ListDirection) => {
  const { rows } = await loadKidCards(db, kid.id, { listId, activeOnly: false });
  const cards = rows.flatMap((r) => directionsOf(direction ?? r.list_direction).map((d) => toCard(r, d, false)));
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
};

export type ReviewMode = 'learn' | 'practice' | 'test';

/** Records one answer. mode "learn" moves the card in the kid's scheduler;
 * "practice" (a repeat inside a session, or cramming) is only logged.
 * "test" (a written test, see below) moves the schedule like "learn" – a
 * written answer without any hint is at least as strong a recall – but stays
 * distinguishable in the log. */
export const recordReview = async (
  db: D1Database,
  kid: Kid,
  input: { vocabId: string; direction: Direction; grade: Grade; mode: ReviewMode },
  t = now(),
) => {
  const v = await getVocabInFamily(db, kid.family_id, input.vocabId);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare('INSERT INTO reviews (kid_id, vocab_id, direction, grade, mode, reviewed_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(kid.id, v.id, input.direction, input.grade, input.mode, t),
  ];
  let dueAt: number | null = null;
  if (input.mode !== 'practice') {
    const stored = await db
      .prepare('SELECT algorithm, state, first_seen_at FROM card_state WHERE kid_id = ? AND vocab_id = ? AND direction = ?')
      .bind(kid.id, v.id, input.direction)
      .first<{ algorithm: string; state: string; first_seen_at: number }>();
    const next = reviewCard(kid.algorithm, stored, input.grade, t);
    dueAt = next.dueAt;
    stmts.push(
      db
        .prepare(
          `INSERT INTO card_state (kid_id, vocab_id, direction, algorithm, state, due_at, reps, lapses, last_grade, last_reviewed_at, first_seen_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?9)
           ON CONFLICT(kid_id, vocab_id, direction) DO UPDATE SET
             algorithm = excluded.algorithm, state = excluded.state, due_at = excluded.due_at,
             reps = card_state.reps + 1, lapses = card_state.lapses + excluded.lapses,
             last_grade = excluded.last_grade, last_reviewed_at = excluded.last_reviewed_at`,
        )
        .bind(kid.id, v.id, input.direction, kid.algorithm, next.state, next.dueAt, input.grade === 'again' ? 1 : 0, input.grade, t),
    );
  }
  await db.batch(stmts);
  return { dueAt };
};

// ────────────────────────────────── progress ────────────────────────────────

export interface ListProgress {
  listId: string;
  name: string;
  foreignLang: string;
  direction: ListDirection;
  active: boolean;
  cards: number;
  seen: number;
  mastered: number;
  due: number;
}

export const kidProgress = async (db: D1Database, kid: Kid, t = now()) => {
  const assignments = await kidAssignments(db, kid.id);
  const { rows, stateOf } = await loadKidCards(db, kid.id, { activeOnly: false });
  const lists: ListProgress[] = assignments.map((a) => {
    const words = rows.filter((r) => r.list_id === a.list_id);
    const cards = words.flatMap((r) => directionsOf(a.direction).map((d) => stateOf(r.vocab_id, d)));
    const seen = cards.filter((s): s is StateRow => !!s);
    return {
      listId: a.list_id,
      name: a.name,
      foreignLang: a.foreign_lang,
      direction: a.direction,
      active: !!a.active,
      cards: cards.length,
      seen: seen.length,
      mastered: seen.filter((s) => masteryOf(s) >= 0.5).length,
      due: a.active ? seen.filter((s) => s.due_at <= t).length : 0,
    };
  });
  const days = (
    await db
      .prepare(
        `SELECT CAST(reviewed_at / ?2 AS INTEGER) AS day, COUNT(*) AS n,
                SUM(CASE WHEN grade = 'good' THEN 1 ELSE 0 END) AS good
         FROM reviews WHERE kid_id = ?1 AND reviewed_at >= ?3 GROUP BY day ORDER BY day DESC`,
      )
      .bind(kid.id, DAY, t - 60 * DAY)
      .all<{ day: number; n: number; good: number }>()
  ).results;
  const todayIdx = Math.floor(t / DAY);
  let streak = 0;
  const daySet = new Set(days.map((d) => d.day));
  for (let d = daySet.has(todayIdx) ? todayIdx : todayIdx - 1; daySet.has(d); d--) streak++;
  const today = days.find((d) => d.day === todayIdx);
  const hardest = (
    await db
      .prepare(
        `SELECT v.foreign_text, v.native_text, cs.direction, cs.lapses, cs.reps FROM card_state cs
         JOIN vocab v ON v.id = cs.vocab_id WHERE cs.kid_id = ? AND cs.lapses > 0
         ORDER BY cs.lapses DESC, cs.reps DESC LIMIT 10`,
      )
      .bind(kid.id)
      .all<{ foreign_text: string; native_text: string; direction: Direction; lapses: number; reps: number }>()
  ).results;
  return {
    lists,
    streak,
    reviewsToday: today?.n ?? 0,
    correctToday: today?.good ?? 0,
    last60Days: days,
    hardest,
  };
};

// ──────────────────────────────── written tests ───────────────────────────────

/** "Test schreiben": the kid writes the answers to ~8 prompts on paper and
 * photographs the sheet; Claude transcribes it (src/lib/transcribe.ts), the
 * app grades it, the kid may overrule each grade, then it is saved. */
export const TEST_SIZE = 8;

export interface TestItem {
  n: number;
  vocab_id: string;
  direction: Direction;
  prompt: string;
  expected: string;
  /** Language of the expected answer. */
  lang: string;
}
/** One answer as read from the photo. */
export interface ReadAnswer {
  number: number;
  text: string;
  legible: boolean;
}
export interface TestResult {
  n: number;
  /** What was read on the photo; null when the kid corrected the test herself. */
  read: string | null;
  legible: boolean | null;
  /** The app's grade for `read` (good or again; old tests may hold "hard"); null without photo. */
  auto: Grade | null;
  /** `read` matched exactly; false = counted right despite a small slip (the UI shows the spelling). */
  exact?: boolean;
  /** Final grade (the kid may overrule `auto`, since reading can go wrong). */
  grade: Grade;
}
export type TestSource = 'photo' | 'self';
export interface Test {
  id: string;
  kid_id: string;
  items: TestItem[];
  results: TestResult[] | null;
  source: TestSource | null;
  reads: number;
  score: number | null;
  total: number;
  created_at: number;
  finished_at: number | null;
}
type TestRow = Omit<Test, 'items' | 'results'> & { items: string; results: string | null };
const toTest = (r: TestRow): Test => ({ ...r, items: JSON.parse(r.items), results: r.results ? JSON.parse(r.results) : null });

export const GRADE_WORD: Record<Grade, string> = { good: 'richtig', hard: 'fast', again: 'falsch' };

/** Picks up to `size` words from the kid's active lists for a written test,
 * preferring words the kid has already seen (random among them), then any.
 * One item per word; for lists learned in both directions one direction is
 * chosen – a direction the kid has already seen if possible. */
export const createTest = async (db: D1Database, kid: Kid, t = now(), rand = Math.random, size = TEST_SIZE) => {
  const { rows, stateOf } = await loadKidCards(db, kid.id, { activeOnly: true });
  const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)];
  const shuffle = <T>(a: T[]) => {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const seen: { r: CardRow; d: Direction }[] = [];
  const unseen: { r: CardRow; d: Direction }[] = [];
  for (const r of rows) {
    const dirs = directionsOf(r.list_direction);
    const seenDirs = dirs.filter((d) => stateOf(r.vocab_id, d));
    if (seenDirs.length) seen.push({ r, d: pick(seenDirs) });
    // A new word is easier from the foreign side (that is also how learning introduces it).
    else unseen.push({ r, d: dirs[0] });
  }
  const chosen = shuffle([...shuffle(seen), ...shuffle(unseen)].slice(0, size));
  if (!chosen.length) throw new UserError('Dir wurden noch keine Vokabeln zugewiesen. Frag Mama oder Papa!');
  const items: TestItem[] = chosen.map(({ r, d }, i) => {
    const c = toCard(r, d, false);
    return { n: i + 1, vocab_id: r.vocab_id, direction: d, prompt: c.prompt, expected: c.answer, lang: c.answerLang };
  });
  const test: Test = {
    id: newId(),
    kid_id: kid.id,
    items,
    results: null,
    source: null,
    reads: 0,
    score: null,
    total: items.length,
    created_at: t,
    finished_at: null,
  };
  await db
    .prepare('INSERT INTO tests (id, kid_id, items, total, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(test.id, kid.id, JSON.stringify(items), test.total, t)
    .run();
  return test;
};

export const getTest = async (db: D1Database, familyId: string, id: string) => {
  const row = await db
    .prepare('SELECT t.* FROM tests t JOIN kids k ON k.id = t.kid_id WHERE t.id = ? AND k.family_id = ?')
    .bind(id, familyId)
    .first<TestRow>();
  if (!row) throw new UserError('Diesen Test gibt es nicht.');
  return toTest(row);
};

/** The kid's latest unfinished test from the last few hours, if any (so a
 * reload or a second tap does not throw away the sheet already written). */
export const openTest = async (db: D1Database, kid: Kid, t = now()) => {
  const row = await db
    .prepare('SELECT * FROM tests WHERE kid_id = ? AND finished_at IS NULL AND created_at > ? ORDER BY created_at DESC LIMIT 1')
    .bind(kid.id, t - 3 * 60 * 60 * 1000)
    .first<TestRow>();
  return row ? toTest(row) : null;
};

/** Compares what was read with the expected answers – the same fuzzy match
 * as for spoken answers: articles, accents and a small typo are forgiven
 * (right, with the correct spelling shown), anything else is wrong. Missing
 * or unreadable answers count as wrong; the kid can overrule that. */
export const gradeAnswers = (items: TestItem[], answers: ReadAnswer[]): TestResult[] =>
  items.map((it) => {
    const a = answers.find((x) => x.number === it.n);
    const text = a?.text.trim() ?? '';
    const j = a?.legible && text ? judgeAnswer([text], it.expected) : { correct: false, exact: false };
    const auto: Grade = j.correct ? 'good' : 'again';
    return { n: it.n, read: text, legible: a ? a.legible : false, auto, exact: j.exact, grade: auto };
  });

export const MAX_TEST_READS = 5;

/** Counts a photo before it is sent to be read; false once the test has used
 * up its attempts (every read is a paid API call) or is finished. */
export const claimTestRead = async (db: D1Database, test: Test) => {
  const r = await db
    .prepare('UPDATE tests SET reads = reads + 1 WHERE id = ? AND finished_at IS NULL AND reads < ?')
    .bind(test.id, MAX_TEST_READS)
    .run();
  return r.meta.changes > 0;
};

/** Keeps what was read from the photo until the kid presses "Fertig". */
export const saveTestReading = async (db: D1Database, test: Test, results: TestResult[]) => {
  await db
    .prepare("UPDATE tests SET results = ?, source = 'photo' WHERE id = ? AND finished_at IS NULL")
    .bind(JSON.stringify(results), test.id)
    .run();
};

/** Saves the final grades (one per item, in order) and feeds every answer
 * into the kid's schedule as a review with mode "test". Finishing twice is
 * harmless: the second call changes nothing. */
export const finishTest = async (
  db: D1Database,
  kid: Kid,
  test: Test,
  input: { grades: Grade[]; source: TestSource },
  t = now(),
) => {
  if (test.kid_id !== kid.id) throw new UserError('Dieser Test gehört einem anderen Kind.');
  if (input.grades.length !== test.items.length || !input.grades.every((g) => GRADES.includes(g)))
    throw new UserError('Bitte jede Antwort bewerten.');
  const read = input.source === 'photo' && test.source === 'photo' ? (test.results ?? []) : [];
  const results: TestResult[] = test.items.map((it, i) => {
    const r = read.find((x) => x.n === it.n);
    return { n: it.n, read: r?.read ?? null, legible: r?.legible ?? null, auto: r?.auto ?? null, exact: r?.exact, grade: input.grades[i] };
  });
  const score = results.filter((r) => r.grade === 'good').length;
  const claimed = await db
    .prepare('UPDATE tests SET results = ?, source = ?, score = ?, finished_at = ? WHERE id = ? AND finished_at IS NULL')
    .bind(JSON.stringify(results), input.source, score, t, test.id)
    .run();
  if (!claimed.meta.changes) {
    const done = await getTestOfKid(db, kid, test.id);
    return { score: done.score ?? 0, total: done.total, alreadyFinished: true };
  }
  for (const [i, it] of test.items.entries()) {
    try {
      await recordReview(db, kid, { vocabId: it.vocab_id, direction: it.direction, grade: input.grades[i], mode: 'test' }, t);
    } catch (e) {
      // The word was deleted meanwhile: the test result stays, the review is dropped.
      if (!(e instanceof UserError)) throw e;
    }
  }
  return { score, total: test.total, alreadyFinished: false };
};

const getTestOfKid = async (db: D1Database, kid: Kid, id: string) => {
  const row = await db.prepare('SELECT * FROM tests WHERE id = ? AND kid_id = ?').bind(id, kid.id).first<TestRow>();
  if (!row) throw new UserError('Diesen Test gibt es nicht.');
  return toTest(row);
};

/** Finished tests, newest first (parent area and MCP). */
export const kidTests = async (db: D1Database, kidId: string, limit = 20) =>
  (
    await db
      .prepare('SELECT * FROM tests WHERE kid_id = ? AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT ?')
      .bind(kidId, limit)
      .all<TestRow>()
  ).results.map(toTest);
