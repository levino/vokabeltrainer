import type { AstroCookies, AstroGlobal } from 'astro';
import * as data from './db';
import { type ExamSelection, isListDirection, type ListDirection, type User, UserError } from './db';
import { addKidToClass, copyList, findClass, removeKidFromClass, shareList } from './classes';
import { setWeeklyGoal, validateWeeklyGoal } from './gamification';
import {
  addVocabWithJobs,
  createExamFor,
  createListIn,
  deleteListChecked,
  DIRECTION_LABEL,
  type ManageCtx,
  updateListChecked,
  updateVocabWithJobs,
} from './manage';

/**
 * The POST forms of the parent area (/eltern/verwalten/…). Every page posts to
 * itself; the page hands the form to runFormAction, which validates it, runs
 * the same functions as the MCP tools (src/lib/manage.ts, src/lib/db.ts – they
 * enforce the family and class rights) and says where to go next.
 *
 * CSRF: src/middleware.ts rejects cross-site POSTs (Origin / Sec-Fetch-Site),
 * and the session cookie is SameSite=Lax. Destructive actions need
 * confirm=ja, which only the confirmation pages send.
 */
export interface FormCtx extends ManageCtx {
  user: User;
}
export type FormResult = { ok: true; redirect: string; flash?: string } | { ok: false; error: string };

export const MANAGE = '/eltern/verwalten';
export const MAX_BULK_WORDS = 500;

const str = (f: FormData, key: string) => {
  const v = f.get(key);
  return typeof v === 'string' ? v.trim() : '';
};
/** undefined when the field is not in the form (keeps the stored value). */
const opt = (f: FormData, key: string) => (f.has(key) ? str(f, key) : undefined);
const need = (f: FormData, key: string, what: string) => {
  const v = str(f, key);
  if (!v) throw new UserError(`Bitte ${what} angeben.`);
  return v;
};
const int = (f: FormData, key: string, what: string) => {
  const v = str(f, key);
  if (!v) return undefined;
  if (!/^\d+$/.test(v)) throw new UserError(`${what}: bitte eine ganze Zahl eingeben.`);
  return Number(v);
};
const all = (f: FormData, key: string) =>
  f
    .getAll(key)
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
/** "Seite 5, Unit 1" → ["Seite 5", "Unit 1"] */
export const splitTags = (s: string) =>
  s
    .split(/[,\n]/)
    .map((t) => t.trim())
    .filter(Boolean);
const direction = (f: FormData, fallback: ListDirection): ListDirection => {
  const d = str(f, 'direction') || fallback;
  if (!isListDirection(d)) throw new UserError('Unbekannte Richtung.');
  return d;
};
const confirmed = (f: FormData) => str(f, 'confirm') === 'ja';

/** Only pages of the parent area are redirect targets. */
export const safeBack = (v: string | null | undefined, fallback: string) =>
  v && v.startsWith('/eltern') && !v.startsWith('//') && !v.includes('\\') ? v : fallback;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The word selection of a test form: all words, tags, a range or picked words. */
export const examSelectionFrom = (f: FormData): ExamSelection => {
  const list = need(f, 'list', 'eine Liste');
  const mode = str(f, 'mode') || 'all';
  const sel: ExamSelection = { list, direction: direction(f, 'to_foreign') };
  if (mode === 'tags') {
    sel.tags = all(f, 'tags');
    if (!sel.tags.length) throw new UserError('Bitte mindestens einen Tag ankreuzen.');
  } else if (mode === 'range') {
    sel.from = int(f, 'from', 'Von Wort Nr.');
    sel.to = int(f, 'to', 'Bis Wort Nr.');
    if (sel.from === undefined && sel.to === undefined) throw new UserError('Bitte einen Bereich (von/bis) angeben.');
  } else if (mode === 'words') {
    sel.words = all(f, 'words');
    if (!sel.words.length) throw new UserError('Bitte mindestens ein Wort ankreuzen.');
  } else if (mode !== 'all') throw new UserError('Unbekannte Auswahl.');
  return sel;
};

type Handler = (ctx: FormCtx, f: FormData) => Promise<FormResult>;

const kidOf = (ctx: FormCtx, f: FormData) => data.findKid(ctx.db, ctx.family.id, need(f, 'kid', 'ein Kind'));
const listOf = (ctx: FormCtx, f: FormData) => data.findList(ctx.db, ctx.family.id, need(f, 'list', 'eine Liste'));
const kidPage = (id: string) => `${MANAGE}/kind/${id}`;
const listPage = (id: string) => `${MANAGE}/liste/${id}`;

const handlers: Record<string, Handler> = {
  // ─── kids ───
  'kid.create': async (ctx, f) => {
    const kid = await data.createKid(ctx.db, ctx.family.id, {
      name: need(f, 'name', 'einen Namen'),
      emoji: str(f, 'emoji') || undefined,
      color: str(f, 'color') || undefined,
    });
    return { ok: true, redirect: kidPage(kid.id), flash: `${kid.emoji} ${kid.name} ist angelegt. Jetzt Klasse und Listen auswählen.` };
  },
  'kid.update': async (ctx, f) => {
    const kid = await kidOf(ctx, f);
    const weekly = int(f, 'weekly_goal', 'Wochenziel');
    if (weekly !== undefined) validateWeeklyGoal(weekly);
    const next = await data.updateKid(ctx.db, kid, {
      name: opt(f, 'name'),
      emoji: opt(f, 'emoji') || undefined,
      color: opt(f, 'color') || undefined,
      session_size: int(f, 'session_size', 'Aufgaben pro Runde'),
    });
    if (weekly !== undefined) await setWeeklyGoal(ctx.db, kid, weekly);
    return { ok: true, redirect: kidPage(kid.id), flash: `${next.emoji} ${next.name}: gespeichert.` };
  },
  'kid.delete': async (ctx, f) => {
    const kid = await kidOf(ctx, f);
    if (!confirmed(f)) return { ok: true, redirect: `${kidPage(kid.id)}/loeschen` };
    await data.deleteKid(ctx.db, kid);
    return { ok: true, redirect: MANAGE, flash: `${kid.name} wurde gelöscht.` };
  },
  'kid.class.add': async (ctx, f) => {
    const kid = await kidOf(ctx, f);
    const c = await findClass(ctx.db, ctx.family.id, need(f, 'class', 'eine Klasse'));
    const assignLists = str(f, 'assign_lists') === 'ja';
    const { assigned } = await addKidToClass(ctx.db, kid, c, { assignLists });
    return {
      ok: true,
      redirect: safeBack(str(f, 'back'), kidPage(kid.id)),
      flash: `${kid.name} ist jetzt in der Klasse „${c.name}“.${assignLists ? ` ${plural(assigned, 'Liste', 'Listen')} neu zugewiesen.` : ''}`,
    };
  },
  'kid.class.remove': async (ctx, f) => {
    const kid = await kidOf(ctx, f);
    const c = await findClass(ctx.db, ctx.family.id, need(f, 'class', 'eine Klasse'));
    await removeKidFromClass(ctx.db, kid, c);
    return { ok: true, redirect: safeBack(str(f, 'back'), kidPage(kid.id)), flash: `${kid.name} ist nicht mehr in der Klasse „${c.name}“. Zugewiesene Listen bleiben.` };
  },

  // ─── assignments ───
  assign: async (ctx, f) => {
    const kid = await kidOf(ctx, f);
    const list = await listOf(ctx, f);
    const dir = direction(f, 'both');
    await data.assignList(ctx.db, kid, list, dir);
    return { ok: true, redirect: safeBack(str(f, 'back'), kidPage(kid.id)), flash: `${kid.name} übt jetzt „${list.name}“ (${DIRECTION_LABEL[dir]}).` };
  },
  pause: async (ctx, f) => {
    const kid = await kidOf(ctx, f);
    const list = await listOf(ctx, f);
    const active = str(f, 'active') === 'ja';
    await data.setAssignmentActive(ctx.db, kid, list, active);
    return { ok: true, redirect: safeBack(str(f, 'back'), kidPage(kid.id)), flash: `„${list.name}“ ist für ${kid.name} jetzt ${active ? 'aktiv' : 'pausiert'}.` };
  },
  unassign: async (ctx, f) => {
    const kid = await kidOf(ctx, f);
    const list = await listOf(ctx, f);
    await data.unassignList(ctx.db, kid, list);
    return {
      ok: true,
      redirect: safeBack(str(f, 'back'), kidPage(kid.id)),
      flash: `${kid.name} übt „${list.name}“ nicht mehr. Der Lernstand bleibt gespeichert.`,
    };
  },

  // ─── lists ───
  'list.create': async (ctx, f) => {
    const target = str(f, 'target');
    const { list, cls } = await createListIn(ctx, {
      name: need(f, 'name', 'einen Namen'),
      foreign_lang: need(f, 'foreign_lang', 'die Sprache'),
      native_lang: str(f, 'native_lang') || undefined,
      classRef: target && target !== 'family' ? target : undefined,
      familyOnly: target === 'family',
    });
    return { ok: true, redirect: listPage(list.id), flash: `Liste „${list.name}“ angelegt${cls ? ` in der Klasse „${cls.name}“` : ' (privat für eure Familie)'}. Jetzt Wörter eintragen.` };
  },
  'list.update': async (ctx, f) => {
    const list = await listOf(ctx, f);
    const n = await updateListChecked(ctx, list, { name: opt(f, 'name'), foreign_lang: opt(f, 'foreign_lang') || undefined });
    return { ok: true, redirect: listPage(list.id), flash: `Gespeichert: „${n.name}“.` };
  },
  'list.delete': async (ctx, f) => {
    const list = await listOf(ctx, f);
    if (!confirmed(f)) return { ok: true, redirect: `${listPage(list.id)}/loeschen` };
    await deleteListChecked(ctx, list);
    return { ok: true, redirect: MANAGE, flash: `„${list.name}“ wurde gelöscht.` };
  },
  'list.share': async (ctx, f) => {
    const list = await listOf(ctx, f);
    const c = await findClass(ctx.db, ctx.family.id, need(f, 'class', 'eine Klasse'));
    await shareList(ctx.db, ctx.family.id, list, c);
    return { ok: true, redirect: listPage(list.id), flash: `„${list.name}“ gehört jetzt zur Klasse „${c.name}“. Lernstand und Zuweisungen bleiben.` };
  },
  'list.copy': async (ctx, f) => {
    const src = await listOf(ctx, f);
    const { list, words } = await copyList(ctx.db, ctx.family.id, src, str(f, 'name') || undefined);
    return { ok: true, redirect: listPage(list.id), flash: `Kopie „${list.name}“ mit ${plural(words, 'Wort', 'Wörtern')} angelegt – privat für eure Familie.` };
  },

  // ─── words ───
  'vocab.add': async (ctx, f) => {
    const list = await listOf(ctx, f);
    const { added, skipped } = await addVocabWithJobs(ctx, list, [
      {
        foreign: need(f, 'foreign', 'das Wort in der Fremdsprache'),
        native: need(f, 'native', 'die deutsche Bedeutung'),
        example: str(f, 'example') || null,
        tags: splitTags(str(f, 'tags')),
      },
    ]);
    return {
      ok: true,
      redirect: `${listPage(list.id)}#neu`,
      flash: added.length ? `„${added[0].foreign_text} = ${added[0].native_text}“ hinzugefügt.` : skipped.length ? 'Das Wort steht schon in der Liste.' : '',
    };
  },
  'vocab.bulk': async (ctx, f) => {
    const list = await listOf(ctx, f);
    const items = data.parseVocabLines(need(f, 'text', 'Wörter (ein Paar pro Zeile)'));
    if (items.length > MAX_BULK_WORDS) throw new UserError(`Höchstens ${MAX_BULK_WORDS} Wörter auf einmal.`);
    const tags = splitTags(str(f, 'tags'));
    const { added, skipped } = await addVocabWithJobs(ctx, list, items.map((it) => ({ ...it, tags })));
    return {
      ok: true,
      redirect: listPage(list.id),
      flash: `${plural(added.length, 'Wort', 'Wörter')} hinzugefügt${skipped.length ? `, ${plural(skipped.length, 'Dublette', 'Dubletten')} übersprungen` : ''}.`,
    };
  },
  'vocab.update': async (ctx, f) => {
    const id = need(f, 'id', 'ein Wort');
    const tags = opt(f, 'tags');
    const v = await updateVocabWithJobs(ctx, id, {
      foreign: opt(f, 'foreign'),
      native: opt(f, 'native'),
      example: opt(f, 'example'),
      notes: opt(f, 'notes'),
      tags: tags === undefined ? undefined : splitTags(tags),
    });
    return { ok: true, redirect: listPage(v.list_id), flash: `Gespeichert: ${v.foreign_text} = ${v.native_text}` };
  },
  'vocab.delete': async (ctx, f) => {
    const id = need(f, 'id', 'ein Wort');
    if (!confirmed(f)) return { ok: true, redirect: `${MANAGE}/wort/${encodeURIComponent(id)}/loeschen` };
    const [v] = await data.deleteVocab(ctx.db, ctx.family.id, [id]);
    return { ok: true, redirect: listPage(v.list_id), flash: `„${v.foreign_text} = ${v.native_text}“ gelöscht.` };
  },

  // ─── vocabulary tests ───
  'exam.create': async (ctx, f) => {
    const target = need(f, 'for', 'für wen der Test ist');
    const [kind, ref] = [target.slice(0, target.indexOf(':')), target.slice(target.indexOf(':') + 1)];
    if ((kind !== 'kid' && kind !== 'class') || !ref) throw new UserError('Bitte auswählen, für wen der Test ist.');
    const r = await createExamFor(ctx, {
      name: need(f, 'name', 'einen Namen'),
      date: need(f, 'date', 'das Datum'),
      ...(kind === 'kid' ? { kidRef: ref, familyOnly: true } : { classRef: ref }),
      ...examSelectionFrom(f),
    });
    return {
      ok: true,
      redirect: `${MANAGE}#tests`,
      flash: `Vokabeltest „${r.exam.name}“ eingetragen: ${plural(r.vocab.length, 'Wort', 'Wörter')} aus „${r.list.name}“ (${DIRECTION_LABEL[r.direction]}).${
        r.kid && !r.assigned ? ` Hinweis: ${r.kid.name} übt „${r.list.name}“ sonst nicht – die Wörter kommen nur über „Für den Test üben“ dran.` : ''
      }`,
    };
  },
  'exam.update': async (ctx, f) => {
    const exam = await data.findExam(ctx.db, ctx.family.id, need(f, 'exam', 'einen Test'));
    const r = await data.updateExam(ctx.db, ctx.family.id, exam, {
      name: opt(f, 'name'),
      date: opt(f, 'date') || undefined,
      selection: f.has('list') ? examSelectionFrom(f) : undefined,
      add: str(f, 'add') === 'ja',
    });
    const words = await data.examWords(ctx.db, exam.id);
    return { ok: true, redirect: `${MANAGE}/test/${exam.id}`, flash: `Gespeichert: „${r.exam.name}“ · ${plural(words.length, 'Wort', 'Wörter')}.` };
  },
  'exam.delete': async (ctx, f) => {
    const exam = await data.findExam(ctx.db, ctx.family.id, need(f, 'exam', 'einen Test'));
    if (!confirmed(f)) return { ok: true, redirect: `${MANAGE}/test/${exam.id}/loeschen` };
    await data.deleteExam(ctx.db, exam, ctx.family.id);
    return { ok: true, redirect: `${MANAGE}#tests`, flash: `Vokabeltest „${exam.name}“ wurde gelöscht.` };
  },

  // ─── family ───
  'parent.invite': async (ctx, f) => {
    const email = need(f, 'email', 'eine E-Mail-Adresse');
    const r = await data.inviteParent(ctx.db, ctx.family.id, email);
    return {
      ok: true,
      redirect: '/eltern/familie',
      flash:
        r === 'added'
          ? `${email} gehört jetzt zu „${ctx.family.name}“.`
          : `${email} ist eingeladen und wird beim ersten Login mit dieser Adresse automatisch „${ctx.family.name}“ zugeordnet.`,
    };
  },
};

export const FORM_ACTIONS = Object.keys(handlers);

/** Runs one form; user mistakes (UserError) come back as `error` for the page. */
export const runFormAction = async (ctx: FormCtx, form: FormData): Promise<FormResult> => {
  const handler = handlers[str(form, 'action')];
  if (!handler) return { ok: false, error: 'Unbekannte Aktion.' };
  try {
    return await handler(ctx, form);
  } catch (e) {
    if (e instanceof UserError) return { ok: false, error: e.message };
    throw e;
  }
};

// ─── one-time messages after a redirect ───
const FLASH = 'vt_flash';
export const setFlash = (cookies: AstroCookies, url: URL, msg: string) =>
  cookies.set(FLASH, msg.slice(0, 600), { path: '/eltern', httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:', maxAge: 60 });
export const takeFlash = (cookies: AstroCookies) => {
  const v = cookies.get(FLASH)?.value;
  if (v) cookies.delete(FLASH, { path: '/eltern' });
  return v ?? null;
};

/**
 * For a page's frontmatter: on POST runs the form and redirects (303) on
 * success; otherwise returns the error and the posted form for re-filling.
 */
export const handlePagePost = async (
  astro: Pick<AstroGlobal, 'request' | 'locals' | 'cookies' | 'url' | 'redirect'>,
  deps: { db: D1Database; speechQueue: ManageCtx["speechQueue"] },
): Promise<{ response?: Response; error: string | null; form: FormData | null; flash: string | null }> => {
  if (astro.request.method !== 'POST') return { error: null, form: null, flash: takeFlash(astro.cookies) };
  const form = await astro.request.formData();
  const r = await runFormAction({ db: deps.db, speechQueue: deps.speechQueue, user: astro.locals.user!, family: astro.locals.family! }, form);
  if (!r.ok) return { error: r.error, form, flash: null };
  if (r.flash) setFlash(astro.cookies, astro.url, r.flash);
  return { response: astro.redirect(r.redirect, 303), error: null, form: null, flash: null };
};
