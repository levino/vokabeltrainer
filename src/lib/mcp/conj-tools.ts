import { z } from 'zod';
import {
  addConjugation,
  type AddConjugationResult,
  conjStates,
  deleteConjugation,
  FORM_SOURCES,
  type FormSource,
  formStatus,
  listConjugations,
  updateConjugation,
} from '../conj-db';
import { conjKey, type FormWarning, tenseLabel, warningText } from '../conjugation';
import * as data from '../db';
import { enqueueSpeech, vocabJobs } from '../tts-queue';
import type { RegisterTool, ToolContext } from './tools';
import { audit } from '../audit';
import type { ManageCtx } from '../manage';

/** Paragraph for the server INSTRUCTIONS. */
export const CONJ_INSTRUCTIONS = `Verben (experimentell): Verbformen (Konjugation) per add_conjugation an ein Verb einer Liste hängen, z. B. aus einem Foto der Grammatikseite (source=photo). Formen vollständig mit Pronomen („j'ai“, „nous sommes“, „he has got / he's got“). Ergänzt die KI Formen selbst, source=ai: dann erst die Tabelle zeigen und nach Zustimmung mit confirm=true eintragen. Die Kinder üben Verben auf einer eigenen Seite (Link „Verben üben (experimentell)“ unten auf ihrer Startseite), ohne Punkte und nicht in „Heute zu tun“.`;

const rowSchema = z.object({
  text: z.string().describe('Die Form vollständig mit Pronomen, z. B. "nous sommes", "j\'ai", "he has got / he\'s got" (" / " = gleichwertige Alternativen)'),
  row: z
    .string()
    .optional()
    .describe('Optional: Zeilenschlüssel 1s 2s 3s 1p 2p 3p (sonst aus dem Pronomen erkannt) oder frei, z. B. neg_3s, q_3s'),
  cue: z.string().optional().describe('Optional: was das Kind als Aufgabe sieht, z. B. "nous" oder "he/she/it" (Standard: das Pronomen)'),
  notes: z.string().optional().describe('Optional: Hinweis, z. B. "unregelmäßig"'),
});

const tableText = (verb: string, native: string | null, tense: string, lang: string, rows: { row: string; text: string; cue: string }[]) =>
  [`„${verb}“${native ? ` – ${native}` : ''} · ${tenseLabel(tense, lang)} (${tense}):`, ...rows.map((r) => `  ${r.row}: ${r.text}  [Aufgabe: ${r.cue}]`)].join('\n');
const warningsText = (ws: FormWarning[]) => (ws.length ? `\n⚠️ Bitte prüfen:\n${ws.map((w) => `  ${w.row}: ${warningText(w)}`).join('\n')}` : '');

/** MCP tools for verb forms (experimental, see docs/plans/konjugation.md). Registered by registerTools. */
export const registerConjTools = (tool: RegisterTool, { db, family, speechQueue }: ToolContext, mctx?: ManageCtx) => {
  const log = mctx ? (e: Parameters<typeof audit>[1]) => audit(mctx, e) : async () => {};
  const required = (desc: string) => z.string().refine((s) => s.trim() !== '', 'darf nicht leer sein').describe(desc);
  const listRef = required('Name oder ID der Vokabelliste');
  const verbRef = required('Das Verb: ID oder Infinitiv, wie es in der Liste steht, z. B. "être" oder "to be"');
  const tenseRef = required('Zeit: present, past, passe_compose, futur_proche, present_progressive … (auch "Präsens", "simple past")');

  tool(
    'add_conjugation',
    {
      title: 'Verbformen eintragen (experimentell)',
      description:
        'Trägt die Formen eines oder mehrerer Verben in einer Zeit ein (Konjugationstabelle), z. B. aus einem Foto der Grammatikseite. Das Verb ist eine Vokabel der Liste; fehlt es, wird es mit native angelegt. Im Englischen meist nur die wichtigen Zeilen (3. Person, to be, have got). Antwortet mit der Tabelle und Warnungen (Prüftabelle für être/avoir/aller/faire/to be/have got, Regeln für -er-Verben und englisches -s). source: photo (vom Foto abgeschrieben), parent (vom Menschen diktiert), ai (von dir ergänzt – dann ohne confirm=true nur Vorschau; erst nach Zustimmung des Menschen mit confirm=true erneut aufrufen). Vorhandene Verb×Zeit-Tabellen bleiben unverändert (update_conjugation).',
      inputSchema: {
        list: listRef,
        source: z.enum(FORM_SOURCES as [FormSource, ...FormSource[]]).describe('photo | parent | ai'),
        items: z
          .array(
            z.object({
              verb: verbRef,
              native: z.string().optional().describe('Deutsche Bedeutung des Verbs, z. B. "sein" (nötig, wenn das Verb noch nicht in der Liste steht)'),
              tense: tenseRef,
              rows: z.array(rowSchema).min(1).max(20),
            }),
          )
          .min(1)
          .max(30),
        confirm: z.boolean().optional().describe('Nur bei source=ai: true, nachdem der Mensch die Vorschau bestätigt hat'),
      },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const results: AddConjugationResult[] = [];
      for (const it of a.items) results.push(await addConjugation(db, family.id, l, it, a.source, { confirm: a.confirm }));
      const created = results.filter((r) => r.status === 'added' && r.createdVerb).map((r) => r.verb);
      if (created.length) {
        const vocab = (await data.listVocab(db, l.id)).filter((v) => created.includes(v.foreign_text));
        await enqueueSpeech(speechQueue, vocabJobs(vocab, l));
      }
      const added = results.flatMap((r) => (r.status === 'added' ? [r] : []));
      if (added.length)
        await log({
          action: 'add_conjugation',
          target: { type: 'conjugation', id: l.id, label: l.name },
          listId: l.id,
          classId: l.class_id,
          summary: { source: a.source, tables: added.map((r) => ({ verb: r.verb, tense: r.tense, rows: r.rows.map((x) => x.text) })) },
        });
      const preview = results.some((r) => r.status === 'preview');
      const parts = results.map((r) =>
        r.status === 'exists'
          ? `„${r.verb}“ (${r.tense}) gibt es schon – unverändert (update_conjugation zum Korrigieren).`
          : `${r.status === 'preview' ? 'VORSCHAU ' : ''}${tableText(r.verb, r.native, r.tense, l.foreign_lang, r.rows)}${r.createdVerb ? `\n  (Verb ${r.status === 'preview' ? 'würde' : 'wurde'} als Vokabel angelegt)` : ''}${warningsText(r.warnings)}`,
      );
      const head = preview
        ? `Vorschau – noch nichts gespeichert. Bitte dem Menschen die Tabellen zeigen; nach Zustimmung erneut mit confirm=true aufrufen.`
        : `Verbformen in „${l.name}“ eingetragen. Die Kinder üben sie unter „Verben üben (experimentell)“.`;
      return [head, '', ...parts].join('\n\n');
    },
  );

  tool(
    'list_conjugations',
    {
      title: 'Verbformen anzeigen (experimentell)',
      description: 'Zeigt die eingetragenen Verbformen einer Liste, optional nur ein Verb / eine Zeit; mit kid zusätzlich den Lernstand pro Form.',
      inputSchema: {
        list: listRef,
        verb: z.string().optional().describe('Optional: nur dieses Verb'),
        tense: z.string().optional().describe('Optional: nur diese Zeit'),
        kid: z.string().optional().describe('Optional: Name oder ID eines Kindes für den Lernstand'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const tables = await listConjugations(db, l, { verb: a.verb, tense: a.tense });
      if (!tables.length) return `In „${l.name}“ sind noch keine Verbformen eingetragen (add_conjugation).`;
      const kid = a.kid ? await data.findKid(db, family.id, a.kid) : null;
      const states = kid ? await conjStates(db, kid.id) : null;
      const t = Date.now();
      return [
        `Verbformen in „${l.name}“${kid ? `, Lernstand von ${kid.name}` : ''}:`,
        ...tables.map((tb) =>
          [
            `„${tb.vocab.foreign_text}“ – ${tb.vocab.native_text} · ${tenseLabel(tb.tense, l.foreign_lang)} (${tb.tense}) [Verb-ID ${tb.vocab.id}]`,
            ...tb.forms.map(
              (f) =>
                `  ${f.row}: ${f.text}  [Aufgabe: ${f.cue}] · ${f.source}${f.verified_at ? '' : ' · unbestätigt'}${f.notes ? ` · ${f.notes}` : ''}` +
                (states ? ` · ${formStatus(states.get(`${tb.vocab.id}|${conjKey(tb.tense, f.row)}`), t)}` : ''),
            ),
          ].join('\n'),
        ),
      ].join('\n\n');
    },
  );

  tool(
    'update_conjugation',
    {
      title: 'Verbformen korrigieren (experimentell)',
      description:
        'Korrigiert einzelne Zeilen einer vorhandenen Tabelle (z. B. nach einer Problemmeldung) oder fügt Zeilen hinzu. Zeile per row (1s … 3p, neg_3s …) oder aus dem Pronomen des neuen Textes. Der Lernstand bleibt.',
      inputSchema: {
        list: listRef,
        verb: verbRef,
        tense: tenseRef,
        rows: z
          .array(
            z.object({
              row: z.string().optional().describe('Zeilenschlüssel, z. B. 1p'),
              text: z.string().optional().describe('Neue Form mit Pronomen'),
              cue: z.string().optional(),
              notes: z.string().optional(),
            }),
          )
          .min(1),
      },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const r = await updateConjugation(db, family.id, l, { verb: a.verb, tense: a.tense, rows: a.rows.map((x) => ({ ...x, text: x.text ?? '' })) });
      await log({
        action: 'update_conjugation',
        target: { type: 'conjugation', id: r.verb.id, label: `${r.verb.foreign_text} (${r.tense})` },
        listId: l.id,
        classId: l.class_id,
        summary: { rows: a.rows, after: r.forms.map((x) => `${x.row}: ${x.text}`) },
      });
      return `Gespeichert:\n${tableText(r.verb.foreign_text, r.verb.native_text, r.tense, l.foreign_lang, r.forms)}${warningsText(r.warnings)}`;
    },
  );

  tool(
    'delete_conjugation',
    {
      title: 'Verbformen löschen (experimentell)',
      description:
        'Löscht die Formen eines Verbs (eine Zeit oder alle) samt Lernstand der Kinder an diesen Formen; die Vokabel selbst bleibt. Ohne confirm=true nur Vorschau; confirm=true nur nach ausdrücklicher Zustimmung.',
      inputSchema: { list: listRef, verb: verbRef, tense: z.string().optional().describe('Optional: nur diese Zeit'), confirm: z.boolean().optional() },
      annotations: { destructiveHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const r = await deleteConjugation(db, family.id, l, { verb: a.verb, tense: a.tense }, a.confirm === true);
      if (a.confirm === true)
        await log({
          action: 'delete_conjugation',
          target: { type: 'conjugation', id: r.verb.id, label: r.verb.foreign_text },
          listId: l.id,
          classId: l.class_id,
          summary: { tables: r.tables.map((tb) => ({ tense: tb.tense, forms: tb.forms.map((x) => x.text) })) },
        });
      const what = r.tables.map((tb) => `„${tb.vocab.foreign_text}“ ${tenseLabel(tb.tense, l.foreign_lang)} (${tb.forms.length} Formen)`).join(', ');
      return a.confirm === true
        ? `Gelöscht: ${what}. Die Vokabel „${r.verb.foreign_text}“ bleibt.`
        : `Vorschau: ${what} würde gelöscht, mit dem Lernstand der Kinder an diesen Formen (die Vokabel bleibt). Zum Löschen erneut mit confirm=true aufrufen.`;
    },
  );
};
