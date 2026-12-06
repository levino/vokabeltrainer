import type { APIRoute } from 'astro';
import { conjugationEnabled, db } from '../../lib/config';
import { recordConjReview } from '../../lib/conj-db';
import { findKid, UserError } from '../../lib/db';

/** One answered verb form (experimental verb practice, src/pages/k/[kid]/verben.astro). */
export const POST: APIRoute = async ({ request, locals }) => {
  if (!conjugationEnabled()) return new Response('Not found', { status: 404 });
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !b ||
    typeof b.kidId !== 'string' ||
    typeof b.vocabId !== 'string' ||
    typeof b.key !== 'string' ||
    (b.grade !== 'good' && b.grade !== 'again') ||
    (b.mode !== 'learn' && b.mode !== 'extra')
  )
    return new Response('Bad request', { status: 400 });
  try {
    const kid = await findKid(db(), locals.family!.id, b.kidId);
    const at = typeof b.at === 'number' && b.at <= Date.now() && b.at > Date.now() - 7 * 86400000 ? b.at : Date.now();
    return Response.json(await recordConjReview(db(), kid, { vocabId: b.vocabId, key: b.key, grade: b.grade, mode: b.mode }, at));
  } catch (e) {
    // The verb, form or kid may have been deleted meanwhile: drop the answer.
    if (e instanceof UserError) return Response.json({ dropped: e.message }, { status: 200 });
    throw e;
  }
};
