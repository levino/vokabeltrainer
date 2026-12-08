import type { APIRoute } from 'astro';
import { reportDeps } from '../../lib/config';
import { parseReport, ReportError, submitReport } from '../../lib/reports';

/** Upper bound of the whole form (60 s of 16 kHz mono WAV ≈ 1.9 MB + JSON). */
const MAX_BYTES = 2_500_000;

/** POST /api/reports – "Problem melden" from the learning screen
 * (src/scripts/report.ts). multipart/form-data with
 *  - report: JSON { id, kidId, category, text?, consent, context?, at? }
 *  - audio:  optional voice note, 16 kHz mono WAV (src/scripts/recorder.ts)
 * Behind the login like every /api route; the kid must belong to the
 * logged-in family. The voice note is transcribed and the report summarised
 * by Claude; if either fails, the answer is 503 ("später noch mal") and the
 * browser keeps the report in its outbox and sends it again later. */
export const POST: APIRoute = async ({ request, url, locals }) => {
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > MAX_BYTES) return Response.json({ error: 'Die Meldung ist zu groß.' }, { status: 413 });
  const form = await request.formData().catch(() => null);
  if (!form) return Response.json({ error: 'Ungültige Meldung.' }, { status: 400 });
  const json = form.get('report');
  let raw: unknown = null;
  try {
    raw = typeof json === 'string' ? JSON.parse(json) : null;
  } catch {
    raw = null;
  }
  const audioPart = form.get('audio');
  const audio = audioPart && typeof audioPart !== 'string' ? await audioPart.arrayBuffer() : null;
  try {
    const input = parseReport(raw);
    const r = await submitReport(reportDeps(url), { familyId: locals.family!.id, userId: locals.user?.id ?? null }, input, audio);
    return Response.json({ ok: true, id: r.id, duplicate: r.duplicate });
  } catch (e) {
    if (e instanceof ReportError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
};
