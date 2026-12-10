import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SpeechError, speakableText, speechCacheKey } from '../src/lib/speech';
import { failureDetail, listTtsFailures, logTtsFailure, markTtsFailuresResolved, rateLimiter, resolveTtsFailure } from '../src/lib/tts-failures';
import { voiceFor } from '../src/lib/voices';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

describe('tts_failures log', () => {
  it('dedupes per language + spoken text, counts repeats and keeps the latest error', async () => {
    expect(await logTtsFailure(db, { lang: 'en', spoken: 'to do something', text: 'to do sth.', source: 'queue', error: 'busy', status: 503, attempts: 2 }, 1000)).toBe(true);
    await logTtsFailure(db, { lang: 'EN', spoken: 'to do something', text: 'to  do sth.', side: 'foreign', source: 'client', error: 'media network', attempts: 3, kidId: 'k1', vocabId: 'v1' }, 2000);
    const [r] = await listTtsFailures(db);
    // Unknown kid and word ids (from the browser) are not kept: the columns are foreign keys.
    expect(r).toMatchObject({ lang: 'en', spoken: 'to do something', text: 'to  do sth.', source: 'client', error: 'media network', status: null, attempts: 3, count: 2, first_at: 1000, last_at: 2000, student_id: null, vocab_id: null, side: null, resolved_at: null });
    expect(r.cache_key).toBe(await speechCacheKey('azure', voiceFor('en')!, speakableText('to do sth.', 'en')));
  });
  it('ignores languages without a voice and never throws', async () => {
    expect(await logTtsFailure(db, { lang: 'la', spoken: 'amare', source: 'endpoint' })).toBe(false);
    expect(await logTtsFailure(db, { lang: 'en', spoken: '', source: 'endpoint' })).toBe(false);
    expect(await logTtsFailure(null, { lang: 'en', spoken: 'x', source: 'endpoint' })).toBe(false);
  });
  it('filters, resolves and reopens', async () => {
    await logTtsFailure(db, { lang: 'fr', spoken: 'le chat', source: 'endpoint' }, 5000);
    expect((await listTtsFailures(db, { lang: 'fr' })).map((r) => r.spoken)).toEqual(['le chat']);
    expect((await listTtsFailures(db, { since: 3000 })).map((r) => r.lang)).toEqual(['fr']);
    const fr = (await listTtsFailures(db, { lang: 'fr' }))[0];
    expect(await markTtsFailuresResolved(db, [fr.id])).toBe(1);
    expect(await listTtsFailures(db, { lang: 'fr' })).toEqual([]);
    expect(await listTtsFailures(db, { lang: 'fr', status: 'resolved' })).toHaveLength(1);
    await logTtsFailure(db, { lang: 'fr', spoken: 'le chat', source: 'client' }, 6000);
    expect((await listTtsFailures(db, { lang: 'fr' }))[0]).toMatchObject({ count: 2, resolved_at: null });
    await resolveTtsFailure(db, 'fr', 'le chat');
    expect(await listTtsFailures(db, { lang: 'fr' })).toEqual([]);
  });
  it('takes the error details of a SpeechError', () => {
    expect(failureDetail(new SpeechError('x', 'unavailable', { status: 500, error: 'down', attempts: 2 }))).toEqual({ error: 'down', status: 500, attempts: 2 });
    expect(failureDetail(new TypeError('net'))).toEqual({ error: 'TypeError: net', status: null, attempts: 1 });
  });
  it('rate limits per key in a sliding window', () => {
    const allow = rateLimiter(2, 1000);
    expect([allow('f', 0), allow('f', 10), allow('f', 20), allow('g', 20), allow('f', 1015)]).toEqual([true, true, false, true, true]);
  });
});
