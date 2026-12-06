import * as data from '../db';
import { type Family, type Kid, languageName, type User, UserError } from '../db';
import { ALGORITHMS, schedulers } from '../srs';

/** Context every tool runs in: the authenticated parent and their family. */
export interface ToolContext {
  db: D1Database;
  user: User;
  family: Family;
  origin: string;
}

type JsonSchema = Record<string, unknown>;
interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

const str = (desc: string): JsonSchema => ({ type: 'string', description: desc });
const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const need = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new UserError(`Parameter „${key}“ fehlt.`);
  return v;
};
const opt = (args: Record<string, unknown>, key: string): string | undefined =>
  typeof args[key] === 'string' ? (args[key] as string) : undefined;
const optInt = (args: Record<string, unknown>, key: string): number | undefined => {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new UserError(`${key} muss eine ganze Zahl sein.`);
  return n;
};

const DIRECTION_LABEL: Record<data.ListDirection, string> = {
  to_native: 'Fremdsprache → Deutsch',
  to_foreign: 'Deutsch → Fremdsprache',
  both: 'beide Richtungen',
};
const kidLine = (k: Kid) =>
  `${k.emoji} ${k.name} (id ${k.id}) · Methode: ${schedulers[k.algorithm].label} · ${k.daily_new_limit} neue/Tag · ${k.session_size} Karten/Runde`;

const kidRef = str('Name oder ID des Kindes');
const listRef = str('Name oder ID der Vokabelliste');
const directionSchema: JsonSchema = {
  type: 'string',
  enum: ['to_native', 'to_foreign', 'both'],
  description: 'Abfragerichtung: to_native = Fremdwort zeigen, deutsche Bedeutung nennen; to_foreign = umgekehrt; both = beides (Standard).',
};
const vocabItem = obj(
  {
    foreign: str('Wort/Ausdruck in der Fremdsprache, z. B. "the dog" oder "avoir faim"'),
    native: str('Übersetzung in der Muttersprache, z. B. "der Hund"'),
    example: str('Optional: Beispielsatz in der Fremdsprache'),
    notes: str('Optional: Hinweis, z. B. "unregelmäßig: went, gone"'),
  },
  ['foreign', 'native'],
);

export const tools: Tool[] = [
  {
    name: 'overview',
    title: 'Überblick',
    description:
      'Zeigt die Familie mit allen Kindern, Vokabellisten und wer welche Liste lernt. Zuerst aufrufen, um Namen und IDs zu kennen.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
    async run(_a, { db, family }) {
      const [kids, lists] = await Promise.all([data.listKids(db, family.id), data.listLists(db, family.id)]);
      const lines = [`Familie: ${family.name}`, '', `Kinder (${kids.length}):`];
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
  },
  {
    name: 'create_kid',
    title: 'Kind anlegen',
    description: 'Legt ein Kind (Lernprofil) in der Familie an. Kinder haben keinen eigenen Login; sie wählen ihr Profil am Tablet.',
    inputSchema: obj(
      {
        name: str('Vorname des Kindes'),
        emoji: str('Optional: Emoji als Avatar, z. B. 🦊'),
        algorithm: { type: 'string', enum: [...ALGORITHMS], description: 'Lernmethode, Standard leitner' },
        daily_new_limit: { type: 'integer', description: 'Neue Wörter pro Tag (Standard 10)' },
        session_size: { type: 'integer', description: 'Karten pro Lernrunde (Standard 20)' },
      },
      ['name'],
    ),
    async run(a, { db, family }) {
      const kid = await data.createKid(db, family.id, {
        name: need(a, 'name'),
        emoji: opt(a, 'emoji'),
        algorithm: opt(a, 'algorithm'),
        daily_new_limit: optInt(a, 'daily_new_limit'),
        session_size: optInt(a, 'session_size'),
      });
      return `Angelegt: ${kidLine(kid)}`;
    },
  },
  {
    name: 'update_kid',
    title: 'Kind ändern',
    description: `Ändert Name, Avatar, Lernmethode oder Limits eines Kindes. Methoden: ${ALGORITHMS.map((n) => `${n} = ${schedulers[n].description}`).join(' | ')}`,
    inputSchema: obj(
      {
        kid: kidRef,
        name: str('Neuer Name'),
        emoji: str('Neues Emoji'),
        algorithm: { type: 'string', enum: [...ALGORITHMS] },
        daily_new_limit: { type: 'integer' },
        session_size: { type: 'integer' },
      },
      ['kid'],
    ),
    annotations: { idempotentHint: true },
    async run(a, { db, family }) {
      const kid = await data.findKid(db, family.id, need(a, 'kid'));
      const next = await data.updateKid(db, kid, {
        name: opt(a, 'name'),
        emoji: opt(a, 'emoji'),
        algorithm: opt(a, 'algorithm'),
        daily_new_limit: optInt(a, 'daily_new_limit'),
        session_size: optInt(a, 'session_size'),
      });
      return `Gespeichert: ${kidLine(next)}`;
    },
  },
  {
    name: 'delete_kid',
    title: 'Kind löschen',
    description:
      'Löscht ein Kind mit seinem gesamten Lernfortschritt. Ohne confirm=true nur Vorschau. Nur nach ausdrücklicher Zustimmung des Menschen mit confirm=true aufrufen.',
    inputSchema: obj({ kid: kidRef, confirm: { type: 'boolean' } }, ['kid']),
    annotations: { destructiveHint: true },
    async run(a, { db, family }) {
      const kid = await data.findKid(db, family.id, need(a, 'kid'));
      if (a.confirm !== true)
        return `Vorschau: ${kid.name} und der komplette Lernfortschritt würden gelöscht. Zum Löschen erneut mit confirm=true aufrufen.`;
      await data.deleteKid(db, kid);
      return `${kid.name} wurde gelöscht.`;
    },
  },
  {
    name: 'create_list',
    title: 'Vokabelliste anlegen',
    description:
      'Legt eine Vokabelliste an, z. B. „Englisch Unit 3“ oder „Französisch – Tiere“. Sprachen als ISO-Code (en, fr, es, la, …). Danach Wörter mit add_vocab hinzufügen und mit assign_list einem Kind zuweisen.',
    inputSchema: obj(
      {
        name: str('Name der Liste'),
        foreign_lang: str('Sprachcode der Fremdsprache, z. B. en, fr, la'),
        native_lang: str('Sprachcode der Muttersprache (Standard de)'),
      },
      ['name', 'foreign_lang'],
    ),
    async run(a, { db, family }) {
      const l = await data.createList(db, family.id, {
        name: need(a, 'name'),
        foreign_lang: need(a, 'foreign_lang'),
        native_lang: opt(a, 'native_lang'),
      });
      return `Liste „${l.name}“ angelegt (id ${l.id}, ${languageName(l.foreign_lang)} → ${languageName(l.native_lang)}).`;
    },
  },
  {
    name: 'update_list',
    title: 'Vokabelliste ändern',
    description: 'Benennt eine Liste um oder ändert ihre Sprachen.',
    inputSchema: obj({ list: listRef, name: str('Neuer Name'), foreign_lang: str('Sprachcode'), native_lang: str('Sprachcode') }, ['list']),
    annotations: { idempotentHint: true },
    async run(a, { db, family }) {
      const l = await data.findList(db, family.id, need(a, 'list'));
      const n = await data.updateList(db, l, { name: opt(a, 'name'), foreign_lang: opt(a, 'foreign_lang'), native_lang: opt(a, 'native_lang') });
      return `Gespeichert: „${n.name}“ (${languageName(n.foreign_lang)} → ${languageName(n.native_lang)}).`;
    },
  },
  {
    name: 'delete_list',
    title: 'Vokabelliste löschen',
    description:
      'Löscht eine Liste mit allen Wörtern und dem Lernfortschritt aller Kinder daran. Ohne confirm=true nur Vorschau; confirm=true nur nach ausdrücklicher Zustimmung.',
    inputSchema: obj({ list: listRef, confirm: { type: 'boolean' } }, ['list']),
    annotations: { destructiveHint: true },
    async run(a, { db, family }) {
      const l = await data.findList(db, family.id, need(a, 'list'));
      const words = await data.listVocab(db, l.id);
      if (a.confirm !== true)
        return `Vorschau: „${l.name}“ mit ${words.length} Wörtern und allem Lernfortschritt daran würde gelöscht. Zum Löschen erneut mit confirm=true aufrufen.`;
      await data.deleteList(db, l);
      return `„${l.name}“ wurde gelöscht.`;
    },
  },
  {
    name: 'add_vocab',
    title: 'Vokabeln hinzufügen',
    description:
      'Fügt einer Liste Vokabeln hinzu (beliebig viele auf einmal, z. B. aus einem Foto der Vokabelliste im Schulbuch). Exakte Dubletten werden übersprungen. Artikel bei Nomen mit angeben ("der Hund", "le chien").',
    inputSchema: obj({ list: listRef, items: { type: 'array', items: vocabItem, minItems: 1, maxItems: 500 } }, ['list', 'items']),
    async run(a, { db, family }) {
      const l = await data.findList(db, family.id, need(a, 'list'));
      if (!Array.isArray(a.items)) throw new UserError('items muss eine Liste sein.');
      const { added, skipped } = await data.addVocab(db, l, a.items as data.VocabInput[]);
      return `${added.length} Wörter zu „${l.name}“ hinzugefügt${skipped.length ? `, ${skipped.length} Dubletten übersprungen` : ''}.`;
    },
  },
  {
    name: 'list_vocab',
    title: 'Vokabeln anzeigen',
    description: 'Zeigt alle Wörter einer Liste mit ihren IDs (für update_vocab / delete_vocab).',
    inputSchema: obj({ list: listRef }, ['list']),
    annotations: { readOnlyHint: true },
    async run(a, { db, family }) {
      const l = await data.findList(db, family.id, need(a, 'list'));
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
  },
  {
    name: 'update_vocab',
    title: 'Vokabel korrigieren',
    description: 'Korrigiert eine einzelne Vokabel. Der Lernfortschritt bleibt erhalten.',
    inputSchema: obj(
      { id: str('ID der Vokabel (aus list_vocab)'), foreign: str(''), native: str(''), example: str(''), notes: str('') },
      ['id'],
    ),
    annotations: { idempotentHint: true },
    async run(a, { db, family }) {
      const v = await data.updateVocab(db, family.id, need(a, 'id'), {
        foreign: opt(a, 'foreign'),
        native: opt(a, 'native'),
        example: opt(a, 'example'),
        notes: opt(a, 'notes'),
      });
      return `Gespeichert: ${v.foreign_text} = ${v.native_text}`;
    },
  },
  {
    name: 'delete_vocab',
    title: 'Vokabeln löschen',
    description: 'Löscht einzelne Vokabeln (IDs aus list_vocab) samt Lernfortschritt. Ohne confirm=true nur Vorschau.',
    inputSchema: obj({ ids: { type: 'array', items: { type: 'string' }, minItems: 1 }, confirm: { type: 'boolean' } }, ['ids']),
    annotations: { destructiveHint: true },
    async run(a, { db, family }) {
      const ids = Array.isArray(a.ids) ? a.ids.filter((x): x is string => typeof x === 'string') : [];
      if (!ids.length) throw new UserError('ids fehlt.');
      if (a.confirm !== true) {
        const found = await Promise.all(ids.map((id) => data.getVocabInFamily(db, family.id, id)));
        return `Vorschau, würde löschen:\n${found.map((v) => `- ${v.foreign_text} = ${v.native_text}`).join('\n')}\nZum Löschen erneut mit confirm=true aufrufen.`;
      }
      const deleted = await data.deleteVocab(db, family.id, ids);
      return `${deleted.length} Wörter gelöscht.`;
    },
  },
  {
    name: 'assign_list',
    title: 'Liste einem Kind zuweisen',
    description: 'Ein Kind soll eine Liste lernen. Erneut aufrufen ändert die Richtung bzw. reaktiviert eine pausierte Liste.',
    inputSchema: obj({ kid: kidRef, list: listRef, direction: directionSchema }, ['kid', 'list']),
    annotations: { idempotentHint: true },
    async run(a, { db, family }) {
      const kid = await data.findKid(db, family.id, need(a, 'kid'));
      const l = await data.findList(db, family.id, need(a, 'list'));
      const direction = (opt(a, 'direction') ?? 'both') as data.ListDirection;
      await data.assignList(db, kid, l, direction);
      return `${kid.name} lernt jetzt „${l.name}“ (${DIRECTION_LABEL[direction]}).`;
    },
  },
  {
    name: 'pause_list',
    title: 'Liste pausieren / fortsetzen',
    description:
      'Pausiert eine Liste für ein Kind (z. B. nach der Klassenarbeit) oder setzt sie fort. Der Fortschritt bleibt erhalten; pausierte Listen kommen nicht in die tägliche Runde, können aber gepaukt werden.',
    inputSchema: obj({ kid: kidRef, list: listRef, active: { type: 'boolean', description: 'false = pausieren, true = fortsetzen' } }, [
      'kid',
      'list',
      'active',
    ]),
    annotations: { idempotentHint: true },
    async run(a, { db, family }) {
      const kid = await data.findKid(db, family.id, need(a, 'kid'));
      const l = await data.findList(db, family.id, need(a, 'list'));
      await data.setAssignmentActive(db, kid, l, a.active === true);
      return `„${l.name}“ ist für ${kid.name} jetzt ${a.active === true ? 'aktiv' : 'pausiert'}.`;
    },
  },
  {
    name: 'unassign_list',
    title: 'Liste entfernen',
    description: 'Ein Kind lernt eine Liste nicht mehr. Der bisherige Lernfortschritt bleibt gespeichert (für erneutes Zuweisen).',
    inputSchema: obj({ kid: kidRef, list: listRef }, ['kid', 'list']),
    annotations: { idempotentHint: true },
    async run(a, { db, family }) {
      const kid = await data.findKid(db, family.id, need(a, 'kid'));
      const l = await data.findList(db, family.id, need(a, 'list'));
      await data.unassignList(db, kid, l);
      return `${kid.name} lernt „${l.name}“ nicht mehr.`;
    },
  },
  {
    name: 'kid_progress',
    title: 'Lernstand eines Kindes',
    description: 'Lernstand: pro Liste gesehen/sicher/fällig, heute geübt, Serie (Tage in Folge) und die schwierigsten Wörter.',
    inputSchema: obj({ kid: kidRef }, ['kid']),
    annotations: { readOnlyHint: true },
    async run(a, { db, family }) {
      const kid = await data.findKid(db, family.id, need(a, 'kid'));
      const p = await data.kidProgress(db, kid);
      const lines = [
        `${kid.emoji} ${kid.name} · Methode ${schedulers[kid.algorithm].label}`,
        `Heute: ${p.reviewsToday} Abfragen, davon ${p.correctToday} gewusst · Serie: ${p.streak} Tage`,
        '',
        ...p.lists.map(
          (l) =>
            `- „${l.name}“${l.active ? '' : ' (pausiert)'}: ${l.seen}/${l.cards} Karten gesehen, ${l.mastered} sicher, ${l.due} jetzt fällig`,
        ),
      ];
      if (p.hardest.length)
        lines.push('', 'Schwierigste Wörter:', ...p.hardest.map((h) => `- ${h.foreign_text} = ${h.native_text} (${h.lapses}× nicht gewusst)`));
      return lines.join('\n');
    },
  },
  {
    name: 'invite_parent',
    title: 'Elternteil einladen',
    description:
      'Gibt einem weiteren Erwachsenen Zugriff auf die Familie. Die Person meldet sich mit dieser E-Mail-Adresse bei id.levinkeller.de an.',
    inputSchema: obj({ email: str('E-Mail-Adresse') }, ['email']),
    annotations: { idempotentHint: true },
    async run(a, { db, family }) {
      const r = await data.inviteParent(db, family.id, need(a, 'email'));
      return r === 'added'
        ? `${a.email} gehört jetzt zur Familie ${family.name}.`
        : `${a.email} ist eingeladen und wird beim ersten Login automatisch der Familie ${family.name} zugeordnet.`;
    },
  },
];
