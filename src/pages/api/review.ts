import type { APIRoute } from 'astro';
import { db } from '../../lib/config';
import { findKid, parseRoundProgress, recordReview, saveRoundProgress, UserError } from '../../lib/db';
import { GRADES, type Grade } from '../../lib/srs';

export const POST: APIRoute = async ({ request, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !b ||
    typeof b.kidId !== 'string' ||
    typeof b.vocabId !== 'string' ||
    (b.direction !== 'to_native' && b.direction !== 'to_foreign') ||
    !GRADES.includes(b.grade as Grade) ||
    (b.mode !== 'learn' && b.mode !== 'practice' && b.mode !== 'extra') ||
    (b.style != null && b.style !== 'written' && b.style !== 'oral' && b.style !== 'mc') ||
    (b.id != null && (typeof b.id !== 'string' || !/^[\w-]{8,64}$/.test(b.id)))
  )
    return new Response('Bad request', { status: 400 });
  try {
    const kid = await findKid(db(), locals.family!.id, b.kidId);
    // `at`: when the answer was given on the tablet (also offline), credited to that day; `id` (made on the tablet): a resend is stored once.
    const at = typeof b.at === 'number' && b.at <= Date.now() && b.at > Date.now() - 7 * 86400000 ? b.at : Date.now();
    const r = await recordReview(db(), kid, { vocabId: b.vocabId, direction: b.direction, grade: b.grade as Grade, mode: b.mode, style: (b.style as 'written' | 'oral' | 'mc' | undefined) ?? null, clientId: (b.id as string | undefined) ?? null }, at);
    // A round of "Heute zu tun": where the kid is now (resumed there the same day).
    const round = b.round as { id?: unknown; progress?: unknown } | undefined;
    const progress = parseRoundProgress(round?.progress);
    if (typeof round?.id === 'string' && round.id.length <= 64 && progress) await saveRoundProgress(db(), kid, round.id, progress);
    return Response.json(r);
  } catch (e) {
    // The word or kid may have been deleted meanwhile: drop the answer.
    if (e instanceof UserError) return Response.json({ dropped: e.message }, { status: 200 });
    throw e;
  }
};
