import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { DAY } from '../src/lib/srs';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

const setup = async (sub: string) => {
  const user = await data.upsertUserFromOidc(db, { sub, email: `${sub}@example.test`, name: 'Anna Beispiel' });
  const family = (await data.familyOf(db, user.id))!;
  return { user, family };
};

describe('families', () => {
  it('creates a family on first login and keeps it on the next', async () => {
    const a = await setup('p1');
    expect(a.family.name).toBe('Familie Beispiel');
    const again = await setup('p1');
    expect(again.family.id).toBe(a.family.id);
  });

  it('lets an invited parent join on first login', async () => {
    const { family } = await setup('p2');
    expect(await data.inviteParent(db, family.id, 'Partner@Example.test')).toBe('invited');
    const partner = await data.upsertUserFromOidc(db, { sub: 'partner', email: 'partner@example.test' });
    expect((await data.familyOf(db, partner.id))!.id).toBe(family.id);
  });

  it('moves an existing parent with an empty own family into the inviting family', async () => {
    const { family } = await setup('p3');
    const other = await setup('p4');
    expect(await data.inviteParent(db, family.id, 'p4@example.test')).toBe('added');
    expect((await data.familyOf(db, other.user.id))!.id).toBe(family.id);
  });
});

describe('vocabulary and sessions', () => {
  it('new words: met once, then multiple choice (German → foreign); known after 2 right MC answers', async () => {
    const { family } = await setup('learner');
    const kid = await data.createKid(db, family.id, { name: 'Mia', session_size: 10 });
    const list = await data.createList(db, family.id, { name: 'Unit 1', foreign_lang: 'en' });
    const { added, skipped } = await data.addVocab(db, list, [
      ...data.parseVocabLines('dog = der Hund\ncat ; die Katze\nhouse\tdas Haus\nto go - gehen\nbird = der Vogel\nfish = der Fisch'),
      { foreign: 'dog', native: 'der Hund' },
    ]);
    expect(added).toHaveLength(6);
    expect(skipped).toHaveLength(1);
    await data.assignList(db, kid, list, 'both');

    const t = Date.UTC(2026, 2, 2, 15);
    const mc = await data.buildPackage(db, kid, { mode: 'mc' }, t);
    const asked = mc.cards.filter((c) => !c.intro);
    // Always a full round while the language has words: all 6 (5 planned new ones, filled with the 6th).
    expect(asked.length).toBe(6);
    // Every question is German → English, with four options; every new word is met first.
    expect(asked.every((c) => c.direction === 'to_foreign' && c.mc?.length === 4 && c.mc.includes(c.answer))).toBe(true);
    for (const c of asked) expect(mc.cards.findIndex((x) => x.intro && x.vocabId === c.vocabId)).toBeLessThan(mc.cards.indexOf(c));
    expect(mc.tasks).toBe(asked.length);
    // Nothing known yet: oral round and test still there, with the words of the language (met first orally).
    const oral0 = await data.buildPackage(db, kid, { mode: 'oral' }, t);
    expect(oral0.tasks).toBe(6);
    expect(oral0.cards.filter((c) => c.intro)).toHaveLength(6);
    expect((await data.createTest(db, kid, { lang: 'en' }, t)).items).toHaveLength(6);

    // Two right MC answers in a row → known (oral round asks it freely).
    const w = asked[0].vocabId;
    for (const dt of [1000, DAY]) await data.recordReview(db, kid, { vocabId: w, direction: 'to_foreign', grade: 'hard', mode: 'learn', style: 'mc' }, t + dt);
    const oral = await data.buildPackage(db, kid, { mode: 'oral' }, t + DAY + 1000);
    // The known word is in it (asked freely), the others fill the round.
    const kc = oral.cards.find((c) => c.vocabId === w && !c.intro)!;
    expect(kc).toMatchObject({ direction: 'to_foreign', prompt: asked[0].prompt });
    expect(kc.mc).toBeFalsy();
    expect(oral.tasks).toBe(6);
  });

  it('stores an answer sent twice (offline sync, lost reply) once, by its client id', async () => {
    const { family } = await setup('dup');
    const list = await data.createList(db, family.id, { name: 'Doppelt', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'twice', native: 'zweimal' }]);
    const kid = await data.createKid(db, family.id, { name: 'Dora' });
    const answer = { vocabId: added[0].id, direction: 'to_foreign' as const, grade: 'good' as const, mode: 'learn' as const, style: 'mc' as const, clientId: 'answer-0001' };
    const t = Date.UTC(2026, 11, 6, 9);
    expect((await data.recordReview(db, kid, answer, t)).duplicate).toBeUndefined();
    expect((await data.recordReview(db, kid, answer, t + 5000)).duplicate).toBe(true);
    // Without an id (older clients) every answer counts.
    await data.recordReview(db, kid, { ...answer, clientId: null }, t + 6000);
    const n = await db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE kid_id = ?').bind(kid.id).first<{ n: number }>();
    expect(n!.n).toBe(2);
    const card = await db.prepare('SELECT reps FROM card_state WHERE kid_id = ?').bind(kid.id).first<{ reps: number }>();
    expect(card!.reps).toBe(2);
    // The same id of another kid is another answer.
    const other = await data.createKid(db, family.id, { name: 'Otto' });
    expect((await data.recordReview(db, other, answer, t)).duplicate).toBeUndefined();
  });

  it('keeps families apart', async () => {
    const a = await setup('fa');
    const b = await setup('fb');
    const list = await data.createList(db, a.family.id, { name: 'Geheim', foreign_lang: 'la' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'amicus', native: 'der Freund' }]);
    await expect(data.findList(db, b.family.id, list.id)).rejects.toThrow(data.UserError);
    await expect(data.getVocabInFamily(db, b.family.id, added[0].id)).rejects.toThrow(data.UserError);
    const kidB = await data.createKid(db, b.family.id, { name: 'Eve' });
    await expect(
      data.recordReview(db, kidB, { vocabId: added[0].id, direction: 'to_native', grade: 'good', mode: 'learn' }),
    ).rejects.toThrow(data.UserError);
  });
});

describe('word levels', () => {
  it('counts a word by its weaker direction; a started word is "Wird geübt"', () => {
    expect(data.wordLevel(['secure', 'almost'])).toBe('almost');
    expect(data.wordLevel(['secure', 'new'])).toBe('learning');
    expect(data.wordLevel(['new', 'new'])).toBe('new');
    expect(data.wordLevel(['secure'])).toBe('secure');
  });
  it('estimates when all new words are "dran" (5 per multiple-choice round, one a day)', () => {
    const l = { active: true, levels: { new: 60, learning: 0, almost: 0, secure: 0 }, newCards: 120 } as data.ListProgress;
    expect(data.newWordsPace([{ ...l, foreignLang: 'en' }])).toEqual({ newWords: 60, wordsPerDay: 5, days: 12 });
    expect(data.newWordsPace([{ ...l, active: false }])).toEqual({ newWords: 0, wordsPerDay: 0, days: 0 });
  });
});
