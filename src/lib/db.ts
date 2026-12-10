import { newId } from './crypto';
import { type DistractorGenerator, type DistractorSet, cleanDistractors, listDistractors, MC_TO_GRADUATE, mcOptions } from './distractors';
import { berlinDate, daysBetween, examCoverage, examDueAt, type ExamItemState, examReadiness, isIsoDate, NO_NEW_BEFORE_EXAM_DAYS, type Readiness } from './exam';
import { orderRound, withIntros } from './round-order';
import { type AnswerFormat, type AnswerResult, type CardState, dayGradeOf, LEARNING_ANSWERS, loadCardStates } from './answers';
import { languageName } from './langs';
import { judgeAnswer, type Verdict } from './match';
import { DEFAULT_ROUND_SIZE, MAX_ROUND_SIZE, newWordBudget, NEW_WORDS_PER_ROUND, type PackageSize, ROUND_TIME_MS, TODO_ROUNDS_PER_DAY, pickKnownRound, pickMcRound, roundCap, roundCounts, roundRobin, seededRand, type WordCandidate } from './packages';
import { type ExamIntroInput, examIntros, finalRequired, planSettings, splitKey, updateRequired } from './day-record';
import { buildTodos, doneKey, sortTodos, TEST_WORDS, TODO_STYLES, type TodoExamInput, type TodoItem, type TodoLangInput, type TodoStyle } from './plan';
import { voiceFor } from './voices';
import { enqueueClips, type JobQueue } from './tts-queue';
import { answerRef, type CardAudio } from './speech-texts';
import type { ClipRef } from './voices';
import {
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
  AND NOT EXISTS (SELECT 1 FROM students k WHERE k.family_id = m.family_id)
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

/** A kid (table students); daily_new_limit / session_size are new_words_per_day / words_per_round. */
const KID_COLS = 'id, family_id, name, emoji, color, new_words_per_day AS daily_new_limit, words_per_round AS session_size';

export const listKids = async (db: D1Database, familyId: string) =>
  (
    await db
      .prepare(`SELECT ${KID_COLS} FROM students WHERE family_id = ? ORDER BY created_at`)
      .bind(familyId)
      .all<Kid>()
  ).results;

/** A kid by id (no family check: for internal use with a known kid). */
export const kidById = async (db: D1Database, id: string) => {
  const kid = await db.prepare(`SELECT ${KID_COLS} FROM students WHERE id = ?`).bind(id).first<Kid>();
  if (!kid) throw new UserError('Dieses Kind gibt es nicht.');
  return kid;
};

/** Look a kid up by id or (case-insensitive) name, scoped to the family. */
export const findKid = async (db: D1Database, familyId: string, ref: string): Promise<Kid> => {
  const kid = await db
    .prepare(
      `SELECT ${KID_COLS} FROM students WHERE family_id = ?1 AND (id = ?2 OR lower(name) = lower(?2)) LIMIT 1`,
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
  };
  await db
    .prepare(
      `INSERT INTO students (id, family_id, name, emoji, color, new_words_per_day, words_per_round, created_at)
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
  next.name = next.name.trim();
  const langs = plan_langs === undefined ? undefined : [...new Set((plan_langs ?? []).map((l) => normLang(l)))];
  const styles = plan_styles === undefined ? undefined : [...new Set(plan_styles ?? [])];
  await db.batch([
    db
      .prepare('UPDATE students SET name = ?, emoji = ?, color = ?, new_words_per_day = ?, words_per_round = ? WHERE id = ?')
      .bind(next.name, next.emoji, next.color, next.daily_new_limit, next.session_size, kid.id),
    ...(langs
      ? [
          db.prepare('DELETE FROM student_languages WHERE student_id = ?').bind(kid.id),
          ...langs.map((l) => db.prepare('INSERT INTO student_languages (student_id, lang) VALUES (?, ?)').bind(kid.id, l)),
        ]
      : []),
    ...(styles
      ? [
          db.prepare('DELETE FROM student_task_types WHERE student_id = ?').bind(kid.id),
          ...styles.map((x) => db.prepare('INSERT INTO student_task_types (student_id, task_type) VALUES (?, ?)').bind(kid.id, x)),
        ]
      : []),
  ]);
  return next;
};

/** The kid's settings of "Heute zu tun" (tables student_languages /
 * student_task_types; no rows = all). */
export const kidSettings = async (db: D1Database, kidId: string) => {
  const [langs, styles] = await Promise.all([
    db.prepare('SELECT lang FROM student_languages WHERE student_id = ? ORDER BY lang').bind(kidId).all<{ lang: string }>(),
    db.prepare('SELECT task_type FROM student_task_types WHERE student_id = ? ORDER BY task_type').bind(kidId).all<{ task_type: string }>(),
  ]);
  return planSettings({ langs: langs.results.map((r) => r.lang), styles: styles.results.map((r) => r.task_type) });
};

export const deleteKid = (db: D1Database, kid: Kid) => db.prepare('DELETE FROM students WHERE id = ?').bind(kid.id).run();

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
export const deleteList = async (db: D1Database, list: List) => db.prepare('DELETE FROM lists WHERE id = ?').bind(list.id).run();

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
/** What a spoken answer is checked against: always the foreign word (only German → foreign is asked). */
export const spokenTarget = async (db: D1Database, familyId: string, vocabId: string) => {
  const v = await getVocabInFamily(db, familyId, vocabId);
  const list = await findList(db, familyId, v.list_id);
  return { expected: v.foreign_text, lang: list.foreign_lang, native: false };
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
  const textChanged = next.foreign_text !== v.foreign_text || next.native_text !== v.native_text;
  await db.batch([
    db.prepare('UPDATE vocab SET foreign_text = ?, native_text = ?, example = ?, notes = ? WHERE id = ?').bind(next.foreign_text, next.native_text, next.example, next.notes, v.id),
    // Distractors were made for the old text: gone, made again (manage.ts queues the job).
    ...(textChanged
      ? [db.prepare('DELETE FROM distractors WHERE vocab_id = ?').bind(v.id), db.prepare('UPDATE vocab SET distractors_requested_at = NULL WHERE id = ?').bind(v.id)]
      : []),
  ]);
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

/** Assigns a list to a kid (or re-activates it). */
export const assignList = async (db: D1Database, kid: Kid, list: List, t = now()) =>
  db
    .prepare(
      `INSERT INTO student_lists (student_id, list_id, active, created_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(student_id, list_id) DO UPDATE SET active = 1`,
    )
    .bind(kid.id, list.id, t)
    .run();

export const unassignList = async (db: D1Database, kid: Kid, list: List) =>
  db.prepare('DELETE FROM student_lists WHERE student_id = ? AND list_id = ?').bind(kid.id, list.id).run();

export const setAssignmentActive = async (db: D1Database, kid: Kid, list: List, active: boolean) =>
  db
    .prepare('UPDATE student_lists SET active = ? WHERE student_id = ? AND list_id = ?')
    .bind(active ? 1 : 0, kid.id, list.id)
    .run();

export const kidAssignments = async (db: D1Database, kidId: string) =>
  (
    await db
      .prepare(
        `SELECT kl.student_id AS kid_id, kl.list_id, kl.active, l.name, l.foreign_lang, l.native_lang
         FROM student_lists kl JOIN lists l ON l.id = kl.list_id WHERE kl.student_id = ? ORDER BY kl.created_at`,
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
        `SELECT kl.student_id AS kid_id, kl.list_id, kl.active, k.name, k.emoji, k.color
         FROM student_lists kl JOIN students k ON k.id = kl.student_id WHERE kl.list_id = ? AND k.family_id = ? ORDER BY k.created_at`,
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
  position: number;
  list_created: number;
  /** When the list was assigned to the kid (newest first for new words). */
  assigned_at?: number;
}
/** The level of a word (dayLevel: by days with right answers). */
const levelOfState = (s: Pick<CardState, 'last_grade' | 'good_days'> | null | undefined): Level =>
  s ? dayLevel({ last: s.last_grade, goodDays: s.good_days }) : 'new';

/** One question as the tablet shows it. */
export interface SessionCard {
  vocabId: string;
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
  /** "Kennenlernen" card of a new word that this round then asks: the foreign
   * word with its meaning (prompt = foreign, answer = German); not stored. */
  intro?: boolean;
  /** Multiple choice (distractors.ts): the options, the answer among them. */
  mc?: string[];
  /** What each option is (same order as mc): a word's side or a distractor – for its clip (speech-texts.ts). */
  mcRefs?: (ClipRef | null)[];
  /** Clip URLs, added when the page is rendered (speech-texts.ts#withAudio), not stored. */
  audio?: CardAudio;
  /** Asked as practice (a known word in a multiple-choice round, the words of a
   * finished written test): stored, does not touch the schedule (session_words.practice). */
  practice?: boolean;
}

/** The question of a word: German → foreign. */
export const toCard = (r: CardRow, isNew: boolean): SessionCard => ({
  vocabId: r.vocab_id,
  listId: r.list_id,
  listName: r.list_name,
  prompt: r.native_text,
  answer: r.foreign_text,
  promptLang: r.native_lang,
  answerLang: r.foreign_lang,
  example: r.example,
  notes: r.notes,
  isNew,
});

/** The "Kennenlernen" card of a new word: the foreign word with its meaning. */
const introCard = (r: CardRow): SessionCard => ({
  ...toCard(r, true),
  prompt: r.foreign_text,
  answer: r.native_text,
  promptLang: r.foreign_lang,
  answerLang: r.native_lang,
  intro: true,
});

/** The kid's card states (replayed from the answers, answers.ts). Words of an
 * upcoming exam get the compressed exam interval applied to due_at (see
 * examDueAt in exam.ts). */
const loadStates = async (db: D1Database, kid: Kid, t: number) => {
  const [states, examWords] = await Promise.all([
    loadCardStates(db, kid.id),
    db
      .prepare(
        `SELECT ev.vocab_id, MIN(e.date) AS date FROM exam_vocab ev JOIN exams e ON e.id = ev.exam_id
         WHERE ${examForKidSql('e', '?1')} AND e.date >= ?2 GROUP BY ev.vocab_id`,
      )
      .bind(kid.id, berlinDate(t))
      .all<{ vocab_id: string; date: string }>(),
  ]);
  for (const w of examWords.results) {
    const s = states.get(w.vocab_id);
    if (s) states.set(w.vocab_id, { ...s, due_at: examDueAt(s.due_at, s.last_reviewed_at, w.date) });
  }
  return (vocabId: string) => states.get(vocabId);
};

const loadKidCards = async (db: D1Database, kid: Kid, opts: { listId?: string; activeOnly: boolean; t?: number }) => {
  const rows = (
    await db
      .prepare(
        `SELECT v.id AS vocab_id, v.list_id, l.name AS list_name, v.foreign_text, v.native_text, v.example, v.notes,
                l.foreign_lang, l.native_lang, v.position, l.created_at AS list_created,
                kl.created_at AS assigned_at
         FROM student_lists kl JOIN lists l ON l.id = kl.list_id JOIN vocab v ON v.list_id = l.id
         WHERE kl.student_id = ?1 AND (?2 = 0 OR kl.active = 1) AND (?3 IS NULL OR kl.list_id = ?3)
         ORDER BY kl.created_at DESC, kl.list_id, v.position`,
      )
      .bind(kid.id, opts.activeOnly ? 1 : 0, opts.listId ?? null)
      .all<CardRow>()
  ).results;
  return { rows, stateOf: await loadStates(db, kid, opts.t ?? now()) };
};

/** The words of an exam (whether or not their list is assigned), one row per word. */
const loadExamRows = async (db: D1Database, examId: string) =>
  (
    await db
      .prepare(
        `SELECT DISTINCT v.id AS vocab_id, v.list_id, l.name AS list_name, v.foreign_text, v.native_text, v.example, v.notes,
                l.foreign_lang, l.native_lang, v.position, l.created_at AS list_created
         FROM exam_vocab ev JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE ev.exam_id = ? ORDER BY l.created_at, v.position`,
      )
      .bind(examId)
      .all<CardRow>()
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
}

/** An upcoming test of the kid with its words (one language or several). */
interface UpcomingExam {
  exam: Exam;
  daysLeft: number;
  rows: CardRow[];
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
 *  - a counted free-recall answer (written, oral, photo, typed – also older
 *    answers), or the last MC_TO_GRADUATE counted multiple-choice answers in a
 *    row right;
 *  - learned in the old flow (Levin's decision): any earlier right answer that
 *    was not multiple choice (also practice and the old other direction), or a
 *    counted answer of a word that never had a multiple-choice answer.
 */
export const knownWords = async (db: D1Database, kidId: string, ids: string[]) => {
  if (!ids.length) return new Set<string>();
  const rows = (
    await db
      .prepare(
        `SELECT vocab_id, format, result, counts FROM ${LEARNING_ANSWERS}
         WHERE student_id = ? AND vocab_id IN (SELECT value FROM json_each(?)) ORDER BY at, seq`,
      )
      .bind(kidId, JSON.stringify([...new Set(ids)]))
      .all<{ vocab_id: string; format: string | null; result: string; counts: number }>()
  ).results;
  const out = new Set<string>();
  const hadMc = new Set(rows.filter((r) => r.format === 'mc').map((r) => r.vocab_id));
  const streak = new Map<string, number>();
  for (const r of rows) {
    if (r.format !== 'mc') {
      if (r.counts || r.result !== 'wrong') out.add(r.vocab_id);
    } else if (r.counts) streak.set(r.vocab_id, r.result === 'wrong' ? 0 : (streak.get(r.vocab_id) ?? 0) + 1);
    if (r.counts && !hadMc.has(r.vocab_id)) out.add(r.vocab_id);
  }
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
  // Met before: any stored answer (also of the old other direction, kept as practice).
  const seenIds = new Set(
    (
      await db
        .prepare('SELECT DISTINCT vocab_id FROM answers WHERE student_id = ? AND vocab_id IN (SELECT value FROM json_each(?))')
        .bind(kid.id, JSON.stringify(ids))
        .all<{ vocab_id: string }>()
    ).results.map((r) => r.vocab_id),
  );
  const seen = (id: string) => !!stateOf(id) || seenIds.has(id);
  const cands: WordCandidate<SessionCard>[] = [...byWord.values()].map((r) => {
    const s = stateOf(r.vocab_id);
    const isNew = !seen(r.vocab_id);
    return {
      card: toCard(r, !s),
      vocabId: r.vocab_id,
      listId: r.list_id,
      isNew,
      known: known.has(r.vocab_id),
      due: !!s && s.due_at <= t,
      dueAt: s?.due_at ?? Infinity,
      lastGrade: s?.last_grade ?? null,
      lastSeenAt: s?.last_seen_at ?? s?.last_reviewed_at ?? null,
      mastery: s ? masteryOf(s) : 0,
      examDays: examDays.get(r.vocab_id) ?? null,
      secure: levelOfState(s) === 'secure',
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
          `SELECT COUNT(DISTINCT r.vocab_id) AS n FROM ${LEARNING_ANSWERS} r JOIN vocab v ON v.id = r.vocab_id JOIN lists l ON l.id = v.list_id
           WHERE r.student_id = ?1 AND l.foreign_lang = ?2 AND r.at >= ?3
             AND NOT EXISTS (SELECT 1 FROM answers p WHERE p.student_id = ?1 AND p.vocab_id = r.vocab_id AND p.at < ?3)`,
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
      picks = pickMcRound(ctx.cands, n, { ...pick, introduce, newBudget: Math.min(left, newWordBudget({ examSoon })), maxNew: left });
    }
    const chosen = picks.map((p) => (p.practice ? { ...p.cand.card, practice: true } : p.cand.card));
    const withIntro = withIntros(chosen, ctx.seen, (c) => introCard(ctx.byWord.get(c.vocabId)!));
    const mc = await withMultipleChoice(db, withIntro, t, ctx.pool);
    mcMissing = mc.missing;
    // A word without enough options cannot be asked here (no self-check): left out, with its introduction.
    const asked = new Set(mc.cards.filter((c) => !c.intro && c.mc).map((c) => c.vocabId));
    cards = orderRound(mc.cards.filter((c) => asked.has(c.vocabId)));
  } else {
    // Filled with new words when too few are known: those are met first ("Kennenlernen").
    const chosen = pickKnownRound(ctx.cands, n, pick).map((c) => c.card);
    cards = orderRound(withIntros(chosen, ctx.seen, (c) => introCard(ctx.byWord.get(c.vocabId)!)));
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
  id: string;
  vocab_id: string;
  position: number;
  text: string;
  model: string | null;
}

/** The stored distractors of words, by word, in order (table distractors). */
const distractorRows = async (db: D1Database, ids: string[]) => {
  const out = new Map<string, DistractorRow[]>();
  const rows = (
    await db
      .prepare('SELECT * FROM distractors WHERE vocab_id IN (SELECT value FROM json_each(?)) ORDER BY vocab_id, position')
      .bind(JSON.stringify([...new Set(ids)]))
      .all<DistractorRow>()
  ).results;
  for (const r of rows) out.set(r.vocab_id, [...(out.get(r.vocab_id) ?? []), r]);
  return out;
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
    const rows = stored.get(c.vocabId) ?? [];
    if (!rows.length) missing.add(c.vocabId);
    const mine = rows;
    const side = 'foreign';
    const sameList = pool.filter((v) => v.list_id === c.listId);
    const options = mcOptions(
      c.answer,
      cleanDistractors(
        mine.map((r) => r.text),
        word.foreign_text,
      ),
      [...listDistractors(word, sameList, side), ...listDistractors(word, pool, side)],
      seededRand(`${c.vocabId}|to_foreign|${day}`),
    );
    if (!options) return c;
    // What each option is (for its clip): the answer, a stored distractor or another word of the pool.
    const refs = new Map<string, ClipRef>();
    const put = (text: unknown, ref: ClipRef) => {
      if (typeof text !== 'string') return;
      const k = text.trim().replace(/\s+/g, ' ');
      if (!refs.has(k)) refs.set(k, ref);
    };
    put(c.answer, answerRef(c));
    for (const r of mine) put(r.text, { distractorId: r.id });
    for (const w of [...sameList, ...pool]) put(w.foreign_text, { vocabId: w.vocab_id, side });
    const mcRefs = options.map((o) => refs.get(o.trim().replace(/\s+/g, ' ')) ?? null);
    if (mcRefs.includes(null)) console.error('mc: option without a stored source', c.vocabId, JSON.stringify(options));
    return { ...c, mc: options, mcRefs };
  });
  return { cards: out, missing: [...missing] };
};

/** Stores the distractors of a word, replacing its old ones (one row per
 * option, table distractors). `model`: the exact model id that made them;
 * null = given by hand (parents, MCP). Only if the word still has the text
 * they were made for (a word corrected meanwhile gets new ones). */
export const saveDistractors = async (db: D1Database, v: { id: string; foreign_text: string; native_text: string }, set: Partial<DistractorSet>, model: string | null) => {
  const guard = 'EXISTS (SELECT 1 FROM vocab WHERE id = ? AND foreign_text = ? AND native_text = ?)';
  const insert = db.prepare(`INSERT INTO distractors (id, vocab_id, direction, position, text, model) SELECT ?, ?, ?, ?, ?, ? WHERE ${guard}`);
  const rows = [
    ...cleanDistractors(set.toForeign, v.foreign_text).map((text, i) => ['to_foreign', i, text] as const),
    ...cleanDistractors(set.toNative, v.native_text).map((text, i) => ['to_native', i, text] as const),
  ];
  await db.batch([
    db.prepare(`DELETE FROM distractors WHERE vocab_id = ? AND ${guard}`).bind(v.id, v.id, v.foreign_text, v.native_text),
    ...rows.map(([direction, position, text]) => insert.bind(newId(), v.id, direction, position, text, model, v.id, v.foreign_text, v.native_text)),
  ]);
};

/** Words that need distractors made: none stored and no job queued within the
 * last day (vocab.distractors_requested_at). Marks them as queued. */
export const markDistractorsNeeded = async (db: D1Database, ids: string[], t = now()) => {
  if (!ids.length) return [];
  const need = (
    await db
      .prepare(
        `SELECT v.id FROM vocab v WHERE v.id IN (SELECT value FROM json_each(?1))
           AND NOT EXISTS (SELECT 1 FROM distractors d WHERE d.vocab_id = v.id)
           AND (v.distractors_requested_at IS NULL OR v.distractors_requested_at < ?2)`,
      )
      .bind(JSON.stringify([...new Set(ids)]), t - DAY)
      .all<{ id: string }>()
  ).results.map((r) => r.id);
  if (need.length) await db.prepare('UPDATE vocab SET distractors_requested_at = ? WHERE id IN (SELECT value FROM json_each(?))').bind(t, JSON.stringify(need)).run();
  return need;
};

/** Backfill: words of the kid's active lists without any distractors and no
 * job queued within the last day (at most `limit`). */
export const kidWordsWithoutDistractors = async (db: D1Database, kid: Kid, limit = 200, t = now()) =>
  (
    await db
      .prepare(
        `SELECT v.id FROM student_lists kl JOIN vocab v ON v.list_id = kl.list_id
         WHERE kl.student_id = ? AND kl.active = 1 AND NOT EXISTS (SELECT 1 FROM distractors d WHERE d.vocab_id = v.id)
           AND (v.distractors_requested_at IS NULL OR v.distractors_requested_at < ?) LIMIT ?`,
      )
      .bind(kid.id, t - DAY, limit)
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
  if ((await distractorRows(db, [v.id])).get(v.id)?.length) return 'skipped';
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
  await saveDistractors(db, v, set, set.model);
  await enqueueClips(speechQueue, [v.id]);
  return 'made';
};

/** A round of the kid's round size (default: oral). */
export const buildSession = (db: D1Database, kid: Kid, t = now(), opts: PackageOptions = { mode: 'oral' }) => buildPackage(db, kid, opts, t);

/** An answer as the tablet sends it (src/scripts/learn.ts → POST /api/review). */
export interface AnswerInput {
  /** Made by the tablet (UUID): a repeated send of the same answer is stored once. */
  id: string;
  /** The round (session) the answer belongs to; null from older tablets. */
  sessionId: string | null;
  vocabId: string;
  format: AnswerFormat;
  result: AnswerResult;
  /** What the kid answered: the chosen option, the recognised text. */
  given?: string | null;
  /** The chosen wrong multiple-choice option, if it was a stored distractor. */
  distractorId?: string | null;
}

/** The session of an answer from an older tablet (no round id): one per kid and day. */
const fallbackSession = async (db: D1Database, kid: Kid, t: number) => {
  const id = `legacy-${kid.id}-${berlinDate(t)}`;
  await db
    .prepare("INSERT OR IGNORE INTO sessions (id, student_id, kind, started_at, finished_at) VALUES (?, ?, 'legacy', ?, ?)")
    .bind(id, kid.id, t, t)
    .run();
  return id;
};

/**
 * Stores one answer (table answers). Nothing else is written: whether it
 * moves the schedule is computed (view learning_answers: the first answer of
 * a word in its round, not practice), and so are due dates, levels and
 * progress (answers.ts#replayCards). A repeated send (same id) is "already
 * there". Returns false when it was.
 */
export const recordAnswer = async (db: D1Database, kid: Kid, input: AnswerInput, t = now()) => {
  const v = await getVocabInFamily(db, kid.family_id, input.vocabId);
  const session = input.sessionId
    ? await db.prepare('SELECT id FROM sessions WHERE id = ? AND student_id = ?').bind(input.sessionId, kid.id).first<{ id: string }>()
    : null;
  if (input.sessionId && !session) throw new UserError('Diese Runde gibt es nicht.');
  const sessionId = session?.id ?? (await fallbackSession(db, kid, t));
  const r = await db
    .prepare(
      `INSERT INTO answers (id, student_id, vocab_id, session_id, at, format, given, distractor_id, result)
       VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT id FROM distractors WHERE id = ? AND vocab_id = ?), ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(input.id, kid.id, v.id, sessionId, t, input.format, input.given?.slice(0, 200) ?? null, input.distractorId ?? null, v.id, input.result)
    .run();
  return r.meta.changes > 0;
};

// ────────────────────────────────── progress ────────────────────────────────

export interface ListProgress {
  listId: string;
  name: string;
  foreignLang: string;
  active: boolean;
  /** Words in the list. */
  words: number;
  /** Words asked at least once. */
  seen: number;
  /** Words that sit ("Sitzt"). */
  mastered: number;
  /** Words per level: Noch nicht dran / Wird geübt / Fast sicher / Sitzt. */
  levels: Record<Level, number>;
  /** Words due now. */
  due: number;
}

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
  const [{ rows, stateOf }, answers] = await Promise.all([
    loadKidCards(db, kid, { activeOnly: false, t }),
    db
      .prepare(`SELECT vocab_id, at, result, counts FROM ${LEARNING_ANSWERS} WHERE student_id = ?1 AND at >= ?2`)
      .bind(kid.id, t - 60 * DAY)
      .all<{ vocab_id: string; at: number; result: AnswerResult; counts: number }>(),
  ]);
  const lists: ListProgress[] = assignments.map((a) => {
    const words = rows.filter((r) => r.list_id === a.list_id);
    const levels: Record<Level, number> = { new: 0, learning: 0, almost: 0, secure: 0 };
    let seen = 0;
    let due = 0;
    for (const r of words) {
      const s = stateOf(r.vocab_id);
      if (s) seen++;
      if (a.active && s && s.due_at <= t) due++;
      levels[levelOfState(s)]++;
    }
    return { listId: a.list_id, name: a.name, foreignLang: a.foreign_lang, active: !!a.active, words: words.length, seen, mastered: levels.secure, levels, due };
  });
  // Per German calendar day.
  const perDay = new Map<string, { day: string; n: number; good: number }>();
  for (const r of answers.results) {
    const day = berlinDate(r.at);
    const d = perDay.get(day) ?? { day, n: 0, good: 0 };
    d.n++;
    if (r.result === 'correct') d.good++;
    perDay.set(day, d);
  }
  const days = [...perDay.values()].sort((a, b) => b.day.localeCompare(a.day));
  // The streak ("Serie") is not here: it lives in gamification (streakOf / kidStreak).
  // "Heute": counted answers of the German day (no in-round repeats).
  const today = answers.results.filter((r) => r.counts && r.at >= startOfToday(t) && r.at <= t);
  // Hardest words: most lapses (answers wrong after the first), from the replay.
  const states = await loadCardStates(db, kid.id);
  const text = new Map(rows.map((r) => [r.vocab_id, r]));
  const hard = [...states.values()].filter((s) => s.lapses > 0).sort((a, b) => b.lapses - a.lapses || b.reps - a.reps).slice(0, 10);
  const missing = hard.filter((s) => !text.has(s.vocab_id)).map((s) => s.vocab_id);
  if (missing.length)
    for (const v of (
      await db
        .prepare('SELECT id AS vocab_id, foreign_text, native_text FROM vocab WHERE id IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(missing))
        .all<{ vocab_id: string; foreign_text: string; native_text: string }>()
    ).results)
      text.set(v.vocab_id, v as CardRow);
  const hardest = hard
    .filter((s) => text.has(s.vocab_id))
    .map((s) => ({ foreign_text: text.get(s.vocab_id)!.foreign_text, native_text: text.get(s.vocab_id)!.native_text, lapses: s.lapses, reps: s.reps }));
  return {
    lists,
    reviewsToday: today.length,
    correctToday: today.filter((r) => r.result === 'correct').length,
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
 * fast richtig (correction shown, FSRS "Hard") or falsch (FSRS "Again").
 * Stored as a session (kind daily_written) with its words (session_words)
 * and, once a photo was read, one answer per word (format handwritten); the
 * answers count only once the kid presses "Fertig" (finished_at). */

export interface TestItem {
  n: number;
  vocab_id: string;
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
  /** What was read on the photo; null = nothing legible. */
  read: string | null;
  legible: boolean;
  /** `read` matched exactly; false = "fast richtig" (the UI shows the spelling). */
  exact: boolean;
  /** Why fast richtig / falsch ("Der Artikel ist „la“."). */
  note: string | null;
  /** The app's grade: good (richtig), hard (fast richtig), again (falsch). */
  grade: Grade;
}
export interface Test {
  id: string;
  kid_id: string;
  items: TestItem[];
  /** The latest reading of the photo; null = no photo read yet. */
  results: TestResult[] | null;
  /** Photos read (each is a paid API call, capped at MAX_TEST_READS). */
  reads: number;
  score: number | null;
  total: number;
  created_at: number;
  finished_at: number | null;
}

const RESULT_GRADE: Record<AnswerResult, Grade> = { correct: 'good', almost: 'hard', wrong: 'again' };
const GRADE_RESULT: Record<Grade, AnswerResult> = { good: 'correct', hard: 'almost', again: 'wrong' };

/** A written test from its session, words and answers. */
const loadTest = async (db: D1Database, where: string, ...args: unknown[]): Promise<Test | null> => {
  const s = await db
    .prepare(`SELECT s.id, s.student_id, s.started_at, s.finished_at, s.photo_reads FROM sessions s ${where}`)
    .bind(...args)
    .first<{ id: string; student_id: string; started_at: number; finished_at: number | null; photo_reads: number }>();
  if (!s) return null;
  const [words, answers] = await Promise.all([
    db
      .prepare(
        `SELECT w.position AS n, w.vocab_id, v.native_text AS prompt, v.foreign_text AS expected, l.foreign_lang AS lang
         FROM session_words w JOIN vocab v ON v.id = w.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE w.session_id = ? ORDER BY w.position`,
      )
      .bind(s.id)
      .all<TestItem>(),
    db.prepare('SELECT vocab_id, given, result FROM answers WHERE session_id = ?').bind(s.id).all<{ vocab_id: string; given: string | null; result: AnswerResult }>(),
  ]);
  const items = words.results;
  const byWord = new Map(answers.results.map((a) => [a.vocab_id, a]));
  const results = answers.results.length
    ? items.map((it): TestResult => {
        const a = byWord.get(it.vocab_id);
        const read = a?.given ?? null;
        const grade = a ? RESULT_GRADE[a.result] : 'again';
        return {
          n: it.n,
          read,
          legible: read != null,
          exact: grade === 'good',
          note: (read && grade !== 'good' ? judgeAnswer([read], it.expected, { lang: it.lang }).note : null) ?? null,
          grade,
        };
      })
    : null;
  return {
    id: s.id,
    kid_id: s.student_id,
    items,
    results,
    reads: s.photo_reads,
    score: s.finished_at != null && results ? results.filter((r) => r.grade !== 'again').length : null,
    total: items.length,
    created_at: s.started_at,
    finished_at: s.finished_at,
  };
};

/** Starts a written test in one language (`lang`; default: the first assigned). */
export const createTest = async (db: D1Database, kid: Kid, opts: { lang?: string; n?: number } = {}, t = now()) => {
  const ctx = await loadWordCandidates(db, kid, { lang: opts.lang }, t);
  const n = Math.max(1, Math.min(MAX_ROUND_SIZE, opts.n ?? TEST_WORDS));
  // Known words first, filled with recently seen and then new words (pickKnownRound).
  const picked = pickKnownRound(ctx.cands, n, { now: t, todayStart: startOfToday(t), rng: seededRand(`test|${kid.id}|${t}`) });
  if (!picked.length || !ctx.lang) throw new UserError('In dieser Sprache gibt es noch keine Wörter für einen Test.');
  const id = newId();
  // Two taps at once: the unique index (one open test per language and day) keeps the first.
  const made = await db
    .prepare("INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, started_at) VALUES (?, ?, 'daily_written', ?, ?)")
    .bind(id, kid.id, ctx.lang, t)
    .run();
  if (made.meta.changes)
    await db.batch(picked.map(({ card: c }, i) => db.prepare('INSERT INTO session_words (session_id, position, vocab_id) VALUES (?, ?, ?)').bind(id, i + 1, c.vocabId)));
  return (await openTest(db, kid, t, ctx.lang))!;
};

export const getTest = async (db: D1Database, familyId: string, id: string) => {
  const test = await loadTest(db, "JOIN students k ON k.id = s.student_id WHERE s.id = ? AND k.family_id = ? AND s.kind = 'daily_written'", id, familyId);
  if (!test) throw new UserError('Diesen Test gibt es nicht.');
  return test;
};

/** The kid's unfinished test of today (optionally in one language), so a
 * reload or a second tap the same day goes on with the sheet already written
 * ("angefangen"); a test of an earlier day is not resumed. */
export const openTest = async (db: D1Database, kid: Kid, t = now(), lang?: string) =>
  loadTest(
    db,
    "WHERE s.student_id = ? AND s.kind = 'daily_written' AND s.finished_at IS NULL AND s.day = ? AND (? IS NULL OR s.lang = ?) ORDER BY s.started_at DESC LIMIT 1",
    kid.id,
    berlinDate(t),
    lang ?? null,
    lang ?? null,
  );

/** The written test of a to-do: today's open one of the language, else a new one. */
export const todaysTest = async (db: D1Database, kid: Kid, lang?: string, t = now()) => (await openTest(db, kid, t, lang)) ?? createTest(db, kid, { lang }, t);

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
    return { n: it.n, read: a?.legible && text ? text : null, legible: !!a?.legible && !!text, exact: j?.exact ?? false, note: j?.note ?? null, grade: j ? VERDICT_GRADE[j.verdict] : 'again' };
  });
};

export const MAX_TEST_READS = 5;

/** Reserves a photo before it is sent to be read; false once the test has used
 * up its attempts or is finished. Reserving first keeps parallel uploads
 * within the limit; a read that fails gives its photo back (releaseTestRead). */
export const claimTestRead = async (db: D1Database, test: Test) => {
  const r = await db
    .prepare('UPDATE sessions SET photo_reads = photo_reads + 1 WHERE id = ? AND finished_at IS NULL AND photo_reads < ?')
    .bind(test.id, MAX_TEST_READS)
    .run();
  return r.meta.changes > 0;
};

/** Gives back a photo reserved by claimTestRead whose read produced no grading. */
export const releaseTestRead = async (db: D1Database, test: Test) => {
  await db.prepare('UPDATE sessions SET photo_reads = photo_reads - 1 WHERE id = ? AND photo_reads > 0').bind(test.id).run();
};

/** Reads one photo of the sheet: null when the test has no photos left.
 * Only a photo that ends in a grading counts against MAX_TEST_READS; when
 * reading fails (service error, unreadable photo) the photo is given back
 * and the error is passed on. */
export const readTestSheet = async (db: D1Database, test: Test, read: () => Promise<ReadAnswer[]>, t = now()) => {
  if (!(await claimTestRead(db, test))) return null;
  try {
    const results = gradeAnswers(test.items, await read());
    await saveTestReading(db, test, results, t);
    return results;
  } catch (e) {
    await releaseTestRead(db, test);
    throw e;
  }
};

/** Keeps what was read from the photo (one answer per word, replacing an
 * earlier reading) until the kid presses "Fertig". */
export const saveTestReading = async (db: D1Database, test: Test, results: TestResult[], t = now()) => {
  const open = `EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND finished_at IS NULL)`;
  const insert = db.prepare(
    `INSERT INTO answers (id, student_id, vocab_id, session_id, at, format, given, result)
     SELECT ?2, ?3, ?4, ?1, ?5, 'handwritten', ?6, ?7 WHERE ${open}`,
  );
  await db.batch([
    db.prepare(`DELETE FROM answers WHERE session_id = ?1 AND ${open}`).bind(test.id),
    ...test.items.map((it) => {
      const r = results.find((x) => x.n === it.n);
      return insert.bind(test.id, newId(), test.kid_id, it.vocab_id, t, r?.read ?? null, GRADE_RESULT[r?.grade ?? 'again']);
    }),
  ]);
};

/**
 * "Fertig": the read sheet counts – every answer goes into the schedule
 * (fast richtig = "Hard") and the test points are booked (trigger
 * written_test_points). The test is the written round of "Heute zu tun" in
 * its language when at least half of the answers were written (roundCounts).
 * Finishing twice is harmless: the second call changes nothing.
 */
export const finishTest = async (db: D1Database, kid: Kid, test: Test, t = now()) => {
  if (test.kid_id !== kid.id) throw new UserError('Dieser Test gehört einem anderen Kind.');
  if (!test.results) throw new UserError('Mach erst ein Foto von deinem Zettel.');
  const claimed = await db.prepare('UPDATE sessions SET finished_at = ? WHERE id = ? AND finished_at IS NULL').bind(t, test.id).run();
  const done = (await loadTest(db, 'WHERE s.id = ?', test.id))!;
  const score = done.score ?? 0;
  if (!claimed.meta.changes) return { score, total: done.total, alreadyFinished: true, counted: false };
  const answered = done.results!.filter((r) => r.read).length;
  return {
    score,
    total: done.total,
    alreadyFinished: false,
    counted: roundCounts(answered, done.total),
    wrong: done.items.filter((it) => done.results!.find((r) => r.n === it.n)?.grade === 'again').map((it) => it.vocab_id),
  };
};

const getTestOfKid = async (db: D1Database, kid: Kid, id: string) => {
  const test = await loadTest(db, "WHERE s.id = ? AND s.student_id = ? AND s.kind = 'daily_written'", id, kid.id);
  if (!test) throw new UserError('Diesen Test gibt es nicht.');
  return test;
};

/** Words answered wrong in a finished test of the kid (the practice round after it). */
export const testWrongWords = async (db: D1Database, kid: Kid, id: string) => {
  const test = await getTestOfKid(db, kid, id);
  if (!test.finished_at || !test.results) return { test, words: [] as string[] };
  const wrong = new Set(test.results.filter((r) => r.grade === 'again').map((r) => r.n));
  return { test, words: test.items.filter((it) => wrong.has(it.n)).map((it) => it.vocab_id) };
};

/** Finished tests, newest first (parent area and MCP). */
export const kidTests = async (db: D1Database, kidId: string, limit = 20) => {
  const ids = (
    await db
      .prepare("SELECT id FROM sessions WHERE student_id = ? AND kind = 'daily_written' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT ?")
      .bind(kidId, limit)
      .all<{ id: string }>()
  ).results;
  return (await Promise.all(ids.map((r) => loadTest(db, 'WHERE s.id = ?', r.id)))).filter((x): x is Test => !!x);
};

// ─────────────────────────────── exams (Vokabeltests) ───────────────────────────────

/** A Vokabeltest at school, set by the parents (MCP) as a goal for one kid. */
export interface Exam {
  id: string;
  /** The family that entered it (owner model, see visibleToFamilySql). */
  family_id: string;
  /** The class whose test it is (then student_id is null: every kid who has its list assigned, see examForKidSql), else null. */
  class_id: string | null;
  /** The kid it is for (family test), null for a class test. */
  student_id: string | null;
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
  `((${alias}.student_id = ${kidParam} OR (${alias}.student_id IS NULL AND ${alias}.class_id IN (
      SELECT cmk.class_id FROM class_members cmk JOIN students kk ON kk.family_id = cmk.family_id WHERE kk.id = ${kidParam}) AND EXISTS (
      SELECT 1 FROM exam_vocab evk JOIN vocab vk ON vk.id = evk.vocab_id
      JOIN student_lists klk ON klk.list_id = vk.list_id AND klk.student_id = ${kidParam}
      WHERE evk.exam_id = ${alias}.id)))${
    opts.includeHidden ? '' : ` AND NOT EXISTS (SELECT 1 FROM exam_hidden eh WHERE eh.exam_id = ${alias}.id AND eh.student_id = ${kidParam})`
  })`;

/** Hides a test for one kid (or shows it again): a hidden test is left out of
 * the kid's rounds, plan, to-dos and start page (examForKidSql). */
export const setExamHidden = async (db: D1Database, kid: Kid, exam: Exam, hidden: boolean, t = now()) => {
  if (hidden)
    await db.prepare('INSERT OR IGNORE INTO exam_hidden (student_id, exam_id, created_at) VALUES (?, ?, ?)').bind(kid.id, exam.id, t).run();
  else await db.prepare('DELETE FROM exam_hidden WHERE student_id = ? AND exam_id = ?').bind(kid.id, exam.id).run();
};

export const isExamHidden = async (db: D1Database, kidId: string, examId: string) =>
  !!(await db.prepare('SELECT 1 FROM exam_hidden WHERE student_id = ? AND exam_id = ?').bind(kidId, examId).first());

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
    ? await db.prepare('SELECT 1 AS x FROM student_lists WHERE student_id = ? AND list_id = ?').bind(kid.id, list.id).first<{ x: number }>()
    : null;
  return { list, vocab: chosen, assigned: !!assigned };
};

const examVocabStmts = (db: D1Database, examId: string, sel: { vocab: Vocab[] }) =>
  sel.vocab.map((v) => db.prepare('INSERT OR IGNORE INTO exam_vocab (exam_id, vocab_id) VALUES (?, ?)').bind(examId, v.id));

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
    student_id: classId ? null : kid!.id,
    name,
    date: validDate(input.date),
    created_at: t,
  };
  const sel = await resolveExamWords(db, familyId, kid, input);
  if (classId && sel.list.class_id !== classId)
    throw new UserError(`„${sel.list.name}“ ist keine Liste dieser Klasse. Ein Klassentest braucht eine Klassenliste (share_list), sonst family_only=true.`);
  await db
    .prepare('INSERT INTO exams (id, family_id, class_id, student_id, name, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(exam.id, exam.family_id, exam.class_id, exam.student_id, exam.name, exam.date, exam.created_at)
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
    const kid = exam.student_id ? await findKid(db, familyId, exam.student_id) : null;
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
        `SELECT r.vocab_id, r.format, r.result, r.at FROM ${LEARNING_ANSWERS} r
         WHERE r.student_id = ?1 AND r.counts = 1 AND r.at <= ?2
           AND EXISTS (SELECT 1 FROM exam_vocab ev WHERE ev.exam_id = ?3 AND ev.vocab_id = r.vocab_id)
         ORDER BY r.at, r.seq`,
      )
      .bind(kidId, upcoming ? t : Math.min(t, examCutoff(exam.date)), exam.id)
      .all<{ vocab_id: string; format: AnswerFormat | null; result: AnswerResult; at: number }>(),
  ]);
  const byWord = new Map<string, { grade: Grade; at: number }[]>();
  for (const a of answers.results) byWord.set(a.vocab_id, [...(byWord.get(a.vocab_id) ?? []), { grade: dayGradeOf(a.format, a.result), at: a.at }]);
  return items.results.map((r) => ({ vocabId: r.vocab_id, ...progressOf(byWord.get(r.vocab_id) ?? []) }));
};

export interface ExamInfo {
  exam: Exam;
  /** Days until the exam (0 = today, negative = over). */
  daysLeft: number;
  lists: { id: string; name: string; foreign_lang: string }[];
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
        `SELECT e.*, EXISTS (SELECT 1 FROM exam_hidden eh WHERE eh.exam_id = e.id AND eh.student_id = ?1) AS hidden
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
// Every round is a session (table sessions) with its words (session_words)
// and answers. A round is finished when the tablet reports it (finishRound,
// POST /api/rounds) or the photo test is "Fertig"; it counts ("Heute zu tun",
// points, badges) with at least half of its tasks answered (roundCounts) –
// computed from its words and answers, nothing about it is stored twice.

/** session kind → task type of "Heute zu tun" (null: a round without one). */
const KIND_STYLE: Record<string, TodoStyle | null> = { daily_mc: 'mc', daily_oral: 'oral', daily_written: 'written', mc: 'mc', oral: 'oral', written: 'written' };

export interface RoundRow {
  id: string;
  kind: string;
  exam_id: string | null;
  lang: string | null;
  /** Task type (mc, oral, written) or null. */
  style: TodoStyle | null;
  /** Tasks of the round (a "Kennenlernen" card is no task). */
  tasks: number;
  /** Different words answered (photo test: written down). */
  answered: number;
  /** Words right on their first answer. */
  first_try_good: number;
  started_at: number;
  finished_at: number;
}

/** First answer of a word in its round (the rows of a session in order: at, rowid). */
const FIRST_ANSWER = `NOT EXISTS (SELECT 1 FROM answers b WHERE b.session_id = a.session_id AND b.vocab_id = a.vocab_id
  AND (b.at < a.at OR (b.at = a.at AND b.rowid < a.rowid)))`;

const ROUND_SQL = `SELECT s.id, s.kind, s.exam_id, s.lang, s.started_at, s.finished_at,
    (SELECT COUNT(*) FROM session_words w WHERE w.session_id = s.id AND w.intro = 0) AS tasks,
    (SELECT COUNT(DISTINCT a.vocab_id) FROM answers a WHERE a.session_id = s.id AND (s.kind <> 'daily_written' OR a.given IS NOT NULL)) AS answered,
    (SELECT COUNT(*) FROM answers a WHERE a.session_id = s.id AND a.result <> 'wrong' AND ${FIRST_ANSWER}) AS first_try_good
  FROM sessions s`;
const withStyle = (r: Omit<RoundRow, 'style'>): RoundRow => ({ ...r, style: KIND_STYLE[r.kind] ?? null });

/** The rounds of a kid finished in (from, to] that count (roundCounts). */
export const countedRounds = async (db: D1Database, kidId: string, from: number, to: number): Promise<RoundRow[]> =>
  (
    await db
      .prepare(
        `${ROUND_SQL} WHERE s.student_id = ?1 AND s.finished_at > ?2 AND s.finished_at <= ?3 AND s.kind NOT IN ('legacy', 'practice', 'exam_training_test')
         ORDER BY s.finished_at`,
      )
      .bind(kidId, from, to)
      .all<Omit<RoundRow, 'style'>>()
  ).results
    .filter((r) => roundCounts(r.answered, r.tasks))
    .map(withStyle);

/** One round of the kid with its numbers (finished or not); counted = finished and counts. */
export const roundOf = async (db: D1Database, kidId: string, id: string) => {
  const r = await db.prepare(`${ROUND_SQL} WHERE s.id = ? AND s.student_id = ?`).bind(id, kidId).first<Omit<RoundRow, 'style'> & { finished_at: number | null }>();
  if (!r) return null;
  return {
    ...withStyle({ ...r, finished_at: r.finished_at ?? 0 }),
    finished_at: r.finished_at,
    counted: r.finished_at != null && !['legacy', 'practice', 'exam_training_test'].includes(r.kind) && roundCounts(r.answered, r.tasks),
  };
};

/** Language × style keys (plan.ts doneKey) of a set of rounds. */
export const roundDoneKeys = (rounds: Pick<RoundRow, 'lang' | 'style'>[]) => new Set(rounds.flatMap((r) => (r.lang && r.style ? [doneKey(r.lang, r.style)] : [])));

/** Rounds the kid completed on the German calendar day of t (also for gamification). */
export const roundsToday = async (db: D1Database, kidId: string, t = now()) => {
  const start = berlinDayStart(t);
  const rounds = await countedRounds(db, kidId, start - 1, berlinDayStart(start + DAY + 3 * 3_600_000) - 1);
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
        `SELECT l.foreign_lang AS lang, MAX(a.at) AS at FROM answers a JOIN vocab v ON v.id = a.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE a.student_id = ? GROUP BY l.foreign_lang`,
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
    const s = stateOf(r.vocab_id);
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
  const [langs, exams, settings] = await Promise.all([kidLanguages(db, kid, t), upcomingExams(db, kid, t), kidSettings(db, kid.id)]);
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
  return buildTodos({ langs, exams: examInputs, t, oralLang, settings });
};

/** Per language: the upcoming tests and the test words a multiple-choice round introduces now (MCP). */
export const kidExamIntros = async (db: D1Database, kid: Kid, t = now()) => {
  const [exams, states] = await Promise.all([upcomingExams(db, kid, t), loadStates(db, kid, t)]);
  const inputs: ExamIntroInput[] = exams.map((e) => ({
    id: e.exam.id,
    name: e.exam.name,
    date: e.exam.date,
    daysLeft: e.daysLeft,
    unintroduced: e.rows.filter((r) => !states(r.vocab_id)).map((r) => ({ lang: r.foreign_lang, id: r.vocab_id })),
  }));
  const langs = [...new Set(exams.flatMap((e) => e.rows.map((r) => r.foreign_lang)))];
  return langs.map((lang) => ({ lang, exams: examIntros(lang, inputs) }));
};

// ─────────────────────────────── day tasks ───────────────────────────────
// The record of each day (day-record.ts, table day_tasks): the required
// to-dos, kept up to date while the day runs and fixed by the night run
// (closeDays). Done is computed from the day's counted rounds.

const dayRequired = async (db: D1Database, kidId: string, date: string) =>
  (
    await db.prepare('SELECT lang, task_type FROM day_tasks WHERE student_id = ? AND date = ? ORDER BY rowid').bind(kidId, date).all<{ lang: string; task_type: string }>()
  ).results.map((r) => doneKey(r.lang, r.task_type));

/** Stores the required to-dos of a day (only what changed). */
const writeRequired = async (db: D1Database, kidId: string, date: string, stored: readonly string[], required: readonly string[]) => {
  const stmts = [
    ...stored
      .filter((k) => !required.includes(k))
      .map((k) => db.prepare('DELETE FROM day_tasks WHERE student_id = ? AND date = ? AND lang = ? AND task_type = ?').bind(kidId, date, splitKey(k).lang, splitKey(k).style)),
    ...required
      .filter((k) => !stored.includes(k))
      .map((k) => db.prepare('INSERT OR IGNORE INTO day_tasks (student_id, date, lang, task_type) VALUES (?, ?, ?, ?)').bind(kidId, date, splitKey(k).lang, splitKey(k).style)),
  ];
  if (stmts.length) await db.batch(stmts);
};

/** Today's to-dos computed now and written into today's record (required:
 * new ones added, open ones that are gone dropped; done from today's rounds). */
export const todayRecord = async (db: D1Database, kid: Kid, t = now()) => {
  const date = berlinDate(t);
  const [todos, today, stored] = await Promise.all([liveTodos(db, kid, t), roundsToday(db, kid.id, t), dayRequired(db, kid.id, date)]);
  const done = today.done;
  const required = updateRequired(stored, todos.filter((i) => !i.optional).map((i) => i.key), done);
  await writeRequired(db, kid.id, date, stored, required);
  return { todos, required, done, today };
};

/**
 * Night run (src/worker.ts, 03:00 in Germany): fixes the previous day of
 * every kid. A kid who opened the app keeps the to-dos recorded that day
 * (open ones gone by the end of the day are dropped); a kid who did not gets
 * the to-dos the day would have had. Open rounds of past days without any
 * answer are dropped. Returns how many kids' days were fixed.
 */
export const closeDays = async (db: D1Database, t = now()) => {
  const end = berlinDayStart(t) - 1;
  const date = berlinDate(end);
  const kids = (await db.prepare(`SELECT ${KID_COLS} FROM students WHERE created_at <= ?`).bind(end).all<Kid>()).results;
  let n = 0;
  for (const kid of kids)
    try {
      const [todos, rounds, stored] = await Promise.all([liveTodos(db, kid, end), roundsToday(db, kid.id, end), dayRequired(db, kid.id, date)]);
      const live = todos.filter((i) => !i.optional).map((i) => i.key);
      await writeRequired(db, kid.id, date, stored, stored.length ? finalRequired(stored, live, rounds.done) : live);
      n++;
    } catch (e) {
      console.error('closing the day failed', kid.id, e);
    }
  await db
    .prepare('DELETE FROM sessions WHERE finished_at IS NULL AND day < ? AND NOT EXISTS (SELECT 1 FROM answers a WHERE a.session_id = sessions.id)')
    .bind(berlinDate(t))
    .run();
  return n;
};

// ─────────────────────────────── rounds (sessions) ───────────────────────────────
// A round of "Heute zu tun" (multiple choice or oral) is made when the kid
// taps it and stored as a session with its words; a reload or a second tap
// the same day goes on where the kid left off (worked out from the answers).
// Other rounds (more practice, a list, a tag, the words wrong in a test) get
// their session when the page is made.

/** Where the kid is in a round (from its answers). */
export interface RoundProgress {
  /** Cards of the round already through (the next one is cards[pos]). */
  pos: number;
  /** Tasks answered and right the first time. */
  attempts: number;
  firstTryGood: number;
  /** Cards answered wrong (indexes), for "Zum Schluss nochmal". */
  missed: number[];
  /** Time so far (the round's time cap). */
  elapsedMs: number;
}

export interface TaskRound {
  id: string;
  lang: string;
  style: 'mc' | 'oral';
  cards: SessionCard[];
  tasks: number;
  examId: string | null;
  examWords: number;
  progress: RoundProgress;
  createdAt: number;
}

/** Stores a new round with its words; null when another one won the race (unique open round per to-do and day). */
const insertSession = async (
  db: D1Database,
  kid: Kid,
  s: { kind: string; lang: string | null; examId: string | null; cards: SessionCard[] },
  t: number,
) => {
  const id = newId();
  const made = await db
    .prepare('INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, exam_id, started_at) VALUES (?, ?, ?, ?, (SELECT id FROM exams WHERE id = ?), ?)')
    .bind(id, kid.id, s.kind, s.lang, s.examId, t)
    .run();
  if (!made.meta.changes) return null;
  const word = db.prepare('INSERT INTO session_words (session_id, position, vocab_id, intro, practice) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < s.cards.length; i += 50)
    await db.batch(s.cards.slice(i, i + 50).map((c, j) => word.bind(id, i + j + 1, c.vocabId, c.intro ? 1 : 0, c.practice ? 1 : 0)));
  return id;
};

/** A round outside "Heute zu tun" (kind mc, oral or practice): stored now, its id goes to the tablet. */
export const startRound = (db: D1Database, kid: Kid, s: { kind: 'mc' | 'oral' | 'practice'; lang: string | null; examId: string | null; cards: SessionCard[] }, t = now()) =>
  insertSession(db, kid, s, t);

/** The cards of a stored round, made again from its words (multiple choice: the options of the day). */
const sessionCards = async (db: D1Database, kid: Kid, sessionId: string, style: 'mc' | 'oral', t: number) => {
  const words = (
    await db
      .prepare(
        `SELECT w.intro, w.practice, v.id AS vocab_id, v.list_id, l.name AS list_name, v.foreign_text, v.native_text, v.example, v.notes,
                l.foreign_lang, l.native_lang, v.position, l.created_at AS list_created
         FROM session_words w JOIN vocab v ON v.id = w.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE w.session_id = ? ORDER BY w.position`,
      )
      .bind(sessionId)
      .all<CardRow & { intro: number; practice: number }>()
  ).results;
  const introduced = new Set(words.filter((w) => w.intro).map((w) => w.vocab_id));
  const cards = words.map((w) => (w.intro ? introCard(w) : { ...toCard(w, introduced.has(w.vocab_id)), ...(w.practice ? { practice: true } : {}) }));
  if (style !== 'mc') return cards;
  const lang = words[0]?.foreign_lang;
  const { rows } = await loadKidCards(db, kid, { activeOnly: false, t });
  const pool = [...words, ...rows.filter((r) => r.foreign_lang === lang && !words.some((w) => w.vocab_id === r.vocab_id))];
  return (await withMultipleChoice(db, cards, t, pool)).cards;
};

/** Today's unfinished round of a to-do ("en:mc"), if the kid started one. */
export const openTaskRound = async (db: D1Database, kid: Kid, task: string, t = now()): Promise<TaskRound | null> => {
  const { lang, style } = splitKey(task);
  if (style !== 'mc' && style !== 'oral') return null;
  const s = await db
    .prepare('SELECT id, exam_id, started_at FROM sessions WHERE student_id = ? AND kind = ? AND lang = ? AND day = ? AND finished_at IS NULL')
    .bind(kid.id, `daily_${style}`, lang, berlinDate(t))
    .first<{ id: string; exam_id: string | null; started_at: number }>();
  if (!s) return null;
  const [cards, answers, examWords] = await Promise.all([
    sessionCards(db, kid, s.id, style, t),
    db
      .prepare(`SELECT a.vocab_id, a.result, a.at FROM answers a WHERE a.session_id = ? AND ${FIRST_ANSWER} ORDER BY a.at, a.rowid`)
      .bind(s.id)
      .all<{ vocab_id: string; result: AnswerResult; at: number }>(),
    s.exam_id
      ? db.prepare('SELECT COUNT(*) AS n FROM session_words w WHERE w.session_id = ? AND w.intro = 0 AND w.vocab_id IN (SELECT vocab_id FROM exam_vocab WHERE exam_id = ?)').bind(s.id, s.exam_id).first<{ n: number }>()
      : null,
  ]);
  const indexOf = (vocabId: string) => cards.findIndex((c) => !c.intro && c.vocabId === vocabId);
  const first = answers.results.filter((a) => indexOf(a.vocab_id) >= 0);
  const progress: RoundProgress = {
    pos: first.reduce((p, a) => Math.max(p, indexOf(a.vocab_id) + 1), 0),
    attempts: first.length,
    firstTryGood: first.filter((a) => a.result !== 'wrong').length,
    missed: first.filter((a) => a.result === 'wrong').map((a) => indexOf(a.vocab_id)),
    elapsedMs: first.length ? Math.max(0, Math.min(ROUND_TIME_MS, first[first.length - 1].at - s.started_at)) : 0,
  };
  return {
    id: s.id,
    lang,
    style,
    cards,
    tasks: cards.filter((c) => !c.intro).length,
    examId: s.exam_id,
    examWords: examWords?.n ?? 0,
    progress,
    createdAt: s.started_at,
  };
};

/** Makes the round of a to-do (words chosen now, buildPackage) and stores it;
 * two taps at once make one round. Null when the language has no words.
 * mcMissing: words of the round without stored distractors yet. */
export const startTaskRound = async (db: D1Database, kid: Kid, o: { lang: string; style: 'mc' | 'oral' }, t = now()) => {
  const pkg = await buildPackage(db, kid, { mode: o.style, lang: o.lang }, t);
  if (!pkg.lang || !pkg.cards.length) return null;
  await insertSession(db, kid, { kind: `daily_${o.style}`, lang: pkg.lang, examId: pkg.exam?.id ?? null, cards: pkg.cards }, t);
  return { round: await openTaskRound(db, kid, doneKey(pkg.lang, o.style), t), mcMissing: pkg.mcMissing };
};

/** Today's started, unfinished to-dos: tasks answered of all (task key →).
 * Written tests count as started once made. */
const startedTasks = async (db: D1Database, kid: Kid, t: number) => {
  const rows = (
    await db
      .prepare(
        `SELECT s.kind, s.lang,
                (SELECT COUNT(*) FROM session_words w WHERE w.session_id = s.id AND w.intro = 0) AS tasks,
                (SELECT COUNT(DISTINCT a.vocab_id) FROM answers a WHERE a.session_id = s.id) AS answered
         FROM sessions s WHERE s.student_id = ? AND s.day = ? AND s.finished_at IS NULL AND s.kind IN ('daily_mc', 'daily_oral', 'daily_written')`,
      )
      .bind(kid.id, berlinDate(t))
      .all<{ kind: string; lang: string; tasks: number; answered: number }>()
  ).results;
  const out = new Map<string, { answered: number; tasks: number }>();
  for (const r of rows) out.set(doneKey(r.lang, KIND_STYLE[r.kind]!), { answered: r.kind === 'daily_written' ? 0 : r.answered, tasks: r.tasks });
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
  const [rounds, answers] = await Promise.all([
    countedRounds(db, kidId, since, t),
    db
      .prepare(`SELECT at, result FROM ${LEARNING_ANSWERS} WHERE student_id = ? AND at > ? AND counts = 1`)
      .bind(kidId, since)
      .all<{ at: number; result: AnswerResult }>(),
  ]);
  const out: { date: string; rounds: number; answers: number; correct: number; done: string[] }[] = [];
  for (let i = 0; i < days; i++) {
    const date = berlinDate(t - i * DAY);
    const day = answers.results.filter((r) => berlinDate(r.at) === date);
    const dayRounds = rounds.filter((r) => berlinDate(r.finished_at) === date);
    out.push({
      date,
      rounds: dayRounds.length,
      answers: day.length,
      correct: day.filter((r) => r.result === 'correct').length,
      done: [...roundDoneKeys(dayRounds)],
    });
  }
  return out;
};
