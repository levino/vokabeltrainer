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
  PRODUCTIVE_SHARE,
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

describe('pickByShare', () => {
  it('takes about 75 % productive cards, interleaved, keeping each queue in order', () => {
    const cards = [...Array.from({ length: 20 }, (_, i) => card(`f${i}`, 'to_foreign')), ...Array.from({ length: 20 }, (_, i) => card(`n${i}`, 'to_native'))];
    const out = pickByShare(cards, 20);
    expect(out).toHaveLength(20);
    expect(share(out)).toBeCloseTo(PRODUCTIVE_SHARE, 1);
    const f = out.filter((c) => c.direction === 'to_foreign').map((c) => c.vocabId);
    expect(f).toEqual(f.slice().sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
    // Interleaved, not blocked: a receptive card within the first five.
    expect(out.slice(0, 5).some((c) => c.direction === 'to_native')).toBe(true);
  });

  it('fills up from the other direction when one runs out', () => {
    const out = pickByShare([card('a', 'to_native'), card('b', 'to_native'), card('c', 'to_foreign')], 3);
    expect(out).toHaveLength(3);
  });
});

describe('mixDirections', () => {
  it('asks a new word receptively first and productively later in the same round, at least INTRO_GAP cards apart', () => {
    const cards: DirCard[] = [];
    for (const w of ['a', 'b', 'c', 'd']) cards.push(card(w, 'to_native', true), card(w, 'to_foreign', true));
    for (let i = 0; i < 12; i++) cards.push(card(`due${i}`, 'to_foreign'));
    const out = mixDirections(cards);
    expect(out).toHaveLength(cards.length);
    for (const w of ['a', 'b', 'c', 'd']) {
      const rec = out.findIndex((c) => c.vocabId === w && c.direction === 'to_native');
      const prod = out.findIndex((c) => c.vocabId === w && c.direction === 'to_foreign');
      expect(rec).toBeGreaterThanOrEqual(0);
      expect(prod - rec).toBeGreaterThan(INTRO_GAP);
    }
  });

  it('mixes the directions instead of blocking them', () => {
    const cards = [...Array.from({ length: 9 }, (_, i) => card(`f${i}`, 'to_foreign')), ...Array.from({ length: 3 }, (_, i) => card(`n${i}`, 'to_native'))];
    const out = mixDirections(cards);
    const firstHalf = out.slice(0, 6);
    expect(firstHalf.some((c) => c.direction === 'to_native')).toBe(true);
    expect(firstHalf.some((c) => c.direction === 'to_foreign')).toBe(true);
  });

  it('still puts the productive card last in a round too short for the gap', () => {
    const out = mixDirections([card('a', 'to_foreign', true), card('a', 'to_native', true)]);
    expect(dirs(out)).toEqual(['a<', 'a>']);
  });

  it('keeps the order with a single direction', () => {
    const cards = [card('a', 'to_foreign'), card('b', 'to_foreign'), card('c', 'to_foreign')];
    expect(dirs(mixDirections(cards, 1))).toEqual(['a>', 'b>', 'c>']);
  });
});

describe('withIntros', () => {
  const intro = (c: DirCard): DirCard => ({ ...c, direction: 'to_native' });

  it('introduces a never-seen word receptively before it is asked productively', () => {
    const out = withIntros([card('new', 'to_foreign', true), card('old', 'to_foreign')], () => false, intro);
    expect(dirs(out)).toEqual(['new<', 'new>', 'old>']);
    expect(out[0].intro).toBe(true);
  });

  it('skips words already met receptively or with a receptive card in the round', () => {
    expect(withIntros([card('a', 'to_foreign', true)], () => true, intro)).toHaveLength(1);
    expect(withIntros([card('a', 'to_native', true), card('a', 'to_foreign', true)], () => false, intro)).toHaveLength(2);
  });
});
