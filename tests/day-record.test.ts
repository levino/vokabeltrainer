import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { examIntros, examIntroToday, finalRequired, planSettings, updateRequired } from '../src/lib/day-record';
import * as data from '../src/lib/db';
import * as g from '../src/lib/gamification';
import { buildTodos, type TodoLangInput } from '../src/lib/plan';
import { DAY } from '../src/lib/srs';
import { answer, freshDb } from './helpers';

// Sunday 2026-12-06, 10:00 in Germany.
const T = Date.UTC(2026, 11, 6, 9);
/** Monday 2026-12-07, 03:00 in Germany: the night run. */
const NIGHT = Date.UTC(2026, 11, 7, 2);
const lang = (code: string, o: Partial<TodoLangInput> = {}): TodoLangInput => ({
  lang: code,
  name: code === 'fr' ? 'Französisch' : 'Englisch',
  words: 40,
  known: 10,
  due: 0,
  mcOpen: 5,
  lastPracticedAt: T - DAY,
  ...o,
});
const exam = (daysLeft: number, ids: string[], o: { id?: string; date?: string } = {}) => ({
  id: o.id ?? 'e1',
  name: 'Test',
  date: o.date ?? '2026-12-11',
  daysLeft,
  unintroduced: ids.map((id) => ({ lang: 'fr', id })),
});

describe('day record (pure)', () => {
  it('reads the kid settings: NULL or empty = all languages, all task types', () => {
    expect(planSettings({})).toEqual({ langs: null, styles: ['written', 'oral', 'mc'] });
    expect(planSettings({ langs: [], styles: ['mc', 'bogus'] })).toEqual({ langs: null, styles: ['mc'] });
    expect(planSettings({ langs: ['fr'], styles: null })).toEqual({ langs: ['fr'], styles: ['written', 'oral', 'mc'] });
  });

  it('narrows the to-dos to the chosen languages and task types', () => {
    const all = buildTodos({ langs: [lang('en'), lang('fr')], exams: [], t: T });
    expect(all.map((x) => x.key)).toEqual(['en:written', 'en:oral', 'en:mc', 'fr:written', 'fr:oral', 'fr:mc']);
    const some = buildTodos({ langs: [lang('en'), lang('fr')], exams: [], t: T, settings: { langs: ['fr'], styles: ['mc', 'written'] } });
    expect(some.map((x) => x.key)).toEqual(['fr:written', 'fr:mc']);
    // A test of a language the kid does not learn brings nothing in.
    const exams = [{ id: 'e', name: 'T', date: '2026-12-08', daysLeft: 2, langs: ['es'] }];
    expect(buildTodos({ langs: [lang('fr')], exams, t: T, settings: { langs: ['fr'], styles: ['mc'] } }).map((x) => x.key)).toEqual(['fr:mc']);
  });

  it('keeps the required to-dos of the day: added during the day, open ones that are gone dropped, done ones kept', () => {
    const done = new Set(['fr:oral']);
    expect(updateRequired(['en:mc', 'fr:oral', 'fr:mc'], ['en:mc', 'en:oral'], done)).toEqual(['en:mc', 'fr:oral', 'en:oral']);
    // At night nothing is added any more.
    expect(finalRequired(['en:mc', 'fr:oral', 'fr:mc'], ['en:mc', 'es:mc'], done)).toEqual(['en:mc', 'fr:oral']);
  });

  it('introduces test words: per language, soonest test first; warns when it cannot fit', () => {
    expect(examIntros('fr', [exam(3, ['x'])])).toMatchObject([{ id: 'e1', introduce: ['x'], stillNew: 1, fits: true }]);
    expect(examIntros('en', [exam(3, ['x'])])).toEqual([]);
    expect(examIntros('fr', [exam(2, ['x'])])[0]).toMatchObject({ introduce: ['x'], fits: false });
    const many = Array.from({ length: 30 }, (_, i) => `w${i}`);
    const both = examIntros('fr', [exam(6, many, { id: 'late', date: '2026-12-12' }), exam(4, many.slice(0, 16), { id: 'soon', date: '2026-12-10' })]);
    expect(both.map((e) => [e.id, e.introduce.length])).toEqual([
      ['soon', 8],
      ['late', 2],
    ]);
  });

  it('introduces all test words at least 3 days before the test, front-loaded, at most 10 a day', () => {
    expect(examIntroToday(14, 10)).toBe(2);
    expect(examIntroToday(20, 5)).toBe(7);
    expect(examIntroToday(40, 5)).toBe(10);
    expect(examIntroToday(5, 3)).toBe(5);
    expect(examIntroToday(50, 4)).toBe(10);
    for (const [words, days] of [
      [7, 10],
      [30, 6],
      [12, 5],
    ]) {
      let left = words;
      for (let d = days; d >= 3 && left > 0; d--) left -= examIntroToday(left, d);
      expect(left).toBe(0);
    }
  });
});

describe('day record (stored)', () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  beforeAll(async () => ({ db, dispose } = await freshDb()));
  afterAll(() => dispose());

  const setup = async (sub: string, name: string, words = 20) => {
    const user = await data.upsertUserFromOidc(db, { sub, name: sub });
    const family = (await data.familyOf(db, user.id))!;
    const kid = await data.createKid(db, family.id, { name });
    await db.prepare('UPDATE students SET created_at = ? WHERE id = ?').bind(T - 10 * DAY, kid.id).run();
    const en = await data.createList(db, family.id, { name: 'En', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, en, Array.from({ length: words }, (_, i) => ({ foreign: `w${i}`, native: `W${i}` })));
    await data.assignList(db, kid, en, T);
    return { family, kid, en, words: added };
  };
  /** The day's required to-dos (day_tasks) and the done ones (worked out from the rounds). */
  const record = async (kidId: string, date: string) => {
    const required = (await db.prepare('SELECT lang, task_type FROM day_tasks WHERE student_id = ? AND date = ? ORDER BY rowid').bind(kidId, date).all<{ lang: string; task_type: string }>()).results.map(
      (r) => `${r.lang}:${r.task_type}`,
    );
    const done = [...(await data.roundsToday(db, kidId, Date.parse(`${date}T12:00:00+01:00`))).done].sort();
    return required.length || done.length ? { required, done } : null;
  };
  /** A round of `kind` with `words` tasks, `answered` of them answered right, reported at `t`. */
  const playRound = async (kid: data.Kid, kind: 'mc' | 'oral' | 'written', lang: string, o: { words: string[]; answered?: number; startedAt: number; durationMs?: number }, t: number) => {
    const id = crypto.randomUUID();
    await db.prepare('INSERT INTO sessions (id, student_id, kind, lang, started_at) VALUES (?, ?, ?, ?, ?)').bind(id, kid.id, kind, lang, o.startedAt).run();
    for (const [i, w] of o.words.entries()) await db.prepare('INSERT INTO session_words (session_id, position, vocab_id) VALUES (?, ?, ?)').bind(id, i + 1, w).run();
    for (const [i, w] of o.words.slice(0, o.answered ?? o.words.length).entries())
      await data.recordAnswer(db, kid, { id: crypto.randomUUID(), sessionId: id, vocabId: w, format: kind === 'mc' ? 'mc' : kind, result: 'correct', given: 'x' }, o.startedAt + 1000 + i);
    return g.recordRound(db, kid, { id, durationMs: o.durationMs }, t);
  };
  const ids = (words: { id: string }[], n = 5) => words.slice(0, n).map((w) => w.id);

  it('computes "Heute zu tun" live, records the day, fixes it at night', async () => {
    const { family, kid, en, words } = await setup('live', 'Jesse');
    // Nothing exists before the kid opens the app.
    expect(await record(kid.id, '2026-12-06')).toBeNull();
    const todos = await data.kidTodos(db, kid, T);
    expect(todos.items.map((i) => i.key)).toEqual(['en:written', 'en:oral', 'en:mc']);
    expect(await record(kid.id, '2026-12-06')).toEqual({ required: ['en:written', 'en:oral', 'en:mc'], done: [] });

    // A French list during the day: shows up right away, added to the day's record.
    const fr = await data.createList(db, family.id, { name: 'Fr', foreign_lang: 'fr' });
    const { added: frWords } = await data.addVocab(db, fr, Array.from({ length: 12 }, (_, i) => ({ foreign: `m${i}`, native: `M${i}` })));
    await data.assignList(db, kid, fr, T);
    expect((await data.kidTodos(db, kid, T + 1000)).items.map((i) => i.key).sort()).toEqual(['en:mc', 'en:oral', 'en:written', 'fr:mc', 'fr:oral', 'fr:written']);

    // Rounds finished: done.
    for (const [i, style] of (['mc', 'oral', 'written'] as const).entries()) await playRound(kid, style, 'en', { words: ids(words), startedAt: T + 2000 + i * 100 }, T + 60_000 + i);
    await playRound(kid, 'oral', 'fr', { words: ids(frWords), startedAt: T + 3000 }, T + 61_000);
    // Too short (less than half the tasks): not counted.
    expect((await playRound(kid, 'mc', 'fr', { words: ids(frWords, 10), answered: 2, startedAt: T + 70_000 }, T + 90_000)).counted).toBe(false);
    expect((await record(kid.id, '2026-12-06'))!.done).toEqual(['en:mc', 'en:oral', 'en:written', 'fr:oral']);

    // French deleted in the evening (with its words and answers): its open to-dos go, the one done stays
    // (sessions.counted – history does not change); the day is "geschafft".
    await data.deleteList(db, fr);
    const evening = await data.kidTodos(db, kid, T + 8 * 3_600_000);
    expect(evening.allDone).toBe(true);
    expect((await record(kid.id, '2026-12-06'))!.required.sort()).toEqual(['en:mc', 'en:oral', 'en:written', 'fr:oral']);
    expect((await record(kid.id, '2026-12-06'))!.done).toEqual(['en:mc', 'en:oral', 'en:written', 'fr:oral']);

    // The night run fixes the required to-dos; later changes never touch them.
    expect(await data.closeDays(db, NIGHT)).toBeGreaterThanOrEqual(1);
    const closed = await record(kid.id, '2026-12-06');
    await data.unassignList(db, kid, en);
    await data.closeDays(db, NIGHT + 3_600_000);
    await playRound(kid, 'mc', 'en', { words: ids(words), startedAt: T + 5000, durationMs: 60_000 }, NIGHT + 3_600_000);
    expect(await record(kid.id, '2026-12-06')).toEqual(closed);
    const stats = await g.loadStats(db, kid, 20, 5, { t: NIGHT });
    expect(stats.practisedDays).toEqual([g.dateIndex('2026-12-06')]);
  });

  it('a kid who never opened the app gets the to-dos the day would have had', async () => {
    const { kid } = await setup('never', 'Mia');
    await data.closeDays(db, NIGHT);
    expect(await record(kid.id, '2026-12-06')).toEqual({ required: ['en:written', 'en:oral', 'en:mc'], done: [] });
  });

  it('respects the settings: languages, task types, new words per day', async () => {
    const { family, kid } = await setup('settings', 'Ben');
    const fr = await data.createList(db, family.id, { name: 'Fr', foreign_lang: 'fr' });
    await data.addVocab(db, fr, Array.from({ length: 12 }, (_, i) => ({ foreign: `m${i}`, native: `M${i}` })));
    await data.assignList(db, kid, fr, T);
    const next = await data.updateKid(db, kid, { plan_langs: ['FR'], plan_styles: ['mc', 'written'], daily_new_limit: 3 });
    expect(next).toMatchObject({ daily_new_limit: 3 });
    expect(await data.kidSettings(db, kid.id)).toEqual({ langs: ['fr'], styles: ['written', 'mc'] });
    expect((await data.kidTodos(db, next, T)).items.map((i) => i.key)).toEqual(['fr:written', 'fr:mc']);
    await expect(data.updateKid(db, next, { plan_styles: ['singen'] })).rejects.toThrow(/Aufgabenart/);
    // The round is always full, also beyond the 3 new words a day (a new kid has only new words).
    const round = await data.buildPackage(db, next, { mode: 'mc', lang: 'fr' }, T);
    expect(round.tasks).toBe(10);
    for (const c of round.cards.filter((c) => !c.intro)) await answer(db, next, { vocabId: c.vocabId, grade: 'good', format: 'mc' }, T + 1000);
    expect(await data.newWordsOnDay(db, kid.id, 'fr', T + 2000)).toBe(10);
    // The limit is used up: another round brings no new words while it can be filled with others.
    const second = await data.buildPackage(db, next, { mode: 'mc', lang: 'fr' }, T + 3000);
    expect(second.tasks).toBe(10);
    expect(second.cards.filter((c) => c.isNew).length).toBe(0);
    // Back to the defaults.
    await data.updateKid(db, next, { plan_langs: [], plan_styles: [] });
    expect(await data.kidSettings(db, kid.id)).toEqual({ langs: null, styles: ['written', 'oral', 'mc'] });
  });

  it('makes a to-do round on the first tap, resumes it the same day from its answers, drops it at night', async () => {
    const { kid } = await setup('rounds', 'Ida');
    const made = await data.startTaskRound(db, kid, { lang: 'en', style: 'mc' }, T);
    const round = made!.round!;
    expect(round).toMatchObject({ progress: { pos: 0 } });
    expect(round.cards.length).toBeGreaterThan(0);
    // Two taps at once: one round.
    await data.startTaskRound(db, kid, { lang: 'en', style: 'mc' }, T + 1);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE student_id = ? AND kind = 'daily_mc' AND finished_at IS NULL").bind(kid.id).first<{ n: number }>())!.n).toBe(1);
    // The answers move it on: "angefangen" on the to-do.
    const asked = round.cards.filter((c) => !c.intro);
    for (const [i, c] of asked.slice(0, 3).entries())
      await data.recordAnswer(db, kid, { id: crypto.randomUUID(), sessionId: round.id, vocabId: c.vocabId, format: 'mc', result: i === 1 ? 'wrong' : 'correct' }, T + 60_000 + i);
    const resumed = (await data.openTaskRound(db, kid, 'en:mc', T + 120_000))!;
    expect(resumed.id).toBe(round.id);
    expect(resumed.progress).toMatchObject({ attempts: 3, firstTryGood: 2 });
    expect(resumed.progress.pos).toBeGreaterThan(0);
    const todos = await data.kidTodos(db, kid, T + 120_000);
    expect(todos.items.find((i) => i.key === 'en:mc')!.started).toEqual({ answered: 3, tasks: round.tasks });
    // Not the next day.
    expect(await data.openTaskRound(db, kid, 'en:mc', T + DAY)).toBeNull();
    // An untouched round of a past day is dropped at night.
    const other = (await data.startTaskRound(db, kid, { lang: 'en', style: 'oral' }, T))!.round!;
    await data.closeDays(db, NIGHT);
    expect(await db.prepare('SELECT 1 FROM sessions WHERE id = ?').bind(other.id).first()).toBeNull();
    // Finished: reported with its id, the round is over.
    const again = (await data.startTaskRound(db, kid, { lang: 'en', style: 'oral' }, T + DAY))!.round!;
    for (const c of again.cards.filter((c) => !c.intro))
      await data.recordAnswer(db, kid, { id: crypto.randomUUID(), sessionId: again.id, vocabId: c.vocabId, format: 'oral', result: 'correct' }, T + DAY + 1000);
    await g.recordRound(db, kid, { id: again.id, durationMs: 60_000 }, T + DAY + 60_000);
    expect(await data.openTaskRound(db, kid, 'en:oral', T + DAY + 60_000)).toBeNull();
    expect((await data.kidTodos(db, kid, T + DAY + 60_000)).items.find((i) => i.key === 'en:oral')!.done).toBe(true);
  });

  it('the written test of a to-do is resumed the same day only', async () => {
    const { kid } = await setup('written', 'Ole');
    const first = await data.todaysTest(db, kid, 'en', T);
    expect((await data.todaysTest(db, kid, 'en', T + 3 * 3_600_000)).id).toBe(first.id);
    expect((await data.kidTodos(db, kid, T + 1000)).items.find((i) => i.key === 'en:written')!.started).toEqual({ answered: 0, tasks: first.total });
    expect((await data.todaysTest(db, kid, 'en', T + DAY)).id).not.toBe(first.id);
  });

  it('old-flow words count as known: the English test and the oral round are full', async () => {
    const { kid, words } = await setup('jesse', 'Jesse2', 22);
    for (const v of words.slice(0, 3)) await answer(db, kid, { vocabId: v.id, grade: 'good' }, T - DAY);
    expect((await data.knownWords(db, kid.id, words.map((v) => v.id))).size).toBe(3);
    const test = await data.createTest(db, kid, { lang: 'en' }, T + 2000);
    expect(test.items).toHaveLength(10);
    expect(test.items.slice(0, 3).map((it) => it.vocab_id).sort()).toEqual(words.slice(0, 3).map((v) => v.id).sort());
    const oral = await data.buildPackage(db, kid, { mode: 'oral', lang: 'en', size: 10 }, T + 3000);
    expect(oral.tasks).toBe(10);
  });

  it('an offline round counts for the day it was played', async () => {
    const { kid, words } = await setup('offline', 'Lea', 6);
    // Played Sunday evening, reported Monday morning (before the night run).
    const played = Date.UTC(2026, 11, 6, 19);
    const r = await playRound(kid, 'mc', 'en', { words: ids(words), startedAt: played, durationMs: 300_000 }, played + DAY / 4);
    expect(r.counted).toBe(true);
    const s = await db.prepare("SELECT finished_at FROM sessions WHERE student_id = ? AND kind = 'mc'").bind(kid.id).first<{ finished_at: number }>();
    expect(s!.finished_at).toBe(played + 300_000);
    expect((await record(kid.id, '2026-12-06'))!.done).toEqual(['en:mc']);
  });
});
