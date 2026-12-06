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
  it('builds sessions: due first, new words limited (in words), a new word met once before it is asked', async () => {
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
    // 3 new words: each met once ("Kennenlernen", ungraded), then asked German → English.
    const show = (cs: data.SessionCard[]) => cs.map((c) => `${c.prompt}|${c.direction}${c.intro ? '|intro' : ''}`);
    expect(show(s1.cards)).toEqual([
      'dog|to_native|intro',
      'cat|to_native|intro',
      'house|to_native|intro',
      'der Hund|to_foreign',
      'die Katze|to_foreign',
      'das Haus|to_foreign',
    ]);
    expect(s1.cards[0]).toMatchObject({ answer: 'der Hund', promptLang: 'en', answerLang: 'de', isNew: true });

    await data.recordReview(db, kid, { vocabId: added[0].id, direction: 'to_foreign', grade: 'good', mode: 'learn' }, t);
    await data.recordReview(db, kid, { vocabId: added[1].id, direction: 'to_foreign', grade: 'again', mode: 'learn' }, t);
    // No daily limit: the next round brings the words not introduced yet.
    const s2 = await data.buildSession(db, kid, t + 1000);
    expect(show(s2.cards).filter((x) => !x.includes('intro'))).toEqual(['das Haus|to_foreign', 'gehen|to_foreign']);

    // Next day: both words met yesterday are due (their first real FSRS
    // review; the answer on the day a word is met is only a learning step),
    // the next words are new; written rounds ask nothing receptively.
    const s3 = await data.buildSession(db, kid, t + DAY, { style: 'written' });
    expect(s3.cards.filter((c) => !c.isNew).map((c) => c.prompt).sort()).toEqual(['der Hund', 'die Katze']);
    expect(s3.cards.filter((c) => c.isNew && !c.intro).map((c) => `${c.prompt}|${c.direction}`)).toEqual(['das Haus|to_foreign', 'gehen|to_foreign']);
    expect(s3.cards.every((c) => c.direction === 'to_foreign' || c.intro)).toBe(true);
    // Oral: the listening direction of the known words may come in (at most 30 %).
    const o3 = await data.buildSession(db, kid, t + DAY, { style: 'oral', size: 10 });
    const receptive = o3.cards.filter((c) => c.direction === 'to_native' && !c.intro);
    expect(receptive.length).toBeGreaterThan(0);
    expect(receptive.length).toBeLessThanOrEqual(3);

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
  it('estimates when all new words are "dran" (3 per to-do round, two a day)', () => {
    const l = { active: true, levels: { new: 60, learning: 0, almost: 0, secure: 0 }, newCards: 120 } as data.ListProgress;
    expect(data.newWordsPace([{ ...l, foreignLang: 'en' }])).toEqual({ newWords: 60, wordsPerDay: 6, days: 10 });
    expect(data.newWordsPace([{ ...l, active: false }])).toEqual({ newWords: 0, wordsPerDay: 0, days: 0 });
  });
});
