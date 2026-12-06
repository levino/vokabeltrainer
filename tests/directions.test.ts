import { describe, expect, it } from 'vitest';
import { type DirCard, type Direction, INTRO_GAP, mixDirections, pickLanguage, withIntros } from '../src/lib/directions';

const card = (vocabId: string, direction: Direction, isNew = false): DirCard => ({ vocabId, direction, isNew });
const dirs = (cs: DirCard[]) => cs.map((c) => `${c.vocabId}${c.direction === 'to_foreign' ? '>' : '<'}`);
const share = (cs: DirCard[]) => cs.filter((c) => c.direction === 'to_foreign').length / cs.length;

describe('languages', () => {
  it('one language per round', () => {
    expect(pickLanguage(['fr', 'en'], 'en')).toBe('en');
    expect(pickLanguage(['fr', 'en'], 'la')).toBe('fr');
    expect(pickLanguage([], null)).toBeNull();
  });
});

describe('mixDirections', () => {
  const meet = (w: string): DirCard => ({ ...card(w, 'to_native', true), intro: true });
  it('puts a new word\'s "Kennenlernen" card at least INTRO_GAP cards before its productive question', () => {
    const cards: DirCard[] = [];
    for (const w of ['a', 'b', 'c']) cards.push(meet(w), card(w, 'to_foreign', true));
    for (let i = 0; i < 4; i++) cards.push(card(`due${i}`, 'to_foreign'));
    const out = mixDirections(cards, 1);
    expect(out).toHaveLength(cards.length);
    for (const w of ['a', 'b', 'c']) {
      const rec = out.findIndex((c) => c.vocabId === w && c.intro);
      const prod = out.findIndex((c) => c.vocabId === w && c.direction === 'to_foreign');
      expect(rec).toBeGreaterThanOrEqual(0);
      expect(prod - rec).toBeGreaterThan(INTRO_GAP);
    }
    // Introductions are spread, not three in a row.
    expect(out.slice(0, 3).filter((c) => c.intro).length).toBeLessThan(3);
  });

  it('mixes the directions instead of blocking them', () => {
    const cards = [...Array.from({ length: 7 }, (_, i) => card(`f${i}`, 'to_foreign')), ...Array.from({ length: 3 }, (_, i) => card(`n${i}`, 'to_native'))];
    const out = mixDirections(cards, 0.7);
    const firstHalf = out.slice(0, 5);
    expect(firstHalf.some((c) => c.direction === 'to_native')).toBe(true);
    expect(firstHalf.some((c) => c.direction === 'to_foreign')).toBe(true);
  });

  it('still puts the productive card last in a round too short for the gap', () => {
    const out = mixDirections([card('a', 'to_foreign', true), meet('a')], 1);
    expect(dirs(out)).toEqual(['a<', 'a>']);
  });

  it('keeps the order with a single direction', () => {
    const cards = [card('a', 'to_foreign'), card('b', 'to_foreign'), card('c', 'to_foreign')];
    expect(dirs(mixDirections(cards, 1))).toEqual(['a>', 'b>', 'c>']);
  });
});

describe('withIntros', () => {
  const intro = (c: DirCard): DirCard => ({ ...c, direction: 'to_native' });

  it('gives a never-seen word an ungraded "Kennenlernen" card before its productive question', () => {
    const out = withIntros([card('new', 'to_foreign', true), card('old', 'to_foreign')], () => false, intro);
    expect(dirs(out)).toEqual(['new<', 'new>', 'old>']);
    expect(out[0].intro).toBe(true);
  });

  it('skips words the kid has already met', () => {
    expect(withIntros([card('a', 'to_foreign', true)], () => true, intro)).toHaveLength(1);
    expect(withIntros([card('a', 'to_native', true)], () => false, intro)).toHaveLength(1);
  });
});
