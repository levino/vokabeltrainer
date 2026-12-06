import { describe, expect, it } from 'vitest';
import { berlinDate, countdown, daysBetween, examCapDays, examDueAt, examIntroPace, examReadiness, examRoundKind, examWordsPerRound, isIsoDate, type ExamItemState } from '../src/lib/exam';
import { endRepeatCount, type ExamCandidate, fillPackage, newWordBudget, parsePackageSize, pickExamWords, type RestCandidate, roundCap } from '../src/lib/packages';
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
  const r = (id: string, vocabId = id): C => ({ id, vocabId, direction: 'to_native' });
  const ids = (p: { cards: { card: C; kind: string }[] }) => p.cards.map((c) => `${c.kind}:${c.card.id}`);
  const rest = (id: string, lastGrade: 'again' | 'good' | null, mastery: number, lastReviewedAt: number, card = f(id)): RestCandidate<C> => ({
    card,
    lastGrade,
    mastery,
    lastReviewedAt,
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

  it('fills due first, then new words (two tasks each), then an extra round of the weakest words', () => {
    const p = fillPackage({
      due: [f('d1'), f('d2')],
      fresh: [f('n1'), f('n2'), f('n3')],
      rest: [rest('strong', 'good', 0.9, 1), rest('wrong', 'again', 0.5, 5), rest('old', 'good', 0.2, 1), rest('newer', 'good', 0.2, 9)],
      n: 9,
      extras: true,
      share: 1,
      newBudget: 2,
      newCost: () => 2,
    });
    expect(ids(p)).toEqual(['due:d1', 'due:d2', 'new:n1', 'new:n2', 'extra:wrong', 'extra:old', 'extra:newer']);
    expect(p.extraRound).toBe(false);
  });

  it('is a pure extra round when nothing is due or new', () => {
    const p = fillPackage({ due: [], fresh: [], rest: [rest('a', 'good', 0.1, 1)], n: 10, extras: true, share: 1, newBudget: 3 });
    expect(p).toEqual({ cards: [{ card: f('a'), kind: 'extra' }], extraRound: true });
  });

  it('keeps the normal round without extras and never more cards than tasks', () => {
    const base = { due: [f('d1'), f('d2'), f('d3')], fresh: [f('n1')], rest: [rest('a', 'good', 0.1, 1)], n: 2, share: 1, newBudget: 3 };
    expect(ids(fillPackage({ ...base, extras: false }))).toEqual(['due:d1', 'due:d2']);
    expect(ids(fillPackage({ ...base, n: 4, extras: false, newCost: () => 2 }))).toEqual(['due:d1', 'due:d2', 'due:d3']);
    expect(ids(fillPackage({ ...base, n: 5, extras: false, newCost: () => 2 }))).toEqual(['due:d1', 'due:d2', 'due:d3', 'new:n1']);
  });

  it('enforces the receptive share at selection: excess receptive due cards wait, also in extras', () => {
    const due = [r('r1'), r('r2'), r('r3'), r('r4'), f('f1')];
    const written = fillPackage({ due, fresh: [], rest: [rest('x', 'again', 0, 1, r('x')), rest('y', 'good', 0.5, 1)], n: 10, extras: true, share: 1, newBudget: 0 });
    expect(ids(written)).toEqual(['due:f1', 'extra:y']);
    const oral = fillPackage({ due, fresh: [], freshKnown: [r('k1')], rest: [], n: 10, extras: true, share: 0.7, newBudget: 0 });
    expect(oral.cards.filter((c) => c.card.direction === 'to_native')).toHaveLength(3);
  });

  it('never repeats a word as extra; fills with more new words instead (or ends early)', () => {
    const p = fillPackage({
      due: [],
      fresh: [f('n1'), f('n2'), f('n3'), f('n4')],
      freshKnown: [f('a>', 'a'), f('b>', 'b'), f('c>', 'c')],
      rest: [rest('a<', 'again', 0, 1, r('a<', 'a')), rest('b<', 'good', 0.1, 1, r('b<', 'b')), rest('c<', 'good', 0.1, 1, r('c<', 'c'))],
      n: 10,
      extras: true,
      share: 1,
      newBudget: 2,
      newCost: () => 2,
      overflowNew: true,
    });
    // 3 known words + 2 new words (budget) + 1 more new word instead of the same words as extras.
    expect(ids(p)).toEqual(['new:a>', 'new:b>', 'new:c>', 'new:n1', 'new:n2', 'new:n3']);
    const words = p.cards.map((c) => c.card.vocabId);
    expect(new Set(words).size).toBe(words.length);
  });

  it('limits new words per round only (no daily limit): 3, 4 when the kid asks for more, none just before a test', () => {
    expect(newWordBudget({})).toBe(3);
    expect(newWordBudget({ more: true })).toBe(4);
    expect(newWordBudget({ examSoon: true })).toBe(0);
    expect(newWordBudget({ examSoon: true, more: true })).toBe(0);
  });

  it('front-loads test words: all introduced 3 days before the test, faster when added late', () => {
    expect(examIntroPace(0, 10)).toBe(0);
    expect(examIntroPace(14, 10)).toBe(1); // 2 a day over 7 days, 1 per round
    expect(examIntroPace(20, 5)).toBe(5); // 10 a day over 2 days
    expect(examIntroPace(8, 3)).toBe(4); // already at the deadline: all now
    expect(examIntroPace(8, 1, 1)).toBe(8);
  });

  it('picks test words due → new → longest unpractised, once each, within the tasks', () => {
    const c = (id: string, o: Partial<ExamCandidate<string>>): ExamCandidate<string> => ({ card: id, due: false, dueAt: Infinity, isNew: false, lastReviewedAt: 5, cost: 1, ...o });
    const cands = [
      c('old', { lastReviewedAt: 1 }),
      c('recent', { lastReviewedAt: 9 }),
      c('new1', { isNew: true, lastReviewedAt: null, cost: 2 }),
      c('due2', { due: true, dueAt: 20 }),
      c('due1', { due: true, dueAt: 10 }),
      c('new2', { isNew: true, lastReviewedAt: null, cost: 2 }),
    ];
    expect(pickExamWords(cands, 5, 10).map((x) => x.card)).toEqual(['due1', 'due2', 'new1', 'new2', 'old']);
    expect(pickExamWords(cands, 5, 5).map((x) => x.card)).toEqual(['due1', 'due2', 'new1', 'old']);
    expect(pickExamWords(cands, 2, 10).map((x) => x.card)).toEqual(['due1', 'due2']);
    // Front-loading: new words first.
    expect(pickExamWords(cands, 3, 10, 2).map((x) => x.card)).toEqual(['new1', 'new2', 'due1']);
  });

  it('mixes test words by days left (Testmischung)', () => {
    expect([30, 8, 7, 4, 3, 2, 1].map((d) => examWordsPerRound(d, 10))).toEqual([2, 2, 5, 5, 6, 6, 7]);
    expect(examWordsPerRound(5, 20)).toBe(10);
    expect(examWordsPerRound(0, 10)).toBe(Infinity);
    expect(examRoundKind(1, 'written')).toBe('probe');
    expect(examRoundKind(1, 'oral')).toBe('mix');
    expect(examRoundKind(0, 'oral')).toBe('warmup');
    expect(examRoundKind(5, 'written')).toBe('mix');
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
  const items = (grades: (string | null)[], recall: number | null = null): ExamItemState[] =>
    grades.map((g, i) => ({ vocabId: `v${i}`, direction: 'to_native', last: g as ExamItemState['last'], recall }));

  it('praises when every word was right last time', () => {
    const r = examReadiness(items(Array(23).fill('good')), '2026-12-11', 5);
    expect(r).toMatchObject({ total: 23, secure: 23, level: 'ready', ratio: 1 });
    expect(r.message).toBe('Super vorbereitet! Alle 23 Wörter hattest du zuletzt richtig.');
  });

  it('counts right words that will fade by the exam as "fast sicher"', () => {
    const r = examReadiness(items(['good', 'good'], 0.7), '2026-12-11', 5);
    expect(r).toMatchObject({ secure: 0, almost: 2, level: 'ready' });
    expect(r.message).toContain('Eine kurze Runde vor dem Test');
  });

  it('says "fast geschafft" with a few problem words', () => {
    const r = examReadiness(items([...Array(18).fill('good'), 'again', 'again', 'hard', null, null]), '2026-12-11', 5);
    expect(r).toMatchObject({ shaky: 3, unseen: 2, level: 'almost' });
    expect(r.message).toBe('Fast geschafft. Bei 5 Wörtern hakt es noch – übe sie heute noch einmal.');
  });

  it('asks for daily rounds with many mistakes', () => {
    const r = examReadiness(items(['good', 'again', 'again', 'again', 'good', 'again']), '2026-12-11', 3);
    expect(r.level).toBe('work');
    expect(r.message).toBe('Da sind noch ziemlich viele Fehler drin. Bis Freitag sind es noch 3 Tage – übe am besten jeden Tag eine Runde.');
    expect(examReadiness(items(['again', 'again', 'again', 'good']), '2026-12-07', 1).message).toContain('Der Test ist schon morgen');
  });

  it('nudges to start when nothing was practised', () => {
    const r = examReadiness(items([null, null, null]), '2026-12-11', 5);
    expect(r.level).toBe('start');
    expect(r.message).toBe('Du hast noch keins der 3 Wörter geübt. Bis Freitag sind es noch 5 Tage – fang am besten gleich heute an!');
  });

  it('counts a word once over both directions and reports past exams', () => {
    const both: ExamItemState[] = [
      { vocabId: 'a', direction: 'to_native', last: 'good' },
      { vocabId: 'a', direction: 'to_foreign', last: 'again' },
      { vocabId: 'b', direction: 'to_native', last: 'good' },
    ];
    expect(examReadiness(both, '2026-12-11', 2)).toMatchObject({ total: 2, secure: 1, shaky: 1 });
    expect(examReadiness(both, '2026-12-01', null).message).toBe('Zum Test saßen 1 von 2 Wörtern, bei 1 Wort hakte es.');
    expect(examReadiness([], '2026-12-11', 2).level).toBe('empty');
  });
});

describe('today\'s to-dos', () => {
  const lang = (code: string, o: Partial<TodoLangInput> = {}): TodoLangInput => ({
    lang: code,
    name: code === 'fr' ? 'Französisch' : code === 'en' ? 'Englisch' : code,
    cards: 10,
    due: 0,
    fresh: 5,
    lastPracticedAt: T - DAY,
    ...o,
  });
  const none = new Set<string>();

  it('asks for every language in both styles, exam languages first and marked', () => {
    const items = buildTodos({
      langs: [lang('fr'), lang('en', { due: 3 })],
      exams: [{ id: 'e1', name: 'Unit 3', date: '2026-12-11', daysLeft: 5, langs: ['en'] }],
      done: none,
      sessionSize: 20,
      t: T,
    });
    expect(items[0].hint).toBe('10 Testwörter + 10 aus deinem Wortschatz');
    expect(items.map((i) => [i.title, i.tag, i.params])).toEqual([
      ['Englisch mündlich', 'Test am Freitag!', { lang: 'en', modus: 'muendlich', exam: 'e1', n: 20 }],
      ['Englisch schriftlich', 'Test am Freitag!', { lang: 'en', modus: 'schriftlich', exam: 'e1', n: 20 }],
      ['Französisch mündlich', null, { lang: 'fr', modus: 'muendlich', n: 20 }],
      ['Französisch schriftlich', null, { lang: 'fr', modus: 'schriftlich', n: 20 }],
    ]);
    expect(items.map((i) => i.key)).toEqual(['en:oral', 'en:written', 'fr:oral', 'fr:written']);
  });

  it('counts a language with several lists once (one input per language)', () => {
    const items = buildTodos({ langs: [lang('fr', { cards: 40 })], exams: [], done: none, sessionSize: 20, t: T });
    expect(items).toHaveLength(2);
  });

  it('checks an item off when a round in that language and style was finished today, and moves it down', () => {
    const items = buildTodos({ langs: [lang('fr'), lang('en')], exams: [], done: new Set([doneKey('fr', 'oral')]), sessionSize: 20, t: T });
    expect(items.map((i) => `${i.key}:${i.done}`)).toEqual(['fr:written:false', 'en:oral:false', 'en:written:false', 'fr:oral:true']);
    expect(allTodosDone(items.map((i) => i.key), new Set(['fr:oral', 'fr:written', 'en:oral']))).toBe(false);
    expect(allTodosDone(items.map((i) => i.key), new Set(['fr:oral', 'fr:written', 'en:oral', 'en:written']))).toBe(true);
    expect(allTodosDone([], new Set())).toBe(false);
  });

  it('asks only for written rounds without speech recognition', () => {
    const items = buildTodos({ langs: [lang('fr')], exams: [], done: none, sessionSize: 20, t: T, oral: false });
    expect(items.map((i) => i.title)).toEqual(['Französisch schriftlich']);
  });

  it('never piles up: a long break shows one round per style and a friendly nudge', () => {
    const items = buildTodos({ langs: [lang('fr', { due: 80, lastPracticedAt: T - 5 * DAY })], exams: [], done: none, sessionSize: 20, t: T });
    expect(items).toHaveLength(2);
    expect(items[0].hint).toBe('Seit 5 Tagen nicht geübt – heute wieder dran?');
    expect(items[0].params.n).toBe(20);
    expect(JSON.stringify(items)).not.toContain('80');
  });

  it('skips empty languages, adds languages only an exam brings in, ignores past exams', () => {
    const items = buildTodos({
      langs: [lang('fr', { due: 2 }), lang('es', { cards: 0 })],
      exams: [
        { id: 'e2', name: 'Latein-Test', date: '2026-12-07', daysLeft: 1, langs: ['la'] },
        { id: 'old', name: 'vorbei', date: '2026-12-01', daysLeft: -5, langs: ['fr'] },
      ],
      done: none,
      sessionSize: 10,
      t: T,
      oral: false,
    });
    expect(items.map((i) => i.key)).toEqual(['la:written', 'fr:written']);
    expect(items[0]).toMatchObject({ tag: 'Test morgen!', title: 'Latein: Probetest auf Papier', examKind: 'probe', params: { exam: 'e2', n: 10 } });
    expect(items[1]).toMatchObject({ tag: null, hint: '2 Wörter warten auf dich.' });
  });

  it('on the test day the to-dos count as done; the warm-up is optional', () => {
    const items = buildTodos({
      langs: [lang('en')],
      exams: [{ id: 'e1', name: 'Unit 3', date: '2026-12-06', daysLeft: 0, langs: ['en'] }],
      done: none,
      sessionSize: 10,
      t: T,
    });
    expect(items.every((i) => i.done && i.examKind === 'warmup')).toBe(true);
    expect(items[0].title).toBe('Englisch mündlich: Aufwärmen');
  });
});
