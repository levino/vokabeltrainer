import { describe, expect, it } from 'vitest';
import { mergeProgress, photoOutcome, roundAudioUrls, syncStatusText } from '../src/lib/offline';
import { audioUrl } from '../src/lib/voices';

const p = (pos: number, attempts = pos) => ({ pos, attempts, firstTryGood: 0, missed: [], elapsedMs: 0 });

describe('offline mode', () => {
  it('goes on where the round got furthest: the page (maybe an old cached copy) or this tablet', () => {
    expect(mergeProgress(null, undefined)).toBeNull();
    expect(mergeProgress(p(3), null)).toEqual(p(3));
    expect(mergeProgress(p(3), p(5))).toEqual(p(5));
    expect(mergeProgress(p(5), p(3))).toEqual(p(5));
    expect(mergeProgress(p(4, 3), p(4, 4))).toEqual(p(4, 4));
    expect(mergeProgress(null, p(2))).toEqual(p(2));
    expect(mergeProgress(null, p(0))).toBeNull();
  });

  it('downloads every clip a round may read: prompt, answer, options – once, only with a voice', () => {
    const urls = roundAudioUrls([
      { prompt: 'der Hund', promptLang: 'de', answer: 'the dog', answerLang: 'en', mc: ['the dog', 'the cat', 'the cow', 'the pig'] },
      { prompt: 'amicus', promptLang: 'la', answer: 'der Freund', answerLang: 'de' },
    ]);
    expect(urls).toContain(audioUrl('der Hund', 'de'));
    expect(urls).toContain(audioUrl('the cat', 'en'));
    expect(urls).toContain(audioUrl('der Freund', 'de'));
    expect(urls.filter((u) => u === audioUrl('the dog', 'en'))).toHaveLength(1);
    // Latin has no Azure voice.
    expect(urls.some((u) => u.startsWith('/api/audio/la/'))).toBe(false);
    expect(urls).toHaveLength(6);
  });

  it('says what waits for the upload', () => {
    expect(syncStatusText({ answers: 0, rounds: 0, photos: 0 })).toBeNull();
    expect(syncStatusText({ answers: 3, rounds: 0, photos: 0 })).toBe('3 Antworten warten auf Upload');
    expect(syncStatusText({ answers: 1, rounds: 0, photos: 0 })).toBe('1 Antwort wartet auf Upload');
    expect(syncStatusText({ answers: 0, rounds: 0, photos: 1 })).toBe('1 Foto wartet auf Upload');
    expect(syncStatusText({ answers: 12, rounds: 1, photos: 1 })).toBe('12 Antworten, 1 Runde und 1 Foto warten auf Upload');
    expect(syncStatusText({ answers: 1, rounds: 2, photos: 0 })).toBe('1 Antwort und 2 Runden warten auf Upload');
  });

  it('keeps a photo taken offline until the server took it', () => {
    for (const s of [0, 401, 500, 502, 503]) expect(photoOutcome(s), String(s)).toBe('retry');
    for (const s of [200, 404, 409]) expect(photoOutcome(s), String(s)).toBe('done');
    // Unreadable photo, no photos left, bad request: dropped, the kid is told on the test page.
    for (const s of [400, 413, 422, 429]) expect(photoOutcome(s), String(s)).toBe('failed');
  });
});
