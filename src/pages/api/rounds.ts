import type { APIRoute } from 'astro';
import { db, speechFor } from '../../lib/config';
import { findKid, UserError } from '../../lib/db';
import { finishRound } from '../../lib/gamification';

/** A learning round is finished ("Geschafft!" screen): marks its session
 * finished (whether it counts – and checks off "Heute zu tun" – follows from
 * its answers), books the round bonus, unlocks achievements and answers with
 * what to celebrate. Sent by src/scripts/celebrate.ts after all answers of
 * the round were delivered; a retry is harmless. */
export const POST: APIRoute = async ({ request, url, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b.kidId !== 'string' || typeof b.roundId !== 'string' || b.roundId.length > 64) return new Response('Bad request', { status: 400 });
  try {
    const kid = await findKid(db(), locals.family!.id, b.kidId);
    const c = await finishRound(
      db(),
      kid,
      { id: b.roundId, durationMs: typeof b.durationMs === 'number' ? b.durationMs : null },
      undefined,
      { oral: !!speechFor(url).recognize },
    );
    return Response.json(c);
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
};
