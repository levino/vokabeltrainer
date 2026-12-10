import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ShapeOutput, ZodRawShapeCompat } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import * as data from '../db';
import { type Family, type Kid, languageName, type User, UserError } from '../db';
import { berlinDate, countdown, shortDate, weekdayOf } from '../exam';
import { gamificationLines, kidOverview, statusLines } from '../gamification';
import { planSettings } from '../day-record';
import { NEW_WORDS_PER_ROUND } from '../packages';
import { STYLE_LABEL } from '../plan';
import { levelSummary } from '../srs';
import type { JobQueue } from '../tts-queue';
import { queuedWords, queueWordChange } from '../vocab-queue';
import { formatTtsFailure, listTtsFailures, markTtsFailuresResolved } from '../tts-failures';
import {
  addVocabWithJobs,
  assignListLogged,
  createExamFor,
  createKidLogged,
  createListIn,
  deleteExamChecked,
  deleteKidLogged,
  deleteListChecked,
  deleteVocabLogged,
  inviteParentLogged,
  type ManageCtx,
  setExamHiddenFor,
  setListActiveLogged,
  tagVocabLogged,
  unassignListLogged,
  updateExamChecked,
  updateKidLogged,
  updateListChecked,
  updateVocabWithJobs,
  wakeVocabQueue,
} from '../manage';
import { actorOf, audit, AUDIT_DEFAULT_LIMIT, formatAudit, listAudit } from '../audit';
import { classLabel, classListImpact, myClasses, classLists } from '../classes';
import { registerClassTools } from './class-tools';
import { CONJ_INSTRUCTIONS, registerConjTools } from './conj-tools';
import type { ClassSyncConfig } from '../class-sync';
import { formatReport, listReports, type ReportScope, resolveReport } from '../reports';

/** Context every tool runs in: the authenticated parent and their family. */
export interface ToolContext {
  db: D1Database;
  user: User;
  family: Family;
  /** Pre-generates the read-aloud clips of new or changed words (absent on previews and in tests). */
  speechQueue?: JobQueue | null;
  /** Origin of the request, for links (invite URLs). */
  origin?: string;
  /** App admin (ADMIN_EMAILS): may see and resolve the problem reports of all families. */
  reportAdmin?: boolean;
  /** App admin (ADMIN_EMAILS, src/lib/admin.ts): only they get the tool audit_log (all families). */
  appAdmin?: boolean;
  /** Classes are managed in Zitadel (src/lib/class-sync.ts): no class creation/invites in the app. */
  classSync?: ClassSyncConfig | null;
}

export const INSTRUCTIONS = `Vokabeltrainer für Kinder. Eltern pflegen hier Vokabellisten und weisen sie ihren Kindern zu; die Kinder lernen am Tablet, immer Deutsch → Fremdsprache: neue Wörter kennenlernen und im Multiple Choice wählen, mündlich (Lösung sagen, die App prüft Antwort und Aussprache) und im schriftlichen Test (10 Wörter auf Papier, ein Foto, die App prüft). Jeden Tag steht pro Sprache ein schriftlicher Test, eine mündliche Runde und – wenn es neue Wörter gibt – eine Multiple-Choice-Runde auf „Heute zu tun“.
Welche Sprachen und Aufgabenarten ein Kind auf „Heute zu tun“ bekommt, wie viele neue Wörter pro Tag und Aufgaben pro Runde, stellt update_kid ein (Standard: alle Sprachen, alle Aufgaben, 10 neue Wörter pro Tag und Sprache, 10 Aufgaben pro Runde).
Typischer Ablauf: overview → create_list → add_vocab (z. B. aus einem Foto der Schulbuchseite) → assign_list. Steht ein Vokabeltest an: create_exam (Datum, Liste, ggf. Wortbereich).
Klassen: Familien einer Schulklasse teilen sich Listen (list_classes, share_list). Klassen aus dem Schul-Login (Zitadel) kommen automatisch, sync_classes holt sie sofort; mit add_kid_to_class wählen die Eltern, welches Kind in welcher Klasse ist. Ist die Familie in einer Klasse, landen neue Listen und Vokabeltests standardmäßig dort; Lernstand und Testergebnisse bleiben immer pro Kind privat.
Klassenlisten und Klassentests dürfen alle Familien der Klasse anlegen, ändern und löschen; Klassentests gibt es nur hier (create_exam). Ein Klassentest gilt nur für Kinder, die seine Liste zugewiesen haben; mit hide_exam blenden Eltern einen Test für ein Kind aus. Jede Änderung durch Eltern (hier oder im Elternbereich) wird protokolliert; einsehen können das Protokoll nur App-Admins.
Nichts erfinden: Wörter nur aus Unterlagen des Menschen übernehmen; bei Unklarheit nachfragen. Löschen nur nach ausdrücklicher Zustimmung (erst Vorschau, dann confirm=true).
${CONJ_INSTRUCTIONS}`;

const kidLine = async (db: D1Database, k: Kid) => {
  const s = await data.kidSettings(db, k.id);
  return `${k.emoji} ${k.name} (id ${k.id}) · ${k.session_size} Aufgaben/Runde · bis ${NEW_WORDS_PER_ROUND} neue Wörter/Runde, ${data.newWordsPerDay(k)} pro Tag und Sprache · Sprachen: ${s.langs ? s.langs.map(languageName).join(', ') : 'alle'} · Aufgaben: ${s.styles.length === 3 ? 'alle' : s.styles.map((x) => STYLE_LABEL[x]).join(', ')}`;
};

const berlinToday = () => berlinDate(Date.now());
const dateLabel = (date: string) => `${weekdayOf(date)}, ${shortDate(date)}${date.slice(0, 4)}`;
/** One line per exam: date, words, readiness (at the exam date for past exams). */
const examLine = (e: data.ExamInfo) => {
  const r = e.readiness;
  const when = e.daysLeft >= 0 ? `${countdown(e.exam.date, e.daysLeft)}` : 'vorbei';
  return `„${e.exam.name}“ (id ${e.exam.id})${e.exam.class_id ? " (Klassentest)" : ""} am ${dateLabel(e.exam.date)} – ${when} · ${r.total} Wörter aus ${e.lists.map((l) => `„${l.name}“`).join(', ') || '–'} · ${levelSummary({ secure: r.secure, almost: r.almost, learning: r.shaky, new: r.unseen }, ', ')} · ${r.message}`;
};

/** A required, non-blank string (blank strings are rejected like missing ones). */
const required = (desc: string) => z.string().refine((s) => s.trim() !== '', 'darf nicht leer sein').describe(desc);
const optStr = (desc?: string) => (desc ? z.string().describe(desc) : z.string()).optional();
const optInt = (desc?: string) => (desc ? z.number().int().describe(desc) : z.number().int()).optional();
const kidSettingsSchema = {
  daily_new_limit: optInt('Neue Wörter pro Tag und Sprache (Standard 10; Wörter anstehender Vokabeltests werden trotzdem eingeführt). Pro Multiple-Choice-Runde höchstens 5. Eine Runde ist aber immer voll: hat das Kind sonst keine Wörter zum Auffüllen, kommen auch über das Limit hinaus neue.'),
  session_size: optInt('Aufgaben pro Lernrunde (Standard 10, höchstens 20; jede Antwort zählt, richtig oder falsch)'),
  languages: z.array(z.string()).optional().describe('Sprachen für „Heute zu tun“ als ISO-Codes, z. B. ["en"]; [] = alle Sprachen der aktiven Listen (Standard)'),
  task_types: z
    .array(z.enum(['mc', 'written', 'oral']))
    .optional()
    .describe('Aufgaben von „Heute zu tun“ je Sprache: mc (neue Wörter, Multiple Choice), written (schriftlicher Test), oral (mündlich); [] = alle (Standard)'),
};

const kidRef = required('Name oder ID des Kindes');
const listRef = required('Name oder ID der Vokabelliste');
const optBool = (desc: string) => z.boolean().describe(desc).optional();
const distractorsArg = z
  .object({
    to_foreign: z.array(z.string()).max(5).optional().describe('Falsche Antworten in der Fremdsprache (gefragt wird Deutsch → Fremdsprache)'),
  })
  .optional()
  .describe(
    'Optional: 3–5 falsche Antwortmöglichkeiten für das Multiple Choice neuer Wörter (gleiche Wortart, ähnlich, aber eindeutig falsch – nie ein Synonym). Ohne Angabe erzeugt die App sie selbst.',
  );
const vocabItem = z.object({
  foreign: z.string().describe('Wort/Ausdruck in der Fremdsprache, z. B. "the dog" oder "avoir faim"'),
  native: z.string().describe('Übersetzung in der Muttersprache, z. B. "der Hund"'),
  example: optStr('Optional: Beispielsatz in der Fremdsprache'),
  notes: optStr('Optional: Hinweis, z. B. "unregelmäßig: went, gone"'),
  tags: z
    .array(z.string())
    .optional()
    .describe('Optional: Tags, z. B. ["Seite 5"] oder ["Unit 1 · 8", "schwierig"] – damit lassen sich Teile einer großen Liste für Tests auswählen'),
  distractors: distractorsArg,
});
const tagsText = (tags: string[]) => (tags.length ? ` · Tags: ${tags.join(', ')}` : '');

export interface ToolConfig<S extends ZodRawShapeCompat> {
  title: string;
  description: string;
  inputSchema: S;
  annotations?: ToolAnnotations;
}

/** Returns a function that registers one tool; UserErrors become tool errors. */
export const toolRegistrar =
  (server: McpServer) =>
  <S extends ZodRawShapeCompat>(name: string, config: ToolConfig<S>, run: (args: ShapeOutput<S>) => Promise<string>) => {
    const handler = async (args: ShapeOutput<S>): Promise<CallToolResult> => {
      try {
        return { content: [{ type: 'text', text: await run(args) }] };
      } catch (e) {
        if (e instanceof UserError) return { content: [{ type: 'text', text: e.message }], isError: true };
        console.error('tool failed', name, e);
        return { content: [{ type: 'text', text: 'Interner Fehler.' }], isError: true };
      }
    };
    // The SDK's conditional callback type cannot be resolved for a generic shape.
    server.registerTool(name, config as ToolConfig<ZodRawShapeCompat>, handler as ToolCallback<ZodRawShapeCompat>);
  };
export type RegisterTool = ReturnType<typeof toolRegistrar>;

/** Registers all parent-facing tools on the given server. */
export const registerTools = (server: McpServer, ctx: ToolContext) => {
  const { db, user, family, reportAdmin = false } = ctx;
  const tool = toolRegistrar(server);
  /** Manage context with the acting parent: every change is written to audit_log. */
  const mctx: ManageCtx = { ...ctx, actor: actorOf(user, 'mcp') };

  tool(
    'overview',
    {
      title: 'Überblick',
      description:
        'Zeigt die Familie mit allen Kindern, Vokabellisten, Klassen (mit deren Listen) und wer welche Liste lernt. Zuerst aufrufen, um Namen und IDs zu kennen.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const [kids, lists] = await Promise.all([data.listKids(db, family.id), data.listLists(db, family.id)]);
      const lines = [family.name, '', `Kinder (${kids.length}):`];
      for (const k of kids) {
        lines.push(`- ${await kidLine(db, k)}`);
        for (const a of await data.kidAssignments(db, k.id))
          lines.push(`    lernt „${a.name}“${a.active ? '' : ' – pausiert'}`);
        for (const e of await data.kidExams(db, k)) lines.push(`    Vokabeltest ${examLine(e)}`);
      }
      lines.push('', `Vokabellisten (${lists.length}):`);
      for (const l of lists)
        lines.push(`- „${l.name}“ (id ${l.id}) · ${languageName(l.foreign_lang)} → ${languageName(l.native_lang)} · ${l.word_count} Wörter`);
      const classes = await myClasses(db, family.id);
      if (classes.length) {
        lines.push('', `Klassen (${classes.length}):`);
        for (const c of classes) {
          lines.push(
            `- ${classLabel(c)} (id ${c.id}) · ihr seid ${c.role === 'admin' ? 'Admin' : 'Mitglied'} · ${c.family_count} Familien, ${c.kid_count} Kinder` +
              (c.my_kids.length ? ` · von euch: ${c.my_kids.map((k) => k.name).join(', ')}` : ''),
          );
          for (const l of await classLists(db, c.id, family.id))
            lines.push(
              `    Liste „${l.name}“ (id ${l.id}) · ${languageName(l.foreign_lang)} → ${languageName(l.native_lang)} · ${l.word_count} Wörter${l.own ? ' · von euch angelegt' : ''}`,
            );
        }
      }
      return lines.join('\n');
    },
  );

  tool(
    'create_kid',
    {
      title: 'Kind anlegen',
      description: 'Legt ein Kind (Lernprofil) in der Familie an. Kinder haben keinen eigenen Login; sie wählen ihr Profil am Tablet.',
      inputSchema: {
        name: required('Vorname des Kindes'),
        emoji: optStr('Optional: Emoji als Avatar, z. B. 🦊'),
        daily_new_limit: kidSettingsSchema.daily_new_limit,
        session_size: kidSettingsSchema.session_size,
      },
    },
    async (a) => `Angelegt: ${await kidLine(db, await createKidLogged(mctx, a))}`,
  );

  tool(
    'update_kid',
    {
      title: 'Kind ändern',
      description:
        'Ändert Name, Avatar, Tages- oder Wochenziel eines Kindes und seine Lern-Einstellungen: welche Sprachen und welche Aufgaben auf „Heute zu tun“ stehen, neue Wörter pro Tag, Aufgaben pro Runde. Nicht angegebene Felder bleiben, wie sie sind. (Gelernt wird immer mit FSRS.)',
      inputSchema: {
        kid: kidRef,
        name: optStr('Neuer Name'),
        emoji: optStr('Neues Emoji'),
        ...kidSettingsSchema,
        daily_goal: optInt('Kartenziel pro Tag (Standard 20); zählt nur, solange das Kind keine Listen hat – sonst ist das Tagesziel „Heute zu tun“'),
        weekly_goal: optInt('Wochenziel: an wie vielen Tagen pro Woche (Mo–So) geübt werden soll, 1–7 (Standard 5)'),
      },
      annotations: { idempotentHint: true },
    },
    async ({ kid: ref, daily_goal, weekly_goal, languages, task_types, ...patch }) => {
      const kid = await data.findKid(db, family.id, ref);
      const { kid: next, goals } = await updateKidLogged(mctx, kid, { ...patch, plan_langs: languages, plan_styles: task_types }, { daily: daily_goal, weekly: weekly_goal });
      return `Gespeichert: ${await kidLine(db, next)} · Tagesziel ${goals.daily} Karten · Wochenziel ${goals.weekly} Tage`;
    },
  );

  tool(
    'delete_kid',
    {
      title: 'Kind löschen',
      description:
        'Löscht ein Kind mit seinem gesamten Lernfortschritt. Ohne confirm=true nur Vorschau. Nur nach ausdrücklicher Zustimmung des Menschen mit confirm=true aufrufen.',
      inputSchema: { kid: kidRef, confirm: z.boolean().optional() },
      annotations: { destructiveHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      if (a.confirm !== true)
        return `Vorschau: ${kid.name} und der komplette Lernfortschritt würden gelöscht. Zum Löschen erneut mit confirm=true aufrufen.`;
      await deleteKidLogged(mctx, kid);
      return `${kid.name} wurde gelöscht.`;
    },
  );

  tool(
    'create_list',
    {
      title: 'Vokabelliste anlegen',
      description:
        'Legt eine Vokabelliste an, z. B. „Englisch Unit 3“ oder „Französisch – Tiere“. Sprachen als ISO-Code (en, fr, es, la, …). Danach Wörter mit add_vocab hinzufügen und mit assign_list einem Kind zuweisen. ' +
        'Schulfach-Listen gehören in die Klasse: Ist die Familie in genau einer Klasse, wird die Liste dort angelegt (für alle Familien der Klasse sichtbar); bei mehreren Klassen `class` angeben. Nur mit family_only=true wird sie privat für die Familie.',
      inputSchema: {
        name: required('Name der Liste'),
        foreign_lang: required('Sprachcode der Fremdsprache, z. B. en, fr, la'),
        native_lang: optStr('Sprachcode der Muttersprache (Standard de)'),
        class: optStr('Name oder ID der Klasse, in der die Liste angelegt wird'),
        family_only: optBool('true = private Liste nur für die eigene Familie, auch wenn ihr in einer Klasse seid'),
      },
    },
    async ({ class: classRef, family_only, ...a }) => {
      const { list: l, cls } = await createListIn(mctx, { ...a, classRef, familyOnly: family_only });
      return `Liste „${l.name}“ angelegt (id ${l.id}, ${languageName(l.foreign_lang)} → ${languageName(l.native_lang)})${
        cls ? ` in der Klasse „${cls.name}“ – alle Familien der Klasse sehen sie` : ' – privat für eure Familie'
      }.`;
    },
  );

  tool(
    'update_list',
    {
      title: 'Vokabelliste ändern',
      description: 'Benennt eine Liste um oder ändert ihre Sprachen.',
      inputSchema: { list: listRef, name: optStr('Neuer Name'), foreign_lang: optStr('Sprachcode'), native_lang: optStr('Sprachcode') },
      annotations: { idempotentHint: true },
    },
    async ({ list, ...patch }) => {
      const n = await updateListChecked(mctx, await data.findList(db, family.id, list), patch);
      return `Gespeichert: „${n.name}“ (${languageName(n.foreign_lang)} → ${languageName(n.native_lang)}).`;
    },
  );

  tool(
    'delete_list',
    {
      title: 'Vokabelliste löschen',
      description:
        'Löscht eine Liste mit allen Wörtern und dem Lernfortschritt aller Kinder daran (bei Klassenlisten: aller Familien der Klasse; das darf jede Familie der Klasse). Ohne confirm=true nur Vorschau; confirm=true nur nach ausdrücklicher Zustimmung.',
      inputSchema: { list: listRef, confirm: z.boolean().optional() },
      annotations: { destructiveHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      await data.assertCanModifyList(db, family.id, l);
      const words = await data.listVocab(db, l.id);
      if (a.confirm !== true) {
        const impact = l.class_id ? await classListImpact(db, l) : null;
        const cls = impact ? ` Das ist eine Klassenliste: sie verschwindet für alle Familien der Klasse (${impact.kids} Kinder in ${impact.families} Familien lernen sie).` : '';
        return `Vorschau: „${l.name}“ mit ${words.length} Wörtern und allem Lernfortschritt daran würde gelöscht.${cls} Zum Löschen erneut mit confirm=true aufrufen.`;
      }
      await deleteListChecked(mctx, l);
      return `„${l.name}“ wurde gelöscht.`;
    },
  );

  tool(
    'add_vocab',
    {
      title: 'Vokabeln hinzufügen',
      description:
        'Fügt einer Liste Vokabeln hinzu (beliebig viele auf einmal, z. B. aus einem Foto der Vokabelliste im Schulbuch). Exakte Dubletten werden übersprungen. Artikel bei Nomen mit angeben ("der Hund", "le chien").',
      inputSchema: { list: listRef, items: z.array(vocabItem).min(1).max(500) },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      // Multiple-choice distractors: given ones are stored, the others made in the queue.
      const { added, skipped } = await addVocabWithJobs(mctx, l, a.items);
      return `${added.length} Wörter zu „${l.name}“ hinzugefügt${skipped.length ? `, ${skipped.length} Dubletten übersprungen` : ''}.`;
    },
  );

  tool(
    'list_vocab',
    {
      title: 'Vokabeln anzeigen',
      description:
        'Zeigt die Wörter einer Liste, nummeriert (für Bereiche in create_exam), mit Tags und IDs (für update_vocab / tag_vocab / delete_vocab). Optional nur Wörter mit einem Tag.',
      inputSchema: { list: listRef, tag: optStr('Optional: nur Wörter mit diesem Tag') },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const [all, queued] = await Promise.all([data.listTaggedVocab(db, l.id), queuedWords(db, l.id)]);
      const pending = queued.length
        ? [
            `Wird vorbereitet (${queued.length}; Antwortmöglichkeiten und Vorlesen entstehen gerade):`,
            ...queued.map(
              (q) =>
                `- ${q.foreign_text} = ${q.native_text}${q.vocab_id ? ` (Änderung von [id ${q.vocab_id}])` : ''}${q.last_error ? ` · hängt (${q.attempts} Versuche): ${q.last_error}` : ''}`,
            ),
          ]
        : [];
      if (!all.length) return [`„${l.name}“ ist noch leer.`, ...pending].join('\n');
      const want = a.tag?.trim() ? data.tagKey(a.tag) : null;
      const shown = all.map((w, i) => ({ w, n: i + 1 })).filter(({ w }) => !want || w.tags.some((t) => data.tagKey(t) === want));
      if (!shown.length) return `In „${l.name}“ hat kein Wort den Tag „${a.tag}“. Tags zeigt list_tags.`;
      return [
        want ? `„${l.name}“, Tag „${a.tag}“ (${shown.length} von ${all.length} Wörtern):` : `„${l.name}“ (${all.length} Wörter):`,
        ...shown.map(
          ({ w, n }) =>
            `${n}. ${w.foreign_text} = ${w.native_text}${w.example ? ` · Bsp.: ${w.example}` : ''}${w.notes ? ` · Hinweis: ${w.notes}` : ''}${tagsText(w.tags)} [id ${w.id}]`,
        ),
        ...pending,
      ].join('\n');
    },
  );

  tool(
    'list_tags',
    {
      title: 'Tags einer Liste',
      description: 'Zeigt die Tags einer Liste (z. B. Seiten oder Units) mit der Anzahl der Wörter.',
      inputSchema: { list: listRef },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const tags = await data.listTags(db, l.id);
      if (!tags.length) return `In „${l.name}“ sind noch keine Tags vergeben (tag_vocab oder tags in add_vocab).`;
      return [`Tags in „${l.name}“:`, ...tags.map((t) => `- ${t.tag}: ${t.count} Wörter`)].join('\n');
    },
  );

  tool(
    'tag_vocab',
    {
      title: 'Wörter taggen',
      description:
        'Fügt mehreren Wörtern einer Liste Tags hinzu und/oder entfernt Tags (z. B. „Seite 5“, „Unit 1 · 8“, „schwierig“). Wörter per ID, Fremdwort oder Übersetzung, oder per Bereich (Nummern aus list_vocab).',
      inputSchema: {
        list: listRef,
        words: z.array(z.string()).optional().describe('Wörter: IDs, Fremdwörter oder Übersetzungen'),
        from_position: optInt('Optional: erstes Wort eines Bereichs (Nummer aus list_vocab)'),
        to_position: optInt('Optional: letztes Wort des Bereichs (einschließlich)'),
        add: z.array(z.string()).optional().describe('Tags, die dazukommen'),
        remove: z.array(z.string()).optional().describe('Tags, die entfernt werden'),
      },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const words = [...(a.words ?? [])];
      if (a.from_position != null || a.to_position != null) {
        const all = await data.listVocab(db, l.id);
        const from = a.from_position ?? 1;
        const to = a.to_position ?? all.length;
        if (from < 1 || to < from || to > all.length)
          throw new UserError(`Bereich ${from}–${to} passt nicht: „${l.name}“ hat ${all.length} Wörter.`);
        words.push(...all.slice(from - 1, to).map((v) => v.id));
      }
      if (!words.length) throw new UserError('Bitte Wörter (words) oder einen Bereich (from_position/to_position) angeben.');
      const r = await tagVocabLogged(mctx, l, { words, add: a.add, remove: a.remove });
      return `${r.words.length} Wörter in „${l.name}“: ${[r.add.length ? `+ ${r.add.join(', ')}` : '', r.remove.length ? `− ${(a.remove ?? []).join(', ')}` : ''].filter(Boolean).join(' · ')}.`;
    },
  );

  tool(
    'update_vocab',
    {
      title: 'Vokabel korrigieren',
      description: 'Korrigiert eine einzelne Vokabel. Der Lernfortschritt bleibt erhalten. tags ersetzt die Tags des Wortes (für mehrere Wörter: tag_vocab).',
      inputSchema: {
        id: required('ID der Vokabel (aus list_vocab)'),
        foreign: optStr(),
        native: optStr(),
        example: optStr(),
        notes: optStr(),
        tags: z.array(z.string()).optional().describe('Optional: neue Tags (ersetzt die bisherigen)'),
        distractors: distractorsArg,
      },
      annotations: { idempotentHint: true },
    },
    async ({ id, distractors, ...patch }) => {
      const v = await updateVocabWithJobs(mctx, id, patch, distractors);
      return `Gespeichert: ${v.foreign_text} = ${v.native_text}`;
    },
  );

  tool(
    'delete_vocab',
    {
      title: 'Vokabeln löschen',
      description: 'Löscht einzelne Vokabeln (IDs aus list_vocab) samt Lernfortschritt. Ohne confirm=true nur Vorschau.',
      inputSchema: { ids: z.array(z.string()).min(1), confirm: z.boolean().optional() },
      annotations: { destructiveHint: true },
    },
    async ({ ids, confirm }) => {
      if (confirm !== true) {
        const found = await Promise.all(ids.map((id) => data.getVocabToModify(db, family.id, id)));
        return `Vorschau, würde löschen:\n${found.map((v) => `- ${v.foreign_text} = ${v.native_text}`).join('\n')}\nZum Löschen erneut mit confirm=true aufrufen.`;
      }
      const deleted = await deleteVocabLogged(mctx, ids);
      return `${deleted.length} Wörter gelöscht.`;
    },
  );

  tool(
    'assign_list',
    {
      title: 'Liste einem Kind zuweisen',
      description: 'Ein Kind soll eine Liste lernen (immer Deutsch → Fremdsprache). Erneut aufrufen reaktiviert eine pausierte Liste.',
      inputSchema: { kid: kidRef, list: listRef },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const l = await data.findList(db, family.id, a.list);
      await assignListLogged(mctx, kid, l);
      return `${kid.name} lernt jetzt „${l.name}“.`;
    },
  );

  tool(
    'pause_list',
    {
      title: 'Liste pausieren / fortsetzen',
      description:
        'Pausiert eine Liste für ein Kind (z. B. nach der Klassenarbeit) oder setzt sie fort. Der Fortschritt bleibt erhalten; pausierte Listen kommen nicht in die tägliche Runde und auf „Heute zu tun“, können aber weiter geübt werden.',
      inputSchema: { kid: kidRef, list: listRef, active: z.boolean().describe('false = pausieren, true = fortsetzen') },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const l = await data.findList(db, family.id, a.list);
      await setListActiveLogged(mctx, kid, l, a.active);
      return `„${l.name}“ ist für ${kid.name} jetzt ${a.active ? 'aktiv' : 'pausiert'}.`;
    },
  );

  tool(
    'unassign_list',
    {
      title: 'Liste entfernen',
      description: 'Ein Kind lernt eine Liste nicht mehr. Der bisherige Lernfortschritt bleibt gespeichert (für erneutes Zuweisen).',
      inputSchema: { kid: kidRef, list: listRef },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const l = await data.findList(db, family.id, a.list);
      await unassignListLogged(mctx, kid, l);
      return `${kid.name} lernt „${l.name}“ nicht mehr.`;
    },
  );

  tool(
    'kid_progress',
    {
      title: 'Lernstand eines Kindes',
      description:
        'Lernstand: oben die Ampel (Status der letzten 7 Tage, die letzten 14 Tage als Ampel, nächster Vokabeltest), darunter Details: pro Liste die Wörter je Stufe (Sitzt / Fast sicher / Wird geübt / Noch nicht dran) und fällige Wörter, wann alle neuen Wörter dran sind, „Heute zu tun“ (erledigt?), die letzten 7 Tage, Serie, Wochenziel, Level, Punkte und Abzeichen, schwierigste Wörter, Vokabeltests (Termine, auch vergangene mit Stand am Testtag) und die letzten geschriebenen Tests.',
      inputSchema: { kid: kidRef },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const [p, todos, days, exams, overview, intros] = await Promise.all([
        data.kidProgress(db, kid),
        data.kidTodos(db, kid),
        data.kidRecentDays(db, kid.id),
        data.kidExams(db, kid, { includePast: true }),
        kidOverview(db, kid),
        data.kidExamIntros(db, kid),
      ]);
      const pace = data.newWordsPace(p.lists, data.newWordsPerDay(kid));
      const lines = [
        `${kid.emoji} ${kid.name}`,
        ...statusLines(overview),
        '',
        'Details:',
        `Heute: ${p.reviewsToday} Abfragen, davon ${p.correctToday} gewusst`,
        `Heute zu tun: ${todos.items.filter((i) => i.done).length} von ${todos.items.length} erledigt${todos.items.length ? ` (${todos.items.map((i) => `${i.done ? '✅' : i.started ? '⏸️' : '⬜'} ${i.title}${i.started ? ` (angefangen${i.style !== 'written' ? `, ${i.started.answered} von ${i.started.tasks}` : ''})` : ''}${i.tag ? ` – ${i.tag}` : ''}${i.optional ? ' (freiwillig, Testtag)' : ''}`).join('; ')})` : ''}`,
        `Einstellungen: ${await kidLine(db, kid)}`,
        ...intros
          .filter((l) => l.exams.length)
          .map((l) => `Testwörter ${languageName(l.lang)}: ${l.exams.map((e) => `Test am ${dateLabel(e.date)}: die nächste Multiple-Choice-Runde führt ${e.introduce.length} Testwörter ein (noch ${e.stillNew} nie geübt; alle spätestens 3 Tage vorher)${e.fits ? '' : ' – WARNUNG: bei höchstens 10 neuen Wörtern pro Tag nicht rechtzeitig zu schaffen'}`).join('; ')}`),
        'So wird geübt (immer Deutsch → Fremdsprache): ein neues Wort wird erst gezeigt und vorgelesen, dann im Multiple Choice aus vier Antworten gewählt; nach zwei richtigen Multiple-Choice-Antworten wird es frei abgefragt – mündlich (Spracherkennung prüft) und im schriftlichen Test (alle Wörter auf Papier, ein Foto, die App prüft). Jeden Tag je Sprache: ein schriftlicher Test, eine mündliche Runde und, wenn es neue Wörter gibt, eine Multiple-Choice-Runde.',
        `Letzte 7 Tage: ${days.map((d) => `${weekdayOf(d.date).slice(0, 2)} ${shortDate(d.date)} ${d.rounds} Runden/${d.answers} Antworten`).join(' · ')}`,
        ...(await gamificationLines(db, kid)),
        '',
        'Listen (gezählt in Wörtern):',
        ...p.lists.map(
          (l) =>
            `- „${l.name}“${l.active ? '' : ' (pausiert)'}: ${l.words} Wörter: ${levelSummary(l.levels, ', ')} · ${l.due} jetzt fällig`,
        ),
        ...(pace.newWords
          ? [`Noch nicht dran: ${pace.newWords} Wörter – mit den täglichen Aufgaben etwa ${pace.wordsPerDay} neue pro Tag (höchstens ${NEW_WORDS_PER_ROUND} pro Runde und ${data.newWordsPerDay(kid)} pro Tag und Sprache – wer mehr übt, bekommt bis dahin mehr; in den 3 Tagen vor einem Test keine neuen außer Testwörtern), alle in etwa ${pace.days} ${pace.days === 1 ? 'Tag' : 'Tagen'} dran, wenn täglich geübt wird.`]
          : []),
      ];
      if (exams.length) lines.push('', 'Vokabeltests:', ...exams.map((e) => `- ${examLine(e)}`));
      if (p.hardest.length)
        lines.push('', 'Schwierigste Wörter:', ...p.hardest.map((h) => `- ${h.foreign_text} = ${h.native_text} (${h.lapses}× nicht gewusst)`));
      const tests = await data.kidTests(db, kid.id, 5);
      if (tests.length)
        lines.push(
          '',
          'Letzte Tests:',
          ...tests.map((t) => {
            const wrong = t.items
              .filter((it) => t.results?.find((r) => r.n === it.n)?.grade !== 'good')
              .map((it) => `${it.prompt} → ${it.expected}`);
            const day = new Date(t.finished_at!).toISOString().slice(0, 10);
            return `- ${day}: ${t.score} von ${t.total} richtig${wrong.length ? ` (nicht/fast gewusst: ${wrong.join('; ')})` : ''}`;
          }),
        );
      return lines.join('\n');
    },
  );

  const examSelection = {
    list: listRef.describe('Name oder ID der Vokabelliste, aus der die Testwörter kommen'),
    from_position: optInt('Optional: erstes Wort (Nummer wie in list_vocab, 1 = erstes Wort der Liste)'),
    to_position: optInt('Optional: letztes Wort (einschließlich)'),
    tags: z.array(z.string()).optional().describe('Optional: Wörter mit einem dieser Tags (z. B. ["Seite 5", "Seite 6"]); siehe list_tags'),
    exclude_tags: z.array(z.string()).optional().describe('Optional: Wörter mit einem dieser Tags weglassen'),
    words: z
      .array(z.string())
      .optional()
      .describe('Optional: diese Wörter (Fremdwort, Übersetzung oder ID aus list_vocab), auch zusätzlich zu tags. Ohne tags/words: alle Wörter der Liste.'),
  };
  const selectionOf = (a: {
    list: string;
    from_position?: number;
    to_position?: number;
    tags?: string[];
    exclude_tags?: string[];
    words?: string[];
  }) => ({
    list: a.list,
    from: a.from_position,
    to: a.to_position,
    tags: a.tags,
    excludeTags: a.exclude_tags,
    words: a.words,
  });

  tool(
    'create_exam',
    {
      title: 'Vokabeltest eintragen',
      description:
        'Trägt einen anstehenden Vokabeltest (Klassenarbeit, Test) ein. Ist die Liste eine Klassenliste, wird es ein Klassentest: er gilt für alle Kinder der Klasse, die seine Liste zugewiesen haben (jedes Kind hat seinen eigenen Stand; einzelne Kinder blendet hide_exam aus) – außer mit family_only=true, dann nur für das angegebene Kind. Klassentests dürfen alle Familien der Klasse ändern und löschen; sie werden nur hier eingetragen (nicht im Elternbereich). Das Kind sieht ihn auf seiner Startseite mit Countdown und Bereitschaft. Abgefragt wird immer Deutsch → Fremdsprache. Noch nicht geübte Testwörter werden rechtzeitig eingeführt (höchstens 10 pro Tag, fertig 3 Tage vor dem Test; reicht das nicht, warnt kid_progress); in den 7 Tagen vorher kommen die Testwörter in allen Runden besonders oft dran, bis sie sitzen (mehrere Tests einer Sprache werden gemischt). Am Testtag sind die Aufgaben der Sprache freiwillig. In den 3 Tagen vorher kommen keine neuen Wörter außer Testwörtern dazu. Wörter: alle einer Liste, alle mit bestimmten Tags (z. B. Seiten), einzelne Wörter oder Kombinationen (Tags + Extra-Wörter, exclude_tags); from_position/to_position grenzen vorher auf einen Bereich ein. Weitere Listen mit update_exam (add=true) hinzufügen.',
      inputSchema: {
        kid: optStr('Name oder ID des Kindes (nötig für Familienlisten oder mit family_only=true)'),
        class: optStr('Optional: Name oder ID der Klasse (Standard: die Klasse der Liste)'),
        family_only: optBool('true = nur für das angegebene Kind eintragen, auch bei einer Klassenliste'),
        name: required('Name des Tests, z. B. „Englisch Unit 3“'),
        date: required('Datum des Tests als JJJJ-MM-TT'),
        ...examSelection,
      },
    },
    async ({ class: classRef, family_only, ...a }) => {
      // Like create_list: a class list makes a class test (the family's class, or the list's class).
      const r = await createExamFor(mctx, { kidRef: a.kid, classRef, familyOnly: family_only, name: a.name, date: a.date, ...selectionOf(a) });
      const { classId, kid } = r;
      const past = r.exam.date < berlinToday() ? ' Achtung: das Datum liegt in der Vergangenheit.' : '';
      const who = classId ? 'die Klasse (alle Kinder, die die Liste üben)' : kid!.name;
      const hint = !classId && !r.assigned ? ` Hinweis: ${kid!.name} lernt „${r.list.name}“ sonst nicht – die Testwörter kommen trotzdem in den Runden von „Heute zu tun“ dran.` : '';
      return `Vokabeltest „${r.exam.name}“ für ${who} am ${dateLabel(r.exam.date)} eingetragen (id ${r.exam.id}): ${r.vocab.length} Wörter aus „${r.list.name}“.${hint}${past}`;
    },
  );

  tool(
    'update_exam',
    {
      title: 'Vokabeltest ändern',
      description:
        'Ändert Name oder Datum eines Vokabeltests oder seine Wörter. Mit list (und optional Tags/Wörtern/Bereich) wird die Wortauswahl ersetzt; mit add=true kommen die Wörter dazu (z. B. eine zweite Liste).',
      inputSchema: {
        exam: required('Name oder ID des Tests (siehe list_exams)'),
        kid: optStr('Optional: Name oder ID des Kindes, falls mehrere Tests gleich heißen'),
        name: optStr('Neuer Name'),
        date: optStr('Neues Datum als JJJJ-MM-TT'),
        ...examSelection,
        list: listRef.optional().describe('Optional: Liste für die neue Wortauswahl'),
        add: z.boolean().optional().describe('true = Wörter hinzufügen statt die Auswahl zu ersetzen'),
      },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kidId = a.kid ? (await data.findKid(db, family.id, a.kid)).id : undefined;
      const exam = await data.findExam(db, family.id, a.exam, kidId);
      const r = await updateExamChecked(mctx, exam, {
        name: a.name,
        date: a.date,
        selection: a.list ? selectionOf({ ...a, list: a.list }) : undefined,
        add: a.add,
      });
      const words = await data.examWords(db, exam.id);
      return `Gespeichert: „${r.exam.name}“ am ${dateLabel(r.exam.date)} · ${words.length} Wörter.`;
    },
  );

  tool(
    'delete_exam',
    {
      title: 'Vokabeltest löschen',
      description: 'Löscht einen eingetragenen Vokabeltest (der Lernfortschritt bleibt). Ohne confirm=true nur Vorschau.',
      inputSchema: {
        exam: required('Name oder ID des Tests (siehe list_exams)'),
        kid: optStr('Optional: Name oder ID des Kindes'),
        confirm: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
    },
    async (a) => {
      const kidId = a.kid ? (await data.findKid(db, family.id, a.kid)).id : undefined;
      const exam = await data.findExam(db, family.id, a.exam, kidId);
      const words = await data.examWords(db, exam.id);
      if (a.confirm !== true)
        return `Vorschau: Der Vokabeltest „${exam.name}“ am ${dateLabel(exam.date)} mit ${words.length} Wörtern würde gelöscht (der Lernfortschritt bleibt). Zum Löschen erneut mit confirm=true aufrufen.`;
      await deleteExamChecked(mctx, exam);
      return `Vokabeltest „${exam.name}“ wurde gelöscht.`;
    },
  );

  tool(
    'list_exams',
    {
      title: 'Vokabeltests anzeigen',
      description:
        'Zeigt die eingetragenen Vokabeltests (eigene und Klassentests; alle Kinder oder eins), mit Wörtern und Bereitschaft (Wörter: Sitzt / Fast sicher / Wird geübt / Noch nicht dran); vergangene Tests mit dem Stand am Testtag.',
      inputSchema: {
        kid: optStr('Optional: Name oder ID des Kindes'),
        include_past: z.boolean().optional().describe('Auch vergangene Tests zeigen (Standard true)'),
        show_words: z.boolean().optional().describe('Die Wörter jedes Tests auflisten (Standard false)'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const kids = a.kid ? [await data.findKid(db, family.id, a.kid)] : await data.listKids(db, family.id);
      const lines: string[] = [];
      for (const k of kids) {
        const exams = await data.kidExams(db, k, { includePast: a.include_past !== false });
        if (!exams.length) continue;
        lines.push(`${k.emoji} ${k.name}:`);
        for (const e of exams) {
          lines.push(`- ${examLine(e)}`);
          if (a.show_words)
            for (const w of await data.examWords(db, e.exam.id)) lines.push(`    ${w.foreign_text} = ${w.native_text} [id ${w.id}]`);
        }
      }
      return lines.length ? lines.join('\n') : 'Keine Vokabeltests eingetragen. Neu: create_exam.';
    },
  );

  tool(
    'invite_parent',
    {
      title: 'Elternteil einladen',
      description:
        'Gibt einem weiteren Erwachsenen Zugriff auf die Familie. Die Person meldet sich mit dieser E-Mail-Adresse beim Schul-Login (id.fws-maschsee-test.de) an.',
      inputSchema: { email: required('E-Mail-Adresse') },
      annotations: { idempotentHint: true },
    },
    async ({ email }) => {
      const r = await inviteParentLogged(mctx, email);
      return r === 'added'
        ? `${email} gehört jetzt zu „${family.name}“.`
        : `${email} ist eingeladen und wird beim ersten Login automatisch „${family.name}“ zugeordnet.`;
    },
  );

  tool(
    'hide_exam',
    {
      title: 'Vokabeltest für ein Kind ausblenden',
      description:
        'Blendet einen (Klassen-)Vokabeltest für ein Kind aus (hidden=true) oder wieder ein (hidden=false), z. B. wenn das Kind ihn nicht mitschreibt. Ein ausgeblendeter Test zählt für das Kind nicht mehr für Runden, „Heute zu tun“ und die Startseite; für andere Kinder ändert sich nichts.',
      inputSchema: {
        kid: kidRef,
        exam: required('Name oder ID des Tests (siehe list_exams)'),
        hidden: z.boolean().describe('true = für das Kind ausblenden, false = wieder einblenden'),
      },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const exam = await data.findExam(db, family.id, a.exam);
      const r = await setExamHiddenFor(mctx, kid, exam, a.hidden);
      const state = a.hidden ? 'ausgeblendet' : 'wieder eingeblendet';
      return r.changed ? `„${exam.name}“ ist für ${kid.name} jetzt ${state}.` : `„${exam.name}“ war für ${kid.name} schon ${state}.`;
    },
  );

  // Only for app admins (src/lib/admin.ts): regular families do not get this tool at all.
  if (ctx.appAdmin) tool(
    'audit_log',
    {
      title: 'Änderungsprotokoll (nur Admins)',
      description:
        `Nur für App-Admins. Zeigt, wer wann was geändert hat (über MCP oder den Elternbereich), über alle Familien und Klassen: Listen, Wörter, Tests, Zuweisungen, Kinder, Klassen, Einladungen – mit vorher/nachher bei Änderungen. Nicht protokolliert wird das Üben der Kinder. Standard: die letzten ${AUDIT_DEFAULT_LIMIT} Einträge.`,
      inputSchema: {
        family: optStr('Optional: nur Einträge dieser Familie (Name oder ID)'),
        class: optStr('Optional: nur Einträge zu dieser Klasse (Name oder ID)'),
        list: optStr('Optional: nur Einträge zu dieser Liste (Name oder ID)'),
        exam: optStr('Optional: nur Einträge zu diesem Test (Name oder ID; auch gelöschte per ID)'),
        kid: optStr('Optional: nur Einträge zu diesem Kind (Name oder ID)'),
        actor: optStr('Optional: nur Änderungen dieser Person (Name, E-Mail oder Teil davon)'),
        since: optStr('Optional: erst ab diesem Datum (JJJJ-MM-TT) oder Zeitpunkt (ISO)'),
        limit: optInt(`Höchstens so viele Einträge (Standard ${AUDIT_DEFAULT_LIMIT}, max. 500)`),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      // Deleted lists/tests are not found by name any more: then the given text is used as id.
      const orId = async <T,>(ref: string | undefined, find: (r: string) => Promise<T & { id: string }>) => {
        if (!ref?.trim()) return undefined;
        try {
          return (await find(ref)).id;
        } catch (e) {
          if (e instanceof UserError) return ref.trim();
          throw e;
        }
      };
      let since: number | undefined;
      if (a.since?.trim()) {
        const s = a.since.trim();
        since = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00+01:00`) : Date.parse(s);
        if (Number.isNaN(since)) throw new UserError(`„${a.since}“ ist kein Datum (JJJJ-MM-TT).`);
      }
      const byIdOrName = async (table: 'families' | 'classes', ref: string | undefined, what: string) => {
        const r = ref?.trim();
        if (!r) return undefined;
        const hits = (
          await db.prepare(`SELECT id, name FROM ${table} WHERE id = ?1 OR lower(name) = lower(?1) LIMIT 10`).bind(r).all<{ id: string; name: string }>()
        ).results;
        const exact = hits.find((h) => h.id === r);
        if (exact) return exact.id;
        if (!hits.length) throw new UserError(`Keine ${what} „${r}“.`);
        if (hits.length > 1) throw new UserError(`Mehrere ${what === 'Familie' ? 'Familien' : 'Klassen'} heißen „${r}“: ${hits.map((h) => h.id).join(', ')} – bitte per ID.`);
        return hits[0].id;
      };
      const familyId = await byIdOrName('families', a.family, 'Familie');
      const classId = await byIdOrName('classes', a.class, 'Klasse');
      // Lists, tests and kids are looked up by name in the filtered family (else the own one), otherwise by id.
      const scope = familyId ?? family.id;
      const rows = await listAudit(db, null, {
        familyId,
        classId,
        listId: await orId(a.list, (r) => data.findList(db, scope, r)),
        examId: await orId(a.exam, (r) => data.findExam(db, scope, r)),
        kidId: await orId(a.kid, (r) => data.findKid(db, scope, r)),
        actor: a.actor,
        since,
        limit: a.limit,
      });
      if (!rows.length) return 'Keine Einträge im Änderungsprotokoll (für diese Filter).';
      return [`${rows.length} Einträge, neueste zuerst:`, ...rows.map((r) => formatAudit(r, null))].join('\n');
    },
  );

  // Only for app admins: read-aloud clips that failed (src/lib/tts-failures.ts).
  if (ctx.appAdmin) tool(
    'tts_failures',
    {
      title: 'Vorlese-Fehler (nur Admins)',
      description:
        'Nur für App-Admins. Wörter, deren Azure-Vorlese-Clip nicht erzeugt oder abgespielt werden konnte (Queue, Abspiel-Route oder „Kein Ton verfügbar“ im Browser), je Sprache + gesprochenem Text mit Anzahl, erstem/letztem Auftreten, Fehler und Wort/Liste/Kind. action=list (Standard) zeigt sie; action=resolve markiert die angegebenen ids (oder alle gefilterten) als erledigt; action=retry stellt die Clips ihrer Wörter neu in die TTS-Queue (gelingt es, wird der Eintrag automatisch erledigt).',
      inputSchema: {
        action: z.enum(['list', 'resolve', 'retry']).optional().describe('list (Standard), resolve oder retry'),
        ids: z.array(z.string()).optional().describe('Für resolve/retry: diese Einträge (sonst alle, die zu den Filtern passen)'),
        status: z.enum(['open', 'resolved', 'all']).optional().describe('open (Standard), resolved oder all'),
        lang: optStr('Optional: nur diese Sprache (z. B. fr)'),
        since: optStr('Optional: zuletzt aufgetreten ab diesem Datum (JJJJ-MM-TT) oder Zeitpunkt (ISO)'),
        limit: optInt('Höchstens so viele (Standard 50, max. 500)'),
      },
    },
    async (a) => {
      let since: number | undefined;
      if (a.since?.trim()) {
        const s = a.since.trim();
        since = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00+01:00`) : Date.parse(s);
        if (Number.isNaN(since)) throw new UserError(`„${a.since}“ ist kein Datum (JJJJ-MM-TT).`);
      }
      const action = a.action ?? 'list';
      const rows = await listTtsFailures(db, {
        lang: a.lang,
        since,
        status: action === 'list' ? a.status : action === 'resolve' ? 'open' : (a.status ?? 'open'),
        limit: a.limit,
        ids: a.ids,
      });
      if (action === 'resolve') {
        const n = await markTtsFailuresResolved(db, rows.map((r) => r.id));
        return `${n} Eintr${n === 1 ? 'ag' : 'äge'} als erledigt markiert.`;
      }
      if (action === 'retry') {
        const withWord = rows.filter((r) => r.vocab_id);
        const ids = [...new Set(withWord.map((r) => r.vocab_id!))];
        let n = 0;
        for (const vid of ids) {
          const v = await db.prepare('SELECT * FROM vocab WHERE id = ?').bind(vid).first<data.Vocab>();
          if (!v) continue;
          // Same texts and distractors: the worker makes the missing clips again.
          await queueWordChange(db, v, v, undefined, user.id);
          n++;
        }
        if (n) await markTtsFailuresResolved(db, withWord.map((r) => r.id));
        await wakeVocabQueue(mctx);
        const without = rows.length - withWord.length;
        return (
          `${n} Wort${n === 1 ? '' : 'e'} neu in die Warteschlange gestellt (alle Clips des Worts); schlägt die Erzeugung wieder fehl, erscheint der Eintrag erneut.` +
          (without ? ` ${without} Eintr${without === 1 ? 'ag' : 'äge'} ohne Wort-ID (ältere Einträge) können nicht neu erzeugt werden.` : '')
        );
      }
      if (!rows.length) return 'Keine Vorlese-Fehler (für diese Filter).';
      return [`${rows.length} Vorlese-Fehler, zuletzt aufgetretene zuerst:`, ...rows.map(formatTtsFailure)].join('\n');
    },
  );

  registerClassTools(tool, ctx, mctx);
  registerConjTools(tool, ctx, mctx);

  tool(
    'list_problem_reports',
    {
      title: 'Problemmeldungen',
      description:
        'Zeigt, was die Kinder beim Üben über „Problem melden“ gemeldet haben (Wort falsch vorgelesen, Antwort falsch bewertet, Vokabel falsch, Technik …): Zusammenfassung, Text bzw. Transkript der Sprachnachricht, Hinweis zum Nachstellen und – wenn das Kind zugestimmt hat – den Kontext der Karte. Standard: nur offene. Ist eine Vokabel falsch, kann sie mit update_vocab korrigiert werden; danach resolve_problem_report.',
      inputSchema: {
        status: z.enum(['open', 'resolved', 'all']).optional().describe('open (Standard), resolved oder all'),
        all: z.boolean().optional().describe('Nur für Administratoren: Meldungen aller Familien'),
        limit: optInt('Höchstens so viele (Standard 50, max. 200)'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      if (a.all && !reportAdmin) throw new UserError('Meldungen aller Familien sehen nur Administratoren.');
      const scope: ReportScope = a.all ? { all: true } : { familyId: family.id };
      const status = a.status ?? 'open';
      const rows = await listReports(db, scope, { status, limit: a.limit });
      const what = status === 'open' ? 'offenen ' : status === 'resolved' ? 'erledigten ' : '';
      if (!rows.length) return `Keine ${what}Problemmeldungen${a.all ? ' (alle Familien)' : ''}.`;
      return [`${rows.length} ${what}Problemmeldung${rows.length === 1 ? '' : 'en'}${a.all ? ' (alle Familien)' : ''}:`, ...rows.map((r) => formatReport(r, { showFamily: !!a.all }))].join('\n\n');
    },
  );

  tool(
    'resolve_problem_report',
    {
      title: 'Problemmeldung erledigen',
      description: 'Markiert eine Problemmeldung als erledigt, mit einer kurzen Notiz, was getan wurde (z. B. „Übersetzung korrigiert“).',
      inputSchema: { id: required('ID der Meldung (aus list_problem_reports)'), note: optStr('Was wurde getan?') },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const scope: ReportScope = reportAdmin ? { all: true } : { familyId: family.id };
      const r = await resolveReport(db, scope, a.id, a.note ?? null, user.id);
      await audit(mctx, { action: 'resolve_problem_report', target: { type: 'report', id: r.id }, summary: { note: a.note ?? null, wasResolved: r.wasResolved } });
      return r.wasResolved ? `Meldung ${r.id} war schon erledigt; Notiz aktualisiert.` : `Meldung ${r.id} ist erledigt.`;
    },
  );
};
