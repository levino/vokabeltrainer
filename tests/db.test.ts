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
  it('builds sessions: due first, new words limited, a new word asked both ways in the same round', async () => {
    const { family } = await setup('learner');
    const kid = await data.createKid(db, family.id, { name: 'Mia', daily_new_limit: 3, session_size: 10 });
    const list = await data.createList(db, family.id, { name: 'Unit 1', foreign_lang: 'en' });
    const { added, skipped } = await data.addVocab(db, list, [
      ...data.parseVocabLines('dog = der Hund\ncat ; die Katze\nhouse\tdas Haus\nto go - gehen'),
      { foreign: 'dog', native: 'der Hund' },
    ]);
    expect(added).toHaveLength(4);
    expect(skipped).toHaveLength(1);
    await data.assignList(db, kid, list, 'both');

    const t = Date.UTC(2026, 2, 2, 15);
    const s1 = await data.buildSession(db, kid, t);
    // A new word is met receptively first, then asked productively later in the same round.
    expect(s1.cards.map((c) => `${c.prompt}|${c.direction}`)).toEqual(['dog|to_native', 'cat|to_native', 'der Hund|to_foreign', 'die Katze|to_foreign']);
    expect(s1.cards[0]).toMatchObject({ answer: 'der Hund', promptLang: 'en', answerLang: 'de', isNew: true });

    await data.recordReview(db, kid, { vocabId: s1.cards[0].vocabId, direction: 'to_native', grade: 'good', mode: 'learn' }, t);
    await data.recordReview(db, kid, { vocabId: s1.cards[1].vocabId, direction: 'to_native', grade: 'again', mode: 'learn' }, t);
    // The daily limit of 3 new cards counts the 2 introduced today.
    const s2 = await data.buildSession(db, kid, t + 1000);
    expect(s2.cards.map((c) => `${c.prompt}|${c.direction}`)).toEqual(['der Hund|to_foreign']);

    // Next day: the forgotten card is due (FSRS waits 3 days with the known
    // one); the productive cards not answered yet and the next word are new.
    const s3 = await data.buildSession(db, kid, t + DAY);
    expect(s3.cards.filter((c) => !c.isNew).map((c) => c.prompt).sort()).toEqual(['cat']);
    expect(s3.cards.filter((c) => c.isNew).map((c) => `${c.prompt}|${c.direction}`)).toEqual([
      'der Hund|to_foreign',
      'house|to_native',
      'die Katze|to_foreign',
      'das Haus|to_foreign',
    ]);

    const p = await data.kidProgress(db, kid, t + 1000);
    expect(p.lists[0]).toMatchObject({ cards: 8, seen: 2, due: 0 });
    expect(p.reviewsToday).toBe(2);
    expect(p.hardest.map((h) => h.foreign_text)).toEqual(['cat']);
  });

  it('logs practice answers without moving the schedule', async () => {
    const { family } = await setup('practice');
    const kid = await data.createKid(db, family.id, { name: 'Ben' });
    const list = await data.createList(db, family.id, { name: 'Tiere', foreign_lang: 'fr' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'le chien', native: 'der Hund' }]);
    await data.assignList(db, kid, list, 'to_foreign');
    await data.recordReview(db, kid, { vocabId: added[0].id, direction: 'to_foreign', grade: 'good', mode: 'practice' });
    const s = await data.buildSession(db, kid);
    // Still new; a list asked only native → foreign gets a receptive introduction first.
    expect(s.cards.map((c) => [c.direction, !!c.intro])).toEqual([['to_native', true], ['to_foreign', false]]);
    expect(s.cards[1]).toMatchObject({ prompt: 'der Hund', answer: 'le chien', isNew: true });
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
  it('estimates when all new words are "dran" (the limit counts cards)', () => {
    const l = { active: true, levels: { new: 60, learning: 0, almost: 0, secure: 0 }, newCards: 120 } as data.ListProgress;
    expect(data.newWordsPace([l], 10)).toEqual({ newWords: 60, wordsPerDay: 5, days: 12 });
    expect(data.newWordsPace([{ ...l, active: false }], 10)).toEqual({ newWords: 0, wordsPerDay: 0, days: 0 });
  });
});
