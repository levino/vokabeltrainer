import type { APIRoute } from 'astro';
import { db, speechFor } from '../../../../lib/config';
import { findKid, finishTest, getTest, UserError } from '../../../../lib/db';
import { afterTest } from '../../../../lib/gamification';

/** "Fertig": the answers read from the photographed sheet count (schedule, points, "Heute zu tun"). */
export const POST: APIRoute = async ({ params, url, locals }) => {
  try {
    const test = await getTest(db(), locals.family!.id, params.id!);
    const kid = await findKid(db(), locals.family!.id, test.kid_id);
    const r = await finishTest(db(), kid, test);
    return Response.json({ ...r, gamification: r.alreadyFinished ? null : await afterTest(db(), kid, test.id, undefined, { oral: !!speechFor(url).recognize }) });
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
};
