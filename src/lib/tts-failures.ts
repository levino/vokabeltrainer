import { newId } from './crypto';
import { SpeechError, speechCacheKey } from './speech';
import { baseLang, voiceFor } from './voices';

/** Log of read-aloud clips that failed (table tts_failures, migration 0022):
 * Azure errors in the queue consumer and the play route after their retries,
 * and "Kein Ton verfügbar" reported by the browser. One row per language +
 * spoken text (computed from the card text, speech-texts.ts), with the word,
 * side and multiple-choice option (vocab_id, side, distractor_id) of the latest failure; repeats raise `count`. The app admin reads it with the MCP
 * tool tts_failures and can re-queue the clips from there. */

export type TtsFailureSource = 'queue' | 'endpoint' | 'client';

export interface TtsFailureInput {
  lang: string;
  /** The spoken text (speech-texts.ts) – what Azure was asked to read. */
  spoken: string;
  /** The card text it was made from (for the admin; default: spoken). */
  text?: string | null;
  /** Language side: foreign | native (of the word, or of the option). */
  side?: string | null;
  /** The multiple-choice option (table distractors) when the clip was one. */
  distractorId?: string | null;
  source: TtsFailureSource;
  error?: string | null;
  status?: number | null;
  attempts?: number | null;
  kidId?: string | null;
  listId?: string | null;
  vocabId?: string | null;
  /** Synthesizer id for the cache key (default azure). */
  synthId?: string;
}

export interface TtsFailureRow {
  id: string;
  lang: string;
  spoken: string;
  text: string;
  cache_key: string | null;
  source: TtsFailureSource;
  error: string | null;
  status: number | null;
  attempts: number;
  student_id: string | null;
  list_id: string | null;
  vocab_id: string | null;
  side: string | null;
  distractor_id: string | null;
  count: number;
  first_at: number;
  last_at: number;
  resolved_at: number | null;
}

const clip = (s: string | null | undefined, max: number) => (s == null ? null : String(s).slice(0, max));

/** Records a failure (upsert per language + spoken text; reopens a resolved row). Never throws. */
export const logTtsFailure = async (db: D1Database | null | undefined, f: TtsFailureInput, t = Date.now()): Promise<boolean> => {
  const voice = voiceFor(f.lang);
  const spoken = f.spoken;
  console.error('tts failure', f.source, f.lang, JSON.stringify(spoken), f.vocabId ?? '', f.side ?? '', f.distractorId ?? '', f.status ?? '', f.error ?? '', `attempts ${f.attempts ?? 1}`);
  if (!db || !voice || !spoken) return false;
  try {
    const key = await speechCacheKey(f.synthId ?? 'azure', voice, spoken);
    await db
      .prepare(
        `INSERT INTO tts_failures (id, lang, spoken, text, cache_key, source, error, status, attempts, student_id, list_id, vocab_id, side, distractor_id, count, first_at, last_at, resolved_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, (SELECT id FROM students WHERE id = ?10), (SELECT id FROM lists WHERE id = ?11),
           (SELECT id FROM vocab WHERE id = ?12), ?14, (SELECT id FROM distractors WHERE id = ?15), 1, ?13, ?13, NULL)
         ON CONFLICT(lang, spoken) DO UPDATE SET text = excluded.text, cache_key = excluded.cache_key, source = excluded.source,
           error = excluded.error, status = excluded.status, attempts = excluded.attempts,
           student_id = COALESCE(excluded.student_id, student_id), list_id = COALESCE(excluded.list_id, list_id), vocab_id = COALESCE(excluded.vocab_id, vocab_id),
           side = CASE WHEN excluded.vocab_id IS NULL THEN side ELSE excluded.side END,
           distractor_id = CASE WHEN excluded.vocab_id IS NULL THEN distractor_id ELSE excluded.distractor_id END,
           count = count + 1, last_at = excluded.last_at, resolved_at = NULL`,
      )
      .bind(
        newId(),
        baseLang(f.lang),
        spoken,
        clip(f.text ?? spoken, 300),
        key,
        f.source,
        clip(f.error, 500),
        typeof f.status === 'number' ? f.status : null,
        Math.max(1, Math.round(f.attempts ?? 1)),
        clip(f.kidId, 64),
        clip(f.listId, 64),
        clip(f.vocabId, 64),
        t,
        clip(f.side, 16),
        clip(f.distractorId, 64),
      )
      .run();
    return true;
  } catch (e) {
    console.error('tts failure: logging failed', e);
    return false;
  }
};

/** Error fields of a failed synthesis (SpeechError detail or any error). */
export const failureDetail = (e: unknown): Pick<TtsFailureInput, 'error' | 'status' | 'attempts'> =>
  e instanceof SpeechError
    ? { error: e.detail?.error ?? e.message, status: e.detail?.status ?? null, attempts: e.detail?.attempts ?? 1 }
    : { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e), status: null, attempts: 1 };

/** A re-queued clip was made: closes its open row. */
export const resolveTtsFailure = async (db: D1Database | null | undefined, lang: string, spoken: string, t = Date.now()) => {
  if (!db || !spoken) return;
  try {
    await db.prepare('UPDATE tts_failures SET resolved_at = ? WHERE lang = ? AND spoken = ? AND resolved_at IS NULL').bind(t, baseLang(lang), spoken).run();
  } catch (e) {
    console.error('tts failure: resolve failed', e);
  }
};

export interface TtsFailureFilter {
  lang?: string;
  since?: number;
  status?: 'open' | 'resolved' | 'all';
  limit?: number;
  ids?: string[];
}

export const listTtsFailures = async (db: D1Database, f: TtsFailureFilter = {}): Promise<TtsFailureRow[]> => {
  const where: string[] = [];
  const args: unknown[] = [];
  const status = f.status ?? 'open';
  if (status === 'open') where.push('resolved_at IS NULL');
  if (status === 'resolved') where.push('resolved_at IS NOT NULL');
  if (f.lang?.trim()) {
    where.push('lang = ?');
    args.push(baseLang(f.lang));
  }
  if (f.since != null) {
    where.push('last_at >= ?');
    args.push(f.since);
  }
  if (f.ids?.length) {
    where.push('id IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(f.ids));
  }
  const limit = Math.min(500, Math.max(1, f.limit ?? 50));
  return (
    await db
      .prepare(`SELECT * FROM tts_failures ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY last_at DESC LIMIT ${limit}`)
      .bind(...args)
      .all<TtsFailureRow>()
  ).results;
};

/** Marks rows resolved; returns how many changed. */
export const markTtsFailuresResolved = async (db: D1Database, ids: string[], t = Date.now()) => {
  if (!ids.length) return 0;
  const r = await db
    .prepare('UPDATE tts_failures SET resolved_at = ? WHERE resolved_at IS NULL AND id IN (SELECT value FROM json_each(?))')
    .bind(t, JSON.stringify(ids))
    .run();
  return r.meta.changes ?? 0;
};

/** Sliding-window limit per key (in memory, per isolate): `max` calls per `windowMs`. */
export const rateLimiter = (max: number, windowMs: number, map = new Map<string, number[]>()) => (key: string, t = Date.now()): boolean => {
  const hits = (map.get(key) ?? []).filter((x) => x > t - windowMs);
  const ok = hits.length < max;
  if (ok) hits.push(t);
  map.set(key, hits);
  if (map.size > 1000) map.delete(map.keys().next().value!);
  return ok;
};

const fmt = new Intl.DateTimeFormat('de-DE', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Berlin' });

export const formatTtsFailure = (r: TtsFailureRow): string =>
  `- ${r.id} · ${r.lang} · „${r.text}“${r.spoken !== r.text ? ` (gesprochen: „${r.spoken}“)` : ''} · ${r.count}× (zuerst ${fmt.format(r.first_at)}, zuletzt ${fmt.format(r.last_at)})` +
  ` · ${r.source}${r.status ? ` ${r.status}` : ''}${r.error ? `: ${r.error}` : ''} · ${r.attempts} Versuch${r.attempts === 1 ? '' : 'e'}` +
  `${r.vocab_id ? ` · Wort ${r.vocab_id}${r.side ? ` (${r.side})` : ''}${r.distractor_id ? ` · Antwortmöglichkeit ${r.distractor_id}` : ''}` : ''}${r.list_id ? ` · Liste ${r.list_id}` : ''}${r.student_id ? ` · Kind ${r.student_id}` : ''}` +
  `${r.resolved_at ? ` · erledigt ${fmt.format(r.resolved_at)}` : ''}`;
