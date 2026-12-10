import type { APIRoute } from 'astro';
import { audioStore, db, speechFor } from '../../../../lib/config';
import { cachedSpeech, clipVoiceId, speechCacheKey, SpeechError } from '../../../../lib/speech';
import { clipForFamily } from '../../../../lib/speech-texts';
import { failureDetail, logTtsFailure } from '../../../../lib/tts-failures';
import { parseClipPath, voiceFor } from '../../../../lib/voices';
import { recordClip, storedClip } from '../../../../lib/vocab-queue';

/** GET /api/audio/<vocabId>/<side>?v=<hash> → the read-aloud clip of a word
 * (side: foreign | native), GET /api/audio/d/<distractorId>?v=<hash> → the
 * clip of a multiple-choice option (table distractors; this route matches it
 * with vocabId "d"). URL from voices.ts#clipUrl, made on the server by
 * speech-texts.ts#withAudio. What is read is computed on the fly: ttsText of
 * the card text stored in D1 in the list's language – never text from the URL.
 * Only words the family may see (its lists and its classes' lists – the
 * words its kids learn). Behind the login like every /api route.
 * The clip: Azure neural voice in R2 (words with the same text share it). A
 * word is only adopted with its clips (src/lib/vocab-queue.ts), so the route
 * reads the R2 key from audio_clips. TODO transition: words from before
 * audio_clips (until refreshClips has run over all of them) and a voice
 * change are covered here – synthesized on a miss, stored, and recorded. `v`
 * changes with the spoken text, so the URL is immutable: the browser and the
 * PWA service worker (cache-first on /api/audio/) keep it.
 * Errors are answered as such and the browser shows „Kein Ton verfügbar“ – it
 * never reads with its own voice: 404 unknown word/side (or nothing to read),
 * 502 Azure failed (logged in tts_failures). */
export const GET: APIRoute = async ({ request, url, locals }) => {
  const ref = parseClipPath(new URL(request.url).pathname);
  if (!ref) return new Response('Bad request', { status: 400 });
  const clip = await clipForFamily(db(), locals.family!.id, ref);
  if (!clip) return Response.json({ error: 'Diesen Ton gibt es nicht.' }, { status: 404 });
  if (!voiceFor(clip.lang)) return Response.json({ error: 'Für diese Sprache gibt es keine Stimme.' }, { status: 404 });
  if (!clip.spoken) return Response.json({ error: 'Hier gibt es nichts vorzulesen.' }, { status: 404 });
  const { synth } = speechFor(url);
  if (!synth) return Response.json({ error: 'Vorlesen ist nicht eingerichtet.' }, { status: 503 });
  const voice = voiceFor(clip.lang)!;
  const voiceId = clipVoiceId(synth.id, voice);
  const headers = (n: number, cache: string) => ({
    'content-type': synth.contentType,
    'content-length': String(n),
    'cache-control': 'private, max-age=31536000, immutable',
    'x-audio-cache': cache,
  });
  const store = audioStore();
  const row = store ? await storedClip(db(), ref, voiceId, clip.spoken) : null;
  const obj = row ? await store!.get(row.r2_key) : null;
  if (obj) {
    const audio = await obj.arrayBuffer();
    return new Response(audio, { headers: headers(audio.byteLength, 'stored') });
  }
  try {
    const { audio, cached } = await cachedSpeech(store, synth, clip.spoken, clip.lang);
    if (store) await recordClip(db(), ref, voiceId, clip.spoken, await speechCacheKey(synth.id, voice, clip.spoken)).catch((e) => console.error('audio: record clip failed', e));
    return new Response(audio, { headers: headers(audio.byteLength, cached ? 'hit' : 'miss') });
  } catch (e) {
    await logTtsFailure(db(), {
      lang: clip.lang,
      spoken: clip.spoken,
      text: clip.text,
      side: clip.side,
      vocabId: clip.vocabId,
      distractorId: clip.distractorId,
      listId: clip.listId,
      source: 'endpoint',
      synthId: synth.id,
      ...failureDetail(e),
    });
    if (e instanceof SpeechError) return Response.json({ error: e.message }, { status: 502 });
    throw e;
  }
};
