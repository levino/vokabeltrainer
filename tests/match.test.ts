import { describe, expect, it } from 'vitest';
import { alternatives, matchScore, normalize, verdictOf } from '../src/lib/match';

describe('speech matching', () => {
  it('ignores case, accents, articles and punctuation', () => {
    expect(normalize('The Dog!')).toBe('dog');
    expect(normalize('le café')).toBe('cafe');
    expect(normalize('der Hund (m)')).toBe('hund');
  });

  it('accepts any listed alternative', () => {
    expect(alternatives('der Hund, der Köter / Wauwau')).toEqual(['hund', 'koter', 'wauwau']);
    expect(verdictOf(matchScore(['Köter'], 'der Hund, der Köter'))).toBe('good');
  });

  it('grades near misses as hard and wrong answers as again', () => {
    expect(verdictOf(matchScore(['beautyful'], 'beautiful'))).toBe('good');
    expect(verdictOf(matchScore(['hous'], 'house'))).toBe('hard');
    expect(verdictOf(matchScore(['Katze'], 'der Hund'))).toBe('again');
  });

  it('uses the best of several recogniser alternatives', () => {
    expect(verdictOf(matchScore(['hunt', 'Hund'], 'der Hund'))).toBe('good');
  });
});
