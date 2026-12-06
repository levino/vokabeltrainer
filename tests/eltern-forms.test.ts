import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as cls from '../src/lib/classes';
import * as data from '../src/lib/db';
import { type FormCtx, type FormResult, runFormAction, safeBack, splitTags } from '../src/lib/eltern-forms';
import * as inv from '../src/lib/invites';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

/** Records what the forms enqueue (read-aloud clips and distractors). */
const jobs: unknown[] = [];
const speechQueue = { sendBatch: async (m: Iterable<{ body: unknown }>) => void jobs.push(...[...m].map((x) => x.body)) };

const parent = async (sub: string): Promise<FormCtx> => {
  const user = await data.upsertUserFromOidc(db, { sub, email: `${sub}@example.test`, name: sub });
  const family = (await data.familyOf(db, user.id))!;
  return { db, user, family, speechQueue };
};
const form = (fields: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
  return f;
};
const run = (ctx: FormCtx, fields: Record<string, string | string[]>) => runFormAction(ctx, form(fields));
const ok = (r: FormResult) => {
  if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
  return r;
};
const err = (r: FormResult) => {
  if (r.ok) throw new Error(`expected an error, got redirect ${r.redirect}`);
  return r.error;
};

describe('parent forms: helpers', () => {
  it('only redirects inside the parent area', () => {
    expect(safeBack('/eltern/verwalten/kind/1', '/x')).toBe('/eltern/verwalten/kind/1');
    expect(safeBack('https://evil.example/eltern', '/x')).toBe('/x');
    expect(safeBack('//evil.example', '/x')).toBe('/x');
    expect(safeBack('/k/1', '/x')).toBe('/x');
    expect(safeBack(null, '/x')).toBe('/x');
  });
  it('splits tags at commas and new lines', () => {
    expect(splitTags(' Seite 5, Unit 1 \n schwierig ,')).toEqual(['Seite 5', 'Unit 1', 'schwierig']);
  });
  it('rejects unknown actions', async () => {
    const p = await parent('forms-unknown');
    expect(err(await run(p, { action: 'drop.tables' }))).toBe('Unbekannte Aktion.');
  });
});

describe('parent forms: kids', () => {
  it('creates, edits and – only after confirming – deletes a kid', async () => {
    const p = await parent('forms-kids');
    const created = ok(await run(p, { action: 'kid.create', name: ' Mia ', emoji: '🐱', color: '#10b981' }));
    const [mia] = await data.listKids(db, p.family.id);
    expect(mia).toMatchObject({ name: 'Mia', emoji: '🐱', color: '#10b981' });
    expect(created.redirect).toBe(`/eltern/verwalten/kind/${mia.id}`);

    expect(err(await run(p, { action: 'kid.create', name: 'mia' }))).toContain('schon ein Kind');
    expect(err(await run(p, { action: 'kid.create', name: '  ' }))).toContain('Namen');
    expect(err(await run(p, { action: 'kid.create', name: 'Ole', color: 'red' }))).toContain('Farbe');

    ok(await run(p, { action: 'kid.update', kid: mia.id, name: 'Mia Sophie', emoji: '🦄', color: '#3b82f6', session_size: '15', weekly_goal: '4' }));
    const edited = await data.findKid(db, p.family.id, mia.id);
    expect(edited).toMatchObject({ name: 'Mia Sophie', emoji: '🦄', color: '#3b82f6', session_size: 15 });
    expect(err(await run(p, { action: 'kid.update', kid: mia.id, weekly_goal: '9' }))).toContain('weekly_goal');
    expect(err(await run(p, { action: 'kid.update', kid: mia.id, session_size: 'viele' }))).toContain('ganze Zahl');

    // Without confirm=ja the delete form only leads to the confirmation page.
    const preview = ok(await run(p, { action: 'kid.delete', kid: mia.id }));
    expect(preview.redirect).toBe(`/eltern/verwalten/kind/${mia.id}/loeschen`);
    expect(await data.listKids(db, p.family.id)).toHaveLength(1);
    const del = ok(await run(p, { action: 'kid.delete', kid: mia.id, confirm: 'ja' }));
    expect(del.redirect).toBe('/eltern/verwalten');
    expect(await data.listKids(db, p.family.id)).toHaveLength(0);
  });

  it("never touches another family's kid", async () => {
    const a = await parent('forms-own-a');
    const b = await parent('forms-own-b');
    const kid = await data.createKid(db, a.family.id, { name: 'Ida' });
    expect(err(await run(b, { action: 'kid.update', kid: kid.id, name: 'Hacked' }))).toContain('Kein Kind');
    expect(err(await run(b, { action: 'kid.delete', kid: kid.id, confirm: 'ja' }))).toContain('Kein Kind');
    expect((await data.findKid(db, a.family.id, kid.id)).name).toBe('Ida');
  });
});

describe('parent forms: classes and assignments', () => {
  it('puts a kid into a class (with its lists) and takes it out again', async () => {
    const a = await parent('forms-cls-a');
    const b = await parent('forms-cls-b');
    const c = await cls.createClass(db, a.user, a.family, { name: '6b Forms' });
    const { token } = await inv.createInvite(db, a, { kind: 'class', cls: c });
    expect((await inv.redeemInvite(db, token, b.user)).ok).toBe(true);
    const unit = await cls.createClassList(db, a.family.id, (await cls.findClass(db, a.family.id, c.id)), { name: 'Unit 1', foreign_lang: 'en' });
    const kid = await data.createKid(db, b.family.id, { name: 'Lou' });

    const added = ok(await run(b, { action: 'kid.class.add', kid: kid.id, class: c.id, assign_lists: 'ja' }));
    expect(added.flash).toContain('1 Liste neu zugewiesen');
    expect((await cls.findClass(db, b.family.id, c.id)).my_kids.map((k) => k.id)).toEqual([kid.id]);
    expect((await data.kidAssignments(db, kid.id)).map((x) => x.list_id)).toEqual([unit.id]);

    ok(await run(b, { action: 'kid.class.remove', kid: kid.id, class: c.id, back: '/eltern/verwalten' }));
    expect((await cls.findClass(db, b.family.id, c.id)).my_kids).toEqual([]);
    // Assignments and progress stay.
    expect(await data.kidAssignments(db, kid.id)).toHaveLength(1);

    const outsider = await parent('forms-cls-x');
    const theirKid = await data.createKid(db, outsider.family.id, { name: 'Max' });
    expect(err(await run(outsider, { action: 'kid.class.add', kid: theirKid.id, class: c.id }))).toContain('Keine Klasse');
  });

  it('assigns, changes the direction, pauses and removes a list', async () => {
    const p = await parent('forms-assign');
    const kid = await data.createKid(db, p.family.id, { name: 'Tom' });
    const list = await data.createList(db, p.family.id, { name: 'Tiere', foreign_lang: 'fr' });
    const back = `/eltern/verwalten/kind/${kid.id}`;

    const r = ok(await run(p, { action: 'assign', kid: kid.id, list: list.id, direction: 'to_foreign' }));
    expect(r.redirect).toBe(back);
    expect(r.flash).toContain('übt jetzt „Tiere“');
    expect(await data.kidAssignments(db, kid.id)).toMatchObject([{ list_id: list.id, direction: 'to_foreign', active: 1 }]);
    ok(await run(p, { action: 'assign', kid: kid.id, list: list.id, direction: 'both' }));
    expect((await data.kidAssignments(db, kid.id))[0].direction).toBe('both');
    expect(err(await run(p, { action: 'assign', kid: kid.id, list: list.id, direction: 'sideways' }))).toContain('Richtung');

    ok(await run(p, { action: 'pause', kid: kid.id, list: list.id, active: 'nein' }));
    expect((await data.kidAssignments(db, kid.id))[0].active).toBe(0);
    ok(await run(p, { action: 'pause', kid: kid.id, list: list.id, active: 'ja' }));
    expect((await data.kidAssignments(db, kid.id))[0].active).toBe(1);

    ok(await run(p, { action: 'unassign', kid: kid.id, list: list.id }));
    expect(await data.kidAssignments(db, kid.id)).toEqual([]);

    const other = await parent('forms-assign-x');
    const foreignList = await data.createList(db, other.family.id, { name: 'Geheim', foreign_lang: 'en' });
    expect(err(await run(p, { action: 'assign', kid: kid.id, list: foreignList.id }))).toContain('Keine Vokabelliste');
  });
});
