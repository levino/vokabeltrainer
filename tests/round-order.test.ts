import { describe, expect, it } from 'vitest';
import { INTRO_GAP, orderRound, pickLanguage, type RoundCard, withIntros } from '../src/lib/round-order';

const card = (vocabId: string, isNew = false): RoundCard => ({ vocabId, isNew });
const meet = (w: string): RoundCard => ({ ...card(w, true), intro: true });
const ids = (cs: RoundCard[]) => cs.map((c) => `${c.vocabId}${c.intro ? '<' : '>'}`);

describe('languages', () => {
  it('one language per round', () => {
    expect(pickLanguage(['fr', 'en'], 'en')).toBe('en');
    expect(pickLanguage(['fr', 'en'], 'la')).toBe('fr');
    expect(pickLanguage([], null)).toBeNull();
  });
});

describe('orderRound', () => {
  it('puts a new word\'s "Kennenlernen" card at least INTRO_GAP cards before its question', () => {
    const cards: RoundCard[] = [];
    for (const w of ['a', 'b', 'c']) cards.push(meet(w), card(w, true));
    for (let i = 0; i < 4; i++) cards.push(card(`due${i}`));
    const out = orderRound(cards);
    expect(out).toHaveLength(cards.length);
    for (const w of ['a', 'b', 'c']) {
      const rec = out.findIndex((c) => c.vocabId === w && c.intro);
      const prod = out.findIndex((c) => c.vocabId === w && !c.intro);
      expect(rec).toBeGreaterThanOrEqual(0);
      expect(prod - rec).toBeGreaterThan(INTRO_GAP);
    }
    // Introductions are spread, not three in a row.
    expect(out.slice(0, 3).filter((c) => c.intro).length).toBeLessThan(3);
  });

  it('still puts the question last in a round too short for the gap', () => {
    expect(ids(orderRound([card('a', true), meet('a')]))).toEqual(['a<', 'a>']);
  });

  it('keeps the order without introductions', () => {
    expect(ids(orderRound([card('a'), card('b'), card('c')]))).toEqual(['a>', 'b>', 'c>']);
  });
});

describe('withIntros', () => {
  it('gives a never-seen word an ungraded "Kennenlernen" card before its question', () => {
    const out = withIntros([card('new', true), card('old')], () => false, (c) => c);
    expect(ids(out)).toEqual(['new<', 'new>', 'old>']);
    expect(out[0].intro).toBe(true);
  });

  it('skips words the kid has already met', () => {
    expect(withIntros([card('a', true)], () => true, (c) => c)).toHaveLength(1);
  });
});
