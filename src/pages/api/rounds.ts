import type { APIRoute } from 'astro';
import { db, speechFor } from '../../lib/config';
import { findKid, UserError } from '../../lib/db';
import { finishRound } from '../../lib/gamification';

const optStr = (v: unknown, max = 64) => v == null || (typeof v === 'string' && v.length <= max);
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

/** A learning round is finished ("Geschafft!" screen): stores the round
 * (it checks off "Heute zu tun" for its language and style), books the round
 * bonus, unlocks achievements and answers with what to celebrate. Sent by
 * src/scripts/celebrate.ts after all answers of the round were delivered;
 * roundId makes a retry harmless. */
export const POST: APIRoute = async ({ request, url, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !b ||
    typeof b.kidId !== 'string' ||
    typeof b.roundId !== 'string' ||
    typeof b.mode !== 'string' ||
    typeof b.cards !== 'number' ||
    typeof b.firstTryGood !== 'number' ||
    typeof b.startedAt !== 'number' ||
    !optStr(b.listId) ||
    !optStr(b.examId) ||
    !optStr(b.lang) ||
    !optStr(b.style)
  )
    return new Response('Bad request', { status: 400 });
  try {
    const kid = await findKid(db(), locals.family!.id, b.kidId);
    const c = await finishRound(
      db(),
      kid,
      {
        id: b.roundId,
        mode: b.mode,
        cards: b.cards,
        firstTryGood: b.firstTryGood,
        startedAt: b.startedAt,
        durationMs: typeof b.durationMs === 'number' ? b.durationMs : null,
        tasks: typeof b.tasks === 'number' ? b.tasks : null,
        listId: str(b.listId),
        examId: str(b.examId),
        lang: str(b.lang),
        style: str(b.style),
      },
      undefined,
      { oral: !!speechFor(url).recognize },
    );
    return Response.json(c);
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
};
