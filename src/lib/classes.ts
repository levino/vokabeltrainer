import { queueNewWords } from './vocab-queue';
import {
  assertCanModifyList,
  assertListNameFree,
  assignList,
  createList,
  type Kid,
  type List,
  type ListWithCount,
  listVocab,
  UserError,
} from './db';

/**
 * Classes ("Klassen"): families share vocabulary lists with the other
 * families of a school class. Classes come only from the school login
 * (Zitadel, read-only: src/lib/class-sync.ts); the app never creates, renames
 * or leaves one. A family is in a class iff one of its parents has a grant on
 * the class project.
 *
 * Permissions
 * - Any member family sees the class, its lists and words, may create class
 *   lists, add words to them and assign them to its own kids.
 * - Changing or deleting a class list (and its words) or a class test: every
 *   member family of the class (db.canModifyOwned); every change is in
 *   audit_log (src/lib/audit.ts). A class test concerns only the kids who
 *   have its list assigned (db.examForKidSql); parents can hide it per kid.
 *
 * Privacy: other families never see each other. A class shows only *counts*
 * of member families and kids; names are shown for the own family's kids
 * only. Progress is always per kid and never aggregated across families.
 * Class lists do not say which family made them (only "von euch" for the
 * own ones).
 */

export interface Class {
  id: string;
  name: string;
  created_at: number;
  /** Zitadel project of the class (src/lib/class-sync.ts). */
  idp_project_id: string | null;
}
export interface MyClass extends Class {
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

/** The classes the family belongs to, with counts (no other families' data). */
export const myClasses = async (db: D1Database, familyId: string): Promise<MyClass[]> => {
  const rows = (
    await db
      .prepare(
        `SELECT c.id, c.name, c.created_at, c.idp_project_id,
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
  if (!c) throw new UserError(`Keine Klasse „${ref}“. Klassen kommen aus dem Schul-Login.`);
  return c;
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
 * of the class to the kid (existing assignments stay). */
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
