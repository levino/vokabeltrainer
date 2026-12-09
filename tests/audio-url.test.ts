import { describe, expect, it } from 'vitest';
import { speakableText, speechCacheKey } from '../src/lib/speech';
import { audioText, audioUrl, voiceFor } from '../src/lib/voices';

/** What the play route sees: the browser sends audioUrl(), the Worker gets
 * the raw path (request.url), audioText() decodes it. */
const viaRoute = (text: string, lang: string) => audioText(new URL(audioUrl(text, lang), 'https://vokabeln.example').pathname);

const TRICKY: [string, string][] = [
  ["What's the matter?", 'en'],
  ['Wie geht’s?', 'de'],
  ['rock & roll', 'en'],
  ['#1 hit', 'en'],
  ['der/die', 'de'],
  ['100 %', 'de'],
  ['50%3F', 'en'],
  ['%', 'de'],
  ['1 + 1 = 2', 'de'],
  ['a, b; c: d @ e $ f', 'en'],
  ['l’été', 'fr'],
  ["aujourd'hui", 'fr'],
  ['Qu’est-ce que c’est ?', 'fr'],
  ['¿Qué tal?', 'es'],
  ['Größe, Fuß, Ähre', 'de'],
  ['niño (m)', 'es'],
  ['été', 'fr'], // decomposed accents → NFC
  ['  viel   Platz  ', 'de'],
  ['你好吗？', 'zh'],
];

describe('clip URL → route → spoken text', () => {
  it.each(TRICKY)('%s (%s) arrives exactly', (text, lang) => {
    const got = viaRoute(text, lang);
    expect(got?.lang).toBe(lang);
    expect(got?.text).toBe(text.normalize('NFC').replace(/\s+/g, ' ').trim());
    // Same spoken text, hence the same R2 key as the queue (which gets the raw card text).
    expect(speakableText(got!.text, lang)).toBe(speakableText(text, lang));
  });

  it('gives route and queue the same cache key', async () => {
    const v = voiceFor('en')!;
    const text = "What's the matter?";
    expect(await speechCacheKey('azure', v, speakableText(viaRoute(text, 'en')!.text, 'en'))).toBe(
      await speechCacheKey('azure', v, speakableText(text, 'en')),
    );
  });

  it('reads a question with its question mark, never "3F"', () => {
    expect(speakableText(viaRoute("What's the matter?", 'en')!.text, 'en')).toBe("What's the matter?");
    // The old way: Astro's params are decoded with decodeURI, which keeps %3F.
    expect(decodeURI(audioUrl("What's the matter?", 'en').split('?')[0])).toContain('%3F');
  });

  it('rejects other paths and broken encoding', () => {
    expect(audioText('/api/speech')).toBeNull();
    expect(audioText('/api/audio/en')).toBeNull();
    expect(audioText('/api/audio/en/%E0%A4%A')).toBeNull();
  });
});
