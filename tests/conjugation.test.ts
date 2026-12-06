import { describe, expect, it } from 'vitest';
import {
  buildConjTasks,
  checkForms,
  type ConjVerbInput,
  conjKey,
  defaultCue,
  normalizeTense,
  parseConjKey,
  roundTasks,
  rowOfPronoun,
  splitPronoun,
  TABLE_WEIGHT,
  thirdPersonS,
} from '../src/lib/conjugation';

describe('keys and pronouns', () => {
  it('builds and parses form keys', () => {
    expect(conjKey('present', '1p')).toBe('conj:present:1p');
    expect(parseConjKey('conj:passe_compose:neg_3s')).toEqual({ tense: 'passe_compose', row: 'neg_3s' });
    expect(parseConjKey('to_native')).toBeNull();
  });

  it('normalises tense names', () => {
    expect(normalizeTense('Présent')).toBe('present');
    expect(normalizeTense('simple past')).toBe('past');
    expect(normalizeTense('passé composé')).toBe('passe_compose');
    expect(normalizeTense('???')).toBeNull();
  });

  it('splits pronoun and verb, finds rows and cues', () => {
    expect(splitPronoun("j'ai", 'fr')).toEqual({ pronoun: "j'", verb: 'ai' });
    expect(splitPronoun('il/elle/on est', 'fr')).toEqual({ pronoun: 'il/elle/on', verb: 'est' });
    expect(splitPronoun("he's got", 'en')).toEqual({ pronoun: 'he', verb: "'s got" });
    expect(rowOfPronoun('nous sommes', 'fr')).toBe('1p');
    expect(rowOfPronoun('ils/elles sont', 'fr')).toBe('3p');
    expect(rowOfPronoun('you are', 'en')).toBe('2s');
    expect(rowOfPronoun('you are', 'en', new Set(['2s']))).toBe('2p');
    expect(rowOfPronoun('I/you/we/they play', 'en')).toBeNull();
    expect(defaultCue("j'habite", 'fr')).toBe('je');
    expect(defaultCue('he/she/it has got', 'en')).toBe('he/she/it');
  });
});

describe('rule checker and check table', () => {
  const fr = (inf: string, ...texts: string[]) =>
    checkForms('fr', inf, 'present', texts.map((text, i) => ({ row: ['1s', '2s', '3s', '1p', '2p', '3p'][i], text })));

  it('accepts correct irregular verbs from the table', () => {
    expect(fr('être', 'je suis', 'tu es', 'il/elle/on est', 'nous sommes', 'vous êtes', 'ils/elles sont')).toEqual([]);
    expect(fr('avoir', "j'ai", 'tu as', 'il a', 'nous avons', 'vous avez', 'ils ont')).toEqual([]);
    expect(fr('aller', 'je vais', 'tu vas', 'il va', 'nous allons', 'vous allez', 'ils vont')).toEqual([]);
    expect(fr('faire', 'je fais', 'tu fais', 'il fait', 'nous faisons', 'vous faites', 'ils font')).toEqual([]);
  });

  it('warns about mistakes, also in irregular verbs and accents', () => {
    const w = fr('être', 'je suis', 'tu es', 'il est', 'nous sommes', 'vous etes', 'ils sont');
    expect(w).toEqual([{ row: '2p', given: 'vous etes', expected: 'êtes', by: 'Prüftabelle' }]);
    expect(fr('faire', 'je fais', 'tu fais', 'il fait', 'nous faisons', 'vous faisez', 'ils font').map((x) => x.row)).toEqual(['2p']);
  });

  it('checks regular -er verbs incl. -ger/-cer', () => {
    expect(fr('parler', 'je parle', 'tu parles', 'il parle', 'nous parlons', 'vous parlez', 'ils parlent')).toEqual([]);
    expect(fr('habiter', "j'habite")).toEqual([]);
    expect(fr('manger', 'je mange', 'tu manges', 'il mange', 'nous mangons')).toEqual([{ row: '1p', given: 'nous mangons', expected: 'mangeons', by: 'Regel' }]);
    expect(fr('commencer', 'je commence', 'tu commences', 'il commence', 'nous commençons')).toEqual([]);
    expect(fr('parler', 'je parles').map((x) => x.expected)).toEqual(['parle']);
  });

  it('checks English to be, have got and the 3rd person -s', () => {
    const en = (inf: string, rows: [string, string][]) => checkForms('en', inf, 'present', rows.map(([row, text]) => ({ row, text })));
    expect(en('to be', [['1s', "I am / I'm"], ['3s', 'he/she/it is'], ['3p', 'they are']])).toEqual([]);
    expect(en('to be', [['3s', 'he are']])).toHaveLength(1);
    expect(en('have got', [['1s', 'I have got'], ['3s', "he/she/it has got / he's got"]])).toEqual([]);
    expect(en('have got', [['3s', 'she have got']])).toEqual([{ row: '3s', given: 'she have got', expected: 'has got', by: 'Prüftabelle' }]);
    expect(en('watch', [['3s', 'he watches'], ['1s', 'I watch']])).toEqual([]);
    expect(en('to play', [['3s', 'she play']])).toEqual([{ row: '3s', given: 'she play', expected: 'plays', by: 'Regel' }]);
    expect(en('play', [['neg_3s', "she doesn't play"]])).toEqual([]);
    expect(['play', 'watch', 'go', 'try', 'have', 'fix'].map(thirdPersonS)).toEqual(['plays', 'watches', 'goes', 'tries', 'has', 'fixes']);
  });

  it('does not check unknown tenses or languages', () => {
    expect(checkForms('fr', 'parler', 'imparfait', [{ row: '1s', text: 'je parlons' }])).toEqual([]);
    expect(checkForms('es', 'hablar', 'present', [{ row: '1s', text: 'yo hablo' }])).toEqual([]);
  });
});

describe('verb rounds', () => {
  const T = Date.UTC(2026, 11, 7, 12);
  const verb = (id: string, dueAts: (number | null)[]): ConjVerbInput => ({
    vocabId: id,
    infinitive: id,
    native: id,
    tense: 'present',
    forms: dueAts.map((dueAt, i) => ({ row: `${i + 1}s`, key: conjKey('present', `${i + 1}s`), text: `x ${i}`, cue: 'x', notes: null, dueAt })),
  });
  const past = T - 1000;
  const later = T + 86_400_000;

  it('asks a table when ≥ 3 forms are due (not-due rows as extra), else single forms', () => {
    const tasks = buildConjTasks({ verbs: [verb('a', [past, past, past, later]), verb('b', [past, later, later])], t: T, cap: 10, newPairsBudget: 2 });
    expect(tasks.map((t) => `${t.type}:${t.vocabId}`)).toEqual(['table:a', 'single:b']);
    const table = tasks[0];
    expect(table.type === 'table' && table.forms.map((f) => f.mode)).toEqual(['learn', 'learn', 'learn', 'extra']);
    expect(roundTasks(tasks)).toBe(TABLE_WEIGHT + 1);
  });

  it('introduces new verbs (intro, then the table a little later) within the daily budget and the cap', () => {
    const verbs = [verb('d1', [past]), verb('d2', [past]), verb('n1', [null, null]), verb('n2', [null]), verb('n3', [null])];
    const tasks = buildConjTasks({ verbs, t: T, cap: 10, newPairsBudget: 2 });
    expect(tasks.map((t) => `${t.type}:${t.vocabId}`)).toEqual(['single:d1', 'intro:n1', 'intro:n2', 'single:d2', 'table:n1', 'table:n2']);
    expect(roundTasks(tasks)).toBe(2 + 2 * (1 + TABLE_WEIGHT));
    // Due work comes first: with a third due form only one new verb fits.
    const crowded = buildConjTasks({ verbs: [verb('d3', [past]), ...verbs], t: T, cap: 10, newPairsBudget: 2 });
    expect(crowded.filter((t) => t.type === 'intro').map((t) => t.vocabId)).toEqual(['n1']);
    expect(buildConjTasks({ verbs, t: T, cap: 10, newPairsBudget: 0 }).filter((t) => t.type !== 'single')).toEqual([]);
  });

  it('never exceeds the cap', () => {
    const verbs = Array.from({ length: 8 }, (_, i) => verb(`v${i}`, [past, past, past]));
    const tasks = buildConjTasks({ verbs, t: T, cap: 10, newPairsBudget: 2 });
    expect(tasks).toHaveLength(3);
    expect(roundTasks(tasks)).toBe(9);
  });

  it('a form added later to a known verb counts as due', () => {
    const tasks = buildConjTasks({ verbs: [verb('a', [later, null])], t: T, cap: 10, newPairsBudget: 0 });
    expect(tasks.map((t) => t.type)).toEqual(['single']);
  });
});
