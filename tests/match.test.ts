import { describe, expect, it } from 'vitest';
import { allowedSlips, alternatives, judgeAnswer, normalize } from '../src/lib/match';

const v = (readings: string[], answer: string, o?: Parameters<typeof judgeAnswer>[2]) => judgeAnswer(readings, answer, o).verdict;

describe('answer matching (richtig / fast richtig / falsch)', () => {
  it('ignores case and punctuation; accents only make it "fast richtig"', () => {
    expect(normalize('Le Café!')).toBe('le cafe');
    expect(v(['The house.'], 'the house', { lang: 'en' })).toBe('exact');
    expect(v(['le cafe'], 'le café', { lang: 'fr' })).toBe('close');
    expect(judgeAnswer(['le cafe'], 'le café', { lang: 'fr' }).note).toMatch(/Akzente/);
  });

  it('a wrong article is wrong, a missing one "fast richtig"; English articles are optional', () => {
    expect(v(['le maison'], 'la maison', { lang: 'fr' })).toBe('wrong');
    expect(v(['maison'], 'la maison', { lang: 'fr' })).toBe('close');
    expect(v(['house'], 'the house', { lang: 'en' })).toBe('exact');
    expect(v(['go'], 'to go', { lang: 'en' })).toBe('exact');
  });

  it('separators: ";" and "/" are alternatives, "," parts that are all required (any order)', () => {
    expect(alternatives('der Hund; der Köter / Wauwau')).toEqual([['der hund'], ['der köter'], ['wauwau']]);
    expect(alternatives('to go, went, gone')).toEqual([['to go', 'went', 'gone']]);
    expect(v(['Wauwau'], 'der Hund; Wauwau', { lang: 'de' })).toBe('exact');
    expect(v(['go, went, gone'], 'to go, went, gone', { lang: 'en' })).toBe('exact');
    expect(v(['gone, went, go'], 'to go, went, gone', { lang: 'en' })).toBe('exact');
    expect(v(['go, went'], 'to go, went, gone', { lang: 'en' })).toBe('wrong');
  });

  it('a small typo is "fast richtig", another real word is wrong', () => {
    expect(allowedSlips(3)).toBe(0);
    expect(allowedSlips(5)).toBe(1);
    expect(allowedSlips(9)).toBe(2);
    expect(v(['hous'], 'house', { lang: 'en' })).toBe('close');
    expect(v(['beautyfull'], 'beautiful', { lang: 'en' })).toBe('close');
    expect(v(['cat'], 'car', { lang: 'en' })).toBe('wrong');
    expect(v(['mouse'], 'house', { lang: 'en', realWord: () => true })).toBe('wrong');
    expect(v(['the garden'], 'the house', { lang: 'en' })).toBe('wrong');
  });

  it('function-word vocabulary is compared as it is', () => {
    expect(v(['à'], 'à', { lang: 'fr' })).toBe('exact');
    expect(v(['le'], 'le', { lang: 'fr' })).toBe('exact');
    expect(v(['la'], 'le', { lang: 'fr' })).toBe('wrong');
    expect(v(['the'], 'the', { lang: 'en' })).toBe('exact');
  });

  it('is stricter with spoken answers; accents do not matter there; a sentence around the answer is fine', () => {
    expect(allowedSlips(5, true)).toBe(0);
    expect(v(['the mouse'], 'the house', { spoken: true, lang: 'en' })).toBe('wrong');
    expect(v(['le cafe'], 'le café', { spoken: true, lang: 'fr' })).toBe('exact');
    expect(v(['ich glaube Hund'], 'Hund', { spoken: true, lang: 'de' })).toBe('exact');
  });

  it('uses the best of several readings and rejects empty ones', () => {
    expect(v(['hunt', 'Hund'], 'der Hund', { lang: 'de' })).toBe('close');
    expect(v(['', 'the'], 'der Hund', { lang: 'de' })).toBe('wrong');
  });
});
