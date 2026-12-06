import { newId } from './crypto';
import { type DistractorGenerator, type DistractorSet, cleanDistractors, fallbackDistractors, MC_TO_GRADUATE, mcOptions } from './distractors';
import { berlinDate, daysBetween, examDueAt, examIntroPace, type ExamItemState, examReadiness, examRoundKind, examWordsPerRound, isIsoDate, NO_NEW_BEFORE_EXAM_DAYS, type Readiness } from './exam';
import { type DirectionChoice, effectiveChoice, mixDirections, productiveShare, receptiveSlots, withIntros } from './directions';
import { languageName } from './langs';
import { judgeAnswer } from './match';
import { DEFAULT_ROUND_SIZE, type ExamCandidate, fillPackage, MAX_ROUND_SIZE, newWordBudget, NEW_WORDS_PER_ROUND, type PackageSize, TODO_ROUNDS_PER_DAY, pickExamWords, type RestCandidate, roundCap, roundRobin, seededRand } from './packages';
import { buildDayPlan, type DayPlan, PLAN_VERSION, type PlanExamInput, type PlanLangInput, planSig } from './daily-plan';
import { doneKey, type TodoLangInput } from './plan';
import {
  ALGORITHM,
  berlinDayStart,
  DAY,
  dayLevel,
  type Grade,
  GRADES,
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
  /** Direction the kid wants to practise (start page); absent = mixed. */
  practice_direction?: DirectionChoice;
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

const KID_COLS = 'id, family_id, name, emoji, color, daily_new_limit, session_size, practice_direction';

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
  daily_new_limit?: number;
  session_size?: number;
}

const validateKid = (k: KidInput) => {
  if (k.name !== undefined && !k.name.trim()) throw new UserError('Der Name darf nicht leer sein.');
  if (k.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(k.color))
    throw new UserError('Farbe bitte als #rrggbb angeben.');
  for (const key of ['daily_new_limit', 'session_size'] as const) {
    const v = k[key];
    if (v !== undefined && (!Number.isInteger(v) || v < 0 || v > 200))
      throw new UserError(`${key} muss eine ganze Zahl zwischen 0 und 200 sein.`);
  }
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
  patch = { ...patch, session_size: clampRound(patch.session_size) };
  const next: Kid = {
    ...kid,
    ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
  } as Kid;
  next.name = next.name.trim();
  await db
    .prepare(
      `UPDATE kids SET name = ?, emoji = ?, color = ?, daily_new_limit = ?, session_size = ?
       WHERE id = ?`,
    )
    .bind(next.name, next.emoji, next.color, next.daily_new_limit, next.session_size, kid.id)
    .run();
  return next;
};

export const deleteKid = (db: D1Database, kid: Kid) => db.prepare('DELETE FROM kids WHERE id = ?').bind(kid.id).run();

/** The kid's practice direction choice (start page): mixed | to_foreign | to_native. */
export const setPracticeDirection = async (db: D1Database, kid: Kid, choice: DirectionChoice) => {
  await db.prepare('UPDATE kids SET practice_direction = ? WHERE id = ?').bind(choice, kid.id).run();
  return { ...kid, practice_direction: choice };
};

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

const GRADE_ORDER: readonly string[] = ['again', 'hard', 'good'];
/** The weakest of some latest answers (again < hard < good); null = none. */
const weakestGrade = (gs: (string | null)[]): Grade | null =>
  (gs.filter((g): g is Grade => !!g).sort((a, b) => GRADE_ORDER.indexOf(a) - GRADE_ORDER.indexOf(b))[0] ?? null);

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
}

const toCard = (r: CardRow, direction: Direction, isNew: boolean): SessionCard =>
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

const directionsOf = (d: ListDirection): Direction[] => (d === 'both' ? ['to_native', 'to_foreign'] : [d]);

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
        `SELECT ev.vocab_id, ev.direction, MIN(e.date) AS date FROM exam_vocab ev JOIN exams e ON e.id = ev.exam_id
         WHERE ${examForKidSql('e', '?1')} AND e.date >= ?2 GROUP BY ev.vocab_id, ev.direction`,
      )
      .bind(kid.id, berlinDate(t))
      .all<{ vocab_id: string; direction: Direction; date: string }>(),
  ]);
  const examDate = new Map(examWords.results.map((w) => [`${w.vocab_id}|${w.direction}`, w.date]));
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
 * asked direction (list_direction = that direction). */
const loadExamRows = async (db: D1Database, examId: string) =>
  (
    await db
      .prepare(
        `SELECT v.id AS vocab_id, v.list_id, l.name AS list_name, v.foreign_text, v.native_text, v.example, v.notes,
                l.foreign_lang, l.native_lang, ev.direction AS list_direction, v.position, l.created_at AS list_created
         FROM exam_vocab ev JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE ev.exam_id = ? ORDER BY l.created_at, v.position, ev.direction DESC`,
      )
      .bind(examId)
      .all<CardRow & { list_direction: Direction }>()
  ).results;

const loadExamCards = async (db: D1Database, kid: Kid, examId: string, t: number) => ({
  rows: await loadExamRows(db, examId),
  stateOf: await loadStates(db, kid, t),
});

/** Start of the kid's day (Germany). */
const startOfToday = berlinDayStart;

export interface PackageOptions {
  /** Explicitly chosen package size; null/undefined = the normal round (session size, no extras). */
  size?: PackageSize | null;
  /** Only this list (also when paused). */
  listId?: string;
  /** Only lists of this foreign language. Without list/lang/exam the round
   * takes one language (the one with the most due cards): one language per round. */
  lang?: string;
  /** Only words with this tag. */
  tag?: string;
  /** A test is coming: its words get their share of the round (Testmischung,
   * see examWordsPerRound), the rest is the normal vocabulary of its
   * language; the day before (written) and on the test day all test words. */
  examId?: string;
  /** The kid's direction choice (default: the kid's saved choice, else mixed). */
  direction?: DirectionChoice | null;
  /** Practice style of the round: the productive share of "Gemischt" depends on it. */
  style?: 'oral' | 'written' | null;
  /** The kid asked for more ("Weiter üben", language shortcut): more new words per round. */
  more?: boolean;
}

/** Words (not cards) of one language the kid met for the first time today –
 * the new-word budget is per language. Words of the kid's tests (today or
 * later) do not count: introducing test words never uses up the budget of
 * the normal vocabulary. */
const introducedOn = async (db: D1Database, kid: Kid, lang: string | null, t: number) =>
  (
    await db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT cs.vocab_id FROM card_state cs JOIN vocab v ON v.id = cs.vocab_id JOIN lists l ON l.id = v.list_id
           WHERE cs.kid_id = ?1 AND cs.direction NOT LIKE 'conj:%' AND (?3 IS NULL OR l.foreign_lang = ?3)
             AND cs.vocab_id NOT IN (SELECT ev.vocab_id FROM exam_vocab ev JOIN exams e ON e.id = ev.exam_id WHERE ${examForKidSql('e', '?1')} AND e.date >= ?4)
           GROUP BY cs.vocab_id HAVING MIN(cs.first_seen_at) >= ?2)`,
      )
      .bind(kid.id, startOfToday(t), lang, berlinDate(t))
      .first<{ n: number }>()
  )?.n ?? 0;

const plusDays = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** Is a test of this language coming within NO_NEW_BEFORE_EXAM_DAYS (or today)? */
const examSoonIn = async (db: D1Database, kid: Kid, lang: string, t: number) => {
  const today = berlinDate(t);
  return !!(await db
    .prepare(
      `SELECT 1 FROM exams e JOIN exam_vocab ev ON ev.exam_id = e.id JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
       WHERE ${examForKidSql('e', '?1')} AND e.date >= ?2 AND e.date <= ?3 AND l.foreign_lang = ?4 LIMIT 1`,
    )
    .bind(kid.id, today, plusDays(today, NO_NEW_BEFORE_EXAM_DAYS), lang)
    .first());
};

/** Spreads `a` evenly into `b` (the test words into the rest of the round). */
const interleave = <T>(a: T[], b: T[]): T[] => {
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && (j >= b.length || i / a.length <= j / b.length)) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out;
};

/**
 * Builds a learning package for a kid (rules in packages.ts): first the
 * test words' share if a test is coming, then every due card (most overdue
 * first), new words (round-robin over the lists) within the new-word budget,
 * and – for an explicitly chosen size – a weighted random pick of the other
 * words to fill it up. Never more cards than
 * the round has tasks. Directions (rules in directions.ts): "Gemischt" is
 * 100 % native → foreign in written rounds and 70 % in oral rounds, enforced
 * when the cards are selected; a new word gets an ungraded "Kennenlernen"
 * card first and its productive question a few cards later.
 */
export const buildPackage = async (db: D1Database, kid: Kid, opts: PackageOptions = {}, t = now()) => {
  const size = opts.size ?? null;
  const style = opts.style ?? null;
  const stateOf = await loadStates(db, kid, t);
  let exam: Exam | null = null;
  let examRows: (CardRow & { list_direction: Direction })[] = [];
  let examDaysLeft: number | null = null;
  let examKind: ReturnType<typeof examRoundKind> | null = null;
  let rows: CardRow[];
  if (opts.examId) {
    exam = await getExamOfKid(db, kid, opts.examId);
    examRows = await loadExamRows(db, exam.id);
    examDaysLeft = daysBetween(berlinDate(t), exam.date);
    examKind = examRoundKind(examDaysLeft, style);
    if (opts.lang && examRows.some((r) => r.foreign_lang === opts.lang)) examRows = examRows.filter((r) => r.foreign_lang === opts.lang);
    const examIds = new Set(examRows.map((r) => r.vocab_id));
    rows =
      examKind === 'mix'
        ? (await loadKidCards(db, kid, { activeOnly: true, t })).rows.filter((r) => !examIds.has(r.vocab_id))
        : [];
  } else {
    ({ rows } = await loadKidCards(db, kid, { listId: opts.listId, activeOnly: !opts.listId, t }));
    const tagged = opts.tag
      ? new Set(
          (await db.prepare('SELECT vocab_id FROM vocab_tags WHERE tag_key = ?').bind(tagKey(opts.tag)).all<{ vocab_id: string }>()).results.map(
            (r) => r.vocab_id,
          ),
        )
      : null;
    rows = rows.filter((r) => (!opts.lang || r.foreign_lang === opts.lang) && (!tagged || tagged.has(r.vocab_id)));
  }
  // One language per round: the test's language, else the language with the most due cards (then the first assigned).
  const langs = [...new Set([...examRows, ...rows].map((r) => r.foreign_lang))];
  const dueIn = (lang: string) =>
    rows
      .filter((r) => r.foreign_lang === lang)
      .reduce((n, r) => n + directionsOf(r.list_direction).filter((d) => (stateOf(r.vocab_id, d)?.due_at ?? Infinity) <= t).length, 0);
  const firstAssigned = (lang: string) => Math.min(...rows.filter((r) => r.foreign_lang === lang).map((r) => r.assigned_at ?? 0));
  const lang = examRows.length
    ? examRows[0].foreign_lang
    : langs.length > 1
      ? [...langs].sort((a, b) => dueIn(b) - dueIn(a) || firstAssigned(a) - firstAssigned(b))[0]
      : (langs[0] ?? null);
  if (lang) {
    rows = rows.filter((r) => r.foreign_lang === lang);
    examRows = examRows.filter((r) => r.foreign_lang === lang);
  }

  const allowed = new Set([...rows, ...examRows].flatMap((r) => directionsOf(r.list_direction)));
  const choice: DirectionChoice = exam ? 'mixed' : effectiveChoice(opts.direction ?? kid.practice_direction ?? 'mixed', allowed);
  const share =
    choice === 'to_foreign' || !allowed.has('to_native') ? 1 : choice === 'to_native' || !allowed.has('to_foreign') ? 0 : productiveShare(style);
  const n = roundCap(size, kid.session_size);
  /** Seen in any direction (else a new word starts with "Kennenlernen"). */
  const seen = (vocabId: string) => !!(stateOf(vocabId, 'to_foreign') || stateOf(vocabId, 'to_native'));
  const cost = (c: SessionCard) => (c.direction === 'to_foreign' && c.isNew && !seen(c.vocabId) ? 2 : 1);
  /** Latest time the word was on screen, any direction (also in-round repeats). */
  const lastSeen = (vocabId: string) =>
    Math.max(0, ...(['to_foreign', 'to_native'] as const).map((d) => stateOf(vocabId, d)).map((x) => x?.last_seen_at ?? x?.last_reviewed_at ?? 0)) || null;

  // ── the test's words: one card per word, due → new → longest unpractised ──
  let examCards: SessionCard[] = [];
  let examTasks = 0;
  if (exam) {
    const byWord = new Map<string, (CardRow & { list_direction: Direction })[]>();
    for (const r of examRows) byWord.set(r.vocab_id, [...(byWord.get(r.vocab_id) ?? []), r]);
    const cands: ExamCandidate<SessionCard>[] = [...byWord.values()].map((rs) => {
      const dirs = rs.map((r) => r.list_direction);
      const st = (d: Direction) => stateOf(rs[0].vocab_id, d);
      const due = dirs.filter((d) => (st(d)?.due_at ?? Infinity) <= t).sort((a, b) => st(a)!.due_at - st(b)!.due_at);
      const last = (d: Direction) => st(d)?.last_seen_at ?? st(d)?.last_reviewed_at ?? -1;
      // Written: productive whenever the test asks it; otherwise the due direction, else the one practised longest ago.
      const d =
        style !== 'oral' && dirs.includes('to_foreign')
          ? 'to_foreign'
          : (due[0] ?? (dirs.includes('to_foreign') && !st('to_foreign') ? 'to_foreign' : [...dirs].sort((a, b) => last(a) - last(b))[0]));
      const s = st(d);
      const card = toCard(rs.find((r) => r.list_direction === d)!, d, !s);
      const states = dirs.map(st).filter((x): x is StateRow => !!x);
      return {
        card,
        due: !!s && s.due_at <= t,
        dueAt: s?.due_at ?? Infinity,
        isNew: !s,
        lastSeenAt: lastSeen(rs[0].vocab_id),
        lastGrade: weakestGrade(states.map((x) => x.last_grade)),
        mastery: Math.min(1, ...states.map((x) => masteryOf(x))),
        cost: cost(card),
      };
    });
    // Front-loading (daily-plan.ts): today's plan says which test words are introduced today.
    const planned = examKind === 'mix' ? (await ensureDailyPlan(db, kid, t)).plan.langs.find((l) => l.exam?.id === exam!.id)?.exam?.introduce : undefined;
    const stillNew = new Set(cands.filter((c) => c.isNew).map((c) => c.card.vocabId));
    const minNew = planned ? planned.filter((id) => stillNew.has(id)).length : examIntroPace(stillNew.size, examDaysLeft!);
    const pick = { now: t, todayStart: startOfToday(t), rng: seededRand(`exam|${kid.id}|${t}`) };
    const picked =
      examKind === 'mix'
        ? pickExamWords(cands, Math.max(examWordsPerRound(examDaysLeft!, n), minNew), n, minNew, pick)
        : pickExamWords(cands, Infinity, MAX_ROUND_SIZE, 0, pick);
    examCards = picked.map((p) => (!p.due && !p.isNew ? { ...p.card, extra: true } : p.card));
    examTasks = picked.reduce((sum, p) => sum + p.cost, 0);
  }

  // ── the normal vocabulary ("Fundus") ──
  const due: { card: SessionCard; dueAt: number }[] = [];
  const fresh: SessionCard[] = [];
  const freshKnown: SessionCard[] = [];
  const rest: RestCandidate<SessionCard>[] = [];
  for (const r of rows) {
    const dirs = directionsOf(r.list_direction).filter((d) => choice === 'mixed' || d === choice);
    if (!seen(r.vocab_id)) {
      // A new word: one card (productive if possible; the "Kennenlernen" card comes with it).
      const d = dirs.includes('to_foreign') && share > 0 ? 'to_foreign' : dirs[0];
      if (d) fresh.push(toCard(r, d, true));
      continue;
    }
    for (const d of dirs) {
      const s = stateOf(r.vocab_id, d);
      if (!s) freshKnown.push(toCard(r, d, true));
      else if (s.due_at <= t) due.push({ card: toCard(r, d, false), dueAt: s.due_at });
      else rest.push({ card: toCard(r, d, false), lastGrade: s.last_grade as Grade | null, lastSeenAt: lastSeen(r.vocab_id), mastery: masteryOf(s) });
    }
  }
  due.sort((a, b) => a.dueAt - b.dueAt);
  // New words round-robin from the lists (newest assigned list first, see loadKidCards).
  const freshInTurn = roundRobin(fresh, (c) => c.listId);
  const fundTasks = exam ? (examKind === 'mix' ? Math.max(0, n - examTasks) : 0) : n;
  const introducedToday = await introducedOn(db, kid, lang, t);
  const examSoon = lang ? await examSoonIn(db, kid, lang, t) : false;
  const filled = fillPackage({
    due: due.map((d) => d.card),
    fresh: freshInTurn,
    freshKnown,
    rest,
    n: fundTasks,
    extras: size != null,
    share,
    newBudget: newWordBudget({ examSoon, more: opts.more }),
    newCost: cost,
    // The receptive share holds for the whole round, test words included.
    receptiveCap: receptiveSlots(exam ? n : fundTasks, share) - examCards.filter((c) => c.direction === 'to_native').length,
    overflowNew: !examSoon,
    todayStart: startOfToday(t),
    now: t,
    rng: seededRand(`round|${kid.id}|${t}`),
  });
  const fund = filled.cards.map(({ card, kind }) => (kind === 'extra' ? { ...card, extra: true } : card));
  const rowOf = new Map([...rows, ...examRows].map((r) => [r.vocab_id, r]));
  let cards = withIntros(interleave(examCards, fund), seen, (c) => toCard(rowOf.get(c.vocabId)!, 'to_native', true));
  cards = mixDirections(cards, share);
  // Multiple choice for words not yet answered right twice in a row in MC (not in the practice test on paper).
  const mc = examKind === 'probe' ? { cards, missing: [] as string[] } : await withMultipleChoice(db, kid, cards, t);
  cards = mc.cards;
  return {
    cards,
    dueTotal: due.length,
    newAvailable: fresh.length,
    newToday: introducedToday,
    extraRound: !exam && filled.extraRound,
    exam,
    /** Test rounds: "mix" (test words + normal vocabulary), "probe" (practice test the day before: all test words) or "warmup" (test day). */
    examKind,
    examDaysLeft,
    /** Test words in this round. */
    examWords: examCards.length,
    /** The language of this round (null = no words), and all languages in scope. */
    lang,
    langs,
    /** Directions the lists of this round allow, and the choice that applies. */
    allowed: [...allowed],
    direction: choice,
    /** Productive share that applied. */
    share,
    /** Words of MC cards without stored distractors yet (the page enqueues them). */
    mcMissing: mc.missing,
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

/**
 * MC state per card (word × direction): a never-asked card is multiple
 * choice; it stays MC until its last MC_TO_GRADUATE MC answers in a row were
 * right; any free-recall answer (written, oral, photo – also older answers)
 * means free recall. In-round repeats (practice) do not count.
 */
export const mcCards = async (db: D1Database, kidId: string, keys: { vocabId: string; direction: Direction }[]) => {
  const ids = [...new Set(keys.map((k) => k.vocabId))];
  const rows = ids.length
    ? (
        await db
          .prepare(
            `SELECT vocab_id, direction, grade, style FROM reviews WHERE kid_id = ? AND mode != 'practice'
             AND vocab_id IN (SELECT value FROM json_each(?)) ORDER BY reviewed_at, id`,
          )
          .bind(kidId, JSON.stringify(ids))
          .all<{ vocab_id: string; direction: string; grade: string; style: string | null }>()
      ).results
    : [];
  const out = new Set<string>();
  for (const k of keys) {
    const rs = rows.filter((r) => r.vocab_id === k.vocabId && r.direction === k.direction);
    if (rs.some((r) => r.style !== 'mc')) continue;
    let streak = 0;
    for (const r of rs) streak = r.grade === 'again' ? 0 : streak + 1;
    if (streak < MC_TO_GRADUATE) out.add(`${k.vocabId}|${k.direction}`);
  }
  return out;
};

/** Adds the MC options to the cards that are still multiple choice. */
const withMultipleChoice = async (db: D1Database, kid: Kid, cards: SessionCard[], t: number) => {
  const asked = cards.filter((c) => !c.intro);
  const isMc = await mcCards(db, kid.id, asked);
  const mcList = asked.filter((c) => isMc.has(`${c.vocabId}|${c.direction}`));
  if (!mcList.length) return { cards, missing: [] as string[] };
  const listIds = [...new Set(mcList.map((c) => c.listId))];
  const [pool, stored] = await Promise.all([
    db
      .prepare('SELECT id, list_id, foreign_text, native_text FROM vocab WHERE list_id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(listIds))
      .all<{ id: string; list_id: string; foreign_text: string; native_text: string }>()
      .then((r) => r.results),
    distractorRows(
      db,
      mcList.map((c) => c.vocabId),
    ),
  ]);
  const missing = new Set<string>();
  const day = berlinDate(t);
  const out = cards.map((c) => {
    if (c.intro || !isMc.has(`${c.vocabId}|${c.direction}`)) return c;
    const word = pool.find((v) => v.id === c.vocabId);
    if (!word) return c;
    const valid = validDistractors(stored.get(c.vocabId), word);
    if (!valid) missing.add(c.vocabId);
    const side = c.direction === 'to_foreign' ? 'foreign' : 'native';
    const options = mcOptions(
      c.answer,
      (c.direction === 'to_foreign' ? valid?.toForeign : valid?.toNative) ?? [],
      fallbackDistractors(word, pool.filter((v) => v.list_id === c.listId), side),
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

/** Queue job: makes and stores the distractors of one word (unless parents gave fitting ones). */
export const makeDistractors = async (db: D1Database, generate: DistractorGenerator, vocabId: string, t = now()): Promise<'made' | 'skipped'> => {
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
  return 'made';
};

/** Today's normal round (size = the kid's session size, no extras). */
export const buildSession = (db: D1Database, kid: Kid, t = now(), opts: PackageOptions = {}) => buildPackage(db, kid, opts, t);

/** reviews.mode, kept for the history: "learn" (a graded answer of a
 * round), "test" (a photographed written test), "practice" (an in-round
 * repeat or a "Kennenlernen" card), "extra" (older data and older clients:
 * a graded answer to a card that was not due – now the same as "learn"). */
export type ReviewMode = 'learn' | 'practice' | 'test' | 'extra';
/** How an answer was given (reviews.style): on paper and self-checked,
 * spoken and checked by speech recognition, or in a photographed test. */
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
  input: { vocabId: string; direction: Direction; grade: Grade; mode: ReviewMode; style?: PracticeStyle | null },
  t = now(),
) => {
  const v = await getVocabInFamily(db, kid.family_id, input.vocabId);
  const style = input.style ?? (input.mode === 'test' ? 'photo' : null);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare('INSERT INTO reviews (kid_id, vocab_id, direction, grade, mode, style, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(kid.id, v.id, input.direction, input.grade, input.mode, style, t),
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
    const days = withAnswer(
      stored
        ? { last: stored.last_grade, introDay: berlinDate(stored.first_seen_at), goodDays: stored.good_days, lastGoodDay: stored.last_good_day }
        : NO_PROGRESS,
      input.grade,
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
        .bind(kid.id, v.id, input.direction, ALGORITHM, next.state, next.dueAt, input.grade === 'again' ? 1 : 0, input.grade, t, days.goodDays, days.lastGoodDay),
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
export const newWordsPace = (lists: ListProgress[]) => {
  const active = lists.filter((l) => l.active);
  const newWords = active.reduce((n, l) => n + l.levels.new, 0);
  const langs = Math.max(1, new Set(active.filter((l) => l.levels.new > 0).map((l) => l.foreignLang)).size);
  const perDay = NEW_WORDS_PER_ROUND * TODO_ROUNDS_PER_DAY;
  if (!newWords) return { newWords, wordsPerDay: 0, days: 0 };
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
  /** Set for a "Probetest" on the words of an exam. */
  exam_id: string | null;
}
type TestRow = Omit<Test, 'items' | 'results'> & { items: string; results: string | null };
const toTest = (r: TestRow): Test => ({ ...r, items: JSON.parse(r.items), results: r.results ? JSON.parse(r.results) : null });

export const GRADE_WORD: Record<Grade, string> = { good: 'richtig', hard: 'fast', again: 'falsch' };

/** Picks up to `size` words from the kid's active lists for a written test,
 * preferring words the kid has already seen (random among them), then any.
 * One item per word; for lists learned in both directions one direction is
 * chosen – a direction the kid has already seen if possible. */
export const createTest = async (
  db: D1Database,
  kid: Kid,
  t = now(),
  rand = Math.random,
  size = TEST_SIZE,
  /** "Probetest": only the words of this exam (in the exam's directions). */
  examId?: string,
) => {
  let rows: CardRow[];
  let stateOf: Awaited<ReturnType<typeof loadStates>>;
  let directionsFor = (r: CardRow) => directionsOf(r.list_direction);
  if (examId) {
    const exam = await getExamOfKid(db, kid, examId);
    const loaded = await loadExamCards(db, kid, exam.id, t);
    const dirs = new Map<string, Direction[]>();
    for (const r of loaded.rows) dirs.set(r.vocab_id, [...(dirs.get(r.vocab_id) ?? []), r.list_direction]);
    rows = loaded.rows.filter((r, i) => loaded.rows.findIndex((x) => x.vocab_id === r.vocab_id) === i);
    stateOf = loaded.stateOf;
    directionsFor = (r) => dirs.get(r.vocab_id)!;
  } else ({ rows, stateOf } = await loadKidCards(db, kid, { activeOnly: true, t }));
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
    const dirs = directionsFor(r);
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
    exam_id: examId ?? null,
  };
  await db
    .prepare('INSERT INTO tests (id, kid_id, items, total, created_at, exam_id) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(test.id, kid.id, JSON.stringify(items), test.total, t, test.exam_id)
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
 * narrows the list first. direction defaults to to_foreign (Deutsch →
 * Fremdsprache, as most school tests ask). */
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
  const direction = sel.direction ?? 'to_foreign';
  if (!isListDirection(direction)) throw new UserError('Richtung muss to_native, to_foreign oder both sein.');
  return { list, vocab: chosen, direction, assigned: !!assigned };
};

const examVocabStmts = (db: D1Database, examId: string, sel: { vocab: Vocab[]; direction: ListDirection }) =>
  sel.vocab.flatMap((v) =>
    directionsOf(sel.direction).map((d) =>
      db.prepare('INSERT OR IGNORE INTO exam_vocab (exam_id, vocab_id, direction) VALUES (?, ?, ?)').bind(examId, v.id, d),
    ),
  );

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
    db.prepare('SELECT vocab_id, direction FROM exam_vocab WHERE exam_id = ?').bind(exam.id).all<{ vocab_id: string; direction: string }>(),
    db
      .prepare(
        `SELECT r.vocab_id, r.direction, r.grade, r.reviewed_at FROM reviews r
         WHERE r.kid_id = ?1 AND r.mode != 'practice' AND r.reviewed_at <= ?2
           AND EXISTS (SELECT 1 FROM exam_vocab ev WHERE ev.exam_id = ?3 AND ev.vocab_id = r.vocab_id AND ev.direction = r.direction)
         ORDER BY r.reviewed_at, r.id`,
      )
      .bind(kidId, upcoming ? t : Math.min(t, examCutoff(exam.date)), exam.id)
      .all<{ vocab_id: string; direction: string; grade: Grade; reviewed_at: number }>(),
  ]);
  const byCard = new Map<string, { grade: Grade; at: number }[]>();
  for (const a of answers.results) {
    const key = `${a.vocab_id}|${a.direction}`;
    byCard.set(key, [...(byCard.get(key) ?? []), { grade: a.grade, at: a.reviewed_at }]);
  }
  return items.results.map((r) => ({ vocabId: r.vocab_id, direction: r.direction, ...progressOf(byCard.get(`${r.vocab_id}|${r.direction}`) ?? []) }));
};

export interface ExamInfo {
  exam: Exam;
  /** Days until the exam (0 = today, negative = over). */
  daysLeft: number;
  lists: { id: string; name: string; foreign_lang: string }[];
  /** Directions asked in the test. */
  directions: Direction[];
  readiness: Readiness;
  /** Hidden by the parents for this kid (only with includeHidden). */
  hidden: boolean;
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
        directions: [...new Set(items.map((i) => i.direction as Direction))],
        readiness: examReadiness(items, exam.date, daysLeft >= 0 ? daysLeft : null),
        hidden: !!hidden,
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
// Rounds are stored by the gamification store (recordRound, POST /api/rounds),
// one table for points and for "Heute zu tun".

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

/** The languages the kid learns (active lists with words), in assignment order, with their numbers. */
export const kidLanguages = async (db: D1Database, kid: Kid, t = now()): Promise<TodoLangInput[]> => {
  const [assignments, { rows, stateOf }, last] = await Promise.all([
    kidAssignments(db, kid.id),
    loadKidCards(db, kid, { activeOnly: true, t }),
    db
      .prepare(
        `SELECT l.foreign_lang AS lang, MAX(r.reviewed_at) AS at FROM reviews r JOIN vocab v ON v.id = r.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE r.kid_id = ? GROUP BY l.foreign_lang`,
      )
      .bind(kid.id)
      .all<{ lang: string; at: number }>(),
  ]);
  const lastAt = new Map(last.results.map((r) => [r.lang, r.at]));
  const byLang = new Map<string, TodoLangInput>();
  for (const a of assignments.filter((x) => x.active)) {
    const lang = rows.find((r) => r.list_id === a.list_id)?.foreign_lang;
    if (!lang) continue;
    const l = byLang.get(lang) ?? { lang, name: languageName(lang), cards: 0, due: 0, fresh: 0, lastPracticedAt: lastAt.get(lang) ?? null };
    for (const r of rows.filter((x) => x.list_id === a.list_id))
      for (const d of directionsOf(a.direction)) {
        const s = stateOf(r.vocab_id, d);
        l.cards++;
        if (!s) l.fresh++;
        else if (s.due_at <= t) l.due++;
      }
    byLang.set(lang, l);
  }
  return [...byLang.values()];
};

/** Inputs of the day plan: languages with their new words, upcoming tests with their words not introduced yet. */
const planInputs = async (db: D1Database, kid: Kid, t: number) => {
  const [langs, exams, { rows, stateOf }] = await Promise.all([kidLanguages(db, kid, t), kidExams(db, kid, { t }), loadKidCards(db, kid, { activeOnly: true, t })]);
  const seen = (id: string) => !!(stateOf(id, 'to_foreign') || stateOf(id, 'to_native'));
  const examInputs: PlanExamInput[] = await Promise.all(
    exams.map(async (e) => {
      const ids = new Set<string>();
      const unintroduced: { lang: string; vocabId: string }[] = [];
      for (const r of await loadExamRows(db, e.exam.id))
        if (!ids.has(r.vocab_id)) {
          ids.add(r.vocab_id);
          if (!seen(r.vocab_id)) unintroduced.push({ lang: r.foreign_lang, vocabId: r.vocab_id });
        }
      return { id: e.exam.id, name: e.exam.name, date: e.exam.date, daysLeft: e.daysLeft, langs: [...new Set(e.lists.map((l) => l.foreign_lang))], unintroduced };
    }),
  );
  const examWordIds = new Set(examInputs.flatMap((e) => e.unintroduced.map((u) => u.vocabId)));
  const planLangs: PlanLangInput[] = langs.map((l) => ({
    ...l,
    // Same order as the rounds take them: round-robin over the lists, newest assigned first.
    freshWords: [
      ...new Set(
        roundRobin(
          rows.filter((r) => r.foreign_lang === l.lang && !seen(r.vocab_id) && !examWordIds.has(r.vocab_id)),
          (r) => r.list_id,
        ).map((r) => r.vocab_id),
      ),
    ],
  }));
  return { langs, exams, planLangs, examInputs };
};

/**
 * Today's plan (daily-plan.ts): read from daily_plans; built and stored if
 * missing, from an older version or stale (lists, languages or tests changed).
 * Idempotent: the cron trigger and the app use the same function.
 */
export const ensureDailyPlan = async (db: D1Database, kid: Kid, t = now()) => {
  const date = berlinDate(t);
  const inputs = await planInputs(db, kid, t);
  const sig = planSig(inputs.planLangs, inputs.examInputs);
  const row = await db.prepare('SELECT plan FROM daily_plans WHERE kid_id = ? AND date = ?').bind(kid.id, date).first<{ plan: string }>();
  let plan: DayPlan | null = null;
  try {
    plan = row ? (JSON.parse(row.plan) as DayPlan) : null;
  } catch {
    plan = null;
  }
  if (!plan || plan.version !== PLAN_VERSION || plan.sig !== sig) {
    plan = buildDayPlan({ date, t, sessionSize: kid.session_size, langs: inputs.planLangs, exams: inputs.examInputs });
    await db
      .prepare(
        `INSERT INTO daily_plans (kid_id, date, plan, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(kid_id, date) DO UPDATE SET plan = excluded.plan, created_at = excluded.created_at`,
      )
      .bind(kid.id, date, JSON.stringify(plan), t)
      .run();
  }
  return { plan, ...inputs };
};

/** Cron trigger (src/worker.ts): plans the day of every kid. Returns how many. */
export const planAllKids = async (db: D1Database, t = now()) => {
  const kids = (await db.prepare(`SELECT ${KID_COLS} FROM kids`).all<Kid>()).results;
  let n = 0;
  for (const kid of kids)
    try {
      await ensureDailyPlan(db, kid, t);
      n++;
    } catch (e) {
      console.error('daily plan failed', kid.id, e);
    }
  return n;
};

/** "Heute zu tun" from today's plan, plus the upcoming exams. `oral`: speech recognition is available. */
export const kidTodos = async (db: D1Database, kid: Kid, t = now(), opts: { oral?: boolean } = {}) => {
  const [{ plan, exams, langs }, today] = await Promise.all([ensureDailyPlan(db, kid, t), roundsToday(db, kid.id, t)]);
  const items = plan.todos
    .filter((i) => opts.oral !== false || i.style === 'written')
    .map((i) => ({ ...i, done: today.done.has(i.key) || i.examKind === 'warmup' }))
    .map((it, i) => ({ it, i }))
    .sort((a, b) => Number(a.it.done) - Number(b.it.done) || a.i - b.i)
    .map((x) => x.it);
  return { items, allDone: items.length > 0 && items.every((i) => i.done), exams, langs, plan, roundsToday: today.total };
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
