import type { APIRoute } from 'astro';
import { audioStore, db, reportAdminEmails } from '../../../../lib/config';
import { UserError } from '../../../../lib/db';
import { getReport, isReportAdmin, type ReportAudioStore } from '../../../../lib/reports';

/** GET /api/reports/<id>/audio – the voice note of a problem report (only
 * stored when the kid agreed). For parents of that family and for users in
 * ADMIN_EMAILS (app admins); linked from the MCP tool list_problem_reports. */
export const GET: APIRoute = async ({ params, locals }) => {
  const admin = isReportAdmin(locals.user!, reportAdminEmails());
  try {
    const r = await getReport(db(), admin ? { all: true } : { familyId: locals.family!.id }, params.id ?? '');
    const obj = r.audio_key ? await (audioStore() as ReportAudioStore | null)?.get(r.audio_key) : null;
    if (!obj) return new Response('Keine Sprachnachricht', { status: 404 });
    return new Response(await obj.arrayBuffer(), { headers: { 'content-type': 'audio/wav', 'cache-control': 'private, no-store' } });
  } catch (e) {
    if (e instanceof UserError) return new Response('Nicht gefunden', { status: 404 });
    throw e;
  }
};
