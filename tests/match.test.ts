import { describe, expect, it } from 'vitest';
import { allowedSlips, alternatives, judgeAnswer, normalize } from '../src/lib/match';

describe('answer matching', () => {
  it('ignores case, accents, articles and punctuation', () => {
    expect(normalize('The Dog!')).toBe('dog');
    expect(normalize('le café')).toBe('cafe');
    expect(normalize('der Hund (m)')).toBe('hund');
    expect(judgeAnswer(['The house.'], 'the house')).toEqual({ correct: true, exact: true });
  });

  it('accepts any listed alternative', () => {
    expect(alternatives('der Hund, der Köter / Wauwau')).toEqual(['hund', 'koter', 'wauwau']);
    expect(judgeAnswer(['Köter'], 'der Hund, der Köter')).toEqual({ correct: true, exact: true });
  });

  it('forgives a small slip (right, but not exact) and nothing more', () => {
    expect(allowedSlips(3)).toBe(0);
    expect(allowedSlips(5)).toBe(1);
    expect(allowedSlips(9)).toBe(2);
    expect(judgeAnswer(['der Hunt'], 'der Hund')).toEqual({ correct: true, exact: false });
    expect(judgeAnswer(['hous'], 'house')).toEqual({ correct: true, exact: false });
    expect(judgeAnswer(['beautyfull'], 'beautiful')).toEqual({ correct: true, exact: false });
    expect(judgeAnswer(['cat'], 'car').correct).toBe(false);
    expect(judgeAnswer(['hose'], 'house, home').correct).toBe(true);
    expect(judgeAnswer(['Katze'], 'der Hund').correct).toBe(false);
    expect(judgeAnswer(['the mouse'], 'the house').correct).toBe(true); // one letter: a slip, the kid sees the spelling
    expect(judgeAnswer(['the horse'], 'the house').correct).toBe(true);
    expect(judgeAnswer(['the garden'], 'the house').correct).toBe(false);
  });

  it('is stricter with spoken answers: a recogniser writes real words', () => {
    expect(allowedSlips(5, true)).toBe(0);
    expect(judgeAnswer(['the mouse'], 'the house', { spoken: true }).correct).toBe(false);
    expect(judgeAnswer(['Hunt'], 'der Hund', { spoken: true }).correct).toBe(false);
    expect(judgeAnswer(['grenouilles'], 'la grenouille', { spoken: true })).toEqual({ correct: true, exact: false });
    expect(judgeAnswer(['The house.'], 'the house', { spoken: true })).toEqual({ correct: true, exact: true });
  });

  it('accepts an answer said inside a longer sentence', () => {
    expect(judgeAnswer(['ich glaube Hund'], 'der Hund')).toEqual({ correct: true, exact: false });
  });

  it('uses the best of several readings and rejects empty ones', () => {
    expect(judgeAnswer(['hunt', 'Hund'], 'der Hund')).toEqual({ correct: true, exact: true });
    expect(judgeAnswer(['', 'the'], 'der Hund').correct).toBe(false);
  });
});
