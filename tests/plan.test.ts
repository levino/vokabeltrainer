import { describe, expect, it } from 'vitest';
import { berlinDate, countdown, daysBetween, examCapDays, examCoverage, examDueAt, examReadiness, examWordsPerRound, isIsoDate, type ExamItemState } from '../src/lib/exam';
import { endRepeatCount, newWordBudget, parsePackageSize, pickKnownRound, pickMcRound, type RestCandidate, restWeight, roundCap, roundCounts, roundRobin, seededRand, weightedOrder, type WordCandidate } from '../src/lib/packages';
import { allTodosDone, buildTodos, doneKey, type TodoLangInput } from '../src/lib/plan';
import { DAY } from '../src/lib/srs';

// Sunday 2026-12-06, 10:00 in Germany.
const T = Date.UTC(2026, 11, 6, 9);

describe('dates', () => {
  it('uses the German calendar day', () => {
    expect(berlinDate(Date.UTC(2026, 11, 6, 23, 30))).toBe('2026-12-07');
    expect(daysBetween('2026-12-06', '2026-12-11')).toBe(5);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-12-11')).toBe(true);
  });

  it('counts down in kid language', () => {
    expect(countdown('2026-12-11', 5)).toBe('Test am Freitag – noch 5 Tage');
    expect(countdown('2026-12-07', 1)).toBe('Test morgen!');
    expect(countdown('2026-12-06', 0)).toBe('Test heute – viel Glück!');
    expect(countdown('2026-12-18', 12)).toBe('Test am 18.12. – noch 12 Tage');
  });
});

describe('packages', () => {
  type C = { id: string; vocabId: string; direction: 'to_native' | 'to_foreign' };
  const f = (id: string, vocabId = id): C => ({ id, vocabId, direction: 'to_foreign' });
  const rest = (id: string, lastGrade: 'again' | 'good' | null, mastery: number, lastSeenAt: number, card = f(id)): RestCandidate<C> => ({
    card,
    lastGrade,
    mastery,
    lastSeenAt,
  });

  it('parses the size parameter', () => {
    expect(parsePackageSize('20')).toBe(20);
    expect(parsePackageSize('all')).toBe(20);
    expect(parsePackageSize('50')).toBe(20);
    expect(parsePackageSize('0')).toBeNull();
    expect(parsePackageSize('abc')).toBeNull();
    expect(parsePackageSize(null)).toBeNull();
  });

  it('caps a round at the package or the round size, at most 20', () => {
    expect(roundCap(null, 10)).toBe(10);
    expect(roundCap(15, 10)).toBe(15);
    expect(roundCap(50, 10)).toBe(20);
    expect(roundCap(null, 0)).toBe(10);
  });

  it('repeats wrong words once at the end, at most 5 (3 when time is up)', () => {
    expect(endRepeatCount(0, false)).toBe(0);
    expect(endRepeatCount(2, false)).toBe(2);
    expect(endRepeatCount(8, false)).toBe(5);
    expect(endRepeatCount(8, true)).toBe(3);
    expect(endRepeatCount(2, true)).toBe(2);
  });

  const w = (id: string, o: Partial<WordCandidate<C>> = {}): WordCandidate<C> => ({
    card: f(id), vocabId: id, listId: 'l', isNew: false, known: true, due: false, dueAt: Infinity, examDays: null, secure: false,
    lastGrade: 'good', mastery: 0.5, lastSeenAt: T - 3 * DAY, ...o,
  });
  const fresh = (id: string, o: Partial<WordCandidate<C>> = {}) => w(id, { isNew: true, known: false, lastGrade: null, lastSeenAt: null, mastery: 0, ...o });
  const inMc = (id: string, o: Partial<WordCandidate<C>> = {}) => w(id, { known: false, lastGrade: 'hard', ...o });
  const opts = { now: T, todayStart: T - 3600_000, rng: seededRand('t') };

  it('a round counts with at least half of its tasks answered', () => {
    expect(roundCounts(5, 10)).toBe(true);
    expect(roundCounts(4, 10)).toBe(false);
    expect(roundCounts(0, 0)).toBe(false);
  });

  it('known round (oral, test): known words first (due first), each once', () => {
    const cands = [w('a'), w('b', { due: true, dueAt: T - DAY }), fresh('n'), inMc('m'), w('c', { due: true, dueAt: T - 2 * DAY })];
    const out = pickKnownRound(cands, 3, opts).map((c) => c.vocabId);
    expect(out.slice(0, 2)).toEqual(['c', 'b']);
    expect(out.sort()).toEqual(['a', 'b', 'c']);
  });

  it('known round: too few known words – filled with practised words (latest first), then new ones; fewer only when the language has fewer', () => {
    const cands = [fresh('n1'), w('k1'), inMc('m1', { lastSeenAt: T - 5 * DAY }), fresh('n2'), inMc('m2', { lastSeenAt: T - DAY }), w('k2')];
    expect(pickKnownRound(cands, 5, opts).map((c) => c.vocabId).slice(2)).toEqual(['m2', 'm1', 'n1']);
    expect(pickKnownRound(cands, 10, opts)).toHaveLength(6);
    // Nothing known at all (only learned in the new words round so far): still a full round.
    expect(pickKnownRound([fresh('a'), fresh('b'), inMc('c')], 10, opts).map((c) => c.vocabId)).toEqual(['c', 'a', 'b']);
  });

  it('known round: test words dominate the week before the test, until they sit', () => {
    const cands = [...Array.from({ length: 20 }, (_, i) => w(`v${i}`)), ...Array.from({ length: 10 }, (_, i) => w(`t${i}`, { examDays: 3 })), w('ts', { examDays: 3, secure: true })];
    const out = pickKnownRound(cands, 10, opts).map((c) => c.vocabId);
    expect(out.filter((id) => id.startsWith('t')).length).toBe(examWordsPerRound(3, 10));
    expect(out).not.toContain('ts');
  });

  it('multiple choice: planned test words, then up to 5 new words, MC-phase words, then known words as practice', () => {
    const cands = [
      ...Array.from({ length: 8 }, (_, i) => fresh(`n${i}`)),
      fresh('t1', { examDays: 4 }),
      fresh('t2', { examDays: 4 }),
      inMc('m1'),
      w('k1'),
      w('k2'),
    ];
    const out = pickMcRound(cands, 10, { ...opts, introduce: ['t2'], newBudget: newWordBudget({ examSoon: false }) });
    const ids = out.map((p) => p.cand.vocabId);
    expect(ids[0]).toBe('t2');
    expect(ids.filter((id) => id.startsWith('n'))).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
    expect(ids).toContain('m1');
    expect(ids).toContain('t1');
    expect(out.filter((p) => p.practice).map((p) => p.cand.vocabId).sort()).toEqual(['k1', 'k2']);
    expect(ids).toHaveLength(10);
    // Just before a test: normal new words only to fill the round, after the known ones.
    const soon = pickMcRound(cands, 10, { ...opts, newBudget: newWordBudget({ examSoon: true }) }).map((p) => p.cand.vocabId);
    expect(soon).toHaveLength(10);
    expect(soon.indexOf('k1')).toBeLessThan(soon.findIndex((id) => id.startsWith('n')));
  });

  it('multiple choice: nothing new or unsure – known words as practice; always full while the language has words', () => {
    const known = Array.from({ length: 12 }, (_, i) => w(`k${i}`));
    const out = pickMcRound(known, 10, { ...opts, newBudget: 5 });
    expect(out).toHaveLength(10);
    expect(out.every((p) => p.practice)).toBe(true);
    expect(pickMcRound(known.slice(0, 3), 10, { ...opts, newBudget: 5 })).toHaveLength(3);
  });

  it('multiple choice: new test words first (at most 10), the rest of the round filled', () => {
    const cands = Array.from({ length: 25 }, (_, i) => fresh(`t${i}`, { examDays: 2 }));
    const out = pickMcRound(cands, 20, { ...opts, newBudget: 5 });
    expect(out).toHaveLength(20);
    expect(out.slice(0, 10).map((p) => p.cand.vocabId)).toEqual(Array.from({ length: 10 }, (_, i) => `t${i}`));
  });

  it('weights the free pick by weakness and days since last seen', () => {
    const now = 100 * DAY;
    expect(restWeight({ lastGrade: 'again', mastery: 0.5, lastSeenAt: now - DAY }, now)).toBeGreaterThan(restWeight({ lastGrade: 'good', mastery: 0.5, lastSeenAt: now - DAY }, now));
    expect(restWeight({ lastGrade: 'good', mastery: 0.5, lastSeenAt: now - 10 * DAY }, now)).toBeGreaterThan(restWeight({ lastGrade: 'good', mastery: 0.5, lastSeenAt: now - DAY }, now));
    const order = weightedOrder(['a', 'b', 'c'], () => 1, seededRand('t'));
    expect([...order].sort()).toEqual(['a', 'b', 'c']);
  });

  it('takes new words round-robin from the lists', () => {
    expect(roundRobin(['b1', 'b2', 'b3', 'a1', 'a2', 'c1'], (x) => x[0])).toEqual(['b1', 'a1', 'c1', 'b2', 'a2', 'b3']);
  });

});

describe('exam scheduling', () => {
  it('caps intervals at half the remaining days', () => {
    expect([8, 4, 2, 1, 0, -3].map(examCapDays)).toEqual([4, 2, 1, 1, null, null]);
  });

  it('makes a word due again well before the exam, never later than normal', () => {
    const reviewed = Date.UTC(2026, 11, 3, 16); // Thursday, exam on Friday next week (8 days)
    const normal = reviewed + 30 * DAY;
    const capped = examDueAt(normal, reviewed, '2026-12-11');
    expect(new Date(capped).toISOString()).toBe('2026-12-07T03:00:00.000Z');
    expect(examDueAt(reviewed + DAY, reviewed, '2026-12-11')).toBe(reviewed + DAY);
    expect(examDueAt(normal, null, '2026-12-11')).toBe(normal);
    // On the exam day itself nothing is capped.
    expect(examDueAt(normal, Date.UTC(2026, 11, 11, 6), '2026-12-11')).toBe(normal);
  });

  it('reviews each exam word several times before the exam', () => {
    let t = Date.UTC(2026, 11, 3, 16);
    const days: string[] = [];
    while (berlinDate(t) <= '2026-12-11') {
      days.push(berlinDate(t));
      t = examDueAt(t + 60 * DAY, t, '2026-12-11') + 8 * 3600 * 1000;
    }
    expect(days).toEqual(['2026-12-03', '2026-12-07', '2026-12-09', '2026-12-10', '2026-12-11']);
  });
});

describe('exam readiness', () => {
  // Right answers by days: 'secure' = right on 2 later days than the day the word was met, 'almost' = on 1, 'met' = only that day.
  const P = { secure: { last: 'good', goodDays: 2 }, almost: { last: 'good', goodDays: 1 }, met: { last: 'good', goodDays: 0 } } as const;
  const items = (grades: (keyof typeof P | 'again' | 'hard' | null)[]): ExamItemState[] =>
    grades.map((g, i) => ({
      vocabId: `v${i}`,
      direction: 'to_native',
      introDay: g ? '2026-12-01' : null,
      lastGoodDay: null,
      ...(g === null ? { last: null, goodDays: 0 } : g === 'again' || g === 'hard' ? { last: g, goodDays: 1 } : P[g]),
    }));

  it('praises when every word sits', () => {
    const r = examReadiness(items(Array(23).fill('secure')), '2026-12-11', 5);
    expect(r).toMatchObject({ total: 23, secure: 23, level: 'ready', ratio: 1 });
    expect(r.message).toBe('Super vorbereitet! Alle 23 Wörter hattest du zuletzt richtig.');
  });

  it('counts words right on one later day as "fast sicher"', () => {
    const r = examReadiness(items(['almost', 'almost']), '2026-12-11', 5);
    expect(r).toMatchObject({ secure: 0, almost: 2, level: 'ready' });
    expect(r.message).toContain('Eine kurze Runde vor dem Test');
  });

  it('never counts a word right only on the day it was met as known (audit §2.1)', () => {
    const r = examReadiness(items(Array(8).fill('met')), '2026-12-08', 2);
    expect(r).toMatchObject({ secure: 0, almost: 0, shaky: 8, level: 'work' });
    expect(r.message).not.toContain('Super vorbereitet');
  });

  it('says "fast geschafft" with a few problem words', () => {
    const r = examReadiness(items([...Array(18).fill('secure'), 'again', 'again', 'hard', null, null]), '2026-12-11', 5);
    expect(r).toMatchObject({ shaky: 3, unseen: 2, level: 'almost' });
    expect(r.message).toBe('Fast geschafft. Bei 5 Wörtern hakt es noch – übe sie heute noch einmal.');
  });

  it('asks for daily rounds with many open words', () => {
    const r = examReadiness(items(['secure', 'again', 'again', 'again', 'secure', 'again']), '2026-12-11', 3);
    expect(r.level).toBe('work');
    expect(r.message).toBe('4 Wörter sitzen noch nicht. Bis Freitag sind es noch 3 Tage – übe am besten jeden Tag eine Runde.');
    expect(examReadiness(items(['again', 'again', 'again', 'secure']), '2026-12-07', 1).message).toContain('Der Test ist schon morgen');
  });

  it('nudges to start when nothing was practised', () => {
    const r = examReadiness(items([null, null, null]), '2026-12-11', 5);
    expect(r.level).toBe('start');
    expect(r.message).toBe('Du hast noch keins der 3 Wörter geübt. Bis Freitag sind es noch 5 Tage – fang am besten gleich heute an!');
  });

  it('counts a word once over both directions and reports past exams', () => {
    const [sec, again] = items(['secure', 'again']);
    const both: ExamItemState[] = [
      { ...sec, vocabId: 'a', direction: 'to_native' },
      { ...again, vocabId: 'a', direction: 'to_foreign' },
      { ...sec, vocabId: 'b', direction: 'to_native' },
    ];
    expect(examReadiness(both, '2026-12-11', 2)).toMatchObject({ total: 2, secure: 1, shaky: 1 });
    expect(examReadiness(both, '2026-12-01', null).message).toBe('Zum Test saßen 1 von 2 Wörtern, bei 1 Wort hakte es.');
    expect(examReadiness([], '2026-12-11', 2).level).toBe('empty');
  });
});

describe('exam words per round and coverage', () => {
  it('test words dominate in the 7 days before the test', () => {
    expect(examWordsPerRound(10, 10)).toBe(2);
    expect(examWordsPerRound(5, 10)).toBe(6);
    expect(examWordsPerRound(2, 10)).toBe(7);
    expect(examWordsPerRound(1, 10)).toBe(8);
    expect(examWordsPerRound(-1, 10)).toBe(0);
  });
  it('warns when the new test words cannot be introduced in time (10 a day, done 3 days before)', () => {
    expect(examCoverage(12, 6).fits).toBe(true);
    expect(examCoverage(40, 5).fits).toBe(false);
    expect(examCoverage(0, 1).fits).toBe(true);
    // Less than 4 days alone is no reason: 3 days before, 10 words still fit.
    expect(examCoverage(10, 3).fits).toBe(true);
    expect(examCoverage(11, 3).fits).toBe(false);
    expect(examCoverage(20, 4).fits).toBe(true);
    expect(examCoverage(1, 2).fits).toBe(false);
  });
});

describe('today\'s to-dos', () => {
  const lang = (code: string, o: Partial<TodoLangInput> = {}): TodoLangInput => ({
    lang: code,
    name: code === 'fr' ? 'Französisch' : code === 'en' ? 'Englisch' : code,
    words: 20,
    known: 10,
    due: 0,
    mcOpen: 5,
    lastPracticedAt: T - DAY,
    ...o,
  });

  it('per language: always a written test, an oral round and a multiple-choice round', () => {
    const items = buildTodos({ langs: [lang('fr'), lang('en', { mcOpen: 0 })], exams: [], t: T });
    expect(items.map((i) => i.key)).toEqual(['fr:written', 'fr:oral', 'fr:mc', 'en:written', 'en:oral', 'en:mc']);
    expect(items.find((i) => i.key === 'en:mc')?.hint).toContain('Bekannte Wörter wiederholen');
    expect(items.find((i) => i.key === 'fr:written')?.path).toBe('test?lang=fr');
    expect(items.find((i) => i.key === 'fr:oral')?.path).toBe('lernen?lang=fr&modus=muendlich');
  });

  it('all three also with few or no known words (Jesse: English learned in the old flow); oral only with a voice; nothing without words', () => {
    expect(buildTodos({ langs: [lang('fr', { known: 4 })], exams: [], t: T }).map((i) => i.style)).toEqual(['written', 'oral', 'mc']);
    expect(buildTodos({ langs: [lang('fr', { known: 0, words: 2, mcOpen: 2 })], exams: [], t: T }).map((i) => i.style)).toEqual(['written', 'oral', 'mc']);
    expect(buildTodos({ langs: [lang('fr', { known: 0, words: 0, mcOpen: 0 })], exams: [], t: T })).toEqual([]);
    expect(buildTodos({ langs: [lang('la')], exams: [], t: T, oralLang: (l) => l !== 'la' }).map((i) => i.style)).toEqual(['written', 'mc']);
  });

  it('exam languages first and marked; on the test day the to-dos are optional', () => {
    const exam = { id: 'e', name: 'Unit 3', date: '2026-12-11', daysLeft: 5, langs: ['en'] };
    const items = buildTodos({ langs: [lang('fr'), lang('en')], exams: [exam], t: T });
    expect(items[0]).toMatchObject({ lang: 'en', tag: 'Test am Freitag!' });
    const testDay = buildTodos({ langs: [lang('fr'), lang('en')], exams: [{ ...exam, date: '2026-12-06', daysLeft: 0 }], t: T });
    expect(testDay.filter((i) => i.lang === 'en').every((i) => i.optional)).toBe(true);
    expect(testDay.filter((i) => i.lang === 'fr').some((i) => i.optional)).toBe(false);
  });

  it('checks items off and moves them down; the day is done when every required item is', () => {
    const items = buildTodos({ langs: [lang('fr')], exams: [], t: T, done: new Set([doneKey('fr', 'written')]) });
    expect(items.map((i) => [i.key, i.done])).toEqual([['fr:oral', false], ['fr:mc', false], ['fr:written', true]]);
    expect(allTodosDone(['fr:written', 'fr:oral'], new Set(['fr:written']))).toBe(false);
    expect(allTodosDone(['fr:written'], new Set(['fr:written']))).toBe(true);
    expect(allTodosDone([], new Set())).toBe(false);
  });
});
