import type { APIRoute } from 'astro';
import { ANSWER_FORMATS, type AnswerFormat, resultOf } from '../../lib/answers';
import { db } from '../../lib/config';
import { findKid, recordAnswer, UserError } from '../../lib/db';
import { GRADES, type Grade } from '../../lib/srs';

const optStr = (v: unknown, max: number) => v == null || (typeof v === 'string' && v.length <= max);

/** One answer from the tablet (src/scripts/learn.ts, also resent by its outbox):
 * stored once per id (a repeat is "already there"). */
export const POST: APIRoute = async ({ request, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  // Older tablets send style instead of format and no id / session.
  const format = (typeof b?.format === 'string' ? b.format : b?.style === 'mc' ? 'mc' : b?.style === 'oral' ? 'oral' : null) as AnswerFormat | null;
  if (
    !b ||
    typeof b.kidId !== 'string' ||
    typeof b.vocabId !== 'string' ||
    !GRADES.includes(b.grade as Grade) ||
    !format ||
    !ANSWER_FORMATS.includes(format) ||
    !optStr(b.id, 64) ||
    !optStr(b.sessionId, 64) ||
    !optStr(b.given, 500) ||
    !optStr(b.distractorId, 64)
  )
    return new Response('Bad request', { status: 400 });
  // Older tablets: the intro card ("Kennenlernen") was sent as practice before any answer – no answer.
  if (b.intro === true) return Response.json({ stored: false });
  try {
    const kid = await findKid(db(), locals.family!.id, b.kidId);
    const at = typeof b.at === 'number' && b.at <= Date.now() && b.at > Date.now() - 7 * 86400000 ? b.at : Date.now();
    const stored = await recordAnswer(
      db(),
      kid,
      {
        id: (b.id as string | undefined) ?? crypto.randomUUID(),
        sessionId: (b.sessionId as string | undefined) ?? ((b.round as { id?: unknown } | undefined)?.id as string | undefined) ?? null,
        vocabId: b.vocabId,
        format,
        result: resultOf(b.grade as Grade, format),
        given: (b.given as string | undefined) ?? null,
        distractorId: (b.distractorId as string | undefined) ?? null,
      },
      at,
    );
    return Response.json({ stored });
  } catch (e) {
    // The word, round or kid may have been deleted meanwhile: drop the answer.
    if (e instanceof UserError) return Response.json({ dropped: e.message }, { status: 200 });
    throw e;
  }
};
