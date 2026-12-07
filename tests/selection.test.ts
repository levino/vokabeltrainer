import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { DAY } from '../src/lib/srs';
import { freshDb } from './helpers';

/**
 * Regression tests for audit §1.1 (answers to words that were not due did not
 * move the card, so every free round and every day brought the same words)
 * and §1.2 (new words only from the first assigned list).
 */
let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

// Tuesday 2026-11-03, 16:00 in Germany.
const T0 = Date.UTC(2026, 10, 3, 15);
let n = 0;

const setup = async (lists: { name: string; words: number; tagFirst?: number }[]) => {
  const user = await data.upsertUserFromOidc(db, { sub: `sel${++n}`, name: 'Eltern' });
  const family = (await data.familyOf(db, user.id))!;
  const kid = await data.createKid(db, family.id, { name: `Kind${n}`, session_size: 10 });
  const out = [];
  for (const [i, l] of lists.entries()) {
    const list = await data.createList(db, family.id, { name: `${l.name}${n}`, foreign_lang: 'en' });
    const { added } = await data.addVocab(
      db,
      list,
      Array.from({ length: l.words }, (_, j) => ({ foreign: `${l.name}${j + 1}`, native: `${l.name.toUpperCase()}${j + 1}`, tags: j < (l.tagFirst ?? 0) ? ['Test'] : [] })),
    );
    await data.assignList(db, kid, list, 'to_foreign');
    // Assignments a minute apart: the later one is the newer list.
    await db.prepare('UPDATE kid_lists SET created_at = ? WHERE kid_id = ? AND list_id = ?').bind(T0 - DAY + i * 60_000, kid.id, list.id).run();
    out.push({ list, added });
  }
  return { family, kid: await data.findKid(db, family.id, kid.id), lists: out };
};

/** Learns every word well: met on day 0, then right on days 1, 4 and 15. */
const learnAll = async (kid: data.Kid, ids: string[]) => {
  for (const d of [0, 1, 4, 15])
    for (const [i, id] of ids.entries()) await data.recordReview(db, kid, { vocabId: id, direction: 'to_foreign', grade: 'good', mode: 'learn', style: 'oral' }, T0 + d * DAY + i * 1000);
};

/** Answers a round: first answers graded, "Kennenlernen" cards as practice. Cards
 * that were not due are sent with mode "extra" like older clients do – the
 * server must treat them like any other answer. */
const play = async (kid: data.Kid, cards: data.SessionCard[], t: number) => {
  for (const [i, c] of cards.entries()) {
    const mode = c.intro ? 'practice' : c.extra ? 'extra' : 'learn';
    await data.recordReview(db, kid, { vocabId: c.vocabId, direction: c.direction, grade: 'good', mode: c.practice ? 'practice' : mode, style: c.mc ? 'mc' : 'oral' }, t + i * 10_000);
  }
};

const asked = (cards: data.SessionCard[]) => cards.filter((c) => !c.intro).map((c) => c.vocabId);

describe('free practice brings other words every round (audit §1.1)', () => {
  it('20 learned words, nothing due: within 3 days of rounds every word comes, no round repeats a word, consecutive rounds differ', async () => {
    const { kid, lists } = await setup([{ name: 'k', words: 20 }]);
    const ids = lists[0].added.map((v) => v.id);
    await learnAll(kid, ids);
    const seen = new Set<string>();
    const rounds: string[][] = [];
    for (let d = 16; d < 19; d++)
      for (const h of [0, 3]) {
        const t = T0 + d * DAY + h * 3_600_000;
        const pkg = await data.buildPackage(db, kid, { size: 10, lang: 'en', mode: 'oral' }, t);
        const words = asked(pkg.cards);
        expect(words).toHaveLength(10);
        expect(new Set(words).size).toBe(words.length); // never the same word twice in a round
        if (rounds.length) expect([...words].sort()).not.toEqual([...rounds[rounds.length - 1]].sort());
        rounds.push(words);
        words.forEach((w) => seen.add(w));
        await play(kid, pkg.cards, t);
      }
    expect(seen.size).toBe(20);
    // The two rounds of one day bring different words (seen today only if nothing else is left).
    expect(new Set([...rounds[0], ...rounds[1]]).size).toBe(20);
    // The answers counted: every word moved (last seen, a review more).
    const rows = await db.prepare('SELECT reps, last_seen_at FROM card_state WHERE kid_id = ?').bind(kid.id).all<{ reps: number; last_seen_at: number }>();
    expect(rows.results.every((r) => r.reps > 4 && r.last_seen_at >= T0 + 16 * DAY)).toBe(true);
  });

  it('a test: all 10 test words come within 6 oral rounds (3 days)', async () => {
    const { family, kid, lists } = await setup([{ name: 'b', words: 30, tagFirst: 10 }]);
    const ids = lists[0].added.map((v) => v.id);
    await learnAll(kid, ids);
    const testIds = new Set(ids.slice(0, 10));
    const start = T0 + 16 * DAY;
    const date = new Date(start + 8 * DAY).toISOString().slice(0, 10);
    const { exam } = await data.createExam(db, family.id, kid, { name: 'Unit', date, list: lists[0].list.id, tags: ['Test'] }, start);
    const seen = new Set<string>();
    for (let d = 0; d < 3; d++)
      for (const h of [0, 3]) {
        const t = start + d * DAY + h * 3_600_000;
        const pkg = await data.buildPackage(db, kid, { size: 10, lang: 'en', mode: 'oral' }, t);
        expect(pkg.exam?.id).toBe(exam.id);
        const words = asked(pkg.cards);
        expect(new Set(words).size).toBe(words.length);
        words.filter((w) => testIds.has(w)).forEach((w) => seen.add(w));
        await play(kid, pkg.cards, t);
      }
    expect(seen.size).toBe(10);
  });

  it('is deterministic for the same time and kid', async () => {
    const { kid, lists } = await setup([{ name: 'd', words: 15 }]);
    await learnAll(kid, lists[0].added.map((v) => v.id));
    const t = T0 + 16 * DAY;
    const a = await data.buildPackage(db, kid, { size: 10, lang: 'en', mode: 'oral' }, t);
    const b = await data.buildPackage(db, kid, { size: 10, lang: 'en', mode: 'oral' }, t);
    expect(asked(a.cards)).toEqual(asked(b.cards));
  });
});

describe('new words from all lists (audit §1.2)', () => {
  it('takes new words round-robin from the lists, the newest assigned list first', async () => {
    const { kid, lists } = await setup([{ name: 'old', words: 100 }, { name: 'unit', words: 10 }]);
    const pkg = await data.buildPackage(db, kid, { lang: 'en', mode: 'mc' }, T0);
    // The 5 planned new words round-robin, then the round is filled (still round-robin).
    expect(pkg.cards.filter((c) => c.intro).map((c) => (lists[1].added.some((v) => v.id === c.vocabId) ? 'unit' : 'old')).slice(0, 5)).toEqual(['unit', 'old', 'unit', 'old', 'unit']);
    // After a week of to-dos both lists are well under way.
    const seen = new Set<string>();
    for (let d = 0; d < 7; d++)
      for (const h of [0, 2]) {
        const t = T0 + d * DAY + h * 3_600_000;
        const p = await data.buildPackage(db, kid, { size: 10, lang: 'en', mode: 'mc' }, t);
        asked(p.cards).forEach((w) => seen.add(w));
        await play(kid, p.cards, t);
      }
    expect(lists[1].added.filter((v) => seen.has(v.id)).length).toBe(10);
    expect(lists[0].added.filter((v) => seen.has(v.id)).length).toBeGreaterThan(10);
  });
});
