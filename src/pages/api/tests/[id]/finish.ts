import type { APIRoute } from 'astro';
import { db, speechFor } from '../../../../lib/config';
import { findKid, finishTest, getTest, UserError } from '../../../../lib/db';
import { afterTest } from '../../../../lib/gamification';
import type { Grade } from '../../../../lib/srs';

/** "Fertig": the app's grades of the photographed sheet go into the test
 * and, as reviews with mode "test", into the kid's schedule. `at`: when the
 * photo was taken (a photo taken offline and sent later, src/scripts/offline.ts)
 * – the test counts for that day if plausible (after the test was made, at
 * most 7 days ago). */
export const POST: APIRoute = async ({ request, params, url, locals }) => {
  const b = (await request.json().catch(() => null)) as { grades?: unknown; source?: unknown; at?: unknown } | null;
  if (!b || !Array.isArray(b.grades)) return new Response('Bad request', { status: 400 });
  try {
    const test = await getTest(db(), locals.family!.id, params.id!);
    const kid = await findKid(db(), locals.family!.id, test.kid_id);
    const t = Date.now();
    const at = typeof b.at === 'number' && b.at <= t && b.at >= test.created_at && b.at > t - 7 * 86400000 ? b.at : t;
    const r = await finishTest(db(), kid, test, { grades: b.grades as Grade[] }, at);
    return Response.json({ ...r, gamification: r.alreadyFinished ? null : await afterTest(db(), kid, test.id, t, { oral: !!speechFor(url).recognize }) });
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
};
