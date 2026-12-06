import type { APIRoute } from 'astro';
import { db, transcriberFor } from '../../../../lib/config';
import { claimTestRead, getTest, gradeAnswers, MAX_TEST_READS, saveTestReading, UserError } from '../../../../lib/db';
import { type SheetImage, TranscribeError } from '../../../../lib/transcribe';

const MEDIA_TYPES: SheetImage['mediaType'][] = ['image/jpeg', 'image/png', 'image/webp'];
// The page sends a JPEG of at most ~1600 px (a few hundred KB); Claude takes up to 5 MB.
const MAX_BASE64 = 5 * 1024 * 1024;

/** The photographed answer sheet → read, graded answers. The photo is only
 * passed on to Claude, never stored. */
export const POST: APIRoute = async ({ request, params, locals, url }) => {
  const b = (await request.json().catch(() => null)) as { image?: unknown; mediaType?: unknown } | null;
  const mediaType = (b?.mediaType ?? 'image/jpeg') as SheetImage['mediaType'];
  if (!b || typeof b.image !== 'string' || !b.image || !MEDIA_TYPES.includes(mediaType))
    return new Response('Bad request', { status: 400 });
  if (b.image.length > MAX_BASE64) return Response.json({ error: 'Das Foto ist zu groß.' }, { status: 413 });

  let test;
  try {
    test = await getTest(db(), locals.family!.id, params.id!);
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 404 });
    throw e;
  }
  if (test.finished_at) return Response.json({ error: 'Dieser Test ist schon fertig.' }, { status: 409 });
  const transcribe = transcriberFor(url, test);
  if (!transcribe) return Response.json({ error: 'Das Lesen von Fotos ist gerade nicht eingerichtet.' }, { status: 503 });
  if (!(await claimTestRead(db(), test)))
    return Response.json(
      { error: `Du hast schon ${MAX_TEST_READS} Fotos geschickt. Korrigiere den Test jetzt bitte selbst.`, final: true },
      { status: 429 },
    );

  try {
    const answers = await transcribe({ data: b.image, mediaType }, test.items.map((it) => ({ n: it.n, lang: it.lang })));
    const results = gradeAnswers(test.items, answers);
    await saveTestReading(db(), test, results);
    return Response.json({ results });
  } catch (e) {
    if (e instanceof TranscribeError) return Response.json({ error: e.message, reason: e.reason }, { status: 422 });
    console.error('reading the test sheet failed', e);
    return Response.json({ error: 'Das Lesen klappt gerade nicht. Versuch es gleich noch mal.' }, { status: 500 });
  }
};
