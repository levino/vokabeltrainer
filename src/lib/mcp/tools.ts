import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ShapeOutput, ZodRawShapeCompat } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import * as data from '../db';
import { type Family, type Kid, languageName, type User, UserError } from '../db';
import { ALGORITHMS, schedulers } from '../srs';
import { enqueueSpeech, type JobQueue, vocabJobs } from '../tts-queue';
import { gamificationLines, getGoals, setDailyGoal, setWeeklyGoal, validateDailyGoal, validateWeeklyGoal } from '../gamification';
import { formatReport, listReports, type ReportScope, resolveReport } from '../reports';

/** Context every tool runs in: the authenticated parent and their family. */
export interface ToolContext {
  db: D1Database;
  user: User;
  family: Family;
  /** Pre-generates the read-aloud clips of new or changed words (absent on previews and in tests). */
  speechQueue?: JobQueue | null;
  /** User is in REPORT_ADMIN_EMAILS: may see and resolve the problem reports of all families. */
  reportAdmin?: boolean;
}

export const INSTRUCTIONS = `Vokabeltrainer für Kinder. Eltern pflegen hier Vokabellisten und weisen sie ihren Kindern zu; die Kinder lernen am Tablet – schriftlich (Wort sehen, auf Papier schreiben, aufdecken, richtig/falsch) oder mündlich (Lösung sagen, die App prüft Antwort und Aussprache).
Typischer Ablauf: overview → create_list → add_vocab (z. B. aus einem Foto der Schulbuchseite) → assign_list.
Nichts erfinden: Wörter nur aus Unterlagen des Menschen übernehmen; bei Unklarheit nachfragen. Löschen nur nach ausdrücklicher Zustimmung (erst Vorschau, dann confirm=true).`;

const DIRECTION_LABEL: Record<data.ListDirection, string> = {
  to_native: 'Fremdsprache → Deutsch',
  to_foreign: 'Deutsch → Fremdsprache',
  both: 'beide Richtungen',
};
const kidLine = (k: Kid) =>
  `${k.emoji} ${k.name} (id ${k.id}) · Methode: ${schedulers[k.algorithm].label} · ${k.daily_new_limit} neue/Tag · ${k.session_size} Karten/Runde`;

/** A required, non-blank string (blank strings are rejected like missing ones). */
const required = (desc: string) => z.string().refine((s) => s.trim() !== '', 'darf nicht leer sein').describe(desc);
const optStr = (desc?: string) => (desc ? z.string().describe(desc) : z.string()).optional();
const optInt = (desc?: string) => (desc ? z.number().int().describe(desc) : z.number().int()).optional();

const algorithm = z.enum(ALGORITHMS as [data.Kid['algorithm'], ...data.Kid['algorithm'][]]);
const kidRef = required('Name oder ID des Kindes');
const listRef = required('Name oder ID der Vokabelliste');
const direction = z
  .enum(data.LIST_DIRECTIONS as [data.ListDirection, ...data.ListDirection[]])
  .describe('Abfragerichtung: to_native = Fremdwort zeigen, deutsche Bedeutung nennen; to_foreign = umgekehrt; both = beides (Standard).');
const vocabItem = z.object({
  foreign: z.string().describe('Wort/Ausdruck in der Fremdsprache, z. B. "the dog" oder "avoir faim"'),
  native: z.string().describe('Übersetzung in der Muttersprache, z. B. "der Hund"'),
  example: optStr('Optional: Beispielsatz in der Fremdsprache'),
  notes: optStr('Optional: Hinweis, z. B. "unregelmäßig: went, gone"'),
});

interface ToolConfig<S extends ZodRawShapeCompat> {
  title: string;
  description: string;
  inputSchema: S;
  annotations?: ToolAnnotations;
}

/** Registers all parent-facing tools on the given server. */
export const registerTools = (server: McpServer, { db, user, family, speechQueue, reportAdmin = false }: ToolContext) => {
  const tool = <S extends ZodRawShapeCompat>(name: string, config: ToolConfig<S>, run: (args: ShapeOutput<S>) => Promise<string>) => {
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

  tool(
    'overview',
    {
      title: 'Überblick',
      description:
        'Zeigt die Familie mit allen Kindern, Vokabellisten und wer welche Liste lernt. Zuerst aufrufen, um Namen und IDs zu kennen.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const [kids, lists] = await Promise.all([data.listKids(db, family.id), data.listLists(db, family.id)]);
      const lines = [family.name, '', `Kinder (${kids.length}):`];
      for (const k of kids) {
        lines.push(`- ${kidLine(k)}`);
        for (const a of await data.kidAssignments(db, k.id))
          lines.push(`    lernt „${a.name}“ (${DIRECTION_LABEL[a.direction]})${a.active ? '' : ' – pausiert'}`);
      }
      lines.push('', `Vokabellisten (${lists.length}):`);
      for (const l of lists)
        lines.push(`- „${l.name}“ (id ${l.id}) · ${languageName(l.foreign_lang)} → ${languageName(l.native_lang)} · ${l.word_count} Wörter`);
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
        algorithm: algorithm.describe('Lernmethode, Standard leitner').optional(),
        daily_new_limit: optInt('Neue Wörter pro Tag (Standard 10)'),
        session_size: optInt('Karten pro Lernrunde (Standard 20)'),
      },
    },
    async (a) => `Angelegt: ${kidLine(await data.createKid(db, family.id, a))}`,
  );

  tool(
    'update_kid',
    {
      title: 'Kind ändern',
      description: `Ändert Name, Avatar, Lernmethode, Limits, Tages- oder Wochenziel eines Kindes. Methoden: ${ALGORITHMS.map((n) => `${n} = ${schedulers[n].description}`).join(' | ')}`,
      inputSchema: {
        kid: kidRef,
        name: optStr('Neuer Name'),
        emoji: optStr('Neues Emoji'),
        algorithm: algorithm.optional(),
        daily_new_limit: optInt(),
        session_size: optInt(),
        daily_goal: optInt('Tagesziel: Karten pro Tag für den Ring auf der Startseite (Standard 20)'),
        weekly_goal: optInt('Wochenziel: an wie vielen Tagen pro Woche (Mo–So) geübt werden soll, 1–7 (Standard 5)'),
      },
      annotations: { idempotentHint: true },
    },
    async ({ kid: ref, daily_goal, weekly_goal, ...patch }) => {
      const kid = await data.findKid(db, family.id, ref);
      if (daily_goal !== undefined) validateDailyGoal(daily_goal);
      if (weekly_goal !== undefined) validateWeeklyGoal(weekly_goal);
      const next = await data.updateKid(db, kid, patch);
      if (daily_goal !== undefined) await setDailyGoal(db, kid, daily_goal);
      if (weekly_goal !== undefined) await setWeeklyGoal(db, kid, weekly_goal);
      const goals = await getGoals(db, kid);
      return `Gespeichert: ${kidLine(next)} · Tagesziel ${goals.daily} Karten · Wochenziel ${goals.weekly} Tage`;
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
      await data.deleteKid(db, kid);
      return `${kid.name} wurde gelöscht.`;
    },
  );

  tool(
    'create_list',
    {
      title: 'Vokabelliste anlegen',
      description:
        'Legt eine Vokabelliste an, z. B. „Englisch Unit 3“ oder „Französisch – Tiere“. Sprachen als ISO-Code (en, fr, es, la, …). Danach Wörter mit add_vocab hinzufügen und mit assign_list einem Kind zuweisen.',
      inputSchema: {
        name: required('Name der Liste'),
        foreign_lang: required('Sprachcode der Fremdsprache, z. B. en, fr, la'),
        native_lang: optStr('Sprachcode der Muttersprache (Standard de)'),
      },
    },
    async (a) => {
      const l = await data.createList(db, family.id, a);
      return `Liste „${l.name}“ angelegt (id ${l.id}, ${languageName(l.foreign_lang)} → ${languageName(l.native_lang)}).`;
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
      const l = await data.findList(db, family.id, list);
      const n = await data.updateList(db, l, patch);
      if (n.foreign_lang !== l.foreign_lang || n.native_lang !== l.native_lang)
        await enqueueSpeech(speechQueue, vocabJobs(await data.listVocab(db, n.id), n));
      return `Gespeichert: „${n.name}“ (${languageName(n.foreign_lang)} → ${languageName(n.native_lang)}).`;
    },
  );

  tool(
    'delete_list',
    {
      title: 'Vokabelliste löschen',
      description:
        'Löscht eine Liste mit allen Wörtern und dem Lernfortschritt aller Kinder daran. Ohne confirm=true nur Vorschau; confirm=true nur nach ausdrücklicher Zustimmung.',
      inputSchema: { list: listRef, confirm: z.boolean().optional() },
      annotations: { destructiveHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const words = await data.listVocab(db, l.id);
      if (a.confirm !== true)
        return `Vorschau: „${l.name}“ mit ${words.length} Wörtern und allem Lernfortschritt daran würde gelöscht. Zum Löschen erneut mit confirm=true aufrufen.`;
      await data.deleteList(db, l);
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
      const { added, skipped } = await data.addVocab(db, l, a.items);
      await enqueueSpeech(speechQueue, vocabJobs(added, l));
      return `${added.length} Wörter zu „${l.name}“ hinzugefügt${skipped.length ? `, ${skipped.length} Dubletten übersprungen` : ''}.`;
    },
  );

  tool(
    'list_vocab',
    {
      title: 'Vokabeln anzeigen',
      description: 'Zeigt alle Wörter einer Liste mit ihren IDs (für update_vocab / delete_vocab).',
      inputSchema: { list: listRef },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const words = await data.listVocab(db, l.id);
      if (!words.length) return `„${l.name}“ ist noch leer.`;
      return [
        `„${l.name}“ (${words.length} Wörter):`,
        ...words.map(
          (w) =>
            `- ${w.foreign_text} = ${w.native_text}${w.example ? ` · Bsp.: ${w.example}` : ''}${w.notes ? ` · Hinweis: ${w.notes}` : ''} [id ${w.id}]`,
        ),
      ].join('\n');
    },
  );

  tool(
    'update_vocab',
    {
      title: 'Vokabel korrigieren',
      description: 'Korrigiert eine einzelne Vokabel. Der Lernfortschritt bleibt erhalten.',
      inputSchema: { id: required('ID der Vokabel (aus list_vocab)'), foreign: optStr(), native: optStr(), example: optStr(), notes: optStr() },
      annotations: { idempotentHint: true },
    },
    async ({ id, ...patch }) => {
      const v = await data.updateVocab(db, family.id, id, patch);
      if (patch.foreign || patch.native) await enqueueSpeech(speechQueue, vocabJobs([v], await data.findList(db, family.id, v.list_id)));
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
        const found = await Promise.all(ids.map((id) => data.getVocabInFamily(db, family.id, id)));
        return `Vorschau, würde löschen:\n${found.map((v) => `- ${v.foreign_text} = ${v.native_text}`).join('\n')}\nZum Löschen erneut mit confirm=true aufrufen.`;
      }
      const deleted = await data.deleteVocab(db, family.id, ids);
      return `${deleted.length} Wörter gelöscht.`;
    },
  );

  tool(
    'assign_list',
    {
      title: 'Liste einem Kind zuweisen',
      description: 'Ein Kind soll eine Liste lernen. Erneut aufrufen ändert die Richtung bzw. reaktiviert eine pausierte Liste.',
      inputSchema: { kid: kidRef, list: listRef, direction: direction.optional() },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const l = await data.findList(db, family.id, a.list);
      const dir = a.direction ?? 'both';
      await data.assignList(db, kid, l, dir);
      return `${kid.name} lernt jetzt „${l.name}“ (${DIRECTION_LABEL[dir]}).`;
    },
  );

  tool(
    'pause_list',
    {
      title: 'Liste pausieren / fortsetzen',
      description:
        'Pausiert eine Liste für ein Kind (z. B. nach der Klassenarbeit) oder setzt sie fort. Der Fortschritt bleibt erhalten; pausierte Listen kommen nicht in die tägliche Runde, können aber gepaukt werden.',
      inputSchema: { kid: kidRef, list: listRef, active: z.boolean().describe('false = pausieren, true = fortsetzen') },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const l = await data.findList(db, family.id, a.list);
      await data.setAssignmentActive(db, kid, l, a.active);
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
      await data.unassignList(db, kid, l);
      return `${kid.name} lernt „${l.name}“ nicht mehr.`;
    },
  );

  tool(
    'kid_progress',
    {
      title: 'Lernstand eines Kindes',
      description: 'Lernstand: pro Liste gesehen/sicher/fällig, heute geübt, Serie (aktuell und beste), letzte 7 Tage, Wochenziel, Level, Punkte, Tagesziel und Abzeichen, die schwierigsten Wörter und die letzten Tests.',
      inputSchema: { kid: kidRef },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const p = await data.kidProgress(db, kid);
      const lines = [
        `${kid.emoji} ${kid.name} · Methode ${schedulers[kid.algorithm].label}`,
        `Heute: ${p.reviewsToday} Abfragen, davon ${p.correctToday} gewusst · Serie: ${p.streak} Tage`,
        ...(await gamificationLines(db, kid)),
        '',
        ...p.lists.map(
          (l) =>
            `- „${l.name}“${l.active ? '' : ' (pausiert)'}: ${l.seen}/${l.cards} Karten gesehen, ${l.mastered} sicher, ${l.due} jetzt fällig`,
        ),
      ];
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
      const r = await data.inviteParent(db, family.id, email);
      return r === 'added'
        ? `${email} gehört jetzt zu „${family.name}“.`
        : `${email} ist eingeladen und wird beim ersten Login automatisch „${family.name}“ zugeordnet.`;
    },
  );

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
      return r.wasResolved ? `Meldung ${r.id} war schon erledigt; Notiz aktualisiert.` : `Meldung ${r.id} ist erledigt.`;
    },
  );
};
