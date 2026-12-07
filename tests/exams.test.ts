import { readdirSync, readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import * as g from '../src/lib/gamification';
import { DAY } from '../src/lib/srs';
import { freshDb, statements } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

// Sunday 2026-12-06, 16:00 UTC (17:00 in Germany).
const T = Date.UTC(2026, 11, 6, 16);

let n = 0;
const setup = async (opts: { words?: number; direction?: data.ListDirection; daily?: number; size?: number; lang?: string } = {}) => {
  const user = await data.upsertUserFromOidc(db, { sub: `ex${++n}`, name: 'Test Eltern' });
  const family = (await data.familyOf(db, user.id))!;
  const kid = await data.createKid(db, family.id, { name: `Kid${n}`, daily_new_limit: opts.daily ?? 10, session_size: opts.size ?? 20 });
  const list = await data.createList(db, family.id, { name: `Liste${n}`, foreign_lang: opts.lang ?? 'en' });
  const { added } = await data.addVocab(
    db,
    list,
    Array.from({ length: opts.words ?? 6 }, (_, i) => ({ foreign: `word${i + 1}`, native: `Wort${i + 1}`, tags: [`Seite ${i < 3 ? 5 : 6}`] })),
  );
  await data.assignList(db, kid, list, opts.direction ?? 'to_native');
  return { family, kid, list, added };
};
const answer = (kid: data.Kid, vocabId: string, grade: 'again' | 'good', t: number, mode: data.ReviewMode = 'learn', direction: data.Direction = 'to_foreign') =>
  data.recordReview(db, kid, { vocabId, direction, grade, mode, style: 'oral' }, t);
const states = async (kidId: string) =>
  (await db.prepare('SELECT vocab_id, direction, algorithm, due_at FROM card_state WHERE kid_id = ?').bind(kidId).all<{ vocab_id: string; direction: string; algorithm: string; due_at: number }>()).results;

describe('packages', () => {
  it('every graded answer moves the card, also when it was not due (one rule)', async () => {
    const { kid, added } = await setup({ words: 2, daily: 2 });
    await answer(kid, added[0].id, 'good', T);
    await answer(kid, added[1].id, 'good', T);
    // The day a word is met is a learning step: due tomorrow, FSRS not started yet.
    const met = await db.prepare('SELECT state, due_at FROM card_state WHERE kid_id = ? ORDER BY vocab_id').bind(kid.id).all<{ state: string; due_at: number }>();
    expect(met.results.every((r) => JSON.parse(r.state).reps === 0 && r.due_at === Date.UTC(2026, 11, 7, 3))).toBe(true);
    // Tomorrow: the first FSRS review.
    await answer(kid, added[0].id, 'good', T + DAY);
    await answer(kid, added[1].id, 'good', T + DAY);
    const before = await states(kid.id);
    // The day after: nothing due, a chosen package asks both words anyway – and the answers count.
    const pkg = await data.buildPackage(db, kid, { mode: 'oral', size: 10 }, T + 2 * DAY);
    expect(pkg.cards.map((c) => c.vocabId).sort()).toEqual([added[0].id, added[1].id].sort());
    await answer(kid, added[0].id, 'again', T + 2 * DAY);
    await answer(kid, added[1].id, 'good', T + 2 * DAY, 'extra'); // older clients still send "extra"
    const after = await states(kid.id);
    const due = (rows: typeof before, id: string) => rows.find((r) => r.vocab_id === id)!.due_at;
    expect(due(after, added[0].id)).toBe(Date.UTC(2026, 11, 9, 3));
    expect(due(after, added[1].id)).toBeGreaterThanOrEqual(due(before, added[1].id));
    const rows = await db
      .prepare('SELECT vocab_id, reps, last_grade, last_reviewed_at, last_seen_at, good_days FROM card_state WHERE kid_id = ?')
      .bind(kid.id)
      .all<{ vocab_id: string; reps: number; last_grade: string; last_reviewed_at: number; last_seen_at: number; good_days: number }>();
    const row = (id: string) => rows.results.find((r) => r.vocab_id === id)!;
    expect(row(added[0].id)).toMatchObject({ reps: 3, last_grade: 'again', last_reviewed_at: T + 2 * DAY, last_seen_at: T + 2 * DAY, good_days: 1 });
    expect(row(added[1].id)).toMatchObject({ reps: 3, last_grade: 'good', last_seen_at: T + 2 * DAY, good_days: 2 });
    // An in-round repeat only updates when the word was last seen.
    await answer(kid, added[0].id, 'good', T + 2 * DAY + 5000, 'practice');
    const rep = await db.prepare('SELECT last_grade, last_seen_at, reps FROM card_state WHERE kid_id = ? AND vocab_id = ?').bind(kid.id, added[0].id).first();
    expect(rep).toMatchObject({ last_grade: 'again', last_seen_at: T + 2 * DAY + 5000, reps: 3 });
  });

  it('filters by language and tag', async () => {
    const { kid, family } = await setup({ words: 6 });
    const fr = await data.createList(db, family.id, { name: `Franz${n}`, foreign_lang: 'fr' });
    await data.addVocab(db, fr, ['chat', 'chien', 'maison', 'école'].map((w) => ({ foreign: `le ${w}`, native: `das ${w}` })));
    await data.assignList(db, kid, fr, 'both');
    const asked = (p: { cards: data.SessionCard[] }) => p.cards.filter((c) => !c.intro).map((c) => c.prompt).sort();
    expect(asked(await data.buildPackage(db, kid, { mode: 'mc', lang: 'fr', size: 10 }, T))).toEqual(['das chat', 'das chien', 'das maison', 'das école'].sort());
    // A tag: options also from the other words of the language.
    expect(asked(await data.buildPackage(db, kid, { mode: 'mc', tag: 'seite 6', size: 10 }, T))).toEqual(['Wort4', 'Wort5', 'Wort6']);
  });
});

describe('tags', () => {
  it('tags words in bulk and lists tags with counts', async () => {
    const { list, added } = await setup({ words: 4 });
    await data.tagVocab(db, list, { words: ['word1', 'Wort2', added[3].id], add: ['schwierig', ' Schwierig '], remove: ['seite 5'] });
    const words = await data.listTaggedVocab(db, list.id);
    expect(words.map((w) => w.tags)).toEqual([['schwierig'], ['schwierig'], ['Seite 5'], ['Seite 6', 'schwierig']]);
    expect(await data.listTags(db, list.id)).toEqual([
      { tag: 'schwierig', count: 3 },
      { tag: 'Seite 5', count: 1 },
      { tag: 'Seite 6', count: 1 },
    ]);
    expect((await data.listTaggedVocab(db, list.id, ['SEITE 6'])).map((w) => w.foreign_text)).toEqual(['word4']);
    await expect(data.tagVocab(db, list, { words: ['nope'], add: ['x'] })).rejects.toThrow('„nope“');
    await data.updateVocab(db, list.family_id, added[0].id, { tags: ['Unit 1 · 8'] });
    expect((await data.listTaggedVocab(db, list.id))[0].tags).toEqual(['Unit 1 · 8']);
  });
});

describe('exams', () => {
  it('selects words by tags, extra words, exclusions, ranges and direction', async () => {
    const { family, kid, list } = await setup({ words: 6 });
    const pick = async (sel: Partial<data.ExamSelection>) =>
      (await data.createExam(db, family.id, kid, { name: 'T', date: '2026-12-11', list: list.name, ...sel }, T)).vocab.map((v) => v.foreign_text);
    expect(await pick({})).toHaveLength(6);
    expect(await pick({ tags: ['Seite 5'] })).toEqual(['word1', 'word2', 'word3']);
    expect(await pick({ tags: ['seite 5'], words: ['Wort5'] })).toEqual(['word1', 'word2', 'word3', 'word5']);
    expect(await pick({ excludeTags: ['Seite 5'] })).toEqual(['word4', 'word5', 'word6']);
    expect(await pick({ from: 2, to: 4 })).toEqual(['word2', 'word3', 'word4']);
    // Always German → foreign (an old direction parameter is ignored).
    const r = await data.createExam(db, family.id, kid, { name: 'Rück', date: '2026-12-11', list: list.id, words: ['word1'], direction: 'to_native' }, T);
    expect(r.direction).toBe('to_foreign');
    const rows = await db.prepare('SELECT direction FROM exam_vocab WHERE exam_id = ?').bind(r.exam.id).all<{ direction: string }>();
    expect(rows.results).toEqual([{ direction: 'to_foreign' }]);
    // Without a direction a test asks German → foreign.
    expect((await data.createExam(db, family.id, kid, { name: 'Std', date: '2026-12-11', list: list.id, words: ['word2'] }, T)).direction).toBe('to_foreign');
    await expect(pick({ tags: ['Seite 9'] })).rejects.toThrow('Tag „seite 9“');
    await expect(pick({ from: 3, to: 9 })).rejects.toThrow('Bereich 3–9');
    await expect(data.createExam(db, family.id, kid, { name: 'X', date: '11.12.2026', list: list.name }, T)).rejects.toThrow('kein Datum');
  });

  it('reports readiness now and, for past exams, at the exam date', async () => {
    const { family, kid, added } = await setup({ words: 4 });
    await data.createExam(db, family.id, kid, { name: 'Vokabeltest', date: '2026-12-09', list: `Liste${n}` }, T);
    await answer(kid, added[0].id, 'good', T);
    await answer(kid, added[1].id, 'again', T);
    await answer(kid, added[2].id, 'again', T);
    await answer(kid, added[2].id, 'good', T + 1000, 'practice'); // in-round repeat: does not count
    const [info] = await data.kidExams(db, kid, { t: T + 2000 });
    expect(info).toMatchObject({ daysLeft: 3, lists: [{ name: `Liste${n}` }] });
    // Right only on the day the word was met: still "am Lernen", not "sicher".
    expect(info.readiness).toMatchObject({ total: 4, secure: 0, almost: 0, shaky: 3, unseen: 1, level: 'work' });
    expect(info.readiness.message).toContain('Bis Mittwoch sind es noch 3 Tage');
    // Right on a later day: "fast sicher"; on a second later day: "sicher".
    await answer(kid, added[0].id, 'good', Date.UTC(2026, 11, 7, 7));
    expect((await data.kidExams(db, kid, { t: Date.UTC(2026, 11, 7, 8) }))[0].readiness).toMatchObject({ secure: 0, almost: 1, shaky: 2 });
    await answer(kid, added[0].id, 'good', Date.UTC(2026, 11, 7, 18)); // same day again: counts once
    expect((await data.kidExams(db, kid, { t: Date.UTC(2026, 11, 7, 19) }))[0].readiness).toMatchObject({ secure: 0, almost: 1 });
    await answer(kid, added[0].id, 'good', Date.UTC(2026, 11, 8, 7));
    expect((await data.kidExams(db, kid, { t: Date.UTC(2026, 11, 8, 8) }))[0].readiness).toMatchObject({ secure: 1, almost: 0, shaky: 2 });
    // The same rule for the word levels (Sitzt / Fast sicher / Wird geübt).
    const levels = (await data.kidProgress(db, kid, Date.UTC(2026, 11, 8, 8))).lists[0].levels;
    expect(levels).toEqual({ secure: 1, almost: 0, learning: 2, new: 1 });
    // After the exam: answers from after the exam day do not change the result.
    await answer(kid, added[1].id, 'good', Date.UTC(2026, 11, 9, 9));
    await answer(kid, added[2].id, 'good', Date.UTC(2026, 11, 10, 9));
    expect(await data.kidExams(db, kid, { t: Date.UTC(2026, 11, 11) })).toEqual([]);
    const [past] = await data.kidExams(db, kid, { includePast: true, t: Date.UTC(2026, 11, 11) });
    expect(past.readiness.message).toBe('Zum Test saßen 2 von 4 Wörtern, bei 1 Wort hakte es, 1 waren noch nie geübt.');
    expect(past.readiness).toMatchObject({ secure: 1, almost: 1, shaky: 1, unseen: 1 });
  });

  it('finds, updates and deletes exams', async () => {
    const { family, kid, list } = await setup({ words: 6 });
    const { exam } = await data.createExam(db, family.id, kid, { name: 'Probe', date: '2026-12-11', list: list.name, tags: ['Seite 6'] }, T);
    expect((await data.findExam(db, family.id, 'probe')).id).toBe(exam.id);
    await data.updateExam(db, family.id, exam, { date: '2026-12-12', selection: { list: list.name, words: ['word1'] }, add: true });
    expect(await data.examWords(db, exam.id)).toHaveLength(4);
    await data.updateExam(db, family.id, exam, { name: 'Neu', selection: { list: list.name, words: ['word2'] } });
    expect((await data.examWords(db, exam.id)).map((w) => w.foreign_text)).toEqual(['word2']);
    expect((await data.findExam(db, family.id, exam.id)).name).toBe('Neu');
    await data.deleteExam(db, exam);
    await expect(data.findExam(db, family.id, 'Neu')).rejects.toThrow(data.UserError);
  });
});

describe('languages are separate worlds', () => {
  it('lots of French activity today does not change the English round', async () => {
    const { family, kid, list: en } = await setup({ words: 30, direction: 'both', size: 10 });
    const enWords = await data.listVocab(db, en.id);
    for (const w of enWords.slice(0, 6)) await answer(kid, w.id, 'good', T - 2 * DAY, 'learn', 'to_foreign');
    const opts = { lang: 'en', size: 10, mode: 'oral' as const };
    const before = await data.buildPackage(db, kid, opts, T);
    const fr = await data.createList(db, family.id, { name: `Fr${n}`, foreign_lang: 'fr' });
    const frWords = (await data.addVocab(db, fr, Array.from({ length: 40 }, (_, i) => ({ foreign: `mot${i}`, native: `Wort${i}` })))).added;
    await data.assignList(db, kid, fr, 'both');
    await data.createExam(db, family.id, kid, { name: 'Contrôle', date: '2026-12-08', list: fr.id }, T);
    for (const w of frWords) await answer(kid, w.id, 'again', T - 3_600_000, 'learn', 'to_foreign');
    for (const w of frWords.slice(0, 20)) await answer(kid, w.id, 'good', T - 1_800_000, 'extra', 'to_native');
    const after = await data.buildPackage(db, kid, opts, T);
    // 6 known English words first, filled to the full round with other English words.
    expect(after.tasks).toBe(10);
    expect(after.cards.map((c) => c.vocabId)).toEqual(expect.arrayContaining(enWords.slice(0, 6).map((w) => w.id)));
    expect(after.cards).toEqual(before.cards);
  });

});

describe('migrations 0005–0008 on a database at 0001–0002 (production)', () => {
  it('keeps kids, lists, words, assignments and reviews, drops non-FSRS states', async () => {
    const proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
    const raw = proxy.env.DB;
    try {
      const run = async (f: string) => {
        const sql = readFileSync(`migrations/${f}`, 'utf8').replace(/--.*$/gm, '');
        for (const stmt of statements(sql)) await raw.prepare(stmt).run();
      };
      const files = readdirSync('migrations').sort();
      for (const f of files.filter((f) => f < '0003')) await run(f);
      await raw.batch([
        raw.prepare("INSERT INTO families (id, name, created_at) VALUES ('f', 'F', 0)"),
        raw.prepare("INSERT INTO kids (id, family_id, name, algorithm, created_at) VALUES ('k', 'f', 'Jesse', 'leitner', 0)"),
        raw.prepare("INSERT INTO lists (id, family_id, name, foreign_lang, created_at) VALUES ('l', 'f', 'Englisch', 'en', 0)"),
        raw.prepare("INSERT INTO vocab (id, list_id, foreign_text, native_text, created_at) VALUES ('v', 'l', 'dog', 'Hund', 0), ('w', 'l', 'cat', 'Katze', 0)"),
        raw.prepare("INSERT INTO kid_lists (kid_id, list_id, direction, created_at) VALUES ('k', 'l', 'both', 0)"),
        raw.prepare(
          "INSERT INTO card_state (kid_id, vocab_id, direction, algorithm, state, due_at, first_seen_at) VALUES ('k', 'v', 'to_native', 'leitner', '{}', 0, 0), ('k', 'w', 'to_native', 'fsrs', '{}', 0, 0)",
        ),
        raw.prepare(
          "INSERT INTO reviews (kid_id, vocab_id, direction, grade, mode, reviewed_at) VALUES ('k', 'v', 'to_native', 'good', 'practice', 0), ('k', 'w', 'to_native', 'good', 'test', 0)",
        ),
      ]);
      for (const f of files.filter((f) => f >= '0003')) await run(f);
      const count = async (table: string) => (await raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
      expect([await count('kids'), await count('lists'), await count('vocab'), await count('kid_lists'), await count('reviews')]).toEqual([1, 1, 2, 1, 2]);
      // Answers of photographed tests get their style; older answers stay without one.
      expect((await raw.prepare('SELECT mode, style FROM reviews ORDER BY mode').all()).results).toEqual([
        { mode: 'practice', style: null },
        { mode: 'test', style: 'photo' },
      ]);
      expect((await raw.prepare('SELECT vocab_id FROM card_state').all()).results).toEqual([{ vocab_id: 'w' }]);
      const kid = await raw.prepare('SELECT * FROM kids').first<Record<string, unknown>>();
      expect(kid).not.toHaveProperty('algorithm');
      expect(kid).toMatchObject({ name: 'Jesse', daily_new_limit: 10, session_size: 10, practice_direction: 'mixed' });
      // Rounds (0005) got the columns of the daily to-dos (0006), exams a class (0008).
      const cols = async (table: string) => (await raw.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map((c) => c.name);
      expect(await cols('rounds')).toEqual(expect.arrayContaining(['mode', 'cards', 'first_try_good', 'list_id', 'exam_id', 'lang', 'style']));
      expect(await cols('exams')).toEqual(expect.arrayContaining(['family_id', 'kid_id', 'class_id']));
      expect(await cols('lists')).toContain('class_id');
    } finally {
      await proxy.dispose();
    }
  });

  it('loads the preview seed with FSRS states', async () => {
    const sql = readFileSync('scripts/seed-preview.sql', 'utf8').replace(/--.*$/gm, '');
    for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
    const mia = await data.findKid(db, 'demo-family', 'Mia');
    const p = await data.kidProgress(db, mia);
    // Only German → foreign counts (the seed's other direction is ignored).
    expect(p.lists[0].seen).toBe(4);
    expect(p.lists[0].levels.new).toBe(p.lists[0].words - 4);
    expect(p.lists[0].levels.secure + p.lists[0].levels.almost).toBeGreaterThan(0);
  });
});
