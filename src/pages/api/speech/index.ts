import type { APIRoute } from 'astro';
import { db, speechFor } from '../../../lib/config';
import { spokenTarget, UserError } from '../../../lib/db';
import { judgeSpoken, SpeechError } from '../../../lib/speech';
import { voiceFor } from '../../../lib/voices';
import { pcmWavDuration } from '../../../lib/wav';

const MAX_MS = 10_000;

/** POST /api/speech?vocab=…&direction=to_native|to_foreign&target=answer|foreign
 * with a 16 kHz mono 16-bit WAV body (recorded and encoded in the browser).
 * Recognises the clip (Azure), decides right/wrong with the same fuzzy match
 * as the written test, and adds pronunciation scores for foreign words. */
export const POST: APIRoute = async ({ request, url, locals }) => {
  const vocabId = url.searchParams.get('vocab');
  const direction = url.searchParams.get('direction') ?? '';
  const target = url.searchParams.get('target') ?? 'answer';
  if (!vocabId || !['to_native', 'to_foreign'].includes(direction) || !['answer', 'foreign'].includes(target))
    return new Response('Bad request', { status: 400 });
  const wav = await request.arrayBuffer();
  const ms = pcmWavDuration(wav);
  if (ms === null) return Response.json({ error: 'Die Aufnahme ist kaputt. Versuch es noch mal.' }, { status: 400 });
  if (ms > MAX_MS) return Response.json({ error: 'Die Aufnahme ist zu lang.' }, { status: 413 });

  let t;
  try {
    t = await spokenTarget(db(), locals.family!.id, vocabId, direction, target);
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 404 });
    throw e;
  }
  if (!voiceFor(t.lang)) return Response.json({ error: 'Diese Sprache kann ich nicht verstehen.', reason: 'unsupported' }, { status: 422 });
  const { recognize } = speechFor(url);
  if (!recognize) return Response.json({ error: 'Die Spracherkennung ist nicht eingerichtet.', reason: 'unavailable' }, { status: 503 });
  try {
    const heard = await recognize(wav, t.lang, { reference: t.expected, assess: !t.native, variant: url.searchParams.get('stub') });
    const verdict = judgeSpoken(heard, t.expected, t.lang);
    if (!verdict.heard) return Response.json({ error: 'Ich habe nichts verstanden.', reason: 'nothing' }, { status: 422 });
    return Response.json({ ...verdict, expected: t.expected, lang: t.lang });
  } catch (e) {
    if (e instanceof SpeechError) return Response.json({ error: e.message, reason: e.reason }, { status: 502 });
    console.error('speech recognition failed', e);
    return Response.json({ error: 'Die Spracherkennung klappt gerade nicht.', reason: 'unavailable' }, { status: 502 });
  }
};
