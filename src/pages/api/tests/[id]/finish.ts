import type { APIRoute } from 'astro';
import { db, speechFor } from '../../../../lib/config';
import { findKid, finishTest, getTest, UserError } from '../../../../lib/db';
import { afterTest } from '../../../../lib/gamification';
import type { Grade } from '../../../../lib/srs';

/** "Fertig": the final grades (after the kid's corrections) go into the
 * test and, as reviews with mode "test", into the kid's schedule. */
export const POST: APIRoute = async ({ request, params, url, locals }) => {
  const b = (await request.json().catch(() => null)) as { grades?: unknown; source?: unknown } | null;
  if (!b || !Array.isArray(b.grades) || (b.source !== 'photo' && b.source !== 'self'))
    return new Response('Bad request', { status: 400 });
  try {
    const test = await getTest(db(), locals.family!.id, params.id!);
    const kid = await findKid(db(), locals.family!.id, test.kid_id);
    const r = await finishTest(db(), kid, test, { grades: b.grades as Grade[], source: b.source });
    return Response.json({ ...r, gamification: r.alreadyFinished ? null : await afterTest(db(), kid, test.id, undefined, { oral: !!speechFor(url).recognize }) });
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
};
