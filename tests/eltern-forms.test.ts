import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as cls from '../src/lib/classes';
import * as data from '../src/lib/db';
import { type FormCtx, type FormResult, runFormAction, safeBack, splitTags } from '../src/lib/eltern-forms';
import * as inv from '../src/lib/invites';
import { actorOf, listAudit } from '../src/lib/audit';
import { createExamFor } from '../src/lib/manage';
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
  return { db, user, family, speechQueue, actor: actorOf(user, 'web') };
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
    // Always German → foreign: an old form's direction is ignored.
    ok(await run(p, { action: 'assign', kid: kid.id, list: list.id, direction: 'both' }));
    expect((await data.kidAssignments(db, kid.id))[0].direction).toBe('to_foreign');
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

describe('parent forms: lists and words', () => {
  it('creates a list in the only class by default, or privately on request', async () => {
    const a = await parent('forms-list-cls');
    const c = await cls.createClass(db, a.user, a.family, { name: '7c Forms' });
    // No target sent: like create_list, the family's only class.
    const r = ok(await run(a, { action: 'list.create', name: 'Unit 2', foreign_lang: 'en' }));
    expect(r.flash).toContain('in der Klasse „7c Forms“');
    expect((await data.findList(db, a.family.id, 'Unit 2')).class_id).toBe(c.id);
    ok(await run(a, { action: 'list.create', name: 'Privat', foreign_lang: 'fr', target: 'family' }));
    expect((await data.findList(db, a.family.id, 'Privat')).class_id).toBeNull();
    expect(err(await run(a, { action: 'list.create', name: 'X', foreign_lang: 'english' }))).toContain('Sprachcode');
    expect(err(await run(a, { action: 'list.create', name: 'Y', foreign_lang: 'en', target: 'nope' }))).toContain('Keine Klasse');
  });

  it('adds words one by one and pasted, queueing clips and distractors like add_vocab', async () => {
    const p = await parent('forms-words');
    ok(await run(p, { action: 'list.create', name: 'Unit 3', foreign_lang: 'en', target: 'family' }));
    const list = await data.findList(db, p.family.id, 'Unit 3');
    jobs.length = 0;

    const one = ok(await run(p, { action: 'vocab.add', list: list.id, foreign: 'the dog', native: 'der Hund', example: 'The dog barks.', tags: 'Seite 5' }));
    expect(one.flash).toBe('„the dog = der Hund“ hinzugefügt.');
    const dog = (await data.listVocab(db, list.id))[0];
    expect(jobs).toEqual(expect.arrayContaining([{ kind: 'clips', vocabId: dog.id }]));
    expect(dog).toMatchObject({ foreign_speech: 'the dog', native_speech: 'der Hund' });
    expect(jobs.filter((j) => (j as { kind?: string }).kind === 'distractors')).toHaveLength(1);
    expect(err(await run(p, { action: 'vocab.add', list: list.id, foreign: 'the cat', native: '' }))).toContain('deutsche Bedeutung');

    jobs.length = 0;
    const bulk = ok(
      await run(p, {
        action: 'vocab.bulk',
        list: list.id,
        text: 'the cat; die Katze\nto run – rennen\nthe house\tdas Haus\n\nthe dog = der Hund',
        tags: 'Unit 3',
      }),
    );
    expect(bulk.flash).toBe('3 Wörter hinzugefügt, 1 Dublette übersprungen.');
    const words = await data.listTaggedVocab(db, list.id);
    expect(words.map((w) => `${w.foreign_text}=${w.native_text}`)).toEqual(['the dog=der Hund', 'the cat=die Katze', 'to run=rennen', 'the house=das Haus']);
    expect(words[0]).toMatchObject({ example: 'The dog barks.', tags: ['Seite 5'] });
    expect(words[1].tags).toEqual(['Unit 3']);
    expect(jobs.filter((j) => (j as { kind?: string }).kind === 'distractors')).toHaveLength(3);
    expect(err(await run(p, { action: 'vocab.bulk', list: list.id, text: 'nur ein Wort' }))).toContain('Zeile nicht verstanden');

    // Edit: progress stays (same id), new text gets new jobs; tags are replaced.
    jobs.length = 0;
    const cat = words[1];
    const upd = ok(await run(p, { action: 'vocab.update', id: cat.id, foreign: 'the cat', native: 'die Katze, der Kater', example: '', notes: 'Plural: cats', tags: 'Tiere, Seite 6' }));
    expect(upd.redirect).toBe(`/eltern/verwalten/liste/${list.id}`);
    const after = (await data.listTaggedVocab(db, list.id)).find((w) => w.id === cat.id)!;
    expect(after).toMatchObject({ native_text: 'die Katze, der Kater', example: null, notes: 'Plural: cats', tags: ['Tiere', 'Seite 6'] });
    expect(jobs).toEqual(expect.arrayContaining([{ kind: 'clips', vocabId: cat.id }, { kind: 'distractors', vocabId: cat.id }]));
    expect((await data.listVocab(db, list.id)).find((w) => w.id === cat.id)!.native_speech).toBe('die Katze, der Kater');

    // Delete only with confirm=ja.
    expect(ok(await run(p, { action: 'vocab.delete', id: cat.id })).redirect).toBe(`/eltern/verwalten/wort/${cat.id}/loeschen`);
    expect(await data.listVocab(db, list.id)).toHaveLength(4);
    ok(await run(p, { action: 'vocab.delete', id: cat.id, confirm: 'ja' }));
    expect(await data.listVocab(db, list.id)).toHaveLength(3);
  });

  it('renames and deletes a list only after confirming', async () => {
    const p = await parent('forms-list-del');
    ok(await run(p, { action: 'list.create', name: 'Alt', foreign_lang: 'en', target: 'family' }));
    const list = await data.findList(db, p.family.id, 'Alt');
    ok(await run(p, { action: 'list.update', list: list.id, name: 'Neu', foreign_lang: 'fr' }));
    expect(await data.findList(db, p.family.id, list.id)).toMatchObject({ name: 'Neu', foreign_lang: 'fr' });
    expect(ok(await run(p, { action: 'list.delete', list: list.id })).redirect).toBe(`/eltern/verwalten/liste/${list.id}/loeschen`);
    ok(await run(p, { action: 'list.delete', list: list.id, confirm: 'ja' }));
    expect(await data.listLists(db, p.family.id)).toEqual([]);
  });

  it('lets every class family change a class list and logs who did what', async () => {
    const a = await parent('forms-perm-a');
    const b = await parent('forms-perm-b');
    const c = await cls.createClass(db, a.user, a.family, { name: '8a Forms' });
    const { token } = await inv.createInvite(db, a, { kind: 'class', cls: c });
    expect((await inv.redeemInvite(db, token, b.user)).ok).toBe(true);
    ok(await run(a, { action: 'list.create', name: 'Klassenliste', foreign_lang: 'en', target: c.id }));
    const list = await data.findList(db, a.family.id, 'Klassenliste');

    ok(await run(b, { action: 'vocab.add', list: list.id, foreign: 'red', native: 'rot' }));
    const [red] = await data.listVocab(db, list.id);
    ok(await run(b, { action: 'list.update', list: list.id, name: 'Unsere Klassenliste' }));
    ok(await run(b, { action: 'vocab.update', id: red.id, native: 'rot (Farbe)' }));
    // The audit trail: A sees B's changes to the class list, with before/after.
    const log = await listAudit(db, a.family.id, { listId: list.id });
    expect(log.map((e) => [e.action, e.via, e.actor_name, e.class_id])).toEqual([
      ['update_vocab', 'web', 'forms-perm-b', c.id],
      ['update_list', 'web', 'forms-perm-b', c.id],
      ['add_vocab', 'web', 'forms-perm-b', c.id],
      ['create_list', 'web', 'forms-perm-a', c.id],
    ]);
    expect(JSON.parse(log[0].summary!)).toEqual({ native_text: ['rot', 'rot (Farbe)'] });
    expect(JSON.parse(log[1].summary!)).toEqual({ name: ['Klassenliste', 'Unsere Klassenliste'] });
    expect(await listAudit(db, a.family.id, { actor: 'perm-b', limit: 1 })).toHaveLength(1);

    // A copy is theirs to change.
    const copy = ok(await run(b, { action: 'list.copy', list: list.id, name: 'Unsere Kopie' }));
    expect(copy.flash).toContain('1 Wort');
    expect((await data.findList(db, b.family.id, 'Unsere Kopie')).class_id).toBeNull();

    // Outsiders see nothing (neither the list nor its log).
    const x = await parent('forms-perm-x');
    expect(err(await run(x, { action: 'vocab.add', list: list.id, foreign: 'a', native: 'b' }))).toContain('Keine Vokabelliste');
    expect(await listAudit(db, x.family.id, { listId: list.id })).toEqual([]);

    ok(await run(b, { action: 'vocab.delete', id: red.id, confirm: 'ja' }));
    ok(await run(b, { action: 'list.delete', list: list.id, confirm: 'ja' }));
    expect((await listAudit(db, a.family.id, { listId: list.id, limit: 2 })).map((e) => e.action)).toEqual(['delete_list', 'delete_vocab']);
  });

  it('moves a family list into a class', async () => {
    const a = await parent('forms-share');
    const c = await cls.createClass(db, a.user, a.family, { name: '9d Forms' });
    ok(await run(a, { action: 'list.create', name: 'Eigene', foreign_lang: 'la', target: 'family' }));
    const list = await data.findList(db, a.family.id, 'Eigene');
    ok(await run(a, { action: 'list.share', list: list.id, class: c.id }));
    expect((await data.findList(db, a.family.id, list.id)).class_id).toBe(c.id);
  });
});

describe('parent forms: vocabulary tests', () => {
  const future = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

  it('enters a test for a kid with tags, a range or picked words, then edits and deletes it', async () => {
    const p = await parent('forms-exam');
    const kid = await data.createKid(db, p.family.id, { name: 'Ben' });
    ok(await run(p, { action: 'list.create', name: 'Unit 4', foreign_lang: 'en', target: 'family' }));
    const list = await data.findList(db, p.family.id, 'Unit 4');
    ok(await run(p, { action: 'vocab.bulk', list: list.id, text: 'red; rot\nblue; blau', tags: 'Seite 5' }));
    ok(await run(p, { action: 'vocab.bulk', list: list.id, text: 'green; grün\nyellow; gelb', tags: 'Seite 6' }));
    const words = await data.listVocab(db, list.id);

    const base = { action: 'exam.create', for: `kid:${kid.id}`, name: 'Farben', date: future(5), list: list.id };
    const r = ok(await run(p, { ...base, mode: 'tags', tags: ['Seite 6'] }));
    expect(r.flash).toContain('2 Wörter aus „Unit 4“.');
    expect(r.flash).toContain('Ben übt „Unit 4“ sonst nicht');
    const exam = await data.findExam(db, p.family.id, 'Farben');
    expect(exam).toMatchObject({ kid_id: kid.id, class_id: null });
    expect((await data.examWords(db, exam.id)).map((w) => w.foreign_text)).toEqual(['green', 'yellow']);

    expect(err(await run(p, { ...base, mode: 'tags' }))).toContain('Tag');
    expect(err(await run(p, { ...base, mode: 'range', from: '3', to: '9' }))).toContain('passt nicht');
    expect(err(await run(p, { ...base, date: 'Freitag', mode: 'all' }))).toContain('kein Datum');
    expect(err(await run(p, { ...base, for: 'kid:nobody', mode: 'all' }))).toContain('Kein Kind');

    // Edit: name and date, then replace the words with a range, then add picked words.
    ok(await run(p, { action: 'exam.update', exam: exam.id, name: 'Farben-Test', date: future(6) }));
    expect(await data.findExam(db, p.family.id, exam.id)).toMatchObject({ name: 'Farben-Test', date: future(6) });
    ok(await run(p, { action: 'exam.update', exam: exam.id, list: list.id, mode: 'range', from: '1', to: '2', direction: 'both' }));
    expect((await data.examWords(db, exam.id)).map((w) => w.foreign_text)).toEqual(['red', 'blue']);
    ok(await run(p, { action: 'exam.update', exam: exam.id, list: list.id, mode: 'words', words: [words[3].id], add: 'ja' }));
    expect((await data.examWords(db, exam.id)).map((w) => w.foreign_text)).toEqual(['red', 'blue', 'yellow']);

    expect(ok(await run(p, { action: 'exam.delete', exam: exam.id })).redirect).toBe(`/eltern/verwalten/test/${exam.id}/loeschen`);
    ok(await run(p, { action: 'exam.delete', exam: exam.id, confirm: 'ja' }));
    expect(err(await run(p, { action: 'exam.delete', exam: exam.id, confirm: 'ja' }))).toContain('Kein Vokabeltest');
  });

  it('enters class tests only via MCP; every class family may change them; per-kid hiding', async () => {
    const a = await parent('forms-cexam-a');
    const b = await parent('forms-cexam-b');
    const c = await cls.createClass(db, a.user, a.family, { name: '5e Forms' });
    const { token } = await inv.createInvite(db, a, { kind: 'class', cls: c });
    expect((await inv.redeemInvite(db, token, b.user)).ok).toBe(true);
    ok(await run(a, { action: 'list.create', name: 'Unit 5', foreign_lang: 'en', target: c.id }));
    const list = await data.findList(db, a.family.id, 'Unit 5');
    ok(await run(a, { action: 'vocab.bulk', list: list.id, text: 'cat; Katze\ndog; Hund' }));

    // The web form refuses class tests; they come via MCP (create_exam → createExamFor).
    expect(err(await run(a, { action: 'exam.create', for: `class:${c.id}`, name: 'Klassentest', date: future(3), list: list.id, mode: 'all' }))).toContain('MCP');
    await createExamFor({ ...a, actor: actorOf(a.user, 'mcp') }, { name: 'Klassentest', date: future(3), list: list.id });
    const exam = await data.findExam(db, b.family.id, 'Klassentest');
    expect(exam).toMatchObject({ class_id: c.id, kid_id: null });
    ok(await run(b, { action: 'exam.update', exam: exam.id, name: 'Anders' }));

    // Per-kid hiding from the kid page; only for kids the test concerns (who learn its list).
    const ben = await data.createKid(db, b.family.id, { name: 'Ben' });
    expect(err(await run(b, { action: 'exam.hide', kid: ben.id, exam: exam.id, hidden: 'ja' }))).toContain('betrifft Ben nicht');
    ok(await run(b, { action: 'assign', kid: ben.id, list: list.id }));
    expect((await data.kidExams(db, ben)).map((e) => e.exam.name)).toEqual(['Anders']);
    expect(ok(await run(b, { action: 'exam.hide', kid: ben.id, exam: exam.id, hidden: 'ja' })).flash).toContain('ausgeblendet');
    expect(await data.kidExams(db, ben)).toEqual([]);
    ok(await run(b, { action: 'exam.hide', kid: ben.id, exam: exam.id, hidden: 'nein' }));
    expect((await data.kidExams(db, ben)).map((e) => e.exam.name)).toEqual(['Anders']);

    const log = await listAudit(db, a.family.id, { examId: exam.id });
    expect(log.map((e) => [e.action, e.via])).toEqual([
      ['update_exam', 'web'],
      ['create_exam', 'mcp'],
    ]);
    expect((await listAudit(db, b.family.id, { kidId: ben.id })).map((e) => e.action)).toEqual(['show_exam', 'hide_exam', 'assign_list']);

    ok(await run(b, { action: 'exam.delete', exam: exam.id, confirm: 'ja' }));
    await expect(data.findExam(db, a.family.id, exam.id)).rejects.toThrow(data.UserError);
  });
});

describe('parent forms: second parent', () => {
  it('invites by e-mail like invite_parent', async () => {
    const p = await parent('forms-invite');
    const r = ok(await run(p, { action: 'parent.invite', email: 'Papa@Example.test' }));
    expect(r.redirect).toBe('/eltern/familie');
    expect(r.flash).toContain('eingeladen');
    expect((await data.familyParents(db, p.family.id)).invites).toEqual(['papa@example.test']);
    expect(err(await run(p, { action: 'parent.invite', email: 'kein-mail' }))).toContain('keine E-Mail');
    // An existing user with an empty family moves over right away.
    await parent('forms-invite-existing');
    const moved = ok(await run(p, { action: 'parent.invite', email: 'forms-invite-existing@example.test' }));
    expect(moved.flash).toContain('gehört jetzt zu');
  });
});
