import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { clipVersion, speakableText } from '../src/lib/speech';
import { updateVocabWithJobs } from '../src/lib/manage';
import { clipForFamily, speechText, withAudio } from '../src/lib/speech-texts';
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
const distractorIds = async (vocabId: string) =>
  (await db.prepare('SELECT id FROM distractors WHERE vocab_id = ? ORDER BY position').bind(vocabId).all<{ id: string }>()).results.map((r) => r.id);
/** Stores options of a word directly (what the word worker does). */
const setOptions = async (vocabId: string, texts: string[]) => {
  for (const [i, text] of texts.entries())
    await db.prepare('INSERT INTO distractors (id, vocab_id, position, text) VALUES (?, ?, ?, ?)').bind(crypto.randomUUID(), vocabId, i, text).run();
};
/** Every clip of a word: both sides, then its options. */
const clipsOf = async (familyId: string, vocabId: string) => [
  await clipForFamily(db, familyId, { vocabId, side: 'foreign' }),
  await clipForFamily(db, familyId, { vocabId, side: 'native' }),
  ...(await Promise.all((await distractorIds(vocabId)).map((id) => clipForFamily(db, familyId, { distractorId: id })))),
];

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

describe('spoken texts, computed on the fly', () => {
  it('clips read the normalised card text, exactly as the normaliser makes it; nothing is stored', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'Tricky', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, TRICKY.map(([t], i) => ({ foreign: t, native: `der/die ${i}` })));
    for (const v of added) {
      const clips = await clipsOf(fam.id, v.id);
      expect(clips.map((c) => c!.spoken)).toEqual([speakableText(v.foreign_text, 'en'), speakableText(v.native_text, 'de')]);
    }
    expect(speechText(added[0].foreign_text, 'en')).toBe("What's the matter?");
    expect((await clipsOf(fam.id, added[0].id))[1]!.spoken).toBe('der oder die 0');
    const cols = (await db.prepare('PRAGMA table_info(vocab)').all<{ name: string }>()).results.map((c) => c.name);
    expect(cols.filter((c) => c.includes('speech'))).toEqual([]);
  });

  it('gives clip URLs by word and side; the hash changes with the spoken text, not with other edits', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'URLs', foreign_lang: 'fr' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'le chien', native: 'der Hund' }, { foreign: '~', native: 'Tilde' }]);
    const [v, tilde] = added;
    const card = { vocabId: v.id };
    const first = (await withAudio(db, [card]))[0].audio;
    expect(first.prompt).toBe(clipUrl({ vocabId: v.id, side: 'native' }, await clipVersion(voiceFor('de')!, 'der Hund')));
    expect(first.answer).toBe(clipUrl({ vocabId: v.id, side: 'foreign' }, await clipVersion(voiceFor('fr')!, 'le chien')));
    expect(parseClipPath(new URL(first.answer!, 'https://x').pathname)).toEqual({ vocabId: v.id, side: 'foreign' });
    expect(first.answer).not.toContain('chien');
    await updateVocabWithJobs({ db, family: fam }, v.id, { notes: 'Notiz' });
    expect((await withAudio(db, [card]))[0].audio).toEqual(first);
    await updateVocabWithJobs({ db, family: fam }, v.id, { foreign: 'le chien (m) ' });
    expect((await withAudio(db, [card]))[0].audio).toEqual(first); // same spoken text, same clip
    await updateVocabWithJobs({ db, family: fam }, v.id, { foreign: 'le chiot' });
    const after = (await withAudio(db, [card]))[0].audio;
    expect(after.answer).not.toBe(first.answer);
    expect(after.prompt).toBe(first.prompt);
    // Nothing to read: '' (no speaker), not an error.
    expect((await withAudio(db, [{ vocabId: tilde.id }]))[0].audio.answer).toBe('');
  });

  it('multiple-choice options: stored distractors by id, other words by reference, unknown options are errors (null)', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'MC', foreign_lang: 'en' });
    const { added } = await data.addVocab(db, list, [{ foreign: 'the dog', native: 'der Hund' }, { foreign: 'the cat', native: 'die Katze' }]);
    const [dog, cat] = added;
    await setOptions(dog.id, ['the dot', 'the fog / mist']);
    const [dot, fog] = await distractorIds(dog.id);
    const cards = await withAudio(db, [
      {
        vocabId: dog.id,
        mc: ['the dog', 'the fog / mist', 'the cat', 'the cow'],
        mcRefs: [{ vocabId: dog.id, side: 'foreign' as const }, { distractorId: fog }, { vocabId: cat.id, side: 'foreign' as const }, null],
      },
    ]);
    const mc = cards[0].audio.mc!;
    expect(mc[0]).toBe(cards[0].audio.answer);
    expect(mc[1]).toBe(clipUrl({ distractorId: fog }, await clipVersion(voiceFor('en')!, 'the fog or mist')));
    expect(mc[1]).toMatch(new RegExp(`^/api/audio/d/${fog}\\?v=`));
    expect(parseClipPath(`/api/audio/d/${fog}`)).toEqual({ distractorId: fog });
    expect(mc[2]).toContain(`/api/audio/${cat.id}/foreign?v=`);
    expect(mc[3]).toBeNull();
    const clips = await clipsOf(fam.id, dog.id);
    expect(clips.map((c) => [c!.side, c!.distractorId, c!.spoken])).toEqual([
      ['foreign', null, 'the dog'],
      ['native', null, 'der Hund'],
      ['foreign', dot, 'the dot'],
      ['foreign', fog, 'the fog or mist'],
    ]);
  });

  it('a clip is only for families that see the word', async () => {
    const fam = await family();
    const other = await family();
    const list = await data.createList(db, fam.id, { name: 'Privat', foreign_lang: 'en' });
    const [v] = (await data.addVocab(db, list, [{ foreign: 'the house?', native: 'das Haus' }])).added;
    await setOptions(v.id, ['jdm. etw. geben']);
    const [d] = await distractorIds(v.id);
    expect(await clipForFamily(db, fam.id, { vocabId: v.id, side: 'foreign' })).toMatchObject({ lang: 'en', spoken: 'the house?', text: 'the house?', listId: list.id });
    expect(await clipForFamily(db, other.id, { vocabId: v.id, side: 'foreign' })).toBeNull();
    expect(await clipForFamily(db, fam.id, { distractorId: d })).toMatchObject({ lang: 'en', vocabId: v.id, distractorId: d, side: 'foreign', text: 'jdm. etw. geben' });
    expect(await clipForFamily(db, other.id, { distractorId: d })).toBeNull();
    expect(await clipForFamily(db, fam.id, { distractorId: 'nope' })).toBeNull();
    expect(await clipForFamily(db, fam.id, { vocabId: 'nope', side: 'foreign' })).toBeNull();
  });

  it('a corrected word loses its distractors (made again), its clips follow the new text', async () => {
    const fam = await family();
    const list = await data.createList(db, fam.id, { name: 'Edit', foreign_lang: 'de' });
    const [v] = (await data.addVocab(db, list, [{ foreign: 'jdm. etw. geben', native: 'jemandem etwas geben' }])).added;
    await setOptions(v.id, ['etw. nehmen']);
    expect((await clipsOf(fam.id, v.id)).map((c) => c!.spoken)).toEqual(['jemandem etwas geben', 'jemandem etwas geben', 'etwas nehmen']);
    // Another note: the options stay.
    await updateVocabWithJobs({ db, family: fam }, v.id, { notes: 'nur Notiz' });
    expect(await distractorIds(v.id)).toHaveLength(1);
    // New text: the options are made anew (here without Haiku: none).
    await updateVocabWithJobs({ db, family: fam }, v.id, { foreign: 'jdm. etw. schenken' });
    expect(await distractorIds(v.id)).toEqual([]);
    expect((await clipsOf(fam.id, v.id)).map((c) => c!.spoken)).toEqual(['jemandem etwas schenken', 'jemandem etwas geben']);
  });
});
