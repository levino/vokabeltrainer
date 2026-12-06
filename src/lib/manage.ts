import * as data from './db';
import { type Exam, type Family, type Kid, type List, type ListDirection, UserError } from './db';
import { classListImpact, type MyClass, myClasses } from './classes';
import { enqueueDistractors, enqueueSpeech, type JobQueue, vocabJobs } from './tts-queue';

/**
 * Parent actions shared by the MCP tools (src/lib/mcp/tools.ts) and the web
 * forms of the parent area (src/lib/eltern-forms.ts): everything that is more
 * than one db call – class defaults, permission checks and the background jobs
 * (read-aloud clips and multiple-choice distractors) – lives here once.
 */
export interface ManageCtx {
  db: D1Database;
  family: Family;
  /** Pre-generates read-aloud clips and distractors (absent on previews and in tests). */
  speechQueue?: JobQueue | null;
}

const byRef = (classes: MyClass[], ref: string) =>
  classes.find((c) => c.id === ref.trim() || c.name.toLowerCase() === ref.trim().toLowerCase());

/** Where a new list goes: the named class, the family's only class, or the family (familyOnly). */
export const resolveListClass = async (
  { db, family }: ManageCtx,
  opts: { classRef?: string | null; familyOnly?: boolean },
): Promise<MyClass | undefined> => {
  const classRef = opts.classRef?.trim() || undefined;
  if (classRef && opts.familyOnly) throw new UserError('Bitte entweder class oder family_only angeben, nicht beides.');
  const classes = opts.familyOnly ? [] : await myClasses(db, family.id);
  const cls = classRef ? byRef(classes, classRef) : undefined;
  if (classRef && !cls) throw new UserError(`Keine Klasse „${classRef}“. Klassen: ${classes.map((c) => c.name).join(', ') || 'keine'}.`);
  if (!classRef && classes.length > 1)
    throw new UserError(
      `Ihr seid in mehreren Klassen (${classes.map((c) => `„${c.name}“`).join(', ')}). Bitte mit class angeben, wohin die Liste gehört, oder family_only=true für eine private Liste.`,
    );
  return cls ?? (classes.length === 1 ? classes[0] : undefined);
};

export const createListIn = async (
  ctx: ManageCtx,
  input: { name: string; foreign_lang: string; native_lang?: string; classRef?: string | null; familyOnly?: boolean },
) => {
  const cls = await resolveListClass(ctx, input);
  const list = await data.createList(ctx.db, ctx.family.id, {
    name: input.name,
    foreign_lang: input.foreign_lang,
    native_lang: input.native_lang,
    class_id: cls?.id ?? null,
  });
  return { list, cls };
};

/** Renames a list or changes its languages; new languages need new clips. */
export const updateListChecked = async (ctx: ManageCtx, list: List, patch: { name?: string; foreign_lang?: string; native_lang?: string }) => {
  await data.assertCanModifyList(ctx.db, ctx.family.id, list);
  const n = await data.updateList(ctx.db, list, patch);
  if (n.foreign_lang !== list.foreign_lang || n.native_lang !== list.native_lang)
    await enqueueSpeech(ctx.speechQueue, vocabJobs(await data.listVocab(ctx.db, n.id), n));
  return n;
};

/** What deleting a list takes with it (for the confirmation step). */
export const listDeletePreview = async (ctx: ManageCtx, list: List) => {
  await data.assertCanModifyList(ctx.db, ctx.family.id, list);
  const words = await data.listVocab(ctx.db, list.id);
  const impact = list.class_id ? await classListImpact(ctx.db, list) : null;
  return { words: words.length, impact };
};

export const deleteListChecked = async (ctx: ManageCtx, list: List) => {
  await data.assertCanModifyList(ctx.db, ctx.family.id, list);
  await data.deleteList(ctx.db, list);
};

export interface VocabItemInput extends data.VocabInput {
  distractors?: { to_foreign?: string[]; to_native?: string[] };
}

/** Adds words (exact duplicates are skipped) and queues their read-aloud
 * clips and – unless given – their multiple-choice distractors. */
export const addVocabWithJobs = async (ctx: ManageCtx, list: List, items: VocabItemInput[]) => {
  const { db, speechQueue } = ctx;
  const { added, skipped } = await data.addVocab(db, list, items);
  await enqueueSpeech(speechQueue, vocabJobs(added, list));
  const auto: string[] = [];
  for (const v of added) {
    const given = items.find((it) => it.foreign.trim() === v.foreign_text && it.native.trim() === v.native_text)?.distractors;
    if (given && (given.to_foreign?.length || given.to_native?.length))
      await data.saveDistractors(db, v, { toForeign: given.to_foreign ?? [], toNative: given.to_native ?? [] }, 'parent');
    else auto.push(v.id);
  }
  await enqueueDistractors(speechQueue, await data.markDistractorsNeeded(db, auto));
  return { added, skipped };
};

/** Corrects a word (progress stays); changed text gets new clips and distractors. */
export const updateVocabWithJobs = async (
  ctx: ManageCtx,
  id: string,
  patch: Partial<data.VocabInput>,
  distractors?: { to_foreign?: string[]; to_native?: string[] },
) => {
  const { db, family, speechQueue } = ctx;
  const v = await data.updateVocab(db, family.id, id, patch);
  if (patch.foreign || patch.native) await enqueueSpeech(speechQueue, vocabJobs([v], await data.findList(db, family.id, v.list_id)));
  if (distractors && (distractors.to_foreign?.length || distractors.to_native?.length))
    await data.saveDistractors(db, v, { toForeign: distractors.to_foreign ?? [], toNative: distractors.to_native ?? [] }, 'parent');
  else if (patch.foreign || patch.native) await enqueueDistractors(speechQueue, await data.markDistractorsNeeded(db, [v.id]));
  return v;
};

/**
 * Enters a vocabulary test like create_exam: a class list makes a class test
 * (unless familyOnly), otherwise the test is for `kidRef`.
 */
export const createExamFor = async (
  ctx: ManageCtx,
  input: { kidRef?: string | null; classRef?: string | null; familyOnly?: boolean; name: string; date: string } & data.ExamSelection,
) => {
  const { db, family } = ctx;
  const classRef = input.classRef?.trim() || undefined;
  if (classRef && input.familyOnly) throw new UserError('Bitte entweder class oder family_only angeben, nicht beides.');
  const kid = input.kidRef?.trim() ? await data.findKid(db, family.id, input.kidRef) : null;
  let classId: string | null = null;
  if (!input.familyOnly) {
    const classes = await myClasses(db, family.id);
    if (classRef) {
      const cls = byRef(classes, classRef);
      if (!cls) throw new UserError(`Keine Klasse „${classRef}“. Klassen: ${classes.map((c) => c.name).join(', ') || 'keine'}.`);
      classId = cls.id;
    } else {
      const list = await data.findList(db, family.id, input.list);
      if (list.class_id && classes.some((c) => c.id === list.class_id)) classId = list.class_id;
    }
  }
  if (!classId && !kid) throw new UserError('Bitte mit kid angeben, für welches Kind der Test ist (oder mit class für welche Klasse).');
  const { kidRef: _k, classRef: _c, familyOnly: _f, ...rest } = input;
  const r = await data.createExam(db, family.id, classId ? null : kid, { ...rest, classId });
  return { ...r, classId, kid };
};

/** The tests the family sees: its own (per kid) and its classes' tests, newest date first. */
export const familyExams = async (db: D1Database, familyId: string) =>
  (
    await db
      .prepare(
        `SELECT e.*, k.name AS kid_name, k.emoji AS kid_emoji, c.name AS class_name,
                (SELECT COUNT(DISTINCT ev.vocab_id) FROM exam_vocab ev WHERE ev.exam_id = e.id) AS word_count
         FROM exams e LEFT JOIN kids k ON k.id = e.kid_id LEFT JOIN classes c ON c.id = e.class_id
         WHERE ${data.visibleToFamilySql('e', '?1')} AND (e.kid_id IS NULL OR k.family_id = ?1)
         ORDER BY e.date DESC, e.created_at DESC`,
      )
      .bind(familyId)
      .all<Exam & { kid_name: string | null; kid_emoji: string | null; class_name: string | null; word_count: number }>()
  ).results;

/** What deleting a kid takes with it (for the confirmation step). */
export const kidDeletePreview = async (db: D1Database, kid: Kid) => {
  const r = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM kid_lists WHERE kid_id = ?1) AS lists,
              (SELECT COUNT(*) FROM reviews WHERE kid_id = ?1) AS answers,
              (SELECT COUNT(*) FROM card_state WHERE kid_id = ?1) AS cards,
              (SELECT COUNT(*) FROM tests WHERE kid_id = ?1 AND finished_at IS NOT NULL) AS tests,
              (SELECT COUNT(*) FROM exams WHERE kid_id = ?1) AS exams`,
    )
    .bind(kid.id)
    .first<{ lists: number; answers: number; cards: number; tests: number; exams: number }>();
  return r ?? { lists: 0, answers: 0, cards: 0, tests: 0, exams: 0 };
};

export const DIRECTION_LABEL: Record<ListDirection, string> = {
  to_native: 'Fremdsprache → Deutsch',
  to_foreign: 'Deutsch → Fremdsprache',
  both: 'beide Richtungen',
};

/** The lists an exam's words come from. */
export const examLists = async (db: D1Database, examId: string) =>
  (
    await db
      .prepare(
        `SELECT DISTINCT l.id, l.name, l.foreign_lang FROM exam_vocab ev JOIN vocab v ON v.id = ev.vocab_id JOIN lists l ON l.id = v.list_id
         WHERE ev.exam_id = ? ORDER BY l.created_at`,
      )
      .bind(examId)
      .all<{ id: string; name: string; foreign_lang: string }>()
  ).results;
