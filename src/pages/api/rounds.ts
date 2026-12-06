import type { APIRoute } from 'astro';
import { db } from '../../lib/config';
import { findKid, UserError } from '../../lib/db';
import { finishRound } from '../../lib/gamification';

/** A learning round is finished ("Geschafft!" screen): books the round bonus,
 * unlocks achievements and answers with what to celebrate. Sent by
 * src/scripts/celebrate.ts after all answers of the round were delivered. */
export const POST: APIRoute = async ({ request, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !b ||
    typeof b.kidId !== 'string' ||
    typeof b.roundId !== 'string' ||
    typeof b.mode !== 'string' ||
    typeof b.cards !== 'number' ||
    typeof b.firstTryGood !== 'number' ||
    typeof b.startedAt !== 'number'
  )
    return new Response('Bad request', { status: 400 });
  try {
    const kid = await findKid(db(), locals.family!.id, b.kidId);
    const c = await finishRound(db(), kid, {
      id: b.roundId,
      mode: b.mode,
      cards: b.cards,
      firstTryGood: b.firstTryGood,
      startedAt: b.startedAt,
    });
    return Response.json(c);
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
};
