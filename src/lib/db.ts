import { newId } from './crypto';
import { type DistractorGenerator, type DistractorSet, cleanDistractors, listDistractors, MC_TO_GRADUATE, mcOptions } from './distractors';
import { berlinDate, daysBetween, examCoverage, examDueAt, type ExamItemState, examReadiness, isIsoDate, NO_NEW_BEFORE_EXAM_DAYS, type Readiness } from './exam';
import { ASKED, mixDirections, withIntros } from './directions';
import { languageName } from './langs';
import { judgeAnswer, type Verdict } from './match';
import { DEFAULT_ROUND_SIZE, MAX_ROUND_SIZE, newWordBudget, NEW_WORDS_PER_ROUND, type PackageSize, TODO_ROUNDS_PER_DAY, pickAvoiding, pickKnownRound, pickMcRound, roundCap, roundCounts, roundRobin, seededRand, type WordCandidate } from './packages';
import { type ExamIntroInput, examIntros, finalRequired, parseKeys, planSettings, updateRequired } from './day-record';
import { buildTodos, doneKey, sortTodos, TEST_WORDS, TODO_STYLES, type TodoExamInput, type TodoItem, type TodoLangInput } from './plan';
import { voiceFor } from './voices';
import { distractorJobs, enqueueSpeech, type JobQueue } from './tts-queue';
import {
  ALGORITHM,
  berlinDayStart,
  DAY,
  dayGrade,
  dayLevel,
  type Grade,
  type Level,
  masteryOf,
  NO_PROGRESS,
  progressOf,
  reviewCard,
  withAnswer,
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
  daily_new_limit: number;
  session_size: number;
  /** Unused (there is no direction choice any more); kept for older data. */
  practice_direction?: string | null;
  /** Settings of "Heute zu tun" (day-record.ts#planSettings): JSON arrays, NULL = all. */
  plan_langs?: string | null;
  plan_styles?: string | null;
}
export interface List {
  id: string;
  /** Owning family; for a class list the family that created it. */
  family_id: string;
  /** Set for a class list (owned by the class, see migrations/0006_classes.sql). */
  class_id: string | null;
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
/** A word with its tags (free text like "Seite 5", "Unit 1 · 8", "schwierig"). */
export interface TaggedVocab extends Vocab {
  tags: string[];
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
    // their own; it is dropped so they act in the family they were invited to.
    await moveUserToFamily(db, user.id, familyId, t);
    return 'added' as const;
  }
  await db
    .prepare('INSERT OR IGNORE INTO family_invites (family_id, email, created_at) VALUES (?, ?, ?)')
    .bind(familyId, e, t)
    .run();
  return 'invited' as const;
};

/** SQL for the user's (?1) families other than ?2 that are "empty": the user
 * is the only parent, there are no kids and no private lists. That is the
 * family auto-created at first login; it is dropped when the user joins
 * another family. */
const EMPTY_OTHER_FAMILIES = `SELECT m.family_id FROM family_members m WHERE m.user_id = ?1 AND m.family_id != ?2
  AND NOT EXISTS (SELECT 1 FROM kids k WHERE k.family_id = m.family_id)
  AND NOT EXISTS (SELECT 1 FROM lists l WHERE l.family_id = m.family_id AND l.class_id IS NULL)
  AND (SELECT COUNT(*) FROM family_members o WHERE o.family_id = m.family_id) = 1`;

/** Can the user switch to another family without losing anything? True when
 * their current family is empty (see above) or they have none. */
export const canLeaveFamily = async (db: D1Database, userId: string) => {
  const current = await familyOf(db, userId);
  if (!current) return true;
  const empty = await db
    .prepare(`SELECT 1 FROM (${EMPTY_OTHER_FAMILIES}) WHERE family_id = ?3`)
    .bind(userId, '', current.id)
    .first();
  return !!empty;
};

/** Adds the user to `familyId` and drops their empty other families. Class
 * memberships, class lists and class invites of a dropped family move along
 * to the new family (an admin role wins). */
export const moveUserToFamily = async (db: D1Database, userId: string, familyId: string, t = now()) => {
  await db.batch([
    db
      .prepare(
        `INSERT INTO class_members (class_id, family_id, role, created_at)
         SELECT class_id, ?2, role, created_at FROM class_members WHERE family_id IN (${EMPTY_OTHER_FAMILIES})
         ON CONFLICT(class_id, family_id) DO UPDATE SET
           role = CASE WHEN excluded.role = 'admin' THEN 'admin' ELSE class_members.role END`,
      )
      .bind(userId, familyId),
    db
      .prepare(`UPDATE lists SET family_id = ?2 WHERE class_id IS NOT NULL AND family_id IN (${EMPTY_OTHER_FAMILIES})`)
      .bind(userId, familyId),
    db
      .prepare(`UPDATE invite_links SET family_id = ?2 WHERE kind = 'class' AND family_id IN (${EMPTY_OTHER_FAMILIES})`)
      .bind(userId, familyId),
    db.prepare(`DELETE FROM families WHERE id IN (${EMPTY_OTHER_FAMILIES})`).bind(userId, familyId),
    db
      .prepare('INSERT OR IGNORE INTO family_members (family_id, user_id, created_at) VALUES (?, ?, ?)')
      .bind(familyId, userId, t),
  ]);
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

const KID_COLS = 'id, family_id, name, emoji, color, daily_new_limit, session_size, practice_direction, plan_langs, plan_styles';

export const listKids = async (db: D1Database, familyId: string) =>
  (
    await db
      .prepare(`SELECT ${KID_COLS} FROM kids WHERE family_id = ? ORDER BY created_at`)
      .bind(familyId)
      .all<Kid>()
  ).results;

/** A kid by id (no family check: for internal use with a known kid). */
export const kidById = async (db: D1Database, id: string) => {
  const kid = await db.prepare(`SELECT ${KID_COLS} FROM kids WHERE id = ?`).bind(id).first<Kid>();
  if (!kid) throw new UserError('Dieses Kind gibt es nicht.');
  return kid;
};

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
  daily_new_limit?: number;
  session_size?: number;
  /** Languages of "Heute zu tun" (codes); [] or null = all languages of the active lists. */
  plan_langs?: string[] | null;
  /** Task types of "Heute zu tun" (mc, written, oral); [] or null = all. */
  plan_styles?: string[] | null;
}

/** A settings list as stored on the kid: JSON array, or NULL for the default (all). */
const settingsJson = (v: string[] | null | undefined) => (v === undefined ? undefined : v && v.length ? JSON.stringify([...new Set(v)]) : null);

const validateKid = (k: KidInput) => {
  if (k.name !== undefined && !k.name.trim()) throw new UserError('Der Name darf nicht leer sein.');
  if (k.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(k.color))
    throw new UserError('Farbe bitte als #rrggbb angeben.');
  for (const key of ['daily_new_limit', 'session_size'] as const) {
    const v = k[key];
    if (v !== undefined && (!Number.isInteger(v) || v < 0 || v > 200))
      throw new UserError(`${key} muss eine ganze Zahl zwischen 0 und 200 sein.`);
  }
  for (const s of k.plan_styles ?? [])
    if (!(TODO_STYLES as readonly string[]).includes(s)) throw new UserError(`„${s}“ ist keine Aufgabenart (mc, written, oral).`);
  for (const l of k.plan_langs ?? []) normLang(l);
};
/** Answers per round: 1..MAX_ROUND_SIZE (bigger wishes are clamped, 0 = default). */
const clampRound = (n: number | undefined) => (n === undefined ? undefined : n < 1 ? DEFAULT_ROUND_SIZE : Math.min(n, MAX_ROUND_SIZE));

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
    daily_new_limit: input.daily_new_limit ?? 10,
    session_size: clampRound(input.session_size) ?? DEFAULT_ROUND_SIZE,
    plan_langs: null,
    plan_styles: null,
  };
  await db
    .prepare(
      `INSERT INTO kids (id, family_id, name, emoji, color, daily_new_limit, session_size, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(kid.id, familyId, kid.name, kid.emoji, kid.color, kid.daily_new_limit, kid.session_size, now())
    .run();
  return kid;
};

export const updateKid = async (db: D1Database, kid: Kid, patch: KidInput) => {
  validateKid(patch);
  const { plan_langs, plan_styles, ...rest } = { ...patch, session_size: clampRound(patch.session_size) };
  const next: Kid = {
    ...kid,
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
  } as Kid;
  const langs = settingsJson(plan_langs?.map((l) => normLang(l)));
  const styles = settingsJson(plan_styles);
  if (langs !== undefined) next.plan_langs = langs;
  if (styles !== undefined) next.plan_styles = styles;
  next.name = next.name.trim();
  await db
    .prepare(
      `UPDATE kids SET name = ?, emoji = ?, color = ?, daily_new_limit = ?, session_size = ?, plan_langs = ?, plan_styles = ?
       WHERE id = ?`,
    )
    .bind(next.name, next.emoji, next.color, next.daily_new_limit, next.session_size, next.plan_langs ?? null, next.plan_styles ?? null, kid.id)
    .run();
  return next;
};

export const deleteKid = (db: D1Database, kid: Kid) => db.prepare('DELETE FROM kids WHERE id = ?').bind(kid.id).run();

/** The kid's practice direction choice (start page): mixed | to_foreign | to_native. */
// ─────────────────────────────────── lists ──────────────────────────────────

export { LANGUAGES, languageName } from './langs';
const normLang = (code: string) => {
  const c = code.trim().toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(c))
    throw new UserError(`„${code}“ ist kein Sprachcode (z. B. en, fr, la).`);
  return c;
};

/**
 * Owner model shared by lists (and meant for other class-shareable things
 * such as exams): a row with `family_id` and a nullable `class_id`.
 * class_id NULL → private to family_id; otherwise owned by the class and
 * visible to all its member families. Returns a SQL condition for "visible to
 * the family bound as `famParam`" on the row alias `alias`.
 */
export const visibleToFamilySql = (alias: string, famParam: string) =>
  `((${alias}.class_id IS NULL AND ${alias}.family_id = ${famParam})
    OR ${alias}.class_id IN (SELECT cm.class_id FROM class_members cm WHERE cm.family_id = ${famParam}))`;

/** Owner check for a row of the owner model: the owning family may change a
 * private row; a class row (list, test) may be changed and deleted by every
 * member family of the class (no admin layer; changes are in audit_log). */
export const canModifyOwned = async (db: D1Database, familyId: string, row: { family_id: string; class_id: string | null }) => {
  if (!row.class_id) return row.family_id === familyId;
  const member = await db
    .prepare('SELECT 1 FROM class_members WHERE class_id = ? AND family_id = ?')
    .bind(row.class_id, familyId)
    .first();
  return !!member;
};

export const assertCanModifyList = async (db: D1Database, familyId: string, list: List) => {
  if (!(await canModifyOwned(db, familyId, list)))
    throw new UserError(
      list.class_id
        ? `„${list.name}“ ist eine Liste einer Klasse, in der eure Familie nicht (mehr) ist. Mit copy_list kannst du eine eigene Kopie anlegen.`
        : `„${list.name}“ gehört nicht eurer Familie.`,
    );
};

/** The family's own (private) lists. Class lists: see classLists in ./classes. */
export const listLists = async (db: D1Database, familyId: string) =>
  (
    await db
      .prepare(
        `SELECT l.*, (SELECT COUNT(*) FROM vocab v WHERE v.list_id = l.id) AS word_count
         FROM lists l WHERE l.family_id = ? AND l.class_id IS NULL ORDER BY l.foreign_lang, l.created_at`,
      )
      .bind(familyId)
      .all<ListWithCount>()
  ).results;

/** A list the family can see: its own, or one of a class it belongs to. By
 * name, the family's own list wins over a class list of the same name. */
export const findList = async (db: D1Database, familyId: string, ref: string): Promise<List> => {
  const list = await db
    .prepare(
      `SELECT l.* FROM lists l WHERE ${visibleToFamilySql('l', '?1')} AND (l.id = ?2 OR lower(l.name) = lower(?2))
       ORDER BY l.id = ?2 DESC, l.class_id IS NOT NULL, l.created_at LIMIT 1`,
    )
    .bind(familyId, ref.trim())
    .first<List>();
  if (!list) throw new UserError(`Keine Vokabelliste „${ref}“ in dieser Familie oder ihren Klassen.`);
  return list;
};

/** Is the name free among the family's own lists, or (classId) the class's lists? */
export const assertListNameFree = async (db: D1Database, familyId: string, classId: string | null, name: string) => {
  const dupe = await db
    .prepare(
      classId
        ? 'SELECT id FROM lists WHERE class_id = ?2 AND lower(name) = lower(?3)'
        : 'SELECT id FROM lists WHERE family_id = ?1 AND class_id IS NULL AND lower(name) = lower(?3)',
    )
    .bind(familyId, classId, name)
    .first();
  if (dupe) throw new UserError(`Es gibt schon eine Liste „${name}“${classId ? ' in dieser Klasse' : ''}.`);
};

/** Creates a family list, or with `class_id` a list of that class (the caller
 * checks the class membership, see createClassList in ./classes). */
export const createList = async (
  db: D1Database,
  familyId: string,
  input: { name: string; foreign_lang: string; native_lang?: string; class_id?: string | null },
) => {
  const name = input.name.trim();
  if (!name) throw new UserError('Die Liste braucht einen Namen.');
  const classId = input.class_id ?? null;
  await assertListNameFree(db, familyId, classId, name);
  const list: List = {
    id: newId(),
    family_id: familyId,
    class_id: classId,
    name,
    foreign_lang: normLang(input.foreign_lang),
    native_lang: normLang(input.native_lang ?? 'de'),
    created_at: now(),
  };
  await db
    .prepare('INSERT INTO lists (id, family_id, class_id, name, foreign_lang, native_lang, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(list.id, familyId, classId, list.name, list.foreign_lang, list.native_lang, list.created_at)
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

/** Deletes a list ("Heute zu tun" is computed live, so today's to-dos follow by themselves). */
export const deleteList = async (db: D1Database, list: List, _t = now()) => db.prepare('DELETE FROM lists WHERE id = ?').bind(list.id).run();

// ─────────────────────────────────── vocab ──────────────────────────────────

export const listVocab = async (db: D1Database, listId: string) =>
  (await db.prepare('SELECT * FROM vocab WHERE list_id = ? ORDER BY position, created_at').bind(listId).all<Vocab>())
    .results;

export interface VocabInput {
  foreign: string;
  native: string;
  example?: string | null;
  notes?: string | null;
  tags?: string[];
}

/** Tags are free text, unique per word ignoring case and surrounding blanks. */
export const tagKey = (tag: string) => tag.trim().replace(/\s+/g, ' ').toLowerCase();
const cleanTags = (tags: readonly string[] | undefined) => {
  const seen = new Map<string, string>();
  for (const t of tags ?? []) {
    const tag = t.trim().replace(/\s+/g, ' ');
    if (tag.length > 60) throw new UserError(`Tag zu lang: „${tag.slice(0, 60)}…“ (höchstens 60 Zeichen).`);
    if (tag && !seen.has(tagKey(tag))) seen.set(tagKey(tag), tag);
  }
  return [...seen.values()];
};
const tagStmts = (db: D1Database, vocabId: string, tags: string[]) =>
  tags.map((tag) =>
    db.prepare('INSERT OR IGNORE INTO vocab_tags (vocab_id, tag, tag_key) VALUES (?, ?, ?)').bind(vocabId, tag, tagKey(tag)),
  );

/** Adds words to a list, skipping exact duplicates already in it. */
export const addVocab = async (db: D1Database, list: List, items: VocabInput[]) => {
  const existing = await listVocab(db, list.id);
  const key = (f: string, n: string) => `${f.trim().toLowerCase()}\u0000${n.trim().toLowerCase()}`;
  const seen = new Set(existing.map((v) => key(v.foreign_text, v.native_text)));
  let position = existing.reduce((m, v) => Math.max(m, v.position), 0);
  const t = now();
  const added: Vocab[] = [];
  const addedTags = new Map<string, string[]>();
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
    const id = newId();
    addedTags.set(id, cleanTags(it.tags));
    added.push({
      id,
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
  await batchChunks(db, added.flatMap((v) => tagStmts(db, v.id, addedTags.get(v.id)!)));
  return { added: added.map((v) => ({ ...v, tags: addedTags.get(v.id)! })), skipped };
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

/** A word the family can see (own lists and lists of its classes). */
export const getVocabInFamily = async (db: D1Database, familyId: string, vocabId: string) => {
  const v = await db
    .prepare(`SELECT v.* FROM vocab v JOIN lists l ON l.id = v.list_id WHERE v.id = ?2 AND ${visibleToFamilySql('l', '?1')}`)
    .bind(familyId, vocabId)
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

/** Like getVocabInFamily, but only words the family may change (see canModifyOwned). */
export const getVocabToModify = async (db: D1Database, familyId: string, vocabId: string) => {
  const v = await getVocabInFamily(db, familyId, vocabId);
  const list = (await db.prepare('SELECT * FROM lists WHERE id = ?').bind(v.list_id).first<List>())!;
  await assertCanModifyList(db, familyId, list);
  return v;
};

export const updateVocab = async (
  db: D1Database,
  familyId: string,
  vocabId: string,
  patch: Partial<VocabInput>,
) => {
  const v = await getVocabToModify(db, familyId, vocabId);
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
  if (patch.tags !== undefined) {
    // Replaces the word's tags.
    await db.batch([db.prepare('DELETE FROM vocab_tags WHERE vocab_id = ?').bind(v.id), ...tagStmts(db, v.id, cleanTags(patch.tags))]);
  }
  return next;
};

/** The words of a list with their tags, in list order; optionally only words with one of `tags`. */
export const listTaggedVocab = async (db: D1Database, listId: string, tags?: string[]): Promise<TaggedVocab[]> => {
  const [words, rows] = await Promise.all([
    listVocab(db, listId),
    db
      .prepare('SELECT vt.vocab_id, vt.tag FROM vocab_tags vt JOIN vocab v ON v.id = vt.vocab_id WHERE v.list_id = ? ORDER BY vt.rowid')
      .bind(listId)
      .all<{ vocab_id: string; tag: string }>(),
  ]);
  const byWord = new Map<string, string[]>();
  for (const r of rows.results) byWord.set(r.vocab_id, [...(byWord.get(r.vocab_id) ?? []), r.tag]);
  const tagged = words.map((w) => ({ ...w, tags: byWord.get(w.id) ?? [] }));
  const want = (tags ?? []).map(tagKey).filter(Boolean);
  return want.length ? tagged.filter((w) => w.tags.some((t) => want.includes(tagKey(t)))) : tagged;
};

/** Tags of a list with word counts, in order of first use. */
export const listTags = async (db: D1Database, listId: string) => {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const w of await listTaggedVocab(db, listId))
    for (const t of w.tags) {
      const c = counts.get(tagKey(t)) ?? { tag: t, count: 0 };
      c.count++;
      counts.set(tagKey(t), c);
    }
  return [...counts.values()];
};

/** Adds and/or removes tags on several words of a list (ids or foreign/native text). */
export const tagVocab = async (
  db: D1Database,
  list: List,
  input: { words: string[]; add?: string[]; remove?: string[] },
) => {
  const all = await listVocab(db, list.id);
  const norm = (x: string) => x.trim().toLowerCase();
  const missing: string[] = [];
  const found = new Map<string, Vocab>();
  for (const w of input.words) {
    const m = all.find((v) => v.id === w.trim() || norm(v.foreign_text) === norm(w) || norm(v.native_text) === norm(w));
    if (m) found.set(m.id, m);
    else missing.push(`„${w}“`);
  }
  if (missing.length) throw new UserError(`Nicht in „${list.name}“ gefunden: ${missing.join(', ')}. Bitte mit list_vocab prüfen.`);
  const add = cleanTags(input.add);
  const remove = cleanTags(input.remove).map(tagKey);
  if (!add.length && !remove.length) throw new UserError('Bitte Tags zum Hinzufügen (add) oder Entfernen (remove) angeben.');
  await batchChunks(db, [
    ...[...found.values()].flatMap((v) =>
      remove.map((k) => db.prepare('DELETE FROM vocab_tags WHERE vocab_id = ? AND tag_key = ?').bind(v.id, k)),
    ),
    ...[...found.values()].flatMap((v) => tagStmts(db, v.id, add)),
  ]);
  return { words: [...found.values()], add, remove };
};

export const deleteVocab = async (db: D1Database, familyId: string, ids: string[]) => {
  const found = await Promise.all(ids.map((id) => getVocabToModify(db, familyId, id)));
  await db.batch(found.map((v) => db.prepare('DELETE FROM vocab WHERE id = ?').bind(v.id)));
  return found;
};

// ──────────────────────────────── assignments ───────────────────────────────

/** Assigns a list to a kid (or re-activates it). There is no direction any
 * more (only native → foreign); the parameter is accepted and ignored for
 * older callers. */
export const assignList = async (db: D1Database, kid: Kid, list: List, _direction?: ListDirection, t = now()) =>
  db
    .prepare(
      `INSERT INTO kid_lists (kid_id, list_id, direction, active, created_at) VALUES (?, ?, 'to_foreign', 1, ?)
       ON CONFLICT(kid_id, list_id) DO UPDATE SET active = 1`,
    )
    .bind(kid.id, list.id, t)
    .run();

export const unassignList = async (db: D1Database, kid: Kid, list: List, _t = now()) =>
  db.prepare('DELETE FROM kid_lists WHERE kid_id = ? AND list_id = ?').bind(kid.id, list.id).run();

export const setAssignmentActive = async (db: D1Database, kid: Kid, list: List, active: boolean, _t = now()) =>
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

/** Which of the family's kids learn a list (read-only view for the parent
 * area). Scoped to the family: other families' kids on a class list stay hidden. */
export const listAssignments = async (db: D1Database, listId: string, familyId: string) =>
  (
    await db
      .prepare(
        `SELECT kl.kid_id, kl.list_id, kl.direction, kl.active, k.name, k.emoji, k.color
         FROM kid_lists kl JOIN kids k ON k.id = kl.kid_id WHERE kl.list_id = ? AND k.family_id = ? ORDER BY k.created_at`,
      )
      .bind(listId, familyId)
      .all<Assignment & { name: string; emoji: string; color: string }>()
  ).results;

// ───────────────────────────────── learning ─────────────────────────────────

export interface CardRow {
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
  /** When the list was assigned to the kid (newest first for new words). */
  assigned_at?: number;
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
  last_reviewed_at: number | null;
  last_seen_at: number | null;
  good_days: number;
  last_good_day: string | null;
}

/** The level of a stored card (dayLevel: by days with right answers). */
const levelOfRow = (s: Pick<StateRow, 'last_grade' | 'good_days'> | null | undefined): Level =>
  s ? dayLevel({ last: (s.last_grade as Grade | null) ?? 'again', goodDays: s.good_days }) : 'new';

/** One question as the tablet shows it. */
export interface SessionCard {
  vocabId: string;
  direction: Direction;
  listId: string;
  listName: string;
  prompt: string;
  answer: string;
  promptLang: string;
  answerLang: string;
  example: string | null;
  notes: string | null;
  isNew: boolean;
  /** Not due, asked to fill the round ("Extra-Runde" badge only; answered like any other card). */
  extra?: boolean;
  /** Receptive introduction of a new word that this round then asks
   * productively; answered as "practice" (only logged). */
  intro?: boolean;
  /** Multiple choice (distractors.ts): the options, the answer among them. */
  mc?: string[];
  /** Asked as practice (a known word in a multiple-choice round, the words of a
   * finished written test): logged, does not touch the schedule. */
  practice?: boolean;
}

export const toCard = (r: CardRow, direction: Direction, isNew: boolean): SessionCard =>
  direction === 'to_native'
    ? {
        vocabId: r.vocab_id,
        direction,
        listId: r.list_id,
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
        listId: r.list_id,
        listName: r.list_name,
        prompt: r.native_text,
        answer: r.foreign_text,
        promptLang: r.native_lang,
        answerLang: r.foreign_lang,
        example: r.example,
        notes: r.notes,
        isNew,
      };

/** Only native → foreign is asked (plan section A); stored list directions are ignored. */
const directionsOf = (_d: ListDirection): Direction[] => [ASKED];

/** The kid's card states. Words of an upcoming exam get the compressed
 * exam interval applied to due_at (see examDueAt in exam.ts). */
const loadStates = async (db: D1Database, kid: Kid, t: number) => {
  const [states, examWords] = await Promise.all([
    db
      .prepare(
        `SELECT vocab_id, direction, algorithm, state, due_at, reps, lapses, first_seen_at, last_grade, last_reviewed_at, last_seen_at, good_days, last_good_day
         FROM card_state WHERE kid_id = ?`,
      )
      .bind(kid.id)
      .all<StateRow>(),
    db
      .prepare(
        `SELECT ev.vocab_id, MIN(e.date) AS date FROM exam_vocab ev JOIN exams e ON e.id = ev.exam_id
         WHERE ${examForKidSql('e', '?1')} AND e.date >= ?2 GROUP BY ev.vocab_id`,
      )
      .bind(kid.id, berlinDate(t))
      .all<{ vocab_id: string; date: string }>(),
  ]);
  // A test asks native → foreign (whatever older tests stored as direction).
  const examDate = new Map(examWords.results.map((w) => [`${w.vocab_id}|${ASKED}`, w.date]));
  const byKey = new Map(
    states.results.map((s) => {
      const key = `${s.vocab_id}|${s.direction}`;
      const date = examDate.get(key);
      return [key, date ? { ...s, due_at: examDueAt(s.due_at, s.last_reviewed_at, date) } : s];
    }),
  );
  return (vocabId: string, d: Direction) => byKey.get(`${vocabId}|${d}`);
};

const loadKidCards = async (db: D1Database, kid: Kid, opts: { listId?: string; activeOnly: boolean; t?: number }) => {
  const rows = (
    await db
      .prepare(
        `SELECT v.id AS vocab_id, v.list_id, l.name AS list_name, v.foreign_text, v.native_text, v.example, v.notes,
                l.foreign_lang, l.native_lang, kl.direction AS list_direction, v.position, l.created_at AS list_created,
                kl.created_at AS assigned_at
         FROM kid_lists kl JOIN lists l ON l.id = kl.list_id JOIN vocab v ON v.list_id = l.id
         WHERE kl.kid_id = ?1 AND (?2 = 0 OR kl.active = 1) AND (?3 IS NULL OR kl.list_id = ?3)
         ORDER BY kl.created_at DESC, kl.list_id, v.position`,
      )
      .bind(kid.id, opts.activeOnly ? 1 : 0, opts.listId ?? null)
      .all<CardRow>()
  ).results;
  return { rows, stateOf: await loadStates(db, kid, opts.t ?? now()) };
};

/** The words of an exam (whether or not their list is assigned), one row per
 * word, asked native → foreign (older tests may have stored other directions). */
const loadExamRows = async (db: D1Database, examId: string) =>
  (
    await db
      .prepare(
        `SELECT DISTINCT v.id AS vocab_id, v.list_id, l.name AS list_name, v.foreign_text, v.native_text, v.example, v.notes,
                l.foreign_lang, l.native_lang, 'to_foreign' AS list_direction, v.position, l.created_at AS list_created
         FROM exam_vocab ev JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE ev.exam_id = ? ORDER BY l.created_at, v.position`,
      )
      .bind(examId)
      .all<CardRow & { list_direction: Direction }>()
  ).results;

/** Start of the kid's day (Germany). */
const startOfToday = berlinDayStart;

/** The three modes (plan section B). */
export type RoundMode = 'mc' | 'oral' | 'written';

export interface PackageOptions {
  /** Multiple choice ("neue Wörter") or oral; the written test is built by createTest. */
  mode: Exclude<RoundMode, 'written'>;
  /** Explicitly chosen package size; null/undefined = the kid's round size. */
  size?: PackageSize | null;
  /** Only this list (also when paused). */
  listId?: string;
  /** Only lists of this foreign language (without list/lang: the first language with known/new words). */
  lang?: string;
  /** Only words with this tag. */
  tag?: string;
  /** Multiple choice of exactly these words, as practice (after a written test). */
  words?: string[];
  /** Words to leave out where possible (in another of today's to-dos, wordsInTodaysTodos). */
  avoid?: ReadonlySet<string>;
}

/** An upcoming test of the kid with its words (one language or several). */
interface UpcomingExam {
  exam: Exam;
  daysLeft: number;
  rows: (CardRow & { list_direction: Direction })[];
}

const upcomingExams = async (db: D1Database, kid: Kid, t: number): Promise<UpcomingExam[]> => {
  const today = berlinDate(t);
  const exams = (
    await db.prepare(`SELECT * FROM exams e WHERE ${examForKidSql('e', '?1')} AND e.date >= ?2 ORDER BY e.date`).bind(kid.id, today).all<Exam>()
  ).results;
  return Promise.all(exams.map(async (exam) => ({ exam, daysLeft: daysBetween(today, exam.date), rows: await loadExamRows(db, exam.id) })));
};

/**
 * Words past the multiple-choice phase ("known", asked freely):
 *  - a free-recall answer native → foreign (written, oral, photo – also older
 *    answers), or the last MC_TO_GRADUATE multiple-choice answers in a row
 *    right (in-round repeats and practice answers do not count);
 *  - learned in the old flow (Levin's decision): any earlier right answer that
 *    was not multiple choice (any direction, also practice), or a card state
 *    with repetitions from before multiple choice (the other direction, or
 *    native → foreign without any MC answer).
 */
export const knownWords = async (db: D1Database, kidId: string, ids: string[]) => {
  const json = JSON.stringify([...new Set(ids)]);
  if (!ids.length) return new Set<string>();
  const [free, mc, old] = await Promise.all([
    db
      .prepare(
        `SELECT DISTINCT vocab_id FROM reviews WHERE kid_id = ? AND COALESCE(style, 'written') != 'mc'
         AND ((direction = 'to_foreign' AND mode != 'practice') OR grade != 'again') AND vocab_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(kidId, json)
      .all<{ vocab_id: string }>(),
    db
      .prepare(
        `SELECT vocab_id, grade FROM reviews WHERE kid_id = ? AND direction = 'to_foreign' AND mode != 'practice' AND style = 'mc'
         AND vocab_id IN (SELECT value FROM json_each(?)) ORDER BY reviewed_at, id`,
      )
      .bind(kidId, json)
      .all<{ vocab_id: string; grade: string }>(),
    db
      .prepare(
        `SELECT DISTINCT c.vocab_id FROM card_state c WHERE c.kid_id = ?1 AND c.reps > 0 AND c.vocab_id IN (SELECT value FROM json_each(?2))
         AND (c.direction != 'to_foreign' OR NOT EXISTS (SELECT 1 FROM reviews r WHERE r.kid_id = ?1 AND r.vocab_id = c.vocab_id AND r.style = 'mc'))`,
      )
      .bind(kidId, json)
      .all<{ vocab_id: string }>(),
  ]);
  const out = new Set([...free.results, ...old.results].map((r) => r.vocab_id));
  const streak = new Map<string, number>();
  for (const r of mc.results) streak.set(r.vocab_id, r.grade === 'again' ? 0 : (streak.get(r.vocab_id) ?? 0) + 1);
  for (const [id, n] of streak) if (n >= MC_TO_GRADUATE) out.add(id);
  return out;
};

/**
 * The candidates of a round: the kid's words of one language (plus the words
 * of its upcoming tests, assigned or not), one native → foreign card each,
 * with what the selection rules need (packages.ts).
 */
export const loadWordCandidates = async (
  db: D1Database,
  kid: Kid,
  opts: { listId?: string; lang?: string; tag?: string } = {},
  t = now(),
) => {
  let { rows } = await loadKidCards(db, kid, { listId: opts.listId, activeOnly: !opts.listId, t });
  const [stateOf, exams, tagged] = await Promise.all([
    loadStates(db, kid, t),
    upcomingExams(db, kid, t),
    opts.tag
      ? db
          .prepare('SELECT vocab_id FROM vocab_tags WHERE tag_key = ?')
          .bind(tagKey(opts.tag))
          .all<{ vocab_id: string }>()
          .then((r) => new Set(r.results.map((x) => x.vocab_id)))
      : Promise.resolve(null),
  ]);
  // Multiple-choice options may come from all words of the language (also outside the tag).
  const allRows = rows;
  if (tagged) rows = rows.filter((r) => tagged.has(r.vocab_id));
  const examRows = opts.listId || opts.tag ? [] : exams.flatMap((e) => e.rows);
  // One language per round: the asked one, else the first assigned (or the soonest test's).
  const langs = [...new Set([...rows, ...examRows].map((r) => r.foreign_lang))];
  const lang = opts.lang && langs.includes(opts.lang) ? opts.lang : opts.lang && !opts.listId ? null : (langs[0] ?? null);
  const byWord = new Map<string, CardRow>();
  for (const r of [...rows, ...examRows]) if (r.foreign_lang === lang && !byWord.has(r.vocab_id)) byWord.set(r.vocab_id, r);
  const ids = [...byWord.keys()];
  const known = await knownWords(db, kid.id, ids);
  const examDays = new Map<string, number>();
  for (const e of exams) for (const r of e.rows) if (!examDays.has(r.vocab_id)) examDays.set(r.vocab_id, e.daysLeft);
  const seen = (id: string) => !!(stateOf(id, 'to_foreign') || stateOf(id, 'to_native'));
  const cands: WordCandidate<SessionCard>[] = [...byWord.values()].map((r) => {
    const s = stateOf(r.vocab_id, ASKED);
    const isNew = !seen(r.vocab_id);
    return {
      card: toCard(r, ASKED, !s),
      vocabId: r.vocab_id,
      listId: r.list_id,
      isNew,
      known: known.has(r.vocab_id),
      due: !!s && s.due_at <= t,
      dueAt: s?.due_at ?? Infinity,
      lastGrade: (s?.last_grade as Grade | null) ?? null,
      lastSeenAt: s?.last_seen_at ?? s?.last_reviewed_at ?? null,
      mastery: s ? masteryOf(s) : 0,
      examDays: examDays.get(r.vocab_id) ?? null,
      secure: levelOfRow(s) === 'secure',
    };
  });
  // New words round-robin from the lists (newest assigned list first, see loadKidCards).
  const order = new Map(roundRobin([...byWord.values()], (r) => r.list_id).map((r, i) => [r.vocab_id, i]));
  cands.sort((a, b) => order.get(a.vocabId)! - order.get(b.vocabId)!);
  const pool = [...byWord.values(), ...allRows.filter((r) => r.foreign_lang === lang && !byWord.has(r.vocab_id))];
  return { lang, langs, cands, byWord, pool, exams: exams.filter((e) => e.rows.some((r) => r.foreign_lang === lang)), seen };
};

/** New words a day and language (kids.daily_new_limit, default DEFAULT_NEW_PER_DAY). */
export const DEFAULT_NEW_PER_DAY = 10;
export const newWordsPerDay = (kid: Pick<Kid, 'daily_new_limit'>) => (Number.isInteger(kid.daily_new_limit) ? kid.daily_new_limit : DEFAULT_NEW_PER_DAY);

/** Words of a language the kid met for the first time on t's German day (first answer today). */
export const newWordsOnDay = async (db: D1Database, kidId: string, lang: string, t = now()) => {
  const start = berlinDayStart(t);
  return (
    (
      await db
        .prepare(
          `SELECT COUNT(DISTINCT r.vocab_id) AS n FROM reviews r JOIN vocab v ON v.id = r.vocab_id JOIN lists l ON l.id = v.list_id
           WHERE r.kid_id = ?1 AND l.foreign_lang = ?2 AND r.reviewed_at >= ?3
             AND NOT EXISTS (SELECT 1 FROM reviews p WHERE p.kid_id = ?1 AND p.vocab_id = r.vocab_id AND p.reviewed_at < ?3)`,
        )
        .bind(kidId, lang, start)
        .first<{ n: number }>()
    )?.n ?? 0
  );
};

/**
 * Builds a round (rules in packages.ts): multiple choice (new words and words
 * still in the MC phase, with a "Kennenlernen" card for new words) or oral
 * (known words, native → foreign). Words of upcoming tests of the language
 * take their share; never more cards than the round has tasks.
 */
export const buildPackage = async (db: D1Database, kid: Kid, opts: PackageOptions, t = now()) => {
  const ctx = await loadWordCandidates(db, kid, { listId: opts.listId, lang: opts.lang, tag: opts.tag }, t);
  const n = roundCap(opts.size ?? null, kid.session_size);
  const pick = { now: t, todayStart: startOfToday(t), rng: seededRand(`round|${kid.id}|${t}`) };
  let cards: SessionCard[];
  let mcMissing: string[] = [];
  if (opts.mode === 'mc') {
    let picks: { cand: WordCandidate<SessionCard>; practice: boolean }[];
    if (opts.words) {
      const want = new Set(opts.words);
      picks = ctx.cands.filter((c) => want.has(c.vocabId)).map((cand) => ({ cand, practice: true }));
    } else {
      // Test words due to be introduced now (spread over the days before the test, day-record.ts).
      const introduce = ctx.lang
        ? examIntros(
            ctx.lang,
            ctx.exams.map((e) => ({
              id: e.exam.id,
              name: e.exam.name,
              date: e.exam.date,
              daysLeft: e.daysLeft,
              unintroduced: e.rows.filter((r) => !ctx.seen(r.vocab_id)).map((r) => ({ lang: r.foreign_lang, id: r.vocab_id })),
            })),
          ).flatMap((e) => e.introduce)
        : [];
      const examSoon = ctx.exams.some((e) => e.daysLeft <= NO_NEW_BEFORE_EXAM_DAYS);
      // New words of the normal vocabulary: per round, and per day and language (kids.daily_new_limit).
      const left = ctx.lang ? Math.max(0, newWordsPerDay(kid) - (await newWordsOnDay(db, kid.id, ctx.lang, t))) : 0;
      const mcOpts = { ...pick, introduce, newBudget: Math.min(left, newWordBudget({ examSoon })), maxNew: left };
      // Avoiding today's other to-dos only if the other words fill the round (the new-word budget is per round).
      const others = opts.avoid?.size ? pickMcRound(ctx.cands.filter((c) => !opts.avoid!.has(c.vocabId)), n, mcOpts) : [];
      picks = others.length >= n ? others : pickMcRound(ctx.cands, n, mcOpts);
    }
    const chosen = picks.map((p) => (p.practice ? { ...p.cand.card, practice: true } : p.cand.card));
    const withIntro = withIntros(chosen, ctx.seen, (c) => toCard(ctx.byWord.get(c.vocabId)!, 'to_native', true));
    const mc = await withMultipleChoice(db, withIntro, t, ctx.pool);
    mcMissing = mc.missing;
    // A word without enough options cannot be asked here (no self-check): left out, with its introduction.
    const asked = new Set(mc.cards.filter((c) => !c.intro && c.mc).map((c) => c.vocabId));
    cards = mixDirections(mc.cards.filter((c) => asked.has(c.vocabId)));
  } else {
    // Filled with new words when too few are known: those are met first ("Kennenlernen").
    const chosen = pickAvoiding(ctx.cands, n, opts.avoid, (cs, k) => pickKnownRound(cs, k, pick), (c) => c.vocabId).map((c) => c.card);
    cards = mixDirections(withIntros(chosen, ctx.seen, (c) => toCard(ctx.byWord.get(c.vocabId)!, 'to_native', true)));
  }
  const examIds = new Set(ctx.exams.flatMap((e) => e.rows.map((r) => r.vocab_id)));
  const next = ctx.exams[0] ?? null;
  return {
    cards,
    /** Tasks: the questions (a "Kennenlernen" card is no task). */
    tasks: cards.filter((c) => !c.intro).length,
    lang: ctx.lang,
    langs: ctx.langs,
    /** The nearest upcoming test of the language (feedback after the round). */
    exam: next?.exam ?? null,
    examDaysLeft: next?.daysLeft ?? null,
    /** Test words in this round. */
    examWords: cards.filter((c) => !c.intro && examIds.has(c.vocabId)).length,
    /** Words of MC cards without stored distractors yet (the page enqueues them). */
    mcMissing,
  };
};

// ─────────────────────────────── multiple choice ───────────────────────────────

interface DistractorRow {
  vocab_id: string;
  foreign_text: string;
  native_text: string;
  to_foreign: string;
  to_native: string;
  source: 'claude' | 'parent' | 'pending';
  updated_at: number;
}

const distractorRows = async (db: D1Database, ids: string[]) =>
  new Map(
    (
      await db
        .prepare('SELECT * FROM vocab_distractors WHERE vocab_id IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify([...new Set(ids)]))
        .all<DistractorRow>()
    ).results.map((r) => [r.vocab_id, r]),
  );

/** Stored distractors that fit the word as it is now (not pending, not made for an older text). */
const validDistractors = (row: DistractorRow | undefined, v: { foreign_text: string; native_text: string }): DistractorSet | null => {
  if (!row || row.source === 'pending' || row.foreign_text !== v.foreign_text || row.native_text !== v.native_text) return null;
  const parse = (s: string) => {
    try {
      return JSON.parse(s) as unknown[];
    } catch {
      return [];
    }
  };
  return { toForeign: cleanDistractors(parse(row.to_foreign), v.foreign_text), toNative: cleanDistractors(parse(row.to_native), v.native_text) };
};

/** Adds the multiple-choice options to every question of a multiple-choice
 * round. Options: stored distractors (Claude or parents), else other words of
 * the same list, else of the language (`pool`). */
const withMultipleChoice = async (db: D1Database, cards: SessionCard[], t: number, pool: CardRow[]) => {
  const asked = cards.filter((c) => !c.intro);
  if (!asked.length) return { cards, missing: [] as string[] };
  const stored = await distractorRows(
    db,
    asked.map((c) => c.vocabId),
  );
  const missing = new Set<string>();
  const day = berlinDate(t);
  const out = cards.map((c) => {
    if (c.intro) return c;
    const word = pool.find((v) => v.vocab_id === c.vocabId);
    if (!word) return c;
    const valid = validDistractors(stored.get(c.vocabId), word);
    if (!valid) missing.add(c.vocabId);
    const side = c.direction === 'to_foreign' ? 'foreign' : 'native';
    const sameList = pool.filter((v) => v.list_id === c.listId);
    const options = mcOptions(
      c.answer,
      (c.direction === 'to_foreign' ? valid?.toForeign : valid?.toNative) ?? [],
      [...listDistractors(word, sameList, side), ...listDistractors(word, pool, side)],
      seededRand(`${c.vocabId}|${c.direction}|${day}`),
    );
    return options ? { ...c, mc: options } : c;
  });
  return { cards: out, missing: [...missing] };
};

/** Stores distractors for a word (made by Claude or given by the parents). */
export const saveDistractors = (db: D1Database, v: { id: string; foreign_text: string; native_text: string }, set: Partial<DistractorSet>, source: 'claude' | 'parent', t = now()) =>
  db
    .prepare(
      `INSERT INTO vocab_distractors (vocab_id, foreign_text, native_text, to_foreign, to_native, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(vocab_id) DO UPDATE SET foreign_text = excluded.foreign_text, native_text = excluded.native_text,
         to_foreign = excluded.to_foreign, to_native = excluded.to_native, source = excluded.source, updated_at = excluded.updated_at`,
    )
    .bind(
      v.id,
      v.foreign_text,
      v.native_text,
      JSON.stringify(cleanDistractors(set.toForeign, v.foreign_text)),
      JSON.stringify(cleanDistractors(set.toNative, v.native_text)),
      source,
      t,
    )
    .run();

/** Words that need distractors made: none stored, stale, or pending for over a day. Marks them pending. */
export const markDistractorsNeeded = async (db: D1Database, ids: string[], t = now()) => {
  if (!ids.length) return [];
  const [words, rows] = await Promise.all([
    db
      .prepare('SELECT id, foreign_text, native_text FROM vocab WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify([...new Set(ids)]))
      .all<{ id: string; foreign_text: string; native_text: string }>()
      .then((r) => r.results),
    distractorRows(db, ids),
  ]);
  const need = words.filter((v) => {
    const row = rows.get(v.id);
    if (!row) return true;
    const changed = row.foreign_text !== v.foreign_text || row.native_text !== v.native_text;
    // A pending job is not enqueued again for a day – unless the word changed meanwhile.
    return changed || (row.source === 'pending' && row.updated_at < t - DAY);
  });
  // Pending rows carry the texts they were enqueued for (stored ones stay unused while pending).
  const stmt = db.prepare(
    `INSERT INTO vocab_distractors (vocab_id, foreign_text, native_text, source, updated_at) VALUES (?, ?, ?, 'pending', ?)
     ON CONFLICT(vocab_id) DO UPDATE SET foreign_text = excluded.foreign_text, native_text = excluded.native_text,
       source = 'pending', updated_at = excluded.updated_at`,
  );
  for (let i = 0; i < need.length; i += 50) await db.batch(need.slice(i, i + 50).map((v) => stmt.bind(v.id, v.foreign_text, v.native_text, t)));
  return need.map((v) => v.id);
};

/** Backfill: words of the kid's active lists without any distractors (at most `limit`). */
export const kidWordsWithoutDistractors = async (db: D1Database, kid: Kid, limit = 200) =>
  (
    await db
      .prepare(
        `SELECT v.id FROM kid_lists kl JOIN vocab v ON v.list_id = kl.list_id
         WHERE kl.kid_id = ? AND kl.active = 1 AND NOT EXISTS (SELECT 1 FROM vocab_distractors d WHERE d.vocab_id = v.id) LIMIT ?`,
      )
      .bind(kid.id, limit)
      .all<{ id: string }>()
  ).results.map((r) => r.id);

/** Queue job: makes and stores the distractors of one word (unless parents
 * gave fitting ones) and queues their read-aloud clips (MC options). */
export const makeDistractors = async (
  db: D1Database,
  generate: DistractorGenerator,
  vocabId: string,
  t = now(),
  speechQueue: JobQueue | null = null,
): Promise<'made' | 'skipped'> => {
  const v = await db
    .prepare(
      `SELECT v.id, v.list_id, v.foreign_text, v.native_text, v.example, v.notes, l.foreign_lang, l.native_lang
       FROM vocab v JOIN lists l ON l.id = v.list_id WHERE v.id = ?`,
    )
    .bind(vocabId)
    .first<Vocab & { foreign_lang: string; native_lang: string }>();
  if (!v) return 'skipped';
  const row = (await distractorRows(db, [v.id])).get(v.id);
  if (row && row.source !== 'pending' && validDistractors(row, v)) return 'skipped';
  const context = (
    await db.prepare('SELECT foreign_text, native_text FROM vocab WHERE list_id = ? AND id != ? ORDER BY position LIMIT 30').bind(v.list_id, v.id).all<{ foreign_text: string; native_text: string }>()
  ).results;
  const set = await generate({
    foreign: v.foreign_text,
    native: v.native_text,
    foreignLang: v.foreign_lang,
    nativeLang: v.native_lang,
    example: v.example,
    notes: v.notes,
    context,
  });
  await saveDistractors(db, v, set, 'claude', t);
  await enqueueSpeech(speechQueue, distractorJobs({ toForeign: cleanDistractors(set.toForeign, v.foreign_text), toNative: cleanDistractors(set.toNative, v.native_text) }, v));
  return 'made';
};

/** A round of the kid's round size (default: oral). */
export const buildSession = (db: D1Database, kid: Kid, t = now(), opts: PackageOptions = { mode: 'oral' }) => buildPackage(db, kid, opts, t);

/** reviews.mode, kept for the history: "learn" (a graded answer of a
 * round), "test" (a photographed written test), "practice" (an in-round
 * repeat or a "Kennenlernen" card), "extra" (older data and older clients:
 * a graded answer to a card that was not due – now the same as "learn"). */
export type ReviewMode = 'learn' | 'practice' | 'test' | 'extra';
/** How an answer was given (reviews.style): multiple choice, spoken and
 * checked by speech recognition, or in a photographed test – all checked by
 * the app. "written" (on paper, self-checked) is from older rounds only. */
export type PracticeStyle = 'written' | 'oral' | 'photo' | 'mc';
export const PRACTICE_STYLES: readonly PracticeStyle[] = ['written', 'oral', 'photo', 'mc'];

/**
 * Records one answer. One rule (audit §1.1): every graded answer – the first
 * answer of a card in a round, due or not, and every photographed test answer
 * – moves the card: an FSRS review with the real elapsed time (reviewCard: on
 * the day the card is met only a learning step, the first real review is on
 * a later day), its latest grade, its days with right answers (levels and test
 * readiness, srs/days.ts) and when it was last seen. So a word just answered
 * moves back and the next round brings other words.
 * "practice" (the end repeat "Zum Schluss nochmal", a "Kennenlernen" card) is
 * logged and only updates last_seen_at.
 */
export const recordReview = async (
  db: D1Database,
  kid: Kid,
  input: { vocabId: string; direction: Direction; grade: Grade; mode: ReviewMode; style?: PracticeStyle | null; clientId?: string | null },
  t = now(),
): Promise<{ dueAt: number | null; duplicate?: true }> => {
  const v = await getVocabInFamily(db, kid.family_id, input.vocabId);
  const style = input.style ?? (input.mode === 'test' ? 'photo' : null);
  const clientId = input.clientId ?? null;
  // Sent twice (offline sync, a lost reply): stored once (migration 0024).
  const isDuplicate = async () =>
    !!clientId && !!(await db.prepare('SELECT 1 FROM reviews WHERE kid_id = ? AND client_id = ?').bind(kid.id, clientId).first());
  if (await isDuplicate()) return { dueAt: null, duplicate: true };
  const stmts: D1PreparedStatement[] = [
    db
      .prepare('INSERT INTO reviews (kid_id, vocab_id, direction, grade, mode, style, reviewed_at, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(kid.id, v.id, input.direction, input.grade, input.mode, style, t, clientId),
  ];
  let dueAt: number | null = null;
  if (input.mode === 'practice') {
    stmts.push(
      db
        .prepare('UPDATE card_state SET last_seen_at = MAX(COALESCE(last_seen_at, 0), ?) WHERE kid_id = ? AND vocab_id = ? AND direction = ?')
        .bind(t, kid.id, v.id, input.direction),
    );
  } else {
    const stored = await db
      .prepare('SELECT algorithm, state, first_seen_at, last_grade, good_days, last_good_day FROM card_state WHERE kid_id = ? AND vocab_id = ? AND direction = ?')
      .bind(kid.id, v.id, input.direction)
      .first<{ algorithm: string; state: string; first_seen_at: number; last_grade: Grade | null; good_days: number; last_good_day: string | null }>();
    const next = reviewCard(stored, input.grade, t, stored?.first_seen_at ?? null);
    // "Fast richtig" of free recall counts as right for the days and levels (FSRS still gets "Hard").
    const counted = dayGrade(input.grade, style);
    const days = withAnswer(
      stored
        ? { last: stored.last_grade, introDay: berlinDate(stored.first_seen_at), goodDays: stored.good_days, lastGoodDay: stored.last_good_day }
        : NO_PROGRESS,
      counted,
      t,
    );
    dueAt = next.dueAt;
    stmts.push(
      db
        .prepare(
          `INSERT INTO card_state (kid_id, vocab_id, direction, algorithm, state, due_at, reps, lapses, last_grade, last_reviewed_at, first_seen_at,
                                   last_seen_at, good_days, last_good_day)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?9, ?9, ?10, ?11)
           ON CONFLICT(kid_id, vocab_id, direction) DO UPDATE SET
             algorithm = excluded.algorithm, state = excluded.state, due_at = excluded.due_at,
             reps = card_state.reps + 1, lapses = card_state.lapses + excluded.lapses,
             last_grade = excluded.last_grade, last_reviewed_at = excluded.last_reviewed_at,
             last_seen_at = MAX(COALESCE(card_state.last_seen_at, 0), excluded.last_seen_at),
             good_days = excluded.good_days, last_good_day = excluded.last_good_day`,
        )
        .bind(kid.id, v.id, input.direction, ALGORITHM, next.state, next.dueAt, input.grade === 'again' ? 1 : 0, counted, t, days.goodDays, days.lastGoodDay),
    );
  }
  try {
    // One batch = one transaction: a second copy arriving at the same time fails on the unique index as a whole.
    await db.batch(stmts);
  } catch (e) {
    if (await isDuplicate()) return { dueAt: null, duplicate: true };
    throw e;
  }
  return { dueAt };
};

// ────────────────────────────────── progress ────────────────────────────────

export interface ListProgress {
  listId: string;
  name: string;
  foreignLang: string;
  direction: ListDirection;
  active: boolean;
  /** Words in the list. */
  words: number;
  /** Cards (word × direction) – what the scheduler and the new-word limit count. */
  cards: number;
  /** Words asked at least once (in some direction). */
  seen: number;
  /** Words that sit ("Sitzt"). */
  mastered: number;
  /** Words per level (wordLevel): Noch nicht dran / Wird geübt / Fast sicher / Sitzt. */
  levels: Record<Level, number>;
  /** Cards never asked yet (they come within the daily new-word limit). */
  newCards: number;
  /** Words with at least one direction due now. */
  due: number;
}

const LEVEL_RANK: Record<Level, number> = { new: 0, learning: 1, almost: 2, secure: 3 };
/** The level of a word asked in one or two directions: its weakest direction
 * (a word only sits when it sits both ways). A word asked in one direction
 * but not yet in the other counts as "Wird geübt", not "Noch nicht dran". */
export const wordLevel = (dirs: Level[]): Level => {
  const min = dirs.reduce<Level>((a, b) => (LEVEL_RANK[b] < LEVEL_RANK[a] ? b : a), 'secure');
  return min === 'new' && dirs.some((d) => d !== 'new') ? 'learning' : min;
};

/** When all words are "dran": the to-dos bring up to NEW_WORDS_PER_ROUND new
 * words per round, TODO_ROUNDS_PER_DAY rounds per language and day (no daily
 * limit; extra rounds bring more). Counted in words. Assumes the kid does the
 * to-dos every day (and no test pauses new words). */
export const newWordsPace = (lists: ListProgress[], perDayLimit = DEFAULT_NEW_PER_DAY) => {
  const active = lists.filter((l) => l.active);
  const newWords = active.reduce((n, l) => n + l.levels.new, 0);
  const langs = Math.max(1, new Set(active.filter((l) => l.levels.new > 0).map((l) => l.foreignLang)).size);
  const perDay = Math.min(perDayLimit, NEW_WORDS_PER_ROUND * TODO_ROUNDS_PER_DAY);
  if (!newWords || perDay <= 0) return { newWords, wordsPerDay: 0, days: 0 };
  return {
    newWords,
    /** New words per day with the daily to-dos (all languages together). */
    wordsPerDay: perDay * langs,
    days: Math.max(...[...new Set(active.map((l) => l.foreignLang))].map((lang) =>
      Math.ceil(active.filter((l) => l.foreignLang === lang).reduce((n, l) => n + l.levels.new, 0) / perDay))),
  };
};

export const kidProgress = async (db: D1Database, kid: Kid, t = now()) => {
  const assignments = await kidAssignments(db, kid.id);
  const { rows, stateOf } = await loadKidCards(db, kid, { activeOnly: false, t });
  const lists: ListProgress[] = assignments.map((a) => {
    const words = rows.filter((r) => r.list_id === a.list_id);
    const levels: Record<Level, number> = { new: 0, learning: 0, almost: 0, secure: 0 };
    let cards = 0;
    let newCards = 0;
    let seen = 0;
    let due = 0;
    for (const r of words) {
      const states = directionsOf(a.direction).map((d) => stateOf(r.vocab_id, d));
      cards += states.length;
      newCards += states.filter((s) => !s).length;
      if (states.some((s) => s)) seen++;
      if (a.active && states.some((s) => s && s.due_at <= t)) due++;
      levels[wordLevel(states.map(levelOfRow))]++;
    }
    return {
      listId: a.list_id,
      name: a.name,
      foreignLang: a.foreign_lang,
      direction: a.direction,
      active: !!a.active,
      words: words.length,
      cards,
      seen,
      mastered: levels.secure,
      levels,
      newCards,
      due,
    };
  });
  // Per German calendar day (hours are whole in every time zone offset of Germany).
  const hours = (
    await db
      .prepare(
        `SELECT CAST(reviewed_at / 3600000 AS INTEGER) AS h, COUNT(*) AS n,
                SUM(CASE WHEN grade = 'good' THEN 1 ELSE 0 END) AS good
         FROM reviews WHERE kid_id = ?1 AND reviewed_at >= ?2 GROUP BY h`,
      )
      .bind(kid.id, t - 60 * DAY)
      .all<{ h: number; n: number; good: number }>()
  ).results;
  const perDay = new Map<string, { day: string; n: number; good: number }>();
  for (const r of hours) {
    const day = berlinDate(r.h * 3_600_000 + 1_800_000);
    const d = perDay.get(day) ?? { day, n: 0, good: 0 };
    d.n += r.n;
    d.good += r.good;
    perDay.set(day, d);
  }
  const days = [...perDay.values()].sort((a, b) => b.day.localeCompare(a.day));
  // The streak ("Serie") is not here: it lives in gamification (streakOf / kidStreak).
  // "Heute": graded answers of the German day (no in-round repeats).
  const today = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN grade = 'good' THEN 1 ELSE 0 END), 0) AS good
       FROM reviews WHERE kid_id = ? AND reviewed_at >= ? AND reviewed_at <= ? AND mode != 'practice'`,
    )
    .bind(kid.id, startOfToday(t), t)
    .first<{ n: number; good: number }>();
  const hardest = (
    await db
      .prepare(
        `SELECT v.foreign_text, v.native_text, cs.direction, cs.lapses, cs.reps FROM card_state cs
         JOIN vocab v ON v.id = cs.vocab_id WHERE cs.kid_id = ? AND cs.lapses > 0 AND cs.direction NOT LIKE 'conj:%'
         ORDER BY cs.lapses DESC, cs.reps DESC LIMIT 10`,
      )
      .bind(kid.id)
      .all<{ foreign_text: string; native_text: string; direction: Direction; lapses: number; reps: number }>()
  ).results;
  return {
    lists,
    reviewsToday: today?.n ?? 0,
    correctToday: today?.good ?? 0,
    last60Days: days,
    hardest,
  };
};

// ──────────────────────────────── written tests ───────────────────────────────

/** The written test ("schriftlicher Test", plan section B): up to TEST_WORDS
 * words the kid should know (past the multiple-choice phase, due first, test
 * words of the next days first), all on one screen. The kid writes the
 * answers on paper and takes one photo; Claude transcribes it
 * (src/lib/transcribe.ts), the app checks every answer (match.ts): richtig,
 * fast richtig (correction shown, FSRS "Hard") or falsch (FSRS "Again"). */
export const TEST_SIZE = TEST_WORDS;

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
  /** The text is a correctly spelled real word of the language (transcribe.ts). */
  realWord?: boolean;
}
export interface TestResult {
  n: number;
  /** What was read on the photo; null when nothing was read (older self-corrected tests). */
  read: string | null;
  legible: boolean | null;
  /** The app's grade for `read`: good (richtig), hard (fast richtig), again (falsch). */
  auto: Grade | null;
  /** `read` matched exactly; false = "fast richtig" (the UI shows the spelling). */
  exact?: boolean;
  /** Why fast richtig / falsch ("Der Artikel ist „la“."). */
  note?: string | null;
  /** Final grade (the kid may correct a misreading). */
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
  /** Older "Probetest" tests on the words of an exam. */
  exam_id: string | null;
}
type TestRow = Omit<Test, 'items' | 'results'> & { items: string; results: string | null };
const toTest = (r: TestRow): Test => ({ ...r, items: JSON.parse(r.items), results: r.results ? JSON.parse(r.results) : null });

export const GRADE_WORD: Record<Grade, string> = { good: 'richtig', hard: 'fast richtig', again: 'falsch' };

/** Starts a written test in one language (`lang`; default: the first assigned). */
export const createTest = async (db: D1Database, kid: Kid, opts: { lang?: string; n?: number; avoid?: ReadonlySet<string> } = {}, t = now()) => {
  const ctx = await loadWordCandidates(db, kid, { lang: opts.lang }, t);
  const n = Math.max(1, Math.min(MAX_ROUND_SIZE, opts.n ?? TEST_WORDS));
  // Known words first, filled with recently seen and then new words (pickKnownRound).
  const pick = { now: t, todayStart: startOfToday(t), rng: seededRand(`test|${kid.id}|${t}`) };
  const picked = pickAvoiding(ctx.cands, n, opts.avoid, (cs, k) => pickKnownRound(cs, k, pick), (c) => c.vocabId);
  if (!picked.length) throw new UserError('In dieser Sprache gibt es noch keine Wörter für einen Test.');
  const items: TestItem[] = picked.map(({ card: c }, i) => ({ n: i + 1, vocab_id: c.vocabId, direction: c.direction, prompt: c.prompt, expected: c.answer, lang: c.answerLang }));
  const test: Test = { id: newId(), kid_id: kid.id, items, results: null, source: null, reads: 0, score: null, total: items.length, created_at: t, finished_at: null, exam_id: null };
  await db.prepare('INSERT INTO tests (id, kid_id, items, total, created_at, exam_id) VALUES (?, ?, ?, ?, ?, NULL)').bind(test.id, kid.id, JSON.stringify(items), test.total, t).run();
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

/** The kid's latest unfinished test of today (optionally in one language),
 * so a reload or a second tap the same day goes on with the sheet already
 * written ("angefangen"); a test of an earlier day is not resumed. */
export const openTest = async (db: D1Database, kid: Kid, t = now(), lang?: string) => {
  const rows = (
    await db
      .prepare('SELECT * FROM tests WHERE kid_id = ? AND finished_at IS NULL AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT 20')
      .bind(kid.id, berlinDayStart(t))
      .all<TestRow>()
  ).results.map(toTest);
  return rows.find((r) => !lang || r.items[0]?.lang === lang) ?? null;
};

/** The written test of a to-do: today's open one of the language, else a new
 * one (two taps at once: both end up with the same one, the other is removed). */
export const todaysTest = async (db: D1Database, kid: Kid, lang?: string, t = now()) => {
  const open = await openTest(db, kid, t, lang);
  if (open) return open;
  const made = await createTest(db, kid, { lang, avoid: lang ? await wordsInTodaysTodos(db, kid, lang, t) : undefined }, t);
  const first = await openTest(db, kid, t, made.items[0]?.lang);
  if (first && first.id !== made.id) {
    await db.prepare('DELETE FROM tests WHERE id = ? AND finished_at IS NULL').bind(made.id).run();
    return first;
  }
  return made;
};

const VERDICT_GRADE: Record<Verdict, Grade> = { exact: 'good', close: 'hard', wrong: 'again' };

/** Checks what was read against the expected answers (match.ts): richtig,
 * fast richtig (a typo or accents; not when the reading is another real word
 * – the reader says so, and other words of the test count as real words) or
 * falsch. Missing or unreadable answers are wrong. */
export const gradeAnswers = (items: TestItem[], answers: ReadAnswer[], otherWords: readonly string[] = []): TestResult[] => {
  const words = new Set([...items.map((it) => it.expected), ...otherWords].map((w) => w.trim().toLowerCase()));
  return items.map((it) => {
    const a = answers.find((x) => x.number === it.n);
    const text = a?.text.trim() ?? '';
    const j =
      a?.legible && text
        ? judgeAnswer([text], it.expected, {
            lang: it.lang,
            realWord: (r) => !!a.realWord || (words.has(r.trim().toLowerCase()) && r.trim().toLowerCase() !== it.expected.trim().toLowerCase()),
          })
        : null;
    const auto: Grade = j ? VERDICT_GRADE[j.verdict] : 'again';
    return { n: it.n, read: text, legible: a ? a.legible : false, auto, exact: j?.exact ?? false, note: j?.note ?? null, grade: auto };
  });
};

export const MAX_TEST_READS = 5;

/** Reserves a photo before it is sent to be read; false once the test has used
 * up its attempts or is finished. Reserving first keeps parallel uploads
 * within the limit; a read that fails gives its photo back (releaseTestRead). */
export const claimTestRead = async (db: D1Database, test: Test) => {
  const r = await db
    .prepare('UPDATE tests SET reads = reads + 1 WHERE id = ? AND finished_at IS NULL AND reads < ?')
    .bind(test.id, MAX_TEST_READS)
    .run();
  return r.meta.changes > 0;
};

/** Gives back a photo reserved by claimTestRead whose read produced no grading. */
export const releaseTestRead = async (db: D1Database, test: Test) => {
  await db.prepare('UPDATE tests SET reads = reads - 1 WHERE id = ? AND reads > 0').bind(test.id).run();
};

/** Reads one photo of the sheet: null when the test has no photos left.
 * Only a photo that ends in a grading counts against MAX_TEST_READS; when
 * reading fails (service error, unreadable photo) the photo is given back
 * and the error is passed on. */
export const readTestSheet = async (db: D1Database, test: Test, read: () => Promise<ReadAnswer[]>) => {
  if (!(await claimTestRead(db, test))) return null;
  try {
    const results = gradeAnswers(test.items, await read());
    await saveTestReading(db, test, results);
    return results;
  } catch (e) {
    await releaseTestRead(db, test);
    throw e;
  }
};

/** Keeps what was read from the photo until the kid presses "Fertig". */
export const saveTestReading = async (db: D1Database, test: Test, results: TestResult[]) => {
  await db
    .prepare("UPDATE tests SET results = ?, source = 'photo' WHERE id = ? AND finished_at IS NULL")
    .bind(JSON.stringify(results), test.id)
    .run();
};

/**
 * Saves the app's grades of the read sheet and feeds every answer into the schedule as a review with mode
 * "test" (fast richtig = "Hard"). The test is the written round of "Heute zu
 * tun" in its language when at least half of the answers were written
 * (roundCounts). Finishing twice is harmless: the second call changes nothing.
 */
export const finishTest = async (db: D1Database, kid: Kid, test: Test, _input: { grades?: Grade[]; source?: TestSource } = {}, t = now()) => {
  if (test.kid_id !== kid.id) throw new UserError('Dieser Test gehört einem anderen Kind.');
  if (test.source !== 'photo' || !test.results) throw new UserError('Mach erst ein Foto von deinem Zettel.');
  const read = test.results;
  // The app's grades of the read sheet count (no self-correction: a misreading is photographed again).
  const results: TestResult[] = test.items.map((it) => {
    const r = read.find((x) => x.n === it.n);
    return { n: it.n, read: r?.read ?? null, legible: r?.legible ?? null, auto: r?.auto ?? null, exact: r?.exact, note: r?.note ?? null, grade: r?.auto ?? 'again' };
  });
  const grades = results.map((r) => r.grade);
  const score = results.filter((r) => r.grade !== 'again').length;
  const claimed = await db
    .prepare("UPDATE tests SET results = ?, source = 'photo', score = ?, finished_at = ? WHERE id = ? AND finished_at IS NULL")
    .bind(JSON.stringify(results), score, t, test.id)
    .run();
  if (!claimed.meta.changes) {
    const done = await getTestOfKid(db, kid, test.id);
    return { score: done.score ?? 0, total: done.total, alreadyFinished: true, counted: false };
  }
  for (const [i, it] of test.items.entries()) {
    try {
      await recordReview(db, kid, { vocabId: it.vocab_id, direction: it.direction, grade: grades[i], mode: 'test', style: 'photo' }, t);
    } catch (e) {
      // The word was deleted meanwhile: the test result stays, the review is dropped.
      if (!(e instanceof UserError)) throw e;
    }
  }
  // The written round of the day: at least half of the answers written down.
  const answered = results.filter((r) => r.read && r.read.trim()).length;
  const lang = test.items[0]?.lang ?? null;
  const counted = !!lang && roundCounts(answered, test.items.length);
  if (counted) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO rounds (id, kid_id, mode, cards, first_try_good, started_at, finished_at, list_id, exam_id, lang, style)
         VALUES (?, ?, 'test', ?, ?, ?, ?, NULL, NULL, ?, 'written')`,
      )
      .bind(`test-${test.id}`, kid.id, test.items.length, score, test.created_at, t, lang)
      .run();
    await markRoundDone(db, kid, doneKey(lang!, 'written'), t);
  }
  return { score, total: test.total, alreadyFinished: false, counted, wrong: test.items.filter((_, i) => grades[i] === 'again').map((it) => it.vocab_id) };
};

const getTestOfKid = async (db: D1Database, kid: Kid, id: string) => {
  const row = await db.prepare('SELECT * FROM tests WHERE id = ? AND kid_id = ?').bind(id, kid.id).first<TestRow>();
  if (!row) throw new UserError('Diesen Test gibt es nicht.');
  return toTest(row);
};

/** Words answered wrong in a finished test of the kid (the practice round after it). */
export const testWrongWords = async (db: D1Database, kid: Kid, id: string) => {
  const test = await getTestOfKid(db, kid, id);
  if (!test.finished_at || !test.results) return { test, words: [] as string[] };
  const wrong = new Set(test.results.filter((r) => r.grade === 'again').map((r) => r.n));
  return { test, words: test.items.filter((it) => wrong.has(it.n)).map((it) => it.vocab_id) };
};

/** Finished tests, newest first (parent area and MCP). */
export const kidTests = async (db: D1Database, kidId: string, limit = 20) =>
  (
    await db
      .prepare('SELECT * FROM tests WHERE kid_id = ? AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT ?')
      .bind(kidId, limit)
      .all<TestRow>()
  ).results.map(toTest);

// ─────────────────────────────── exams (Vokabeltests) ───────────────────────────────

/** A Vokabeltest at school, set by the parents (MCP) as a goal for one kid. */
export interface Exam {
  id: string;
  /** The family that entered it (owner model, see visibleToFamilySql). */
  family_id: string;
  /** The class whose test it is (then kid_id is null: every kid who has its list assigned, see examForKidSql), else null. */
  class_id: string | null;
  /** The kid it is for (family test), null for a class test. */
  kid_id: string | null;
  name: string;
  /** Exam day, YYYY-MM-DD (German calendar day). */
  date: string;
  created_at: number;
}

/** Exams that apply to a kid: the family's tests for this kid and the class
 * tests (of a class the kid's family is in) whose words come from a list the
 * kid has assigned (also paused) – a class test does not concern kids who do
 * not learn its list. Tests the parents hid for this kid (exam_hidden) are
 * left out unless includeHidden. `kidParam` is bound to the kid's id. */
export const examForKidSql = (alias: string, kidParam: string, opts: { includeHidden?: boolean } = {}) =>
  `((${alias}.kid_id = ${kidParam} OR (${alias}.kid_id IS NULL AND ${alias}.class_id IN (
      SELECT cmk.class_id FROM class_members cmk JOIN kids kk ON kk.family_id = cmk.family_id WHERE kk.id = ${kidParam}) AND EXISTS (
      SELECT 1 FROM exam_vocab evk JOIN vocab vk ON vk.id = evk.vocab_id
      JOIN kid_lists klk ON klk.list_id = vk.list_id AND klk.kid_id = ${kidParam}
      WHERE evk.exam_id = ${alias}.id)))${
    opts.includeHidden ? '' : ` AND NOT EXISTS (SELECT 1 FROM exam_hidden eh WHERE eh.exam_id = ${alias}.id AND eh.kid_id = ${kidParam})`
  })`;

/** Hides a test for one kid (or shows it again): a hidden test is left out of
 * the kid's rounds, plan, to-dos and start page (examForKidSql). */
export const setExamHidden = async (db: D1Database, kid: Kid, exam: Exam, hidden: boolean, t = now()) => {
  if (hidden)
    await db.prepare('INSERT OR IGNORE INTO exam_hidden (kid_id, exam_id, created_at) VALUES (?, ?, ?)').bind(kid.id, exam.id, t).run();
  else await db.prepare('DELETE FROM exam_hidden WHERE kid_id = ? AND exam_id = ?').bind(kid.id, exam.id).run();
};

export const isExamHidden = async (db: D1Database, kidId: string, examId: string) =>
  !!(await db.prepare('SELECT 1 FROM exam_hidden WHERE kid_id = ? AND exam_id = ?').bind(kidId, examId).first());

/** Which words: a whole list, or – combinable – the words with any of some
 * tags plus explicit words (id, foreign or native text), minus words with an
 * excluded tag; a range of positions (1 = first word as list_vocab shows it)
 * narrows the list first. Always asked Deutsch → Fremdsprache (`direction`
 * is ignored, kept for older callers). */
export interface ExamSelection {
  list: string;
  from?: number;
  to?: number;
  /** Words with any of these tags (case-insensitive). */
  tags?: string[];
  /** Leave out words with any of these tags (explicit words are kept). */
  excludeTags?: string[];
  words?: string[];
  direction?: ListDirection;
}

export const getExamOfKid = async (db: D1Database, kid: Kid, id: string) => {
  const exam = await db.prepare(`SELECT * FROM exams e WHERE e.id = ?2 AND ${examForKidSql('e', '?1')}`).bind(kid.id, id).first<Exam>();
  if (!exam) throw new UserError('Diesen Vokabeltest gibt es nicht.');
  return exam;
};

/** Look an exam up by id or (case-insensitive) name among the tests the
 * family can see (its own and its classes'), optionally those of one kid. */
export const findExam = async (db: D1Database, familyId: string, ref: string, kidId?: string) => {
  const rows = (
    await db
      .prepare(
        `SELECT e.* FROM exams e
         WHERE ${visibleToFamilySql('e', '?1')} AND (e.id = ?2 OR lower(e.name) = lower(?2)) AND (?3 IS NULL OR ${examForKidSql('e', '?3')})
         ORDER BY e.date DESC`,
      )
      .bind(familyId, ref.trim(), kidId ?? null)
      .all<Exam>()
  ).results;
  const byId = rows.find((e) => e.id === ref.trim());
  if (byId) return byId;
  if (!rows.length) throw new UserError(`Kein Vokabeltest „${ref}“. Die Tests zeigt list_exams.`);
  if (rows.length > 1) throw new UserError(`Mehrere Vokabeltests heißen „${ref}“ – bitte die ID angeben (siehe list_exams).`);
  return rows[0];
};

/** Class tests may be changed by every member family of the class. */
export const assertCanModifyExam = async (db: D1Database, familyId: string, exam: Exam) => {
  if (!(await canModifyOwned(db, familyId, exam)))
    throw new UserError(`„${exam.name}“ ist ein Vokabeltest einer Klasse, in der eure Familie nicht (mehr) ist.`);
};

const resolveExamWords = async (db: D1Database, familyId: string, kid: Kid | null, sel: ExamSelection) => {
  const list = await findList(db, familyId, sel.list);
  const all = await listTaggedVocab(db, list.id);
  let chosen = all;
  if (sel.from != null || sel.to != null) {
    const from = sel.from ?? 1;
    const to = sel.to ?? all.length;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > all.length)
      throw new UserError(`Bereich ${from}–${to} passt nicht: „${list.name}“ hat ${all.length} Wörter (Nummern 1–${all.length}, siehe list_vocab).`);
    chosen = all.slice(from - 1, to);
  }
  const norm = (x: string) => x.trim().toLowerCase();
  const hasTag = (v: TaggedVocab, keys: string[]) => v.tags.some((t) => keys.includes(tagKey(t)));
  const tags = (sel.tags ?? []).map(tagKey).filter(Boolean);
  const exclude = (sel.excludeTags ?? []).map(tagKey).filter(Boolean);
  const missing: string[] = [];
  const explicit = new Set<string>();
  for (const w of sel.words ?? []) {
    const m = chosen.find((v) => v.id === w.trim() || norm(v.foreign_text) === norm(w) || norm(v.native_text) === norm(w));
    if (m) explicit.add(m.id);
    else missing.push(`„${w}“`);
  }
  for (const t of [...tags, ...exclude]) if (!all.some((v) => hasTag(v, [t]))) missing.push(`Tag „${t}“`);
  if (missing.length) throw new UserError(`Nicht in „${list.name}“ gefunden: ${missing.join(', ')}. Bitte mit list_vocab / list_tags prüfen.`);
  const base = tags.length || explicit.size ? chosen.filter((v) => hasTag(v, tags)) : chosen;
  chosen = chosen.filter((v) => explicit.has(v.id) || (base.includes(v) && !hasTag(v, exclude)));
  if (!chosen.length) throw new UserError(all.length ? `Diese Auswahl enthält keine Wörter aus „${list.name}“.` : `„${list.name}“ hat noch keine Wörter.`);
  const assigned = kid
    ? await db
        .prepare('SELECT direction FROM kid_lists WHERE kid_id = ? AND list_id = ?')
        .bind(kid.id, list.id)
        .first<{ direction: ListDirection }>()
    : null;
  // A test asks native → foreign (plan section A); a given direction is ignored.
  const direction: ListDirection = 'to_foreign';
  return { list, vocab: chosen, direction, assigned: !!assigned };
};

const examVocabStmts = (db: D1Database, examId: string, sel: { vocab: Vocab[] }) =>
  sel.vocab.map((v) => db.prepare('INSERT OR IGNORE INTO exam_vocab (exam_id, vocab_id, direction) VALUES (?, ?, ?)').bind(examId, v.id, ASKED));

const batchChunks = async (db: D1Database, stmts: D1PreparedStatement[]) => {
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
};

const validDate = (date: string) => {
  if (!isIsoDate(date.trim())) throw new UserError(`„${date}“ ist kein Datum. Bitte als JJJJ-MM-TT angeben, z. B. 2026-12-11.`);
  return date.trim();
};

/**
 * Enters a test: for one kid of the family (`kid`, classId null), or – with
 * `classId` (the caller checks membership) – for the class (every kid who
 * has the test's list assigned; `kid` then only picks the default direction).
 */
export const createExam = async (
  db: D1Database,
  familyId: string,
  kid: Kid | null,
  input: { name: string; date: string; classId?: string | null } & ExamSelection,
  t = now(),
) => {
  const name = input.name.trim();
  if (!name) throw new UserError('Der Test braucht einen Namen.');
  const classId = input.classId ?? null;
  if (!classId && !kid) throw new UserError('Bitte angeben, für welches Kind der Test ist (oder für welche Klasse).');
  const exam: Exam = {
    id: newId(),
    family_id: familyId,
    class_id: classId,
    kid_id: classId ? null : kid!.id,
    name,
    date: validDate(input.date),
    created_at: t,
  };
  const sel = await resolveExamWords(db, familyId, kid, input);
  if (classId && sel.list.class_id !== classId)
    throw new UserError(`„${sel.list.name}“ ist keine Liste dieser Klasse. Ein Klassentest braucht eine Klassenliste (share_list), sonst family_only=true.`);
  await db
    .prepare('INSERT INTO exams (id, family_id, class_id, kid_id, name, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(exam.id, exam.family_id, exam.class_id, exam.kid_id, exam.name, exam.date, exam.created_at)
    .run();
  await batchChunks(db, examVocabStmts(db, exam.id, sel));
  return { exam, ...sel };
};

export const updateExam = async (
  db: D1Database,
  familyId: string,
  exam: Exam,
  patch: { name?: string; date?: string; selection?: ExamSelection; add?: boolean },
) => {
  await assertCanModifyExam(db, familyId, exam);
  const next: Exam = {
    ...exam,
    name: patch.name?.trim() || exam.name,
    date: patch.date ? validDate(patch.date) : exam.date,
  };
  let sel: Awaited<ReturnType<typeof resolveExamWords>> | null = null;
  if (patch.selection) {
    const kid = exam.kid_id ? await findKid(db, familyId, exam.kid_id) : null;
    sel = await resolveExamWords(db, familyId, kid, patch.selection);
    if (exam.class_id && sel.list.class_id !== exam.class_id) throw new UserError(`„${sel.list.name}“ ist keine Liste dieser Klasse.`);
  }
  await db.prepare('UPDATE exams SET name = ?, date = ? WHERE id = ?').bind(next.name, next.date, exam.id).run();
  if (sel) {
    if (!patch.add) await db.prepare('DELETE FROM exam_vocab WHERE exam_id = ?').bind(exam.id).run();
    await batchChunks(db, examVocabStmts(db, exam.id, sel));
  }
  return { exam: next, selection: sel };
};

export const deleteExam = async (db: D1Database, exam: Exam, familyId?: string) => {
  if (familyId) await assertCanModifyExam(db, familyId, exam);
  await db.prepare('DELETE FROM exams WHERE id = ?').bind(exam.id).run();
};

/** Answers count until noon of the exam day (school tests are in the morning). */
const examCutoff = (date: string) => Date.parse(`${date}T12:00:00Z`);

/** Progress by days (srs/days.ts) of `kidId` per exam card from the graded
 * answers (no in-round repeats), up to now or – for a past exam – up to the
 * exam day. Always per kid, also for class tests. */
export const examItemStates = async (db: D1Database, exam: Exam, kidId: string, t = now()): Promise<ExamItemState[]> => {
  const upcoming = exam.date >= berlinDate(t);
  const [items, answers] = await Promise.all([
    db.prepare('SELECT DISTINCT vocab_id FROM exam_vocab WHERE exam_id = ?').bind(exam.id).all<{ vocab_id: string }>(),
    db
      .prepare(
        `SELECT r.vocab_id, r.grade, r.style, r.reviewed_at FROM reviews r
         WHERE r.kid_id = ?1 AND r.mode != 'practice' AND r.direction = 'to_foreign' AND r.reviewed_at <= ?2
           AND EXISTS (SELECT 1 FROM exam_vocab ev WHERE ev.exam_id = ?3 AND ev.vocab_id = r.vocab_id)
         ORDER BY r.reviewed_at, r.id`,
      )
      .bind(kidId, upcoming ? t : Math.min(t, examCutoff(exam.date)), exam.id)
      .all<{ vocab_id: string; grade: Grade; style: string | null; reviewed_at: number }>(),
  ]);
  const byWord = new Map<string, { grade: Grade; at: number }[]>();
  for (const a of answers.results) byWord.set(a.vocab_id, [...(byWord.get(a.vocab_id) ?? []), { grade: dayGrade(a.grade, a.style), at: a.reviewed_at }]);
  return items.results.map((r) => ({ vocabId: r.vocab_id, direction: ASKED, ...progressOf(byWord.get(r.vocab_id) ?? []) }));
};

export interface ExamInfo {
  exam: Exam;
  /** Days until the exam (0 = today, negative = over). */
  daysLeft: number;
  lists: { id: string; name: string; foreign_lang: string }[];
  /** Directions asked in the test (always native → foreign now). */
  directions: Direction[];
  readiness: Readiness;
  /** Hidden by the parents for this kid (only with includeHidden). */
  hidden: boolean;
  /** Can the words never practised be introduced in time (at most 10 a day)? For the parents' warning. */
  coverage: ReturnType<typeof examCoverage>;
}

/** The kid's exams (own and class tests; upcoming only unless includePast), with the kid's readiness.
 * includeHidden: also the tests the parents hid for the kid (for the parent pages). */
export const kidExams = async (
  db: D1Database,
  kid: Kid,
  opts: { includePast?: boolean; includeHidden?: boolean; t?: number } = {},
): Promise<ExamInfo[]> => {
  const t = opts.t ?? now();
  const today = berlinDate(t);
  const exams = (
    await db
      .prepare(
        `SELECT e.*, EXISTS (SELECT 1 FROM exam_hidden eh WHERE eh.exam_id = e.id AND eh.kid_id = ?1) AS hidden
         FROM exams e WHERE ${examForKidSql('e', '?1', { includeHidden: opts.includeHidden })} AND (?2 = 1 OR e.date >= ?3) ORDER BY e.date${opts.includePast ? ' DESC' : ''}`,
      )
      .bind(kid.id, opts.includePast ? 1 : 0, today)
      .all<Exam & { hidden: number }>()
  ).results;
  return Promise.all(
    exams.map(async ({ hidden, ...exam }) => {
      const [items, lists] = await Promise.all([
        examItemStates(db, exam, kid.id, t),
        db
          .prepare(
            `SELECT DISTINCT l.id, l.name, l.foreign_lang FROM exam_vocab ev JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
             WHERE ev.exam_id = ? ORDER BY l.created_at`,
          )
          .bind(exam.id)
          .all<{ id: string; name: string; foreign_lang: string }>(),
      ]);
      const daysLeft = daysBetween(today, exam.date);
      return {
        exam,
        daysLeft,
        lists: lists.results,
        directions: [ASKED],
        readiness: examReadiness(items, exam.date, daysLeft >= 0 ? daysLeft : null),
        hidden: !!hidden,
        coverage: examCoverage(items.filter((i) => !i.last).length, daysLeft),
      };
    }),
  );
};

/** Test days of a kid with their languages: on a test day the language's
 * to-dos count as done ("Heute zu tun", daily goal, streak). */
export const kidExamDays = async (db: D1Database, kidId: string) =>
  (
    await db
      .prepare(
        `SELECT DISTINCT e.date, l.foreign_lang AS lang FROM exams e JOIN exam_vocab ev ON ev.exam_id = e.id
         JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id WHERE ${examForKidSql('e', '?1')}`,
      )
      .bind(kidId)
      .all<{ date: string; lang: string }>()
      .catch(() => ({ results: [] as { date: string; lang: string }[] }))
  ).results;

/** The words of an exam (for MCP list_exams). */
export const examWords = async (db: D1Database, examId: string) =>
  (
    await db
      .prepare(
        `SELECT v.id, v.foreign_text, v.native_text, GROUP_CONCAT(ev.direction) AS directions
         FROM exam_vocab ev JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE ev.exam_id = ? GROUP BY v.id ORDER BY l.created_at, v.position`,
      )
      .bind(examId)
      .all<{ id: string; foreign_text: string; native_text: string; directions: string }>()
  ).results;


// ─────────────────────────── rounds and today's to-dos ───────────────────────────
// Rounds are stored by the gamification store (recordRound, POST /api/rounds)
// and by finishTest, one table for points and for "Heute zu tun"; each
// finished round is also recorded into the record of its day (day_records.done).

export interface RoundRow {
  id: string;
  list_id: string | null;
  exam_id: string | null;
  /** Foreign language(s) of the round, comma-separated. */
  lang: string | null;
  style: string | null;
  cards: number;
  first_try_good: number;
  finished_at: number;
}

/** Language × style keys (plan.ts doneKey) of a set of rounds. */
export const roundDoneKeys = (rounds: Pick<RoundRow, 'lang' | 'style'>[]) =>
  new Set(rounds.flatMap((r) => (r.lang && r.style ? r.lang.split(',').map((l) => doneKey(l, r.style!)) : [])));

/** Rounds the kid completed on the German calendar day of t (also for gamification). */
export const roundsToday = async (db: D1Database, kidId: string, t = now()) => {
  const today = berlinDate(t);
  const rounds = (
    await db
      .prepare(
        'SELECT id, list_id, exam_id, lang, style, cards, first_try_good, finished_at FROM rounds WHERE kid_id = ? AND finished_at > ? ORDER BY finished_at',
      )
      .bind(kidId, t - 2 * DAY)
      .all<RoundRow>()
  ).results.filter((r) => berlinDate(r.finished_at) === today);
  return { total: rounds.length, done: roundDoneKeys(rounds), rounds };
};

/** Languages the speech recogniser knows (oral rounds). */
export const oralLang = (lang: string) => !!voiceFor(lang);

/** The languages the kid learns (active lists with words), newest assignment first, with their numbers. */
export const kidLanguages = async (db: D1Database, kid: Kid, t = now()): Promise<TodoLangInput[]> => {
  const [{ rows, stateOf }, last, exams] = await Promise.all([
    loadKidCards(db, kid, { activeOnly: true, t }),
    db
      .prepare(
        `SELECT l.foreign_lang AS lang, MAX(r.reviewed_at) AS at FROM reviews r JOIN vocab v ON v.id = r.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE r.kid_id = ? GROUP BY l.foreign_lang`,
      )
      .bind(kid.id)
      .all<{ lang: string; at: number }>(),
    upcomingExams(db, kid, t),
  ]);
  const lastAt = new Map(last.results.map((r) => [r.lang, r.at]));
  const allRows = [...rows, ...exams.flatMap((e) => e.rows)];
  const known = await knownWords(db, kid.id, allRows.map((r) => r.vocab_id));
  const byLang = new Map<string, TodoLangInput & { ids: Set<string> }>();
  for (const r of roundRobin(rows, (x) => x.list_id)) {
    const l = byLang.get(r.foreign_lang) ?? { lang: r.foreign_lang, name: languageName(r.foreign_lang), words: 0, known: 0, due: 0, mcOpen: 0, lastPracticedAt: lastAt.get(r.foreign_lang) ?? null, ids: new Set<string>() };
    byLang.set(r.foreign_lang, l);
    if (l.ids.has(r.vocab_id)) continue;
    l.ids.add(r.vocab_id);
    l.words++;
    const s = stateOf(r.vocab_id, ASKED);
    if (known.has(r.vocab_id)) {
      l.known++;
      if (s && s.due_at <= t) l.due++;
    } else l.mcOpen++;
  }
  // Words of upcoming tests count too (also when their list is not assigned).
  for (const e of exams)
    for (const r of e.rows) {
      const l = byLang.get(r.foreign_lang);
      if (!l || l.ids.has(r.vocab_id)) continue;
      l.ids.add(r.vocab_id);
      if (known.has(r.vocab_id)) l.known++;
      else l.mcOpen++;
    }
  return [...byLang.values()].map(({ ids: _ids, ...l }) => l);
};

/** The day's to-dos as they are now (plan.ts#buildTodos, without done state):
 * the kid's languages and upcoming tests, narrowed by the kid's settings. */
export const liveTodos = async (db: D1Database, kid: Kid, t = now()) => {
  const [langs, exams] = await Promise.all([kidLanguages(db, kid, t), upcomingExams(db, kid, t)]);
  const examInputs: TodoExamInput[] = exams.map((e) => ({
    id: e.exam.id,
    name: e.exam.name,
    date: e.exam.date,
    daysLeft: e.daysLeft,
    langs: [...new Set(e.rows.map((r) => r.foreign_lang))],
  }));
  // A language only a test brings in (its list is not assigned): its test words.
  for (const e of examInputs)
    for (const lang of e.langs)
      if (!langs.some((l) => l.lang === lang)) {
        const ids = [...new Set(exams.flatMap((x) => x.rows).filter((r) => r.foreign_lang === lang).map((r) => r.vocab_id))];
        const known = await knownWords(db, kid.id, ids);
        langs.push({ lang, name: languageName(lang), words: 0, known: known.size, due: 0, mcOpen: ids.length - known.size, lastPracticedAt: null });
      }
  return buildTodos({ langs, exams: examInputs, t, oralLang, settings: planSettings(kid) });
};

/** Per language: the upcoming tests and the test words a multiple-choice round introduces now (MCP). */
export const kidExamIntros = async (db: D1Database, kid: Kid, t = now()) => {
  const [exams, states] = await Promise.all([upcomingExams(db, kid, t), loadStates(db, kid, t)]);
  const seen = (id: string) => !!(states(id, 'to_foreign') || states(id, 'to_native'));
  const inputs: ExamIntroInput[] = exams.map((e) => ({
    id: e.exam.id,
    name: e.exam.name,
    date: e.exam.date,
    daysLeft: e.daysLeft,
    unintroduced: e.rows.filter((r) => !seen(r.vocab_id)).map((r) => ({ lang: r.foreign_lang, id: r.vocab_id })),
  }));
  const langs = [...new Set(exams.flatMap((e) => e.rows.map((r) => r.foreign_lang)))];
  return langs.map((lang) => ({ lang, exams: examIntros(lang, inputs) }));
};

// ─────────────────────────────── day records ───────────────────────────────
// The record of each day (day-record.ts, table day_records): required to-dos
// and to-dos done, closed by the night run (closeDays) and then fixed.

type DayRow = { required: string; done: string; closed_at: number | null };
const dayRow = (db: D1Database, kidId: string, date: string) =>
  db.prepare('SELECT required, done, closed_at FROM day_records WHERE kid_id = ? AND date = ?').bind(kidId, date).first<DayRow>();

const writeDay = (db: D1Database, kidId: string, date: string, required: string[], done: Iterable<string>, t: number, closedAt: number | null = null) =>
  db
    .prepare(
      `INSERT INTO day_records (kid_id, date, required, done, updated_at, closed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(kid_id, date) DO UPDATE SET required = excluded.required, done = excluded.done, updated_at = excluded.updated_at, closed_at = excluded.closed_at
       WHERE day_records.closed_at IS NULL`,
    )
    .bind(kidId, date, JSON.stringify(required), JSON.stringify([...new Set(done)]), t, closedAt)
    .run();

/** Today's to-dos computed now and written into today's record (required:
 * new ones added, open ones that are gone dropped; done from today's rounds). */
export const todayRecord = async (db: D1Database, kid: Kid, t = now()) => {
  const date = berlinDate(t);
  const [todos, today, row] = await Promise.all([liveTodos(db, kid, t), roundsToday(db, kid.id, t), dayRow(db, kid.id, date)]);
  const done = new Set([...parseKeys(row?.done), ...today.done]);
  const required = updateRequired(parseKeys(row?.required), todos.filter((i) => !i.optional).map((i) => i.key), done);
  if (!row?.closed_at) await writeDay(db, kid.id, date, required, done, t);
  return { todos, required, done, today };
};

/** A finished round is recorded into the record of its day – unless that day is closed. */
export const markRoundDone = async (db: D1Database, kid: Kid, key: string, at: number) => {
  const date = berlinDate(at);
  const row = await dayRow(db, kid.id, date);
  if (row?.closed_at) {
    // Played offline, sent after the night closed the day: the only change a closed record
    // allows – the to-do is added to `done` (never removed, `required` unchanged). The callers
    // accept a played time at most 7 days back (recordRound, /api/tests/<id>/finish).
    await db
      .prepare(
        `UPDATE day_records SET done = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(day_records.done) UNION SELECT ?3))
         WHERE kid_id = ?1 AND date = ?2 AND NOT EXISTS (SELECT 1 FROM json_each(day_records.done) WHERE value = ?3)`,
      )
      .bind(kid.id, date, key)
      .run();
    return;
  }
  // Today without a record yet: computed now (the round is already stored).
  if (!row && date === berlinDate(now())) {
    await todayRecord(db, kid, now());
    return;
  }
  await db
    .prepare(
      `INSERT INTO day_records (kid_id, date, required, done, updated_at) VALUES (?1, ?2, '[]', json_array(?3), ?4)
       ON CONFLICT(kid_id, date) DO UPDATE SET done = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(day_records.done) UNION SELECT ?3)), updated_at = ?4
       WHERE day_records.closed_at IS NULL`,
    )
    .bind(kid.id, date, key, now())
    .run();
};

/**
 * Night run (src/worker.ts, 03:00 in Germany): closes the previous day of
 * every kid. A kid who opened the app keeps the to-dos recorded that day
 * (open ones gone by the end of the day are dropped); a kid who did not gets
 * the to-dos the day would have had. Done = the rounds finished that day.
 * Older days still open are closed as they are; rounds of past days that
 * were not finished are dropped. Returns how many kids' days were closed.
 */
export const closeDays = async (db: D1Database, t = now()) => {
  const end = berlinDayStart(t) - 1;
  const date = berlinDate(end);
  const kids = (await db.prepare(`SELECT ${KID_COLS} FROM kids WHERE created_at <= ?`).bind(end).all<Kid>()).results;
  let n = 0;
  for (const kid of kids)
    try {
      const row = await dayRow(db, kid.id, date);
      if (row?.closed_at) continue;
      const [todos, rounds] = await Promise.all([liveTodos(db, kid, end), roundsToday(db, kid.id, end)]);
      const done = new Set([...parseKeys(row?.done), ...rounds.done]);
      const live = todos.filter((i) => !i.optional).map((i) => i.key);
      const stored = parseKeys(row?.required);
      await writeDay(db, kid.id, date, stored.length ? finalRequired(stored, live, done) : live, done, t, t);
      n++;
    } catch (e) {
      console.error('closing the day failed', kid.id, e);
    }
  await db.batch([
    db.prepare('UPDATE day_records SET closed_at = ?1 WHERE closed_at IS NULL AND date < ?2').bind(t, date),
    db.prepare('DELETE FROM task_rounds WHERE date < ?').bind(berlinDate(t)),
  ]);
  return n;
};

// ─────────────────────────────── task rounds ───────────────────────────────
// A round of "Heute zu tun" (multiple choice or oral) is made when the kid
// taps it and stored with its cards (contents copied); a reload or a second
// tap the same day goes on where the kid left off. Finished: status 'done'
// (its id is the id of the round in `rounds`). Dropped at night if unfinished.

/** Where the kid is in a round (sent with every answer, src/scripts/learn.ts). */
export interface RoundProgress {
  /** Cards of the round already through (the next one is cards[pos]). */
  pos: number;
  /** Tasks answered and right the first time. */
  attempts: number;
  firstTryGood: number;
  /** Cards answered wrong (indexes), for "Zum Schluss nochmal". */
  missed: number[];
  /** Visible time so far (the round's time cap). */
  elapsedMs: number;
}
export const NO_ROUND_PROGRESS: RoundProgress = { pos: 0, attempts: 0, firstTryGood: 0, missed: [], elapsedMs: 0 };

/** A sent progress, checked (null if it is none). */
export const parseRoundProgress = (v: unknown): RoundProgress | null => {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const int = (x: unknown, max: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(max, Math.floor(x))) : 0);
  if (typeof o.pos !== 'number') return null;
  return {
    pos: int(o.pos, MAX_ROUND_CARDS),
    attempts: int(o.attempts, MAX_ROUND_CARDS),
    firstTryGood: int(o.firstTryGood, MAX_ROUND_CARDS),
    missed: Array.isArray(o.missed) ? o.missed.slice(0, MAX_ROUND_CARDS).map((x) => int(x, MAX_ROUND_CARDS)) : [],
    elapsedMs: int(o.elapsedMs, DAY),
  };
};
const MAX_ROUND_CARDS = 200;

export interface TaskRound {
  id: string;
  kidId: string;
  date: string;
  /** To-do key ("en:mc"). */
  task: string;
  lang: string;
  style: 'mc' | 'oral';
  cards: SessionCard[];
  tasks: number;
  examId: string | null;
  examWords: number;
  progress: RoundProgress;
  status: 'open' | 'done';
  createdAt: number;
}
type TaskRoundRow = {
  id: string;
  kid_id: string;
  date: string;
  task: string;
  lang: string;
  style: 'mc' | 'oral';
  cards: string;
  tasks: number;
  exam_id: string | null;
  exam_words: number;
  progress: string;
  status: 'open' | 'done';
  created_at: number;
};
const toTaskRound = (r: TaskRoundRow): TaskRound => {
  let progress = NO_ROUND_PROGRESS;
  try {
    progress = parseRoundProgress(JSON.parse(r.progress)) ?? NO_ROUND_PROGRESS;
  } catch {
    progress = NO_ROUND_PROGRESS;
  }
  return {
    id: r.id,
    kidId: r.kid_id,
    date: r.date,
    task: r.task,
    lang: r.lang,
    style: r.style,
    cards: JSON.parse(r.cards) as SessionCard[],
    tasks: r.tasks,
    examId: r.exam_id,
    examWords: r.exam_words,
    progress,
    status: r.status,
    createdAt: r.created_at,
  };
};

/** Words (vocab ids) in today's open to-dos of a language: open rounds and the
 * open written test. A new to-do round or test avoids them where it can. */
export const wordsInTodaysTodos = async (db: D1Database, kid: Kid, lang: string, t = now()) => {
  const [rounds, tests] = await Promise.all([
    db
      .prepare("SELECT cards FROM task_rounds WHERE kid_id = ? AND date = ? AND lang = ? AND status = 'open'")
      .bind(kid.id, berlinDate(t), lang)
      .all<{ cards: string }>(),
    db
      .prepare('SELECT items FROM tests WHERE kid_id = ? AND finished_at IS NULL AND created_at >= ?')
      .bind(kid.id, berlinDayStart(t))
      .all<{ items: string }>(),
  ]);
  const ids = new Set<string>();
  for (const r of rounds.results) for (const c of JSON.parse(r.cards) as SessionCard[]) if (!c.intro) ids.add(c.vocabId);
  for (const x of tests.results) {
    const items = JSON.parse(x.items) as TestItem[];
    if (items[0]?.lang === lang) for (const it of items) ids.add(it.vocab_id);
  }
  return ids;
};

/** Today's unfinished round of a to-do, if the kid started one. */
export const openTaskRound = async (db: D1Database, kid: Kid, task: string, t = now()) => {
  const row = await db
    .prepare("SELECT * FROM task_rounds WHERE kid_id = ? AND date = ? AND task = ? AND status = 'open'")
    .bind(kid.id, berlinDate(t), task)
    .first<TaskRoundRow>();
  return row ? toTaskRound(row) : null;
};

/** Makes the round of a to-do (words chosen now, buildPackage) and stores it;
 * two taps at once make one round. Null when the language has no words.
 * mcMissing: words of the round without stored distractors yet. */
export const startTaskRound = async (db: D1Database, kid: Kid, o: { lang: string; style: 'mc' | 'oral' }, t = now()) => {
  const pkg = await buildPackage(db, kid, { mode: o.style, lang: o.lang, avoid: await wordsInTodaysTodos(db, kid, o.lang, t) }, t);
  if (!pkg.lang || !pkg.cards.length) return null;
  const id = newId();
  await db
    .prepare(
      `INSERT OR IGNORE INTO task_rounds (id, kid_id, date, task, lang, style, cards, tasks, exam_id, exam_words, progress, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'open', ?12, ?12)`,
    )
    .bind(id, kid.id, berlinDate(t), doneKey(pkg.lang, o.style), pkg.lang, o.style, JSON.stringify(pkg.cards), pkg.tasks, pkg.exam?.id ?? null, pkg.examWords, JSON.stringify(NO_ROUND_PROGRESS), t)
    .run();
  return { round: await openTaskRound(db, kid, doneKey(pkg.lang, o.style), t), mcMissing: pkg.mcMissing };
};

/** Stores where the kid is in a round (never backwards: answers may arrive out of order). */
export const saveRoundProgress = (db: D1Database, kid: Kid, roundId: string, p: RoundProgress, t = now()) =>
  db
    .prepare(
      `UPDATE task_rounds SET progress = ?1, updated_at = ?2
       WHERE id = ?3 AND kid_id = ?4 AND status = 'open' AND COALESCE(json_extract(progress, '$.pos'), 0) <= ?5`,
    )
    .bind(JSON.stringify(p), t, roundId, kid.id, p.pos)
    .run();

/** A to-do round is over (reported finished, or all its cards were through). */
export const endTaskRound = (db: D1Database, kidId: string, roundId: string, t = now()) =>
  db.prepare("UPDATE task_rounds SET status = 'done', updated_at = ? WHERE id = ? AND kid_id = ? AND status = 'open'").bind(t, roundId, kidId).run();

/** Today's started, unfinished to-dos: tasks answered of all (task key →).
 * A round counts as started from its first answer, a written test once a
 * photo of it was read: opening the kid page online makes all of today's
 * rounds and the test ahead (offline mode, src/scripts/offline.ts), so being
 * made says nothing. */
const startedTasks = async (db: D1Database, kid: Kid, t: number) => {
  const [rounds, tests] = await Promise.all([
    db
      .prepare("SELECT task, tasks, progress FROM task_rounds WHERE kid_id = ? AND date = ? AND status = 'open'")
      .bind(kid.id, berlinDate(t))
      .all<{ task: string; tasks: number; progress: string }>(),
    db
      .prepare("SELECT items, total FROM tests WHERE kid_id = ? AND finished_at IS NULL AND created_at >= ? AND source = 'photo'")
      .bind(kid.id, berlinDayStart(t))
      .all<{ items: string; total: number }>(),
  ]);
  const out = new Map<string, { answered: number; tasks: number }>();
  for (const r of rounds.results) {
    let p: RoundProgress | null = null;
    try {
      p = parseRoundProgress(JSON.parse(r.progress));
    } catch {
      p = null;
    }
    if (p && (p.attempts > 0 || p.pos > 0)) out.set(r.task, { answered: p.attempts, tasks: r.tasks });
  }
  for (const x of tests.results) {
    const lang = (JSON.parse(x.items) as TestItem[])[0]?.lang;
    if (lang) out.set(doneKey(lang, 'written'), { answered: 0, tasks: x.total });
  }
  return out;
};

/** "Heute zu tun", computed now (and written into today's record), plus the
 * upcoming exams. `oral`: speech recognition is available. */
export const kidTodos = async (db: D1Database, kid: Kid, t = now(), opts: { oral?: boolean } = {}) => {
  const [{ todos, done, today }, exams, started] = await Promise.all([todayRecord(db, kid, t), kidExams(db, kid, { t }), startedTasks(db, kid, t)]);
  const items: TodoItem[] = sortTodos(
    todos
      .filter((i) => opts.oral !== false || i.style !== 'oral')
      .map((i) => ({ ...i, done: done.has(i.key), started: done.has(i.key) ? null : (started.get(i.key) ?? null) })),
  );
  const required = items.filter((i) => !i.optional);
  return { items, allDone: required.length > 0 && required.every((i) => i.done), exams, roundsToday: today.total };
};

/** The last `days` German calendar days (today first): rounds and answers per day, for parents and MCP. */
export const kidRecentDays = async (db: D1Database, kidId: string, t = now(), days = 7) => {
  const since = t - (days + 1) * DAY;
  const [rounds, reviews] = await Promise.all([
    db.prepare('SELECT finished_at, lang, style FROM rounds WHERE kid_id = ? AND finished_at > ?').bind(kidId, since).all<{ finished_at: number; lang: string | null; style: string | null }>(),
    db
      .prepare('SELECT reviewed_at, grade FROM reviews WHERE kid_id = ? AND reviewed_at > ?')
      .bind(kidId, since)
      .all<{ reviewed_at: number; grade: string }>(),
  ]);
  const out: { date: string; rounds: number; answers: number; correct: number; done: string[] }[] = [];
  for (let i = 0; i < days; i++) {
    const date = berlinDate(t - i * DAY);
    const answers = reviews.results.filter((r) => berlinDate(r.reviewed_at) === date);
    const dayRounds = rounds.results.filter((r) => berlinDate(r.finished_at) === date);
    out.push({
      date,
      rounds: dayRounds.length,
      answers: answers.length,
      correct: answers.filter((r) => r.grade === 'good').length,
      done: [...roundDoneKeys(dayRounds)],
    });
  }
  return out;
};
