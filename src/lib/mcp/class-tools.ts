import { z } from 'zod';
import { findClass, myClasses, classLists } from '../classes';
import { SYNCED_CLASS_MESSAGE, syncUserClasses } from '../class-sync';
import * as data from '../db';
import { languageName } from '../db';
import { DEFAULT_INVITE_DAYS, inviteStatus, inviteUrl, listInvites, revokeInvite } from '../invites';
import type { RegisterTool, ToolContext } from './tools';
import { audit } from '../audit';
import { addKidToClassLogged, copyListLogged, createInviteLogged, type ManageCtx, removeKidFromClassLogged, shareListLogged } from '../manage';

/** MCP tools for classes (from the school login), shared lists and family
 * invite links (see src/lib/classes.ts for the permission and privacy rules).
 * Registered by registerTools. */
export const registerClassTools = (tool: RegisterTool, ctx: ToolContext, mctx: ManageCtx = ctx) => {
  const { db, user, family, origin, classSync = null } = ctx;
  const log = (e: Parameters<typeof audit>[1]) => audit(mctx, e);
  const required = (desc: string) => z.string().refine((s) => s.trim() !== '', 'darf nicht leer sein').describe(desc);
  const optStr = (desc: string) => z.string().describe(desc).optional();
  const classRef = required('Name oder ID der Klasse');
  const kidRef = required('Name oder ID des Kindes');
  const listRef = required('Name oder ID der Vokabelliste');
  const dateFmt = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeZone: 'Europe/Berlin' });

  tool(
    'sync_classes',
    {
      title: 'Klassen aus dem Schul-Login holen',
      description:
        'Gleicht die Klassen sofort mit dem Schul-Login (Zitadel) ab: Klassen, für die ein Elternteil eurer Familie dort freigeschaltet ist, kommen dazu; entzogene Klassen werden verlassen. Passiert sonst automatisch bei der Anmeldung und etwa alle 15 Minuten.',
      inputSchema: {},
      annotations: { idempotentHint: true },
    },
    async () => {
      if (!classSync) throw new data.UserError('Der Abgleich mit dem Schul-Login ist hier nicht eingerichtet.');
      const r = await syncUserClasses(db, user, classSync);
      if (!r.ok) throw new data.UserError('Der Schul-Login war gerade nicht erreichbar; die Klassen bleiben wie sie sind. Bitte später noch einmal versuchen.');
      const mine = r.classes.length ? r.classes.map((c) => `- ${c.name}`).join('\n') : '- keine';
      return [
        'Abgleich mit dem Schul-Login erledigt.',
        `Deine Klassen dort:\n${mine}`,
        r.joined.length ? `Neu beigetreten: ${r.joined.join(', ')}` : null,
        r.left.length ? `Verlassen: ${r.left.join(', ')}` : null,
        'Alle Klassen eurer Familie: list_classes. Kinder zuordnen: add_kid_to_class.',
      ]
        .filter(Boolean)
        .join('\n');
    },
  );

  tool(
    'list_classes',
    {
      title: 'Klassen anzeigen',
      description:
        'Zeigt die Klassen der Familie (aus dem Schul-Login) mit Anzahl Familien und Kinder, den eigenen Kindern darin und den Listen der Klasse. Andere Familien bleiben aus Datenschutzgründen anonym (nur Anzahlen, kein Lernstand).',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const classes = await myClasses(db, family.id);
      if (!classes.length) return `Eure Familie ist noch in keiner Klasse. ${SYNCED_CLASS_MESSAGE} Nach der Freischaltung dort: sync_classes.`;
      const lines: string[] = [];
      for (const c of classes) {
        lines.push(
          `${c.name} (id ${c.id}) · ${c.family_count} Familien · ${c.kid_count} Kinder`,
          `  Eure Kinder in der Klasse: ${c.my_kids.map((k) => `${k.emoji} ${k.name}`).join(', ') || 'keine (add_kid_to_class)'}`,
        );
        const lists = await classLists(db, c.id, family.id);
        lines.push(`  Listen (${lists.length}):`);
        for (const l of lists)
          lines.push(`  - „${l.name}“ (id ${l.id}) · ${languageName(l.foreign_lang)} · ${l.word_count} Wörter${l.own ? ' · von euch angelegt' : ''}`);
        lines.push('');
      }
      return lines.join('\n').trim();
    },
  );

  tool(
    'add_kid_to_class',
    {
      title: 'Kind einer Klasse zuordnen',
      description:
        'Ordnet ein eigenes Kind einer Klasse zu (Geschwister können in verschiedenen Klassen sein). Mit assign_lists=true lernt das Kind gleich alle Listen der Klasse (beide Richtungen).',
      inputSchema: { kid: kidRef, class: classRef, assign_lists: z.boolean().optional().describe('Alle Listen der Klasse zuweisen (Standard false)') },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const c = await findClass(db, family.id, a.class);
      const { assigned } = await addKidToClassLogged(mctx, kid, c, { assignLists: a.assign_lists });
      return `${kid.name} ist jetzt in der Klasse „${c.name}“.${a.assign_lists ? ` ${assigned} Listen neu zugewiesen.` : ''}`;
    },
  );

  tool(
    'remove_kid_from_class',
    {
      title: 'Kind aus Klasse entfernen',
      description: 'Nimmt ein eigenes Kind aus einer Klasse. Zugewiesene Listen und Lernstand bleiben (ggf. mit unassign_list entfernen).',
      inputSchema: { kid: kidRef, class: classRef },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const kid = await data.findKid(db, family.id, a.kid);
      const c = await findClass(db, family.id, a.class);
      await removeKidFromClassLogged(mctx, kid, c);
      return `${kid.name} ist nicht mehr in der Klasse „${c.name}“.`;
    },
  );

  tool(
    'share_list',
    {
      title: 'Liste in Klasse verschieben',
      description:
        'Verschiebt eine eigene (private) Familienliste in eine Klasse, damit alle Familien der Klasse sie sehen und zuweisen können. Wörter, Zuweisungen und der Lernstand aller Kinder bleiben erhalten (gleiche IDs). Danach dürfen alle Familien der Klasse sie ändern und löschen (jede Änderung wird protokolliert).',
      inputSchema: { list: listRef, class: classRef },
      annotations: { idempotentHint: true },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const c = await findClass(db, family.id, a.class);
      await shareListLogged(mctx, l, c);
      return `„${l.name}“ gehört jetzt zur Klasse „${c.name}“. Lernstand und Zuweisungen sind unverändert.`;
    },
  );

  tool(
    'copy_list',
    {
      title: 'Liste in die Familie kopieren',
      description:
        'Kopiert eine (Klassen-)Liste mit allen Wörtern als private Liste in eure Familie, um sie für euch zu ändern. Der Lernstand wird nicht übernommen.',
      inputSchema: { list: listRef, name: optStr('Name der Kopie (Standard: gleicher Name)') },
    },
    async (a) => {
      const l = await data.findList(db, family.id, a.list);
      const { list, words } = await copyListLogged(mctx, l, a.name);
      return `Kopie „${list.name}“ (id ${list.id}) mit ${words} Wörtern angelegt – privat für eure Familie.`;
    },
  );

  tool(
    'create_invite',
    {
      title: 'Einladungslink erstellen',
      description:
        `Erstellt einen Einladungslink in eure Familie: wer ihn öffnet und sich anmeldet, wird Elternteil eurer Familie (der einzige Weg, ein weiteres Elternteil einzuladen). ` +
        `Gültig ${DEFAULT_INVITE_DAYS} Tage (expires_in_days, 0 = unbegrenzt), optional max_uses. Der Link wird nur jetzt angezeigt – bitte direkt weitergeben.`,
      inputSchema: {
        expires_in_days: z.number().int().optional().describe(`Gültigkeit in Tagen (Standard ${DEFAULT_INVITE_DAYS}, 0 = unbegrenzt)`),
        max_uses: z.number().int().optional().describe('Optional: wie oft der Link benutzt werden darf'),
      },
    },
    async (a) => {
      const { invite, token } = await createInviteLogged({ ...mctx, user }, { expiresInDays: a.expires_in_days, maxUses: a.max_uses });
      const url = inviteUrl(origin ?? 'https://vokabeltrainer.fws-maschsee-test.de', token);
      const limits = [
        invite.expires_at ? `gültig bis ${dateFmt.format(invite.expires_at)}` : 'unbegrenzt gültig',
        invite.max_uses ? `höchstens ${invite.max_uses}× nutzbar` : null,
      ].filter(Boolean);
      return `Einladungslink in die Familie „${family.name}“ (${limits.join(', ')}, id ${invite.id}):\n${url}\nWer ihn öffnet, meldet sich an und ist danach in eurer Familie. Widerrufen mit revoke_invite.`;
    },
  );

  tool(
    'list_invites',
    {
      title: 'Einladungslinks anzeigen',
      description: 'Zeigt die Einladungslinks eurer Familie mit Status und Nutzungen. Die Links selbst sind nur gehasht gespeichert und nicht mehr abrufbar.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const invites = await listInvites(db, family.id);
      if (!invites.length) return 'Keine Einladungslinks.';
      return invites
        .map((i) => {
          const exp = i.expires_at ? `bis ${dateFmt.format(i.expires_at)}` : 'unbegrenzt';
          return `- ${inviteStatus(i)} · ${i.uses}${i.max_uses ? `/${i.max_uses}` : ''} genutzt · ${exp} · erstellt ${dateFmt.format(i.created_at)} [id ${i.id}]`;
        })
        .join('\n');
    },
  );

  tool(
    'revoke_invite',
    {
      title: 'Einladungslink widerrufen',
      description: 'Macht einen Einladungslink sofort ungültig (ID aus list_invites). Wer schon beigetreten ist, bleibt.',
      inputSchema: { id: required('ID der Einladung') },
      annotations: { idempotentHint: true },
    },
    async ({ id }) => {
      const i = await revokeInvite(db, family.id, id);
      await log({ action: 'revoke_invite', target: { type: 'invite', id: i.id } });
      return 'Einladungslink widerrufen.';
    },
  );
};
