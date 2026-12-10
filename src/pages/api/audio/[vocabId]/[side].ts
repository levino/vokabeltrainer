import type { APIRoute } from 'astro';
import { audioStore, db, speechFor } from '../../../../lib/config';
import { clipVoiceId } from '../../../../lib/speech';
import { clipForFamily } from '../../../../lib/speech-texts';
import { parseClipPath, voiceFor } from '../../../../lib/voices';
import { storedClip } from '../../../../lib/vocab-queue';

/** GET /api/audio/<vocabId>/<side>?v=<hash> → the read-aloud clip of a word
 * (side: foreign | native), GET /api/audio/d/<distractorId>?v=<hash> → the
 * clip of a multiple-choice option (table distractors; this route matches it
 * with vocabId "d"). URL from voices.ts#clipUrl, made on the server by
 * speech-texts.ts#withAudio. What is read is computed on the fly: ttsText of
 * the card text stored in D1 in the list's language – never text from the URL.
 * Only words the family may see (its lists and its classes' lists – the
 * words its kids learn). Behind the login like every /api route.
 * The route only plays: clips are made by the word queue (a word is adopted
 * with its clips, src/lib/vocab-queue.ts) and by refreshClips (cron: words
 * from before audio_clips, a voice change). It reads the R2 key from
 * audio_clips; `v` changes with the spoken text, so the URL is immutable: the
 * browser and the PWA service worker (cache-first on /api/audio/) keep it.
 * Errors are answered as such and the browser shows „Kein Ton verfügbar“ – it
 * never reads with its own voice: 404 unknown word/side, nothing to read or
 * no clip (yet). */
export const GET: APIRoute = async ({ request, url, locals }) => {
  const ref = parseClipPath(new URL(request.url).pathname);
  if (!ref) return new Response('Bad request', { status: 400 });
  const clip = await clipForFamily(db(), locals.family!.id, ref);
  if (!clip) return Response.json({ error: 'Diesen Ton gibt es nicht.' }, { status: 404 });
  const voice = voiceFor(clip.lang);
  if (!voice) return Response.json({ error: 'Für diese Sprache gibt es keine Stimme.' }, { status: 404 });
  if (!clip.spoken) return Response.json({ error: 'Hier gibt es nichts vorzulesen.' }, { status: 404 });
  const { synth } = speechFor(url);
  const store = audioStore();
  if (!synth || !store) return Response.json({ error: 'Vorlesen ist nicht eingerichtet.' }, { status: 503 });
  const row = await storedClip(db(), ref, clipVoiceId(synth.id, voice), clip.spoken);
  const obj = row ? await store.get(row.r2_key) : null;
  if (!obj) return Response.json({ error: 'Kein Ton verfügbar.' }, { status: 404 });
  const audio = await obj.arrayBuffer();
  return new Response(audio, {
    headers: {
      'content-type': synth.contentType,
      'content-length': String(audio.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
    },
  });
};
