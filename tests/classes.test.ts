import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as cls from '../src/lib/classes';
import * as data from '../src/lib/db';
import * as inv from '../src/lib/invites';
import { handleMcp } from '../src/lib/mcp/handler';
import { DAY } from '../src/lib/srs';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

const setup = async (sub: string, name = 'Anna Beispiel') => {
  const user = await data.upsertUserFromOidc(db, { sub, email: `${sub}@example.test`, name });
  const family = (await data.familyOf(db, user.id))!;
  return { user, family };
};
type Parent = Awaited<ReturnType<typeof setup>>;

/** Family `owner` creates a class; family `joiner` joins it with a class invite link. */
const classWithTwoFamilies = async (prefix: string) => {
  const a = await setup(`${prefix}-a`, 'Anna Admin');
  const b = await setup(`${prefix}-b`, 'Bert Mitglied');
  const c = await cls.createClass(db, a.user, a.family, { name: `5a ${prefix}`, school: 'Gymnasium' });
  const { token } = await inv.createInvite(db, a, { kind: 'class', cls: c });
  const r = await inv.redeemInvite(db, token, b.user);
  expect(r.ok).toBe(true);
  return { a, b, c, token };
};

describe('class lists: ownership and visibility', () => {
  it('shares class lists with member families only and keeps family lists private', async () => {
    const { a, b, c } = await classWithTwoFamilies('vis');
    const outsider = await setup('vis-x');
    const own = await data.createList(db, a.family.id, { name: 'Privat', foreign_lang: 'en' });
    const shared = await cls.createClassList(db, a.family.id, c, { name: 'Unit 1', foreign_lang: 'en' });
    expect(shared.class_id).toBe(c.id);

    expect((await data.listLists(db, a.family.id)).map((l) => l.name)).toEqual(['Privat']);
    expect((await cls.classLists(db, c.id, b.family.id)).map((l) => [l.name, l.own])).toEqual([['Unit 1', 0]]);
    expect((await data.findList(db, b.family.id, 'unit 1')).id).toBe(shared.id);
    await expect(data.findList(db, b.family.id, own.id)).rejects.toThrow(data.UserError);
    await expect(data.findList(db, outsider.family.id, shared.id)).rejects.toThrow(data.UserError);

    // Any member may add words; the outsider cannot even see them.
    const { added } = await data.addVocab(db, await data.findList(db, b.family.id, shared.id), [{ foreign: 'dog', native: 'Hund' }]);
    await expect(data.getVocabInFamily(db, outsider.family.id, added[0].id)).rejects.toThrow(data.UserError);
    expect((await data.getVocabInFamily(db, b.family.id, added[0].id)).foreign_text).toBe('dog');
  });

  it('lets every member family change or delete a class list, but no outsider', async () => {
    const { a, b, c } = await classWithTwoFamilies('perm');
    const third = await setup('perm-c');
    const { token } = await inv.createInvite(db, a, { kind: 'class', cls: c });
    await inv.redeemInvite(db, token, third.user);

    const byB = await cls.createClassList(db, b.family.id, await cls.findClass(db, b.family.id, c.id), { name: 'Von B', foreign_lang: 'fr' });
    const { added } = await data.addVocab(db, byB, [{ foreign: 'le chat', native: 'die Katze' }]);
    const outsider = await setup('perm-x');
    // creator (B), admin (A) and plain member (C) may – no admin layer
    await data.assertCanModifyList(db, b.family.id, byB);
    await data.assertCanModifyList(db, a.family.id, byB);
    await data.assertCanModifyList(db, third.family.id, byB);
    expect((await data.updateVocab(db, third.family.id, added[0].id, { native: 'die Katze (f)' })).native_text).toBe('die Katze (f)');
    // an outsider may not (not even see it)
    await expect(data.assertCanModifyList(db, outsider.family.id, byB)).rejects.toThrow(/nicht \(mehr\)/);
    await expect(data.updateVocab(db, outsider.family.id, added[0].id, { native: 'falsch' })).rejects.toThrow(data.UserError);
    // a family that left the class loses the right
    await cls.leaveClass(db, third.family.id, await cls.findClass(db, third.family.id, c.id));
    await expect(data.assertCanModifyList(db, third.family.id, byB)).rejects.toThrow(/nicht \(mehr\)/);
    expect((await data.deleteVocab(db, a.family.id, [added[0].id])).length).toBe(1);
  });

  it('keeps learning progress per kid and hides other families’ kids', async () => {
    const { a, b, c } = await classWithTwoFamilies('prog');
    const list = await cls.createClassList(db, a.family.id, c, { name: 'Unit 2', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'cat', native: 'Katze' }]);
    const kidA = await data.createKid(db, a.family.id, { name: 'Mia' });
    const kidB = await data.createKid(db, b.family.id, { name: 'Ben' });
    await data.assignList(db, kidA, list, 'to_native');
    await data.assignList(db, kidB, await data.findList(db, b.family.id, list.id), 'to_native');
    await data.recordReview(db, kidB, { vocabId: added[0].id, direction: 'to_foreign', grade: 'good', mode: 'learn' });

    expect((await data.kidProgress(db, kidB)).lists[0]).toMatchObject({ seen: 1 });
    expect((await data.kidProgress(db, kidA)).lists[0]).toMatchObject({ seen: 0 });
    expect((await data.listAssignments(db, list.id, a.family.id)).map((x) => x.name)).toEqual(['Mia']);
    expect((await data.listAssignments(db, list.id, b.family.id)).map((x) => x.name)).toEqual(['Ben']);
  });

  it('moves a family list into a class keeping word ids and progress (share_list)', async () => {
    const { a, b, c } = await classWithTwoFamilies('share');
    const list = await data.createList(db, a.family.id, { name: 'Englisch – 5a', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'tree', native: 'Baum' }]);
    const kid = await data.createKid(db, a.family.id, { name: 'Ida' });
    await data.assignList(db, kid, list, 'to_native');
    await data.recordReview(db, kid, { vocabId: added[0].id, direction: 'to_foreign', grade: 'good', mode: 'learn' });

    await expect(cls.shareList(db, b.family.id, list, await cls.findClass(db, b.family.id, c.id))).rejects.toThrow(data.UserError);
    await cls.shareList(db, a.family.id, list, c);
    const moved = await data.findList(db, b.family.id, list.id);
    expect(moved.class_id).toBe(c.id);
    expect((await data.listVocab(db, list.id))[0].id).toBe(added[0].id);
    expect((await data.kidProgress(db, kid)).lists[0]).toMatchObject({ listId: list.id, seen: 1 });
    expect(await data.listLists(db, a.family.id)).toEqual([]);
  });

  it('copies a class list into the family', async () => {
    const { b, c } = await classWithTwoFamilies('copy');
    const list = await cls.createClassList(db, b.family.id, await cls.findClass(db, b.family.id, c.id), { name: 'Tiere', foreign_lang: 'fr' });
    await data.addVocab(db, list, [{ foreign: 'le chat', native: 'die Katze' }, { foreign: 'le chien', native: 'der Hund' }]);
    const { list: copy, words } = await cls.copyList(db, b.family.id, list);
    expect(words).toBe(2);
    expect(copy.class_id).toBeNull();
    // By name, the family's own list wins.
    expect((await data.findList(db, b.family.id, 'Tiere')).id).toBe(copy.id);
  });

  it('adds kids to classes per kid and leaves classes cleanly', async () => {
    const { a, b, c } = await classWithTwoFamilies('leave');
    const list = await cls.createClassList(db, a.family.id, c, { name: 'L1', foreign_lang: 'en' });
    const [ben, eva] = [await data.createKid(db, b.family.id, { name: 'Ben' }), await data.createKid(db, b.family.id, { name: 'Eva' })];
    const cb = await cls.findClass(db, b.family.id, c.id);
    expect((await cls.addKidToClass(db, ben, cb, { assignLists: true })).assigned).toBe(1);
    const after = await cls.findClass(db, b.family.id, c.id);
    expect(after.my_kids.map((k) => k.name)).toEqual(['Ben']);
    expect(after.kid_count).toBe(1);
    expect((await cls.findClass(db, a.family.id, c.id)).my_kids).toEqual([]);
    expect((await data.kidAssignments(db, eva.id)).length).toBe(0);

    // The admin leaves: B becomes admin; A's list stays in the class.
    expect(await cls.leaveClass(db, a.family.id, await cls.findClass(db, a.family.id, c.id))).toEqual({ deleted: false, promoted: true });
    expect((await cls.findClass(db, b.family.id, c.id)).role).toBe('admin');
    expect((await data.findList(db, b.family.id, list.id)).id).toBe(list.id);
    await expect(data.findList(db, a.family.id, list.id)).rejects.toThrow(data.UserError);

    // The last family leaves: kids stop learning the lists, class is deleted.
    expect((await cls.leaveClass(db, b.family.id, await cls.findClass(db, b.family.id, c.id))).deleted).toBe(true);
    expect(await data.kidAssignments(db, ben.id)).toEqual([]);
    expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(list.id).first()).toBeNull();
  });

  it('makes class exams apply to the kids who learn their list, with readiness per kid, changes by every member family and per-kid hiding', async () => {
    const { a, b, c } = await classWithTwoFamilies('exam');
    const outsider = await setup('exam-x');
    const list = await cls.createClassList(db, a.family.id, c, { name: 'Unit 4', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'cat', native: 'Katze' }, { foreign: 'dog', native: 'Hund' }]);
    const own = await data.createList(db, a.family.id, { name: 'Privat', foreign_lang: 'en' });
    await data.addVocab(db, own, [{ foreign: 'tree', native: 'Baum' }, { foreign: 'house', native: 'Haus' }, { foreign: 'car', native: 'Auto' }]);
    const mia = await data.createKid(db, a.family.id, { name: 'Mia' });
    await data.assignList(db, mia, own, 'both'); // enough English words for multiple choice
    const [ben, eva] = [await data.createKid(db, b.family.id, { name: 'Ben' }), await data.createKid(db, b.family.id, { name: 'Eva' })];
    await cls.addKidToClass(db, mia, c, { assignLists: true });
    await cls.addKidToClass(db, ben, await cls.findClass(db, b.family.id, c.id), { assignLists: true });

    for (const k of [mia, ben]) await data.ensureDailyPlan(db, k, Date.UTC(2026, 11, 6, 8));
    await expect(data.createExam(db, a.family.id, null, { name: 'Falsch', date: '2026-12-11', classId: c.id, list: own.id })).rejects.toThrow(/Klassenliste/);
    const { exam } = await data.createExam(db, a.family.id, null, { name: 'Unit 4 Test', date: '2026-12-11', classId: c.id, list: list.id }, Date.UTC(2026, 11, 6, 9));
    expect(exam).toMatchObject({ class_id: c.id, kid_id: null });
    // Appended to today's plan of the kids it concerns (plans written earlier in the day).
    const planExams = async (kid: data.Kid) =>
      (await data.ensureDailyPlan(db, kid, Date.UTC(2026, 11, 6, 9, 30))).plan.langs.flatMap((l) => l.exams.map((e) => e.id));
    expect(await planExams(mia)).toEqual([exam.id]);
    expect(await planExams(eva)).toEqual([]);

    const t = Date.UTC(2026, 11, 6, 10);
    const names = async (kid: data.Kid) => (await data.kidExams(db, kid, { t })).map((e) => e.exam.name);
    expect(await names(mia)).toEqual(['Unit 4 Test']);
    expect(await names(ben)).toEqual(['Unit 4 Test']);
    expect(await names(eva)).toEqual([]); // does not have the list assigned
    // A class test concerns only kids who have its list assigned (also without class_kids).
    await data.assignList(db, eva, await data.findList(db, b.family.id, list.id), 'both');
    expect(await names(eva)).toEqual(['Unit 4 Test']);
    await data.unassignList(db, eva, await data.findList(db, b.family.id, list.id));
    expect(await names(eva)).toEqual([]);

    // Per-kid opt-out: hidden for Ben only; still listed with includeHidden.
    await data.setExamHidden(db, ben, exam, true);
    expect(await names(ben)).toEqual([]);
    expect((await data.kidExams(db, ben, { t, includeHidden: true })).map((e) => [e.exam.name, e.hidden])).toEqual([['Unit 4 Test', true]]);
    expect(await names(mia)).toEqual(['Unit 4 Test']);
    expect((await data.buildPackage(db, ben, { mode: 'mc' }, t)).exam ?? null).toBeNull();
    await data.setExamHidden(db, ben, exam, false);
    expect(await names(ben)).toEqual(['Unit 4 Test']);

    // Results stay per kid.
    await data.recordReview(db, ben, { vocabId: added[0].id, direction: 'to_foreign', grade: 'good', mode: 'learn' }, t);
    const [benExam] = await data.kidExams(db, ben, { t });
    const [miaExam] = await data.kidExams(db, mia, { t });
    expect(benExam.readiness.unseen).toBe(1);
    expect(miaExam.readiness.unseen).toBe(2);

    // Visible to member families, not to outsiders; every member family may change it.
    expect((await data.findExam(db, b.family.id, 'unit 4 test')).id).toBe(exam.id);
    await expect(data.findExam(db, outsider.family.id, exam.id)).rejects.toThrow(data.UserError);
    await expect(data.updateExam(db, outsider.family.id, exam, { name: 'Fremd' })).rejects.toThrow(data.UserError);
    expect((await data.updateExam(db, b.family.id, exam, { name: 'Von B' })).exam.name).toBe('Von B');
    expect((await data.updateExam(db, a.family.id, exam, { name: 'Unit 4 Vokabeltest' })).exam.name).toBe('Unit 4 Vokabeltest');

    // The kid's round for the exam works through the class.
    const pkg = await data.buildPackage(db, ben, { mode: 'mc' }, t);
    expect(pkg.exam?.id).toBe(exam.id);
    await data.deleteExam(db, exam, a.family.id);
    expect(await names(ben)).toEqual([]);
  });

  it('allows only admins to rename a class and create class invites', async () => {
    const { a, b, c } = await classWithTwoFamilies('admin');
    const cb = await cls.findClass(db, b.family.id, c.id);
    await expect(cls.updateClass(db, b.family.id, cb, { name: 'x' })).rejects.toThrow(/Admins/);
    await expect(inv.createInvite(db, b, { kind: 'class', cls: cb })).rejects.toThrow(/Admins/);
    expect((await cls.updateClass(db, a.family.id, c, { school: '' })).school).toBeNull();
  });
});

describe('invite links', () => {
  const t0 = Date.UTC(2026, 11, 1, 12);

  it('stores only a hash and reports status over the lifecycle', async () => {
    const a = await setup('inv-a');
    const c = await cls.createClass(db, a.user, a.family, { name: 'Lifecycle' });
    const { invite, token } = await inv.createInvite(db, a, { kind: 'class', cls: c, maxUses: 2 }, t0);
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await db.prepare('SELECT 1 FROM invite_links WHERE token_hash = ?').bind(token).first()).toBeNull();
    expect(invite.expires_at).toBe(t0 + 30 * DAY);
    expect(inv.inviteUrl('https://x.test', token)).toBe(`https://x.test/einladung/${token}`);

    const [p1, p2, p3] = [await setup('inv-1'), await setup('inv-2'), await setup('inv-3')];
    expect(await inv.redeemInvite(db, token, p1.user, t0 + 1)).toMatchObject({ ok: true, already: false });
    // Opening it again changes nothing and uses nothing.
    expect(await inv.redeemInvite(db, token, p1.user, t0 + 2)).toMatchObject({ ok: true, already: true });
    expect(await inv.redeemInvite(db, token, p2.user, t0 + 3)).toMatchObject({ ok: true, already: false });
    expect(await inv.redeemInvite(db, token, p3.user, t0 + 4)).toMatchObject({ ok: false, reason: 'aufgebraucht' });
    const listed = (await inv.listInvites(db, a.family.id)).find((i) => i.id === invite.id)!;
    expect([listed.uses, inv.inviteStatus(listed, t0)]).toEqual([2, 'aufgebraucht']);
    expect((await cls.findClass(db, a.family.id, c.id)).family_count).toBe(3);
  });

  it('expires, can be unlimited, and can be revoked', async () => {
    const a = await setup('exp-a');
    const c = await cls.createClass(db, a.user, a.family, { name: 'Expiry' });
    const { token } = await inv.createInvite(db, a, { kind: 'class', cls: c, expiresInDays: 1 }, t0);
    const late = await setup('exp-late');
    expect(await inv.redeemInvite(db, token, late.user, t0 + DAY + 1)).toMatchObject({ ok: false, reason: 'abgelaufen' });

    const forever = await inv.createInvite(db, a, { kind: 'family', expiresInDays: 0 }, t0);
    expect(forever.invite.expires_at).toBeNull();
    const revoked = await inv.revokeInvite(db, a.family.id, forever.invite.id);
    expect(revoked.kind).toBe('family');
    expect(await inv.redeemInvite(db, forever.token, late.user)).toMatchObject({ ok: false, reason: 'widerrufen' });
    expect(await inv.redeemInvite(db, 'no-such-token-0123456789', late.user)).toMatchObject({ ok: false, reason: 'unknown' });
    // Someone else cannot revoke it.
    await expect(inv.revokeInvite(db, late.family.id, forever.invite.id)).rejects.toThrow(data.UserError);
    await expect(inv.createInvite(db, a, { kind: 'family', expiresInDays: 400 })).rejects.toThrow(data.UserError);
  });

  it('moves a new parent with an empty auto-created family into the inviting family', async () => {
    const a = await setup('fam-a');
    await data.createKid(db, a.family.id, { name: 'Mia' });
    const { token } = await inv.createInvite(db, a, { kind: 'family' });
    // New user logs in first (gets an empty own family), then the invite is applied.
    const n = await setup('fam-new');
    expect(n.family.id).not.toBe(a.family.id);
    const r = await inv.redeemInvite(db, token, n.user);
    expect(r).toMatchObject({ ok: true, already: false });
    expect((await data.familyOf(db, n.user.id))!.id).toBe(a.family.id);
    expect(await db.prepare('SELECT 1 FROM families WHERE id = ?').bind(n.family.id).first()).toBeNull();
    expect((await data.familyParents(db, a.family.id)).members).toHaveLength(2);
  });

  it('takes class memberships along when an empty family is dropped', async () => {
    const { b, c } = await classWithTwoFamilies('carry');
    // B (no kids yet) is invited into family D, which keeps B's class membership.
    const d = await setup('carry-d');
    const { token } = await inv.createInvite(db, d, { kind: 'family' });
    expect(await inv.redeemInvite(db, token, b.user)).toMatchObject({ ok: true });
    expect((await data.familyOf(db, b.user.id))!.id).toBe(d.family.id);
    expect((await cls.findClass(db, d.family.id, c.id)).role).toBe('member');
  });

  it('does not move a parent whose family has kids', async () => {
    const a = await setup('busy-a');
    const busy = await setup('busy-b');
    await data.createKid(db, busy.family.id, { name: 'Tom' });
    const { invite, token } = await inv.createInvite(db, a, { kind: 'family' });
    expect(await inv.redeemInvite(db, token, busy.user)).toMatchObject({ ok: false, reason: 'family_not_empty' });
    expect((await data.familyOf(db, busy.user.id))!.id).toBe(busy.family.id);
    expect((await inv.listInvites(db, a.family.id)).find((i) => i.id === invite.id)!.uses).toBe(0);
  });

  it('keeps e-mail invitations working', async () => {
    const a = await setup('mail-a');
    expect(await data.inviteParent(db, a.family.id, 'mail-new@example.test')).toBe('invited');
    const n = await setup('mail-new');
    expect(n.family.id).toBe(a.family.id);
  });
});

describe('mcp class tools', () => {
  let rpcId = 0;
  const call = async (p: Parent, name: string, args: Record<string, unknown> = {}, adminEmails: string[] = []) => {
    const res = await handleMcp(
      new Request('https://vt.example/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
      }),
      db,
      p.user.id,
      null,
      { adminEmails },
    );
    const body = (await res.json()) as { result?: { content: { text: string }[]; isError?: boolean }; error?: { message: string } };
    if (!body.result) return { text: body.error?.message ?? '', isError: true };
    return { text: body.result.content[0].text, isError: !!body.result.isError };
  };

  it('runs the class workflow: create, invite, join, shared lists, permissions', async () => {
    const a = await setup('mcp-a', 'Levin Keller');
    const b = await setup('mcp-b', 'Sara Schmidt');
    // A private list before joining a class stays in the family.
    expect((await call(a, 'create_list', { name: 'Französisch – 5a', foreign_lang: 'fr' })).text).toContain('privat');
    expect((await call(a, 'create_class', { name: '5a Gruppe A', school: 'KGS' })).text).toContain('Admin');
    const created = await call(a, 'create_invite', { kind: 'class', class: '5a gruppe a', max_uses: 30 });
    const url = created.text.match(/https:\/\/vt\.example\/einladung\/(\S+)/)!;
    expect(url).toBeTruthy();
    expect(created.text).toContain('höchstens 30×');
    expect((await call(b, 'create_invite', { kind: 'class', class: '5a Gruppe A' })).isError).toBe(true);

    expect(await inv.redeemInvite(db, url[1], b.user)).toMatchObject({ ok: true });

    // With exactly one class, new lists go to the class by default.
    expect((await call(b, 'create_list', { name: 'Englisch Unit 1', foreign_lang: 'en' })).text).toContain('in der Klasse „5a Gruppe A“');
    expect((await call(b, 'create_list', { name: 'Privat B', foreign_lang: 'en', family_only: true })).text).toContain('privat');
    expect((await call(a, 'add_vocab', { list: 'Englisch Unit 1', items: [{ foreign: 'dog', native: 'Hund' }] })).text).toContain('1 Wörter');
    expect((await call(a, 'list_vocab', { list: 'Englisch Unit 1' })).text).toContain('dog = Hund');
    // Every member family may change class lists (A renames B's list, B A's).
    expect((await call(a, 'update_list', { list: 'Englisch Unit 1', name: 'Englisch Unit 1 (5a)' })).isError).toBe(false);
    expect((await call(a, 'share_list', { list: 'Französisch – 5a', class: '5a Gruppe A' })).text).toContain('gehört jetzt zur Klasse');
    expect((await call(b, 'update_list', { list: 'Französisch – 5a', name: 'Französisch 5a' })).isError).toBe(false);
    expect((await call(b, 'update_list', { list: 'Französisch 5a', name: 'Französisch – 5a' })).isError).toBe(false);
    expect((await call(b, 'delete_list', { list: 'Englisch Unit 1 (5a)' })).text).toContain('Klassenliste: sie verschwindet für alle Familien');

    await call(b, 'create_kid', { name: 'Ben' });
    expect((await call(b, 'add_kid_to_class', { kid: 'Ben', class: '5a Gruppe A', assign_lists: true })).text).toContain('2 Listen neu zugewiesen');

    // A test on a class list is a class test by default: Ben (B's kid) sees it.
    await call(a, 'add_vocab', { list: 'Französisch – 5a', items: [{ foreign: 'le chat', native: 'die Katze' }] });
    const examText = (await call(a, 'create_exam', { name: 'Vokabeltest Lektion 1', date: '2099-01-15', list: 'Französisch – 5a' })).text;
    expect(examText).toContain('für die Klasse');
    expect((await call(b, 'list_exams', { kid: 'Ben' })).text).toContain('Vokabeltest Lektion 1“');
    expect((await call(b, 'list_exams', { kid: 'Ben' })).text).toContain('(Klassentest)');
    // B may change the class test too; hide_exam opts Ben out (only Ben).
    expect((await call(b, 'update_exam', { exam: 'Vokabeltest Lektion 1', date: '2099-01-16' })).text).toContain('2099');
    expect((await call(b, 'hide_exam', { kid: 'Ben', exam: 'Vokabeltest Lektion 1', hidden: true })).text).toContain('ausgeblendet');
    expect((await call(b, 'list_exams', { kid: 'Ben' })).text).not.toContain('Vokabeltest Lektion 1');
    expect((await call(b, 'hide_exam', { kid: 'Ben', exam: 'Vokabeltest Lektion 1', hidden: false })).text).toContain('wieder eingeblendet');
    expect((await call(b, 'list_exams', { kid: 'Ben' })).text).toContain('Vokabeltest Lektion 1');

    // audit_log: only app admins (ADMIN_EMAILS) get it – then over all families.
    expect((await call(a, 'audit_log', {})).isError).toBe(true);
    const admin = await setup('mcp-admin', 'Ada Admin');
    const asAdmin = (args: Record<string, unknown>) => call(admin, 'audit_log', args, [admin.user.email!]);
    const examId = (await db.prepare('SELECT id FROM exams WHERE name = ?').bind('Vokabeltest Lektion 1').first<{ id: string }>())!.id;
    const logExam = (await asAdmin({ exam: examId })).text;
    expect(logExam).toContain('update_exam');
    expect(logExam).toContain('Sara Schmidt');
    expect(logExam).toContain('via mcp');
    expect(logExam).toContain('2099-01-15');
    expect(logExam).toContain('hide_exam');
    expect(logExam).toContain(`[id ${b.family.id}]`);
    const logB = (await asAdmin({ family: b.family.id, kid: 'Ben' })).text;
    expect(logB).toContain('hide_exam');
    expect(logB).toContain('add_kid_to_class');
    expect((await asAdmin({ family: a.family.id, actor: 'sara' })).text).toContain('Keine Einträge');
    expect((await asAdmin({ actor: 'levin', class: '5a Gruppe A' })).text).toContain('create_exam');
    expect((await asAdmin({ since: '2099-01-01' })).text).toContain('Keine Einträge');
    expect((await asAdmin({ family: 'gibt es nicht' })).isError).toBe(true);
    await call(b, 'add_vocab', { list: 'Privat B', items: [{ foreign: 'cat', native: 'Katze' }] });
    // Without a kid, a private list cannot get a test.
    expect((await call(b, 'create_exam', { name: 'X', date: '2099-01-15', list: 'Privat B' })).isError).toBe(true);
    expect((await call(b, 'create_exam', { name: 'X', date: '2099-01-15', list: 'Privat B', kid: 'Ben' })).text).toContain('für Ben');

    // Privacy: A sees counts, not B's family or kid names.
    const listed = (await call(a, 'list_classes')).text;
    expect(listed).toContain('2 Familien · 1 Kinder');
    expect(listed).not.toContain('Ben');
    expect(listed).not.toContain('Schmidt');
    const overview = (await call(b, 'overview')).text;
    expect(overview).toContain('Klassen (1):');
    expect(overview).toContain('Liste „Französisch – 5a“');
    expect(overview).toContain('von euch: Ben');
    expect(overview).not.toContain('Keller');

    // Two classes: create_list asks where the list belongs.
    await call(b, 'create_class', { name: 'Latein AG' });
    const ask = await call(b, 'create_list', { name: 'Lektion 1', foreign_lang: 'la' });
    expect(ask.isError).toBe(true);
    expect(ask.text).toContain('mehreren Klassen');
    expect((await call(b, 'create_list', { name: 'Lektion 1', foreign_lang: 'la', class: 'Latein AG' })).text).toContain('Latein AG');

    const invites = (await call(a, 'list_invites')).text;
    expect(invites).toContain('Klasse „5a Gruppe A“ · aktiv · 1/30 genutzt');
    const id = invites.match(/\[id ([^\]]+)\]/)![1];
    expect((await call(a, 'revoke_invite', { id })).text).toContain('widerrufen');
    expect((await call(a, 'list_invites')).text).toContain('widerrufen');

    expect((await call(b, 'leave_class', { class: 'Latein AG' })).text).toContain('letzte Familie');
    expect((await call(b, 'leave_class', { class: 'Latein AG', confirm: true })).text).toContain('gelöscht');
  });
});
