import { newId } from './crypto';
import { queueNewWords } from './vocab-queue';
import {
  assertCanModifyList,
  assertListNameFree,
  assignList,
  createList,
  type Family,
  type Kid,
  type List,
  type ListWithCount,
  listVocab,
  addVocab,
  type User,
  UserError,
} from './db';

/**
 * Classes ("Klassen/Gruppen"): families share vocabulary lists with the other
 * families of a school class or course. See migrations/0006_classes.sql.
 *
 * Permissions
 * - Any member family sees the class, its lists and words, may create class
 *   lists, add words to them and assign them to its own kids.
 * - Changing or deleting a class list (and its words) or a class test: every
 *   member family of the class (db.canModifyOwned); every change is in
 *   audit_log (src/lib/audit.ts). A class test concerns only the kids who
 *   have its list assigned (db.examForKidSql); parents can hide it per kid.
 * - Renaming the class and creating class invite links: admins only.
 *   The family that creates a class is its admin.
 *
 * Privacy: other families never see each other. A class shows only *counts*
 * of member families and kids; names are shown for the own family's kids
 * only. Progress (card_state, reviews, tests) is always per kid and never
 * aggregated across families. Class lists do not say which family made them
 * (only "von euch" for the own ones).
 *
 * TODO(exams, 0004_exams.sql): class exams should use the same owner model
 * as lists – add a nullable `class_id REFERENCES classes(id) ON DELETE
 * CASCADE` to the exams table (family_id = creating family), select with
 * db.visibleToFamilySql('e', '?'), guard update/delete with
 * db.canModifyOwned, and default to the family's only class like create_list
 * does. Exam *results* stay per kid, like learning progress. Kids targeted by
 * a class exam: class_students.
 */

export type ClassRole = 'admin' | 'member';
export interface Class {
  id: string;
  name: string;
  school: string | null;
  created_at: number;
  /** Zitadel project of a class managed in the school login (src/lib/class-sync.ts); null = created in the app. */
  idp_project_id: string | null;
}
export interface MyClass extends Class {
  role: ClassRole;
  family_count: number;
  kid_count: number;
  /** The own family's kids in this class (others are only counted). */
  my_kids: { id: string; name: string; emoji: string }[];
}
export interface ClassList extends ListWithCount {
  /** Created by the asking family. */
  own: number;
}

const now = () => Date.now();

export const classLabel = (c: Pick<Class, 'name' | 'school'>) => (c.school ? `${c.name} (${c.school})` : c.name);

/** The classes the family belongs to, with counts (no other families' data). */
export const myClasses = async (db: D1Database, familyId: string): Promise<MyClass[]> => {
  const rows = (
    await db
      .prepare(
        `SELECT c.id, c.name, c.school, c.created_at, c.idp_project_id, m.role,
                (SELECT COUNT(*) FROM class_members o WHERE o.class_id = c.id) AS family_count,
                (SELECT COUNT(*) FROM class_students ck WHERE ck.class_id = c.id) AS kid_count
         FROM classes c JOIN class_members m ON m.class_id = c.id
         WHERE m.family_id = ? ORDER BY m.created_at`,
      )
      .bind(familyId)
      .all<Omit<MyClass, 'my_kids'>>()
  ).results;
  const kids = (
    await db
      .prepare(
        `SELECT ck.class_id, k.id, k.name, k.emoji FROM class_students ck JOIN students k ON k.id = ck.student_id
         WHERE k.family_id = ? ORDER BY k.created_at`,
      )
      .bind(familyId)
      .all<{ class_id: string; id: string; name: string; emoji: string }>()
  ).results;
  return rows.map((r) => ({
    ...r,
    my_kids: kids.filter((k) => k.class_id === r.id).map(({ id, name, emoji }) => ({ id, name, emoji })),
  }));
};

/** A class the family belongs to, by id or (case-insensitive) name. */
export const findClass = async (db: D1Database, familyId: string, ref: string): Promise<MyClass> => {
  const r = ref.trim().toLowerCase();
  const c = (await myClasses(db, familyId)).find((x) => x.id === ref.trim() || x.name.toLowerCase() === r);
  if (!c) throw new UserError(`Keine Klasse „${ref}“. Deine Familie ist nur in Klassen, in die sie eingeladen wurde oder die sie angelegt hat.`);
  return c;
};

const assertAdmin = (c: MyClass) => {
  if (c.role !== 'admin') throw new UserError(`Das dürfen nur die Admins der Klasse „${c.name}“.`);
};

const cleanName = (name: string) => {
  const n = name.trim();
  if (!n) throw new UserError('Die Klasse braucht einen Namen.');
  return n;
};

export const createClass = async (db: D1Database, user: User, family: Family, input: { name: string; school?: string | null }) => {
  const name = cleanName(input.name);
  if ((await myClasses(db, family.id)).some((c) => c.name.toLowerCase() === name.toLowerCase()))
    throw new UserError(`Ihr seid schon in einer Klasse „${name}“.`);
  const id = newId();
  const t = now();
  await db.batch([
    db
      .prepare('INSERT INTO classes (id, name, school, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, name, input.school?.trim() || null, user.id, t),
    db
      .prepare("INSERT INTO class_members (class_id, family_id, role, created_at) VALUES (?, ?, 'admin', ?)")
      .bind(id, family.id, t),
  ]);
  return findClass(db, family.id, id);
};

export const updateClass = async (db: D1Database, familyId: string, c: MyClass, patch: { name?: string; school?: string | null }) => {
  assertAdmin(c);
  const name = patch.name !== undefined ? cleanName(patch.name) : c.name;
  const school = patch.school !== undefined ? patch.school?.trim() || null : c.school;
  await db.prepare('UPDATE classes SET name = ?, school = ? WHERE id = ?').bind(name, school, c.id).run();
  return findClass(db, familyId, c.id);
};

/** Lists owned by the class (all member families see them). */
export const classLists = async (db: D1Database, classId: string, familyId: string) =>
  (
    await db
      .prepare(
        `SELECT l.*, (SELECT COUNT(*) FROM vocab v WHERE v.list_id = l.id) AS word_count, (l.family_id = ?2) AS own
         FROM lists l WHERE l.class_id = ?1 ORDER BY l.foreign_lang, l.created_at`,
      )
      .bind(classId, familyId)
      .all<ClassList>()
  ).results;

export const createClassList = (
  db: D1Database,
  familyId: string,
  c: MyClass,
  input: { name: string; foreign_lang: string; native_lang?: string },
) => createList(db, familyId, { ...input, class_id: c.id });

/** Moves one of the family's own lists into a class. The list keeps its id
 * and its words keep theirs, so every kid's progress and assignment stays. */
export const shareList = async (db: D1Database, familyId: string, list: List, c: MyClass) => {
  if (list.class_id) {
    if (list.class_id === c.id) return list;
    throw new UserError(`„${list.name}“ gehört schon einer anderen Klasse.`);
  }
  if (list.family_id !== familyId) throw new UserError(`„${list.name}“ gehört nicht deiner Familie.`);
  await assertListNameFree(db, familyId, c.id, list.name);
  await db.prepare('UPDATE lists SET class_id = ? WHERE id = ? AND class_id IS NULL').bind(c.id, list.id).run();
  return { ...list, class_id: c.id };
};

/** Copies a (class) list with its words into the family, to change it
 * privately. Progress does not carry over (the copy has new words). The words
 * go through vocab_queue (with the distractors of the originals); the caller
 * wakes the worker (manage.ts#copyListLogged). */
export const copyList = async (db: D1Database, familyId: string, list: List, name?: string, userId: string | null = null) => {
  const copy = await createList(db, familyId, {
    name: name?.trim() || list.name,
    foreign_lang: list.foreign_lang,
    native_lang: list.native_lang,
  });
  const words = await listVocab(db, list.id);
  const options = new Map<string, string[]>();
  for (const d of (
    await db
      .prepare('SELECT d.vocab_id, d.text FROM distractors d JOIN vocab v ON v.id = d.vocab_id WHERE v.list_id = ? ORDER BY d.vocab_id, d.position')
      .bind(list.id)
      .all<{ vocab_id: string; text: string }>()
  ).results)
    options.set(d.vocab_id, [...(options.get(d.vocab_id) ?? []), d.text]);
  const { queued } = await queueNewWords(
    db,
    copy.id,
    words.map((w) => ({ foreign: w.foreign_text, native: w.native_text, example: w.example, notes: w.notes, distractors: options.get(w.id) })),
    userId,
  );
  return { list: copy, words: queued.length };
};

/** Puts one of the family's kids into a class; optionally assigns all lists
 * of the class to the kid (both directions; existing assignments stay). */
export const addKidToClass = async (db: D1Database, kid: Kid, c: MyClass, opts: { assignLists?: boolean } = {}) => {
  await db
    .prepare('INSERT OR IGNORE INTO class_students (class_id, student_id, created_at) VALUES (?, ?, ?)')
    .bind(c.id, kid.id, now())
    .run();
  let assigned = 0;
  if (opts.assignLists) {
    const lists = (
      await db
        .prepare(
          `SELECT l.* FROM lists l WHERE l.class_id = ?
           AND NOT EXISTS (SELECT 1 FROM student_lists kl WHERE kl.student_id = ? AND kl.list_id = l.id)`,
        )
        .bind(c.id, kid.id)
        .all<List>()
    ).results;
    for (const l of lists) await assignList(db, kid, l);
    assigned = lists.length;
  }
  return { assigned };
};

export const removeKidFromClass = (db: D1Database, kid: Kid, c: MyClass) =>
  db.prepare('DELETE FROM class_students WHERE class_id = ? AND student_id = ?').bind(c.id, kid.id).run();

/** The family leaves a class: its kids leave the class and stop learning the
 * class lists (their progress stays stored). Lists the family created stay
 * with the class. If the last admin leaves, the longest member becomes admin;
 * if the last family leaves, the class and its lists are deleted. */
export const leaveClass = async (db: D1Database, familyId: string, c: MyClass) => {
  await db.batch([
    db
      .prepare(
        `DELETE FROM student_lists WHERE student_id IN (SELECT id FROM students WHERE family_id = ?1)
         AND list_id IN (SELECT id FROM lists WHERE class_id = ?2)`,
      )
      .bind(familyId, c.id),
    db
      .prepare('DELETE FROM class_students WHERE class_id = ?2 AND student_id IN (SELECT id FROM students WHERE family_id = ?1)')
      .bind(familyId, c.id),
    db.prepare('DELETE FROM class_members WHERE class_id = ? AND family_id = ?').bind(c.id, familyId),
  ]);
  const left = await db.prepare('SELECT COUNT(*) AS n FROM class_members WHERE class_id = ?').bind(c.id).first<{ n: number }>();
  if (!left?.n) {
    await db.prepare('DELETE FROM classes WHERE id = ?').bind(c.id).run();
    return { deleted: true, promoted: false };
  }
  const r = await db
    .prepare(
      `UPDATE class_members SET role = 'admin' WHERE class_id = ?1
         AND NOT EXISTS (SELECT 1 FROM class_members a WHERE a.class_id = ?1 AND a.role = 'admin')
         AND family_id = (SELECT family_id FROM class_members WHERE class_id = ?1 ORDER BY created_at LIMIT 1)`,
    )
    .bind(c.id)
    .run();
  return { deleted: false, promoted: r.meta.changes > 0 };
};

/** Words, kids and families affected by deleting a class list (for the preview). */
export const classListImpact = async (db: D1Database, list: List) =>
  db
    .prepare(
      `SELECT COUNT(DISTINCT kl.student_id) AS kids, COUNT(DISTINCT k.family_id) AS families
       FROM student_lists kl JOIN students k ON k.id = kl.student_id WHERE kl.list_id = ?`,
    )
    .bind(list.id)
    .first<{ kids: number; families: number }>();

export { assertCanModifyList };
