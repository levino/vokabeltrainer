import type { APIRoute } from 'astro';
import { db } from '../../lib/config';
import { findKid, UserError } from '../../lib/db';
import { clipForFamily } from '../../lib/speech-texts';
import { logTtsFailure, rateLimiter } from '../../lib/tts-failures';
import { clipLabel, parseClipPath } from '../../lib/voices';

/** The browser could not play a clip even after its retries and showed
 * „Kein Ton verfügbar“ (src/scripts/audio.ts): logged in tts_failures
 * (src/lib/tts-failures.ts) for the app admin (MCP tts_failures).
 * Body: { clip: "/api/audio/<vocabId>/<side>" or "/api/audio/d/<id>" (the clip URL, or null when the
 * card had none), vocabId, kidId, attempts, error }. The spoken text and
 * language are read from D1, never taken from the browser. Behind the login
 * like every /api route; the kid must belong to the family and the word must
 * be visible to it. Rate limited per family (per isolate) – the browser also
 * reports each clip only once per page. */

const allowReport = rateLimiter(30, 10 * 60_000);

const optId = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : null);

export const POST: APIRoute = async ({ request, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const ref = b && typeof b.clip === 'string' ? parseClipPath(new URL(b.clip, 'https://x').pathname) : null;
  if (!b || (!ref && !optId(b.vocabId))) return new Response('Bad request', { status: 400 });
  const family = locals.family!;
  if (!allowReport(family.id)) return new Response('Too many requests', { status: 429 });
  let kidId: string | null = null;
  if (optId(b.kidId)) {
    try {
      kidId = (await findKid(db(), family.id, b.kidId as string)).id;
    } catch (e) {
      if (e instanceof UserError) return new Response('Not found', { status: 404 });
      throw e;
    }
  }
  const error = typeof b.error === 'string' ? b.error.slice(0, 300) : null;
  const clip = ref ? await clipForFamily(db(), family.id, ref) : null;
  if (!ref || !clip) {
    // The page had no clip URL for this option (no stored source) – already logged when the round was made.
    console.error('tts failure (client): no clip', optId(b.vocabId), ref ? clipLabel(ref) : '', kidId ?? '', error ?? '');
    return new Response(null, { status: 204 });
  }
  if (!clip.spoken) {
    console.error('tts failure (client): nothing to read', clipLabel(ref));
    return new Response(null, { status: 204 });
  }
  await logTtsFailure(db(), {
    lang: clip.lang,
    spoken: clip.spoken,
    text: clip.text,
    side: clip.side,
    source: 'client',
    error,
    attempts: typeof b.attempts === 'number' && b.attempts > 0 ? Math.min(b.attempts, 20) : 1,
    kidId,
    vocabId: clip.vocabId,
    distractorId: clip.distractorId,
    listId: clip.listId,
  });
  return new Response(null, { status: 204 });
};
