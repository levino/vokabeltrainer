import type { APIRoute } from 'astro';
import { db } from '../../lib/config';
import { findKid, UserError } from '../../lib/db';
import { logTtsFailure, rateLimiter } from '../../lib/tts-failures';
import { MAX_SPEAK_CHARS, voiceFor } from '../../lib/voices';

/** The browser could not play a clip even after its retries and showed
 * „Kein Ton verfügbar“ (src/scripts/audio.ts): logged in tts_failures
 * (src/lib/tts-failures.ts) for the app admin (MCP tts_failures). Behind the
 * login like every /api route; the kid must belong to the family. Rate
 * limited per family (per isolate) – the browser also reports each text only
 * once per page. */

const allowReport = rateLimiter(30, 10 * 60_000);

const optId = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : null);

export const POST: APIRoute = async ({ request, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b.lang !== 'string' || typeof b.text !== 'string' || !voiceFor(b.lang) || !b.text.trim() || b.text.length > MAX_SPEAK_CHARS)
    return new Response('Bad request', { status: 400 });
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
  await logTtsFailure(db(), {
    lang: b.lang,
    text: b.text,
    source: 'client',
    error: typeof b.error === 'string' ? b.error.slice(0, 300) : null,
    attempts: typeof b.attempts === 'number' && b.attempts > 0 ? Math.min(b.attempts, 20) : 1,
    kidId,
    vocabId: optId(b.vocabId),
    listId: optId(b.listId),
  });
  return new Response(null, { status: 204 });
};
