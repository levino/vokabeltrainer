import { describe, expect, it } from 'vitest';
import { type CardRow, toCard } from '../src/lib/db';
import { speakableText, ssml } from '../src/lib/speech';
import { ttsText } from '../src/lib/tts-text';
import { voiceFor } from '../src/lib/voices';
import { pickBrowserVoice } from '../src/scripts/audio';

describe('ttsText: card text → what the voice reads', () => {
  const cases: [string, string, string][] = [
    ['laufen, rennen', 'de', 'laufen, rennen'],
    ['der/die', 'de', 'der oder die'],
    ['der / die Lehrer/in', 'de', 'der oder die Lehrer oder in'],
    ['to go; went; gone', 'en', 'to go, went, gone'],
    ['(sich) freuen', 'de', 'sich freuen'],
    ['sich (über etw.) freuen', 'de', 'sich über etwas freuen'],
    ['jdm. etw. geben', 'de', 'jemandem etwas geben'],
    ['jdn. anrufen', 'de', 'jemanden anrufen'],
    ['Etw. tun', 'de', 'etwas tun'],
    ['z. B. Hund', 'de', 'zum Beispiel Hund'],
    ['to give sb. sth.', 'en', 'to give somebody something'],
    ["sb's house", 'en', "somebody's house"],
    ['to be (AE)', 'en', 'to be'],
    ['to be', 'en', 'to be'],
    ['the house [haʊs]', 'en', 'the house'],
    ['Haus (n)', 'de', 'Haus'],
    ['Kinder (Pl.)', 'de', 'Kinder'],
    ['~ machen', 'de', 'machen'],
    ['to look forward to ~ing', 'en', 'to look forward to ing'],
    ['to be good at ...', 'en', 'to be good at'],
    ['100 %', 'de', '100 %'],
    ['% Rabatt', 'de', 'Rabatt'],
    ['rock & roll', 'en', 'rock and roll'],
    ['le/la professeur', 'fr', 'le ou la professeur'],
    ['donner qc à qn', 'fr', "donner quelque chose à quelqu'un"],
    ['ja; nein', 'la', 'ja, nein'],
    ['a/b', 'xx', 'a, b'],
    ['laufen, , rennen;', 'de', 'laufen, rennen'],
    ['  der   Hund  ', 'de', 'der Hund'],
    ['~', 'de', ''],
  ];
  for (const [input, lang, want] of cases)
    it(`${lang}: „${input}“ → „${want}“`, () => expect(ttsText(input, lang)).toBe(want));

  it('is idempotent (queue and play route agree on the R2 key)', () => {
    for (const [input, lang] of cases) expect(ttsText(ttsText(input, lang), lang)).toBe(ttsText(input, lang));
  });
  it('leaves no symbol a voice would read out', () => {
    for (const [input, lang] of cases) expect(ttsText(input, lang)).not.toMatch(/[~/;|\\[\]{}*#=<>_]|\.\.\./);
  });
  it('is what the server sends to Azure', () => {
    expect(speakableText('jdm. etw. geben', 'de')).toBe('jemandem etwas geben');
    expect(ssml(speakableText('der/die', 'de'), voiceFor('de')!)).toContain('<lang xml:lang="de-DE">der oder die</lang>');
  });
});

describe('language → voice', () => {
  it('maps codes and region variants to the voice of that language', () => {
    expect(voiceFor('de')?.locale).toBe('de-DE');
    expect(voiceFor('DE')?.locale).toBe('de-DE');
    expect(voiceFor('de-de')?.voice).toBe('de-DE-Seraphina:DragonHDLatestNeural');
    expect(voiceFor('de_AT')?.locale).toBe('de-DE');
    expect(voiceFor('en-us')?.locale).toBe('en-GB');
    expect(voiceFor('la')).toBeNull();
    expect(voiceFor('constructor')).toBeNull();
    expect(voiceFor('')).toBeNull();
  });

  const row: CardRow = {
    vocab_id: 'v', list_id: 'l', list_name: 'L', foreign_text: 'to run', native_text: 'laufen', example: null, notes: null,
    foreign_lang: 'en', native_lang: 'de', list_direction: 'to_foreign', position: 0, list_created: 0,
  };
  it('German side is read in German, foreign side in the foreign language (both directions)', () => {
    const f = toCard(row, 'to_foreign', false);
    expect([f.prompt, f.promptLang, f.answer, f.answerLang]).toEqual(['laufen', 'de', 'to run', 'en']);
    const n = toCard(row, 'to_native', true);
    expect([n.prompt, n.promptLang, n.answer, n.answerLang]).toEqual(['to run', 'en', 'laufen', 'de']);
  });

  it('browser fallback picks a voice of the locale, never another language', () => {
    const voices = [
      { lang: 'en-US', default: true, localService: true, name: 'Samantha' },
      { lang: 'de_AT', localService: true, name: 'AT' },
      { lang: 'de-DE', localService: false, name: 'DE online' },
      { lang: 'de-DE', localService: true, name: 'Anna' },
    ];
    expect(pickBrowserVoice(voices, 'de-DE')?.name).toBe('Anna');
    expect(pickBrowserVoice(voices.slice(0, 2), 'de-DE')?.name).toBe('AT');
    expect(pickBrowserVoice(voices.slice(0, 1), 'de-DE')).toBeNull();
    expect(pickBrowserVoice([], 'fr-FR')).toBeNull();
  });
});
