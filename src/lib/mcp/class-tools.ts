import { z } from 'zod';
import { classLabel, createClass, findClass, leaveClass, myClasses, classLists, updateClass } from '../classes';
import { SYNCED_CLASS_MESSAGE, syncUserClasses } from '../class-sync';
import * as data from '../db';
import { languageName } from '../db';
import { createInvite, DEFAULT_INVITE_DAYS, inviteStatus, inviteUrl, listInvites, revokeInvite } from '../invites';
import type { RegisterTool, ToolContext } from './tools';
import { audit } from '../audit';
import { addKidToClassLogged, copyListLogged, type ManageCtx, removeKidFromClassLogged, shareListLogged } from '../manage';

/** MCP tools for classes, shared lists and invite links (see src/lib/classes.ts
 * for the permission and privacy rules). Registered by registerTools. */
export const registerClassTools = (tool: RegisterTool, ctx: ToolContext, mctx: ManageCtx = ctx) => {
  const { db, user, family, origin, classSync = null } = ctx;
  const log = (e: Parameters<typeof audit>[1]) => audit(mctx, e);
  const required = (desc: string) => z.string().refine((s) => s.trim() !== '', 'darf nicht leer sein').describe(desc);
  const optStr = (desc: string) => z.string().describe(desc).optional();
  const classRef = required('Name oder ID der Klasse');
  const kidRef = required('Name oder ID des Kindes');
  const listRef = required('Name oder ID der Vokabelliste');
  const dateFmt = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeZone: 'Europe/Berlin' });
  const synced = (c: { idp_project_id: string | null }) => c.idp_project_id !== null;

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
      const mine = r.classes.length
        ? r.classes.map((c) => `- ${c.name}${c.role === 'admin' ? ' (Admin)' : ''}`).join('\n')
        : '- keine';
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

  if (!classSync) tool(
    'create_class',
    {
      title: 'Klasse anlegen',
      description:
        'Legt eine Klasse/Gruppe an, z. B. „5a Englisch Gruppe A (Herr Kunschke)“, in der mehrere Familien Vokabellisten teilen. Eure Familie wird Admin. Danach mit create_invite (kind=class) einen Einladungslink für die anderen Eltern erzeugen und mit add_kid_to_class das eigene Kind zuordnen.',
      inputSchema: { name: required('Name der Klasse'), school: optStr('Optional: Name der Schule') },
    },
    async (a) => {
      const c = await createClass(db, user, family, a);
      await log({ action: 'create_class', target: { type: 'class', id: c.id, label: c.name }, classId: c.id, summary: { name: c.name, school: a.school ?? null } });
      return `Klasse „${classLabel(c)}“ angelegt (id ${c.id}). Ihr seid Admin.`;
    },
  );

  tool(
    'update_class',
    {
      title: 'Klasse ändern',
      description: 'Benennt eine Klasse um oder ändert die Schule (nur Admins der Klasse).',
      inputSchema: { class: classRef, name: optStr('Neuer Name'), school: optStr('Schule (leer = entfernen)') },
      annotations: { idempotentHint: true },
    },
    async ({ class: ref, ...patch }) => {
      const found = await findClass(db, family.id, ref);
      if (synced(found) && patch.name !== undefined && patch.name.trim() !== found.name)
        throw new data.UserError(`${SYNCED_CLASS_MESSAGE} Der Name kommt von dort.`);
      const c = await updateClass(db, family.id, found, patch);
      await log({
        action: 'update_class',
        target: { type: 'class', id: c.id, label: c.name },
        classId: c.id,
        summary: { name: [found.name, c.name], school: [found.school ?? null, c.school ?? null] },
      });
      return `Gespeichert: ${classLabel(c)}.`;
    },
  );

  tool(
    'list_classes',
    {
      title: 'Klassen anzeigen',
      description:
        'Zeigt die Klassen der Familie mit Rolle, Anzahl Familien und Kinder, den eigenen Kindern darin und den Listen der Klasse. Andere Familien bleiben aus Datenschutzgründen anonym (nur Anzahlen, kein Lernstand).',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const classes = await myClasses(db, family.id);
      if (!classes.length)
        return classSync
          ? `Eure Familie ist noch in keiner Klasse. ${SYNCED_CLASS_MESSAGE} Nach der Freischaltung dort: sync_classes.`
          : 'Eure Familie ist noch in keiner Klasse. Anlegen mit create_class oder über einen Einladungslink beitreten.';
      const lines: string[] = [];
      for (const c of classes) {
        lines.push(
          `${classLabel(c)} (id ${c.id})${synced(c) ? ' · aus dem Schul-Login (Zitadel)' : ''}`,
          `  Rolle: ${c.role === 'admin' ? 'Admin' : 'Mitglied'} · ${c.family_count} Familien · ${c.kid_count} Kinder`,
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
    'leave_class',
    {
      title: 'Klasse verlassen',
      description:
        'Eure Familie verlässt eine Klasse: eure Kinder lernen deren Listen nicht mehr (Lernstand bleibt gespeichert), von euch angelegte Listen bleiben in der Klasse. Verlässt die letzte Familie die Klasse, wird sie mit ihren Listen gelöscht. Ohne confirm=true nur Vorschau.',
      inputSchema: { class: classRef, confirm: z.boolean().optional() },
      annotations: { destructiveHint: true },
    },
    async (a) => {
      const c = await findClass(db, family.id, a.class);
      if (synced(c)) throw new data.UserError(`${SYNCED_CLASS_MESSAGE} Austreten nur dort (Schule fragen).`);
      if (a.confirm !== true) {
        const last = c.family_count === 1 ? ' Ihr seid die letzte Familie: die Klasse und alle ihre Listen würden gelöscht.' : '';
        return `Vorschau: Eure Familie würde „${c.name}“ verlassen; eure Kinder lernen deren Listen dann nicht mehr.${last} Zum Verlassen erneut mit confirm=true aufrufen.`;
      }
      const r = await leaveClass(db, family.id, c);
      // Family-level: no class_id (the other families do not see who left).
      await log({ action: 'leave_class', target: { type: 'class', id: c.id, label: c.name }, summary: { class: c.name, deleted: r.deleted } });
      return r.deleted ? `„${c.name}“ wurde verlassen und gelöscht.` : `Ihr habt „${c.name}“ verlassen.${r.promoted ? ' Eine andere Familie ist jetzt Admin.' : ''}`;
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
        `Erstellt einen Einladungslink. kind=family: die Person wird Elternteil eurer Familie. kind=class (nur Klassen-Admins; nicht, wenn Klassen im Schul-Login verwaltet werden): die Familie der Person tritt der Klasse bei. ` +
        `Gültig ${DEFAULT_INVITE_DAYS} Tage (expires_in_days, 0 = unbegrenzt), optional max_uses. Der Link wird nur jetzt angezeigt – bitte direkt weitergeben (z. B. in die Eltern-Gruppe).`,
      inputSchema: {
        kind: z.enum(['family', 'class']).describe('family = in die Familie, class = in die Klasse'),
        class: optStr('Bei kind=class: Name oder ID der Klasse'),
        expires_in_days: z.number().int().optional().describe(`Gültigkeit in Tagen (Standard ${DEFAULT_INVITE_DAYS}, 0 = unbegrenzt)`),
        max_uses: z.number().int().optional().describe('Optional: wie oft der Link benutzt werden darf'),
      },
    },
    async (a) => {
      if (a.kind === 'class' && classSync) throw new data.UserError(`${SYNCED_CLASS_MESSAGE} Einladungen in Klassen gibt es deshalb hier nicht; Familien-Einladungen (kind=family) gehen weiter.`);
      const cls = a.kind === 'class' ? await findClass(db, family.id, a.class ?? '') : undefined;
      const { invite, token } = await createInvite(db, { user, family }, { kind: a.kind, cls, expiresInDays: a.expires_in_days, maxUses: a.max_uses });
      await log({
        action: 'create_invite',
        target: { type: 'invite', id: invite.id },
        classId: cls?.id ?? null,
        summary: { kind: a.kind, class: cls?.name ?? null, expires_at: invite.expires_at, max_uses: invite.max_uses },
      });
      const url = inviteUrl(origin ?? 'https://vokabeltrainer.fws-maschsee-test.de', token);
      const target = cls ? `in die Klasse „${cls.name}“` : `in die Familie „${family.name}“`;
      const limits = [
        invite.expires_at ? `gültig bis ${dateFmt.format(invite.expires_at)}` : 'unbegrenzt gültig',
        invite.max_uses ? `höchstens ${invite.max_uses}× nutzbar` : null,
      ].filter(Boolean);
      return `Einladungslink ${target} (${limits.join(', ')}, id ${invite.id}):\n${url}\nWer ihn öffnet, meldet sich an und ist danach ${cls ? 'mit seiner Familie in der Klasse' : 'in eurer Familie'}. Widerrufen mit revoke_invite.`;
    },
  );

  tool(
    'list_invites',
    {
      title: 'Einladungslinks anzeigen',
      description: 'Zeigt die Einladungslinks eurer Familie und eurer Klassen (wo ihr Admin seid) mit Status und Nutzungen. Die Links selbst sind nur gehasht gespeichert und nicht mehr abrufbar.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const invites = await listInvites(db, family.id);
      if (!invites.length) return 'Keine Einladungslinks.';
      return invites
        .map((i) => {
          const target = i.kind === 'class' ? `Klasse „${i.class_name}“` : `Familie „${i.family_name}“`;
          const exp = i.expires_at ? `bis ${dateFmt.format(i.expires_at)}` : 'unbegrenzt';
          return `- ${target} · ${inviteStatus(i)} · ${i.uses}${i.max_uses ? `/${i.max_uses}` : ''} genutzt · ${exp} · erstellt ${dateFmt.format(i.created_at)} [id ${i.id}]`;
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
      await log({ action: 'revoke_invite', target: { type: 'invite', id }, classId: i.kind === 'class' ? i.class_id : null, summary: { kind: i.kind, class: i.class_name ?? null } });
      return `Einladungslink ${i.kind === 'class' ? `in die Klasse „${i.class_name}“` : `in die Familie „${i.family_name}“`} widerrufen.`;
    },
  );
};
