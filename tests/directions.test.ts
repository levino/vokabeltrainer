import { describe, expect, it } from 'vitest';
import {
  choicesFor,
  type DirCard,
  type Direction,
  directionLabel,
  directionParam,
  DIRECTION_PARAM,
  effectiveChoice,
  INTRO_GAP,
  mixDirections,
  pickByShare,
  pickLanguage,
  ORAL_PRODUCTIVE_SHARE,
  productiveShare,
  receptiveSlots,
  withIntros,
} from '../src/lib/directions';

const card = (vocabId: string, direction: Direction, isNew = false): DirCard => ({ vocabId, direction, isNew });
const dirs = (cs: DirCard[]) => cs.map((c) => `${c.vocabId}${c.direction === 'to_foreign' ? '>' : '<'}`);
const share = (cs: DirCard[]) => cs.filter((c) => c.direction === 'to_foreign').length / cs.length;

describe('direction choice', () => {
  it('offers "Gemischt" only when the lists allow both directions', () => {
    expect(choicesFor(new Set<Direction>(['to_native', 'to_foreign']))).toEqual(['mixed', 'to_foreign', 'to_native']);
    expect(choicesFor(new Set<Direction>(['to_native']))).toEqual(['to_native']);
  });

  it('falls back to mixed when the wanted direction is not allowed', () => {
    expect(effectiveChoice('to_foreign', new Set<Direction>(['to_native', 'to_foreign']))).toBe('to_foreign');
    expect(effectiveChoice('to_foreign', new Set<Direction>(['to_native']))).toBe('mixed');
    expect(effectiveChoice(null, new Set<Direction>(['to_native', 'to_foreign']))).toBe('mixed');
  });

  it('labels and query parameters', () => {
    expect(directionLabel('mixed', 'Deutsch', 'Französisch')).toBe('Gemischt');
    expect(directionLabel('to_foreign', 'Deutsch', 'Französisch')).toBe('Deutsch → Französisch');
    expect(directionLabel('to_native', 'Deutsch', 'Französisch')).toBe('Französisch → Deutsch');
    for (const c of ['mixed', 'to_foreign', 'to_native'] as const) expect(DIRECTION_PARAM[directionParam(c)]).toBe(c);
  });

  it('one language per round', () => {
    expect(pickLanguage(['fr', 'en'], 'en')).toBe('en');
    expect(pickLanguage(['fr', 'en'], 'la')).toBe('fr');
    expect(pickLanguage([], null)).toBeNull();
  });
});

describe('productive share', () => {
  it('is 100 % in written rounds and 70 % in oral rounds', () => {
    expect(productiveShare('written')).toBe(1);
    expect(productiveShare(null)).toBe(1);
    expect(productiveShare('oral')).toBe(0.7);
    expect(receptiveSlots(10, 1)).toBe(0);
    expect(receptiveSlots(10, 0.7)).toBe(3);
  });
});

describe('pickByShare', () => {
  it('enforces the share at selection: excess receptive cards wait, interleaved, each queue in order', () => {
    const cards = [...Array.from({ length: 20 }, (_, i) => card(`f${i}`, 'to_foreign')), ...Array.from({ length: 20 }, (_, i) => card(`n${i}`, 'to_native'))];
    const out = pickByShare(cards, 10, ORAL_PRODUCTIVE_SHARE);
    expect(out).toHaveLength(10);
    expect(share(out)).toBeCloseTo(0.7, 5);
    const f = out.filter((c) => c.direction === 'to_foreign').map((c) => c.vocabId);
    expect(f).toEqual(f.slice().sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
    // Interleaved, not blocked: a receptive card within the first five.
    expect(out.slice(0, 5).some((c) => c.direction === 'to_native')).toBe(true);
    // Written: no receptive card at all, even if only receptive ones are due.
    expect(pickByShare(cards.filter((c) => c.direction === 'to_native'), 10, 1)).toHaveLength(0);
  });

  it('makes up missing receptive cards with productive ones, never the other way round', () => {
    expect(pickByShare([card('a', 'to_native'), card('b', 'to_native'), card('c', 'to_foreign')], 3, 0.7)).toHaveLength(2);
    expect(pickByShare([card('a', 'to_native'), card('c', 'to_foreign'), card('d', 'to_foreign'), card('e', 'to_foreign')], 3, 0.7)).toHaveLength(3);
    // The kid chose foreign → native: all receptive.
    expect(pickByShare([card('a', 'to_native'), card('b', 'to_native')], 2, 0)).toHaveLength(2);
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
