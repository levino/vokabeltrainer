import type { APIRoute } from 'astro';
import { db } from '../../lib/config';
import { parseReport, ReportError, submitReport } from '../../lib/reports';

/** POST /api/reports – "Problem melden" from the learning screen
 * (src/scripts/report.ts). JSON { id, kidId, category, text?, consent, context?, at? }.
 * Behind the login like every /api route; the kid must belong to the
 * logged-in family. */
export const POST: APIRoute = async ({ request, locals }) => {
  if (Number(request.headers.get('content-length') ?? 0) > 100_000) return Response.json({ error: 'Die Meldung ist zu groß.' }, { status: 413 });
  const raw: unknown = await request.json().catch(() => null);
  try {
    const r = await submitReport(db(), { familyId: locals.family!.id, userId: locals.user?.id ?? null }, parseReport(raw));
    return Response.json({ ok: true, id: r.id, duplicate: r.duplicate });
  } catch (e) {
    if (e instanceof ReportError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
};
