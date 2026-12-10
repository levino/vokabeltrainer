import * as data from './db';
import { type Exam, type Family, type Kid, type List, UserError } from './db';
import { addKidToClass, classListImpact, copyList, type MyClass, myClasses, removeKidFromClass, shareList } from './classes';
import { type JobQueue, kickVocabQueue } from './tts-queue';
import { NO_DEPS, processVocabQueue, type QueueDeps, queueNewWords, queueWordChange } from './vocab-queue';
import { audit, type AuditActor, changes } from './audit';
import { getGoals, setDailyGoal, setWeeklyGoal, validateDailyGoal, validateWeeklyGoal } from './gamification';

/**
 * Parent actions shared by the MCP tools (src/lib/mcp/tools.ts) and the web
 * forms of the parent area (src/lib/eltern-forms.ts): everything that is more
 * than one db call – class defaults, permission checks and the background jobs
 * (read-aloud clips and multiple-choice distractors) – lives here once.
 * Every change is written to the audit trail (src/lib/audit.ts) when the
 * context names an actor.
 */
export interface ManageCtx {
  db: D1Database;
  family: Family;
  /** Wakes the word worker (vocab-queue.ts); absent on previews and in tests. */
  speechQueue?: JobQueue | null;
  /** Without a queue the words are worked here and now with these (default: no distractors, no clips). */
  queueDeps?: QueueDeps;
  /** The acting parent, for the audit trail (absent: nothing is logged). */
  actor?: AuditActor | null;
}

/** After queueing words: wake the worker (if that fails, the cron takes
 * them); without a queue (previews, tests) the words are worked here and now. */
export const wakeVocabQueue = async (ctx: Pick<ManageCtx, 'db' | 'speechQueue' | 'queueDeps'>) => {
  if (ctx.speechQueue) await kickVocabQueue(ctx.speechQueue);
  else await processVocabQueue(ctx.db, ctx.queueDeps ?? NO_DEPS);
};

/** Class content is logged with its class (visible to all its families). */
const listScope = (list: Pick<List, 'id' | 'class_id'>) => ({ listId: list.id, classId: list.class_id });
const wordLabel = (v: { foreign_text: string; native_text: string }) => `${v.foreign_text} = ${v.native_text}`;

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
  await audit(ctx, {
    action: 'create_list',
    target: { type: 'list', id: list.id, label: list.name },
    ...listScope(list),
    summary: { name: list.name, foreign_lang: list.foreign_lang, native_lang: list.native_lang, class: cls?.name ?? null },
  });
  return { list, cls };
};

/** Renames a list or changes its languages (new clips: refreshClips in the cron). */
export const updateListChecked = async (ctx: ManageCtx, list: List, patch: { name?: string; foreign_lang?: string; native_lang?: string }) => {
  await data.assertCanModifyList(ctx.db, ctx.family.id, list);
  const n = await data.updateList(ctx.db, list, patch);
  const diff = changes(list, n, ['name', 'foreign_lang', 'native_lang']);
  if (diff) await audit(ctx, { action: 'update_list', target: { type: 'list', id: n.id, label: n.name }, ...listScope(n), summary: diff });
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
  const words = await data.listVocab(ctx.db, list.id);
  await data.deleteList(ctx.db, list);
  await audit(ctx, {
    action: 'delete_list',
    target: { type: 'list', id: list.id, label: list.name },
    ...listScope(list),
    summary: { name: list.name, foreign_lang: list.foreign_lang, words: words.length },
  });
};

export interface VocabItemInput extends data.VocabInput {
  /** Hand-given wrong answers in the foreign language (else Haiku makes them). */
  distractors?: { to_foreign?: string[] };
}

/** Adds words: they go into vocab_queue (exact duplicates are skipped) and
 * become words once their distractors and clips are made (vocab-queue.ts). */
export const addVocabWithJobs = async (ctx: ManageCtx, list: List, items: VocabItemInput[]) => {
  for (const it of items) if (!it.foreign?.trim() || !it.native?.trim()) throw new UserError('Jede Vokabel braucht Fremdwort und Übersetzung.');
  const { queued, skipped } = await queueNewWords(
    ctx.db,
    list.id,
    items.map((it) => ({ ...it, tags: data.cleanTags(it.tags), distractors: it.distractors?.to_foreign })),
    ctx.actor?.userId ?? null,
  );
  await wakeVocabQueue(ctx);
  if (queued.length)
    await audit(ctx, {
      action: 'add_vocab',
      target: { type: 'list', id: list.id, label: list.name },
      ...listScope(list),
      summary: { added: queued.length, skipped: skipped.length, words: queued.slice(0, 30).map(wordLabel) },
    });
  return { added: queued, skipped };
};

/** Corrects a word (progress stays): tags at once, texts and own distractors via vocab_queue. */
export const updateVocabWithJobs = async (
  ctx: ManageCtx,
  id: string,
  patch: Partial<data.VocabInput>,
  distractors?: { to_foreign?: string[] },
) => {
  const { db, family } = ctx;
  const before = await data.getVocabToModify(db, family.id, id);
  const list = await data.findList(db, family.id, before.list_id);
  const oldTags = patch.tags !== undefined ? ((await data.listTaggedVocab(db, before.list_id)).find((w) => w.id === before.id)?.tags ?? []) : [];
  if (patch.tags !== undefined) await data.setVocabTags(db, before.id, patch.tags);
  const v = data.patchedVocab(before, patch);
  const own = distractors?.to_foreign?.length ? distractors.to_foreign : undefined;
  const diff = { ...changes(before, v, ['foreign_text', 'native_text', 'example', 'notes']) } as Record<string, unknown>;
  if (diff.foreign_text || diff.native_text || own) {
    // New spoken texts or options: through the queue (distractors, clips).
    await queueWordChange(db, before, v, own, ctx.actor?.userId ?? null);
    await wakeVocabQueue(ctx);
  } else if (diff.example || diff.notes) {
    // Only example or notes: at once (also into a waiting change of the word).
    await db.batch(
      ['vocab', 'vocab_queue'].map((table) =>
        db.prepare(`UPDATE ${table} SET example = ?, notes = ? WHERE ${table === 'vocab' ? 'id' : 'vocab_id'} = ?`).bind(v.example, v.notes, v.id),
      ),
    );
  }
  if (patch.tags !== undefined && JSON.stringify(oldTags) !== JSON.stringify(patch.tags)) diff.tags = [oldTags, patch.tags];
  if (own) diff.distractors = own;
  if (Object.keys(diff).length)
    await audit(ctx, { action: 'update_vocab', target: { type: 'vocab', id: v.id, label: wordLabel(v) }, ...listScope(list), summary: diff });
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
  await audit(ctx, {
    action: 'create_exam',
    target: { type: 'exam', id: r.exam.id, label: r.exam.name },
    examId: r.exam.id,
    classId,
    kidId: classId ? null : kid?.id,
    listId: r.list.id,
    summary: { name: r.exam.name, date: r.exam.date, list: r.list.name, words: r.vocab.length, for: classId ? 'class' : kid?.name },
  });
  return { ...r, classId, kid };
};

const examScope = (exam: Exam) => ({ examId: exam.id, classId: exam.class_id, kidId: exam.student_id });

/** Changes name, date or words of a test (any family of the class for a class test). */
export const updateExamChecked = async (
  ctx: ManageCtx,
  exam: Exam,
  patch: { name?: string; date?: string; selection?: data.ExamSelection; add?: boolean },
) => {
  const before = patch.selection ? (await data.examWords(ctx.db, exam.id)).length : 0;
  const r = await data.updateExam(ctx.db, ctx.family.id, exam, patch);
  const diff = { ...changes(exam, r.exam, ['name', 'date']) } as Record<string, unknown>;
  if (r.selection) {
    const after = (await data.examWords(ctx.db, exam.id)).length;
    diff.words = { list: r.selection.list.name, mode: patch.add ? 'add' : 'replace', before, after };
  }
  if (Object.keys(diff).length)
    await audit(ctx, {
      action: 'update_exam',
      target: { type: 'exam', id: exam.id, label: r.exam.name },
      ...examScope(exam),
      listId: r.selection?.list.id ?? null,
      summary: diff,
    });
  return r;
};

export const deleteExamChecked = async (ctx: ManageCtx, exam: Exam) => {
  const words = (await data.examWords(ctx.db, exam.id)).length;
  await data.deleteExam(ctx.db, exam, ctx.family.id);
  await audit(ctx, { action: 'delete_exam', target: { type: 'exam', id: exam.id, label: exam.name }, ...examScope(exam), summary: { name: exam.name, date: exam.date, words } });
};

/**
 * Hides a test for one of the family's kids (or shows it again). Only tests
 * that concern the kid (its own and the class tests of its lists).
 */
export const setExamHiddenFor = async (ctx: ManageCtx, kid: Kid, exam: Exam, hidden: boolean) => {
  const applies = await ctx.db
    .prepare(`SELECT 1 FROM exams e WHERE e.id = ?2 AND ${data.examForKidSql('e', '?1', { includeHidden: true })}`)
    .bind(kid.id, exam.id)
    .first();
  if (!applies) throw new UserError(`„${exam.name}“ betrifft ${kid.name} nicht (${kid.name} hat die Liste des Tests nicht zugewiesen).`);
  const was = await data.isExamHidden(ctx.db, kid.id, exam.id);
  if (was === hidden) return { changed: false };
  await data.setExamHidden(ctx.db, kid, exam, hidden);
  // Per kid: never with the class (other families do not see who opted out).
  await audit(ctx, {
    action: hidden ? 'hide_exam' : 'show_exam',
    target: { type: 'exam', id: exam.id, label: exam.name },
    examId: exam.id,
    kidId: kid.id,
    summary: { kid: kid.name, hidden },
  });
  return { changed: true };
};

// ─── kids, assignments and the rest (one place, so web and MCP log alike) ───

export const createKidLogged = async (ctx: ManageCtx, input: data.KidInput & { name: string }) => {
  const kid = await data.createKid(ctx.db, ctx.family.id, input);
  await audit(ctx, {
    action: 'create_kid',
    target: { type: 'kid', id: kid.id, label: kid.name },
    kidId: kid.id,
    summary: { name: kid.name, emoji: kid.emoji, session_size: kid.session_size },
  });
  return kid;
};

/** Changes a kid and optionally its daily/weekly goal (validated before anything is stored). */
export const updateKidLogged = async (ctx: ManageCtx, kid: Kid, patch: data.KidInput, goals: { daily?: number; weekly?: number } = {}) => {
  const { db } = ctx;
  if (goals.daily !== undefined) validateDailyGoal(goals.daily);
  if (goals.weekly !== undefined) validateWeeklyGoal(goals.weekly);
  const [oldGoals, oldPlan] = await Promise.all([getGoals(db, kid), data.kidSettings(db, kid.id)]);
  const next = await data.updateKid(db, kid, patch);
  if (goals.daily !== undefined) await setDailyGoal(db, kid, goals.daily);
  if (goals.weekly !== undefined) await setWeeklyGoal(db, kid, goals.weekly);
  const [newGoals, newPlan] = await Promise.all([getGoals(db, kid), data.kidSettings(db, kid.id)]);
  const plan = (p: typeof oldPlan) => ({ plan_langs: p.langs?.join(', ') ?? 'alle', plan_styles: p.styles.join(', ') });
  const diff = {
    ...changes(kid, next, ['name', 'emoji', 'color', 'daily_new_limit', 'session_size']),
    ...changes(plan(oldPlan), plan(newPlan), ['plan_langs', 'plan_styles']),
    ...changes(oldGoals, newGoals, ['daily', 'weekly']),
  };
  if (Object.keys(diff).length) await audit(ctx, { action: 'update_kid', target: { type: 'kid', id: kid.id, label: next.name }, kidId: kid.id, summary: diff });
  return { kid: next, goals: newGoals };
};

export const deleteKidLogged = async (ctx: ManageCtx, kid: Kid) => {
  await data.deleteKid(ctx.db, kid);
  await audit(ctx, { action: 'delete_kid', target: { type: 'kid', id: kid.id, label: kid.name }, kidId: kid.id, summary: { name: kid.name } });
};

const assignmentOf = (db: D1Database, kid: Kid, list: List) =>
  db.prepare('SELECT active FROM student_lists WHERE student_id = ? AND list_id = ?').bind(kid.id, list.id).first<{ active: number }>();

/** Assignments are the family's business: logged per kid, never with the class. */
export const assignListLogged = async (ctx: ManageCtx, kid: Kid, list: List) => {
  const before = await assignmentOf(ctx.db, kid, list);
  await data.assignList(ctx.db, kid, list);
  await audit(ctx, {
    action: 'assign_list',
    target: { type: 'list', id: list.id, label: list.name },
    kidId: kid.id,
    listId: list.id,
    summary: { kid: kid.name, before: before ? { active: !!before.active } : null },
  });
};

export const setListActiveLogged = async (ctx: ManageCtx, kid: Kid, list: List, active: boolean) => {
  await data.setAssignmentActive(ctx.db, kid, list, active);
  await audit(ctx, { action: active ? 'resume_list' : 'pause_list', target: { type: 'list', id: list.id, label: list.name }, kidId: kid.id, listId: list.id, summary: { kid: kid.name, active } });
};

export const unassignListLogged = async (ctx: ManageCtx, kid: Kid, list: List) => {
  await data.unassignList(ctx.db, kid, list);
  await audit(ctx, { action: 'unassign_list', target: { type: 'list', id: list.id, label: list.name }, kidId: kid.id, listId: list.id, summary: { kid: kid.name } });
};

export const deleteVocabLogged = async (ctx: ManageCtx, ids: string[]) => {
  const deleted = await data.deleteVocab(ctx.db, ctx.family.id, ids);
  const byList = new Map<string, typeof deleted>();
  for (const v of deleted) byList.set(v.list_id, [...(byList.get(v.list_id) ?? []), v]);
  for (const [listId, words] of byList) {
    const list = await data.findList(ctx.db, ctx.family.id, listId).catch(() => null);
    await audit(ctx, {
      action: 'delete_vocab',
      target: words.length === 1 ? { type: 'vocab', id: words[0].id, label: wordLabel(words[0]) } : { type: 'list', id: listId, label: list?.name },
      listId,
      classId: list?.class_id ?? null,
      summary: { deleted: words.map((w) => ({ id: w.id, word: wordLabel(w) })) },
    });
  }
  return deleted;
};

export const tagVocabLogged = async (ctx: ManageCtx, list: List, input: { words: string[]; add?: string[]; remove?: string[] }) => {
  const r = await data.tagVocab(ctx.db, list, input);
  await audit(ctx, {
    action: 'tag_vocab',
    target: { type: 'list', id: list.id, label: list.name },
    ...listScope(list),
    summary: { words: r.words.length, add: r.add, remove: input.remove ?? [] },
  });
  return r;
};

export const inviteParentLogged = async (ctx: ManageCtx, email: string) => {
  const r = await data.inviteParent(ctx.db, ctx.family.id, email);
  await audit(ctx, { action: 'invite_parent', target: { type: 'family', id: ctx.family.id, label: ctx.family.name }, summary: { email: email.trim().toLowerCase(), result: r } });
  return r;
};

export const addKidToClassLogged = async (ctx: ManageCtx, kid: Kid, c: MyClass, opts: { assignLists?: boolean } = {}) => {
  const r = await addKidToClass(ctx.db, kid, c, opts);
  // The kid's membership is the family's business: no class_id (privacy).
  await audit(ctx, { action: 'add_kid_to_class', target: { type: 'kid', id: kid.id, label: kid.name }, kidId: kid.id, summary: { class: c.name, class_id: c.id, assigned: r.assigned } });
  return r;
};

export const removeKidFromClassLogged = async (ctx: ManageCtx, kid: Kid, c: MyClass) => {
  await removeKidFromClass(ctx.db, kid, c);
  await audit(ctx, { action: 'remove_kid_from_class', target: { type: 'kid', id: kid.id, label: kid.name }, kidId: kid.id, summary: { class: c.name, class_id: c.id } });
};

export const shareListLogged = async (ctx: ManageCtx, list: List, c: MyClass) => {
  const r = await shareList(ctx.db, ctx.family.id, list, c);
  if (!list.class_id)
    await audit(ctx, { action: 'share_list', target: { type: 'list', id: list.id, label: list.name }, listId: list.id, classId: c.id, summary: { class: c.name } });
  return r;
};

export const copyListLogged = async (ctx: ManageCtx, src: List, name?: string) => {
  const r = await copyList(ctx.db, ctx.family.id, src, name, ctx.actor?.userId ?? null);
  await wakeVocabQueue(ctx);
  await audit(ctx, {
    action: 'copy_list',
    target: { type: 'list', id: r.list.id, label: r.list.name },
    listId: r.list.id,
    summary: { from: { id: src.id, name: src.name }, words: r.words },
  });
  return r;
};

/** The tests the family sees: its own (per kid) and its classes' tests, newest date first. */
export const familyExams = async (db: D1Database, familyId: string) =>
  (
    await db
      .prepare(
        `SELECT e.*, k.name AS kid_name, k.emoji AS kid_emoji, c.name AS class_name,
                (SELECT COUNT(DISTINCT ev.vocab_id) FROM exam_vocab ev WHERE ev.exam_id = e.id) AS word_count
         FROM exams e LEFT JOIN students k ON k.id = e.student_id LEFT JOIN classes c ON c.id = e.class_id
         WHERE ${data.visibleToFamilySql('e', '?1')} AND (e.student_id IS NULL OR k.family_id = ?1)
         ORDER BY e.date DESC, e.created_at DESC`,
      )
      .bind(familyId)
      .all<Exam & { kid_name: string | null; kid_emoji: string | null; class_name: string | null; word_count: number }>()
  ).results;

/** What deleting a kid takes with it (for the confirmation step). */
export const kidDeletePreview = async (db: D1Database, kid: Kid) => {
  const r = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM student_lists WHERE student_id = ?1) AS lists,
              (SELECT COUNT(*) FROM answers WHERE student_id = ?1) AS answers,
              (SELECT COUNT(DISTINCT vocab_id) FROM answers WHERE student_id = ?1) AS cards,
              (SELECT COUNT(*) FROM sessions WHERE student_id = ?1 AND kind = 'daily_written' AND finished_at IS NOT NULL) AS tests,
              (SELECT COUNT(*) FROM exams WHERE student_id = ?1) AS exams`,
    )
    .bind(kid.id)
    .first<{ lists: number; answers: number; cards: number; tests: number; exams: number }>();
  return r ?? { lists: 0, answers: 0, cards: 0, tests: 0, exams: 0 };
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
