import type { APIRoute } from 'astro';
import { db, speechFor } from '../../../lib/config';
import { spokenTarget, UserError } from '../../../lib/db';
import type { Pronunciation } from '../../../lib/speech';

const clamp = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(100, Math.round(x))) : 0);
const str = (x: unknown, max = 200) => (typeof x === 'string' ? x.slice(0, max) : '');

/** Only the parts of the scores the prompt uses, sanitised (they come from the browser). */
const pronunciationOf = (p: unknown): Pronunciation | null => {
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  return {
    score: clamp(o.score),
    accuracy: clamp(o.accuracy),
    fluency: clamp(o.fluency),
    completeness: clamp(o.completeness),
    words: (Array.isArray(o.words) ? o.words.slice(0, 20) : []).map((w: Record<string, unknown>) => ({
      word: str(w?.word, 60),
      accuracy: clamp(w?.accuracy),
      error: str(w?.error, 20) || 'None',
      phonemes: (Array.isArray(w?.phonemes) ? (w.phonemes as Record<string, unknown>[]).slice(0, 30) : []).map((x) => ({
        phoneme: str(x?.phoneme, 8),
        accuracy: clamp(x?.accuracy),
      })),
    })),
  };
};

/** POST /api/speech/comment: Claude's one or two sentences after a wrong or
 * weakly pronounced spoken answer. Asked separately so the result shows
 * immediately and the comment follows. The expected answer comes from the DB. */
export const POST: APIRoute = async ({ request, url, locals }) => {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b.vocabId !== 'string' || (b.direction !== 'to_native' && b.direction !== 'to_foreign'))
    return new Response('Bad request', { status: 400 });
  const { comment } = speechFor(url);
  if (!comment) return Response.json({ comment: null });
  let t;
  try {
    t = await spokenTarget(db(), locals.family!.id, b.vocabId, b.direction, b.target === 'foreign' ? 'foreign' : 'answer');
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 404 });
    throw e;
  }
  try {
    const text = await comment({
      expected: t.expected,
      lang: t.lang,
      heard: str(b.heard) || null,
      correct: b.correct === true,
      pronunciation: pronunciationOf(b.pronunciation),
      weakWords: Array.isArray(b.weakWords) ? b.weakWords.slice(0, 10).map((w) => str(w, 60)) : [],
    });
    return Response.json({ comment: text });
  } catch (e) {
    // Logged in claudeCommenter; no fallback text – the kid sees the error.
    console.error('comment failed', b.vocabId, e);
    return Response.json({ error: 'Der Tipp hat gerade nicht geklappt, bitte später noch mal.' }, { status: 503 });
  }
};
