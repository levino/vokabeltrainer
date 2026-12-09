import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { clipVersion, speakableText } from '../src/lib/speech';
import { clipForFamily, clipsOfWord, fillMissingSpeechTexts, fillSpeechTexts, withAudio } from '../src/lib/speech-texts';
import { clipUrl, parseClipPath, voiceFor } from '../src/lib/voices';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

let n = 0;
const family = async () => {
  const user = await data.upsertUserFromOidc(db, { sub: `st${++n}`, name: 'Test Eltern' });
  return (await data.familyOf(db, user.id))!;
};
const row = (id: string) =>
  db.prepare('SELECT foreign_speech, native_speech FROM vocab WHERE id = ?').bind(id).first<{ foreign_speech: string | null; native_speech: string | null }>();

/** Texts that broke when the text travelled in the URL („3F“ for "?", "%2F" …). */
const TRICKY: [string, string][] = [
  ["What's the matter?", 'en'],
  ['rock & roll', 'en'],
  ['#1 hit', 'en'],
  ['50%3F', 'en'],
  ['a, b; c: d @ e $ f', 'en'],
  ['to do sth. (infml.)', 'en'],
  ['  viel   Platz  ', 'en'],
];

describe('stored spoken texts', () => {
  it('addVocab stores the normalised text of each side, exactly as the normaliser makes it', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'Tricky', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, TRICKY.map(([t], i) => ({ foreign: t, native: `der/die ${i}` })));
    for (const v of added) {
      const r = await row(v.id);
      expect(r).toEqual({ foreign_speech: speakableText(v.foreign_text, 'en'), native_speech: speakableText(v.native_text, 'de') });
    }
    expect((await row(added[0].id))!.foreign_speech).toBe("What's the matter?");
    expect((await row(added[0].id))!.native_speech).toBe('der oder die 0');
  });

  it('gives clip URLs by word and side; the hash changes with the spoken text, not with other edits', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'URLs', foreign_lang: 'fr' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'le chien', native: 'der Hund' }, { foreign: '~', native: 'Tilde' }]);
    const [v, tilde] = added;
    const card = { vocabId: v.id, direction: 'to_foreign' as const };
    const first = (await withAudio(db, [card])).cards[0].audio;
    expect(first.prompt).toBe(clipUrl({ vocabId: v.id, side: 'native' }, await clipVersion(voiceFor('de')!, 'der Hund')));
    expect(first.answer).toBe(clipUrl({ vocabId: v.id, side: 'foreign' }, await clipVersion(voiceFor('fr')!, 'le chien')));
    expect(parseClipPath(new URL(first.answer!, 'https://x').pathname)).toEqual({ vocabId: v.id, side: 'foreign' });
    expect(first.answer).not.toContain('chien');
    await data.updateVocab(db, fam.id, v.id, { notes: 'Notiz' });
    expect((await withAudio(db, [card])).cards[0].audio).toEqual(first);
    await data.updateVocab(db, fam.id, v.id, { foreign: 'le chien (m) ' });
    expect((await withAudio(db, [card])).cards[0].audio).toEqual(first); // same spoken text, same clip
    await data.updateVocab(db, fam.id, v.id, { foreign: 'le chiot' });
    const after = (await withAudio(db, [card])).cards[0].audio;
    expect(after.answer).not.toBe(first.answer);
    expect(after.prompt).toBe(first.prompt);
    // Nothing to read: '' (no speaker), not an error.
    expect((await withAudio(db, [{ vocabId: tilde.id, direction: 'to_foreign' }])).cards[0].audio.answer).toBe('');
  });

  it('multiple-choice options: stored distractors and other words by reference, unknown options are errors (null)', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'MC', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'the dog', native: 'der Hund' }, { foreign: 'the cat', native: 'die Katze' }]);
    const [dog, cat] = added;
    await data.saveDistractors(db, dog, list, { toForeign: ['the dot', 'the fog / mist'], toNative: [] }, 'parent');
    const { cards } = await withAudio(db, [
      {
        vocabId: dog.id,
        direction: 'to_foreign' as const,
        mc: ['the dog', 'the fog / mist', 'the cat', 'the cow'],
        mcRefs: [{ vocabId: dog.id, side: 'foreign' as const }, { vocabId: dog.id, side: 'foreign' as const, mc: 1 }, { vocabId: cat.id, side: 'foreign' as const }, null],
      },
    ]);
    const mc = cards[0].audio.mc!;
    expect(mc[0]).toBe(cards[0].audio.answer);
    expect(mc[1]).toBe(clipUrl({ vocabId: dog.id, side: 'foreign', mc: 1 }, await clipVersion(voiceFor('en')!, 'the fog or mist')));
    expect(mc[2]).toContain(`/api/audio/${cat.id}/foreign?v=`);
    expect(mc[3]).toBeNull();
    const clips = (await clipsOfWord(db, dog.id))!;
    expect(clips.map((c) => [c.ref.side, c.ref.mc ?? null, c.spoken])).toEqual([
      ['foreign', null, 'the dog'],
      ['native', null, 'der Hund'],
      ['foreign', 0, 'the dot'],
      ['foreign', 1, 'the fog or mist'],
    ]);
  });

  it('a clip is only for families that see the word', async () => {
    const fam = await family();
    const other = await family();
    const list = await data.createList(db, fam.id, { name: 'Privat', foreign_lang: 'en' });
    const [v] = (await data.addVocab(db, list, [{ foreign: 'the house?', native: 'das Haus' }])).added;
    expect(await clipForFamily(db, fam.id, { vocabId: v.id, side: 'foreign' })).toMatchObject({ lang: 'en', spoken: 'the house?', text: 'the house?', listId: list.id });
    expect(await clipForFamily(db, other.id, { vocabId: v.id, side: 'foreign' })).toBeNull();
    expect(await clipForFamily(db, fam.id, { vocabId: v.id, side: 'foreign', mc: 0 })).toBeNull();
    expect(await clipForFamily(db, fam.id, { vocabId: 'nope', side: 'foreign' })).toBeNull();
  });

  it('backfill: rows from before migration 0026 (NULL) are errors until filled, then filled like the normaliser', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'Alt', foreign_lang: 'de' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'jdm. etw. geben', native: 'jemandem etwas geben' }]);
    const v = added[0];
    await data.saveDistractors(db, v, list, { toForeign: ['etw. nehmen'], toNative: [] }, 'parent');
    await db.prepare('UPDATE vocab SET foreign_speech = NULL, native_speech = NULL WHERE id = ?').bind(v.id).run();
    await db.prepare('UPDATE vocab_distractors SET to_foreign_speech = NULL, to_native_speech = NULL WHERE vocab_id = ?').bind(v.id).run();
    const before = await withAudio(db, [{ vocabId: v.id, direction: 'to_foreign' }]);
    expect(before.cards[0].audio).toEqual({ prompt: null, answer: null });
    expect(before.missing).toEqual([v.id]);
    expect((await clipForFamily(db, fam.id, { vocabId: v.id, side: 'foreign' }))!.spoken).toBeNull();
    expect(await fillMissingSpeechTexts(db)).toBeGreaterThanOrEqual(2);
    expect(await row(v.id)).toEqual({ foreign_speech: 'jemandem etwas geben', native_speech: 'jemandem etwas geben' });
    expect((await clipForFamily(db, fam.id, { vocabId: v.id, side: 'foreign', mc: 0 }))!.spoken).toBe('etwas nehmen');
    expect(await fillSpeechTexts(db, { missingOnly: true })).toBe(0);
    const after = await withAudio(db, [{ vocabId: v.id, direction: 'to_foreign' }]);
    expect(after.missing).toEqual([]);
    expect(after.cards[0].audio.answer).toContain(`/api/audio/${v.id}/foreign?v=`);
  });
});
