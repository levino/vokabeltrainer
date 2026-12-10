import { newId } from './crypto';
import { cleanTags, tagKey } from './db';
import { cleanDistractors, type DistractorGenerator } from './distractors';
import { type AudioStore, clipVoiceId, speechCacheKey, type Synthesizer } from './speech';
import { speechText } from './speech-texts';
import { failureDetail, logTtsFailure } from './tts-failures';
import { type ClipRef, VOICES, voiceFor } from './voices';

/**
 * Words come into being through a queue (migrations/0029_vocab_queue.sql).
 *
 * Adding or changing a word (MCP, parents' pages, class lists) only writes a
 * row of vocab_queue (+ its tags and hand-given distractors as rows); the
 * table vocab holds finished words only. The worker (processVocabQueue: the
 * Cloudflare Queue consumer after every change, and a cron every 5 minutes
 * for retries) takes up to 8 entries at a time and for each one
 *  1. makes the multiple-choice distractors (Haiku; hand-given ones win),
 *  2. makes the read-aloud clips of both sides and all options in R2,
 *  3. adopts the word in ONE D1 batch: insert/update vocab, replace its
 *     distractors, write audio_clips, add its tags, delete the entry.
 * On an error: attempts + 1, last_error and a later next_attempt_at
 * (backoff); a failed clip is also logged in tts_failures. Until then the
 * parents see the entry as „wird vorbereitet“ (with the error once it hangs).
 *
 * Without Haiku or Azure (previews, tests) a word is adopted without stored
 * distractors (MC then uses other words of the list) and without clips.
 */

export interface QueueItem {
  foreign: string;
  native: string;
  example?: string | null;
  notes?: string | null;
  tags?: string[];
  /** Hand-given wrong answers (foreign language) instead of Haiku's. */
  distractors?: string[];
}

export interface QueuedWord {
  id: string;
  list_id: string;
  vocab_id: string | null;
  foreign_text: string;
  native_text: string;
  example: string | null;
  notes: string | null;
  position: number;
  created_by: string | null;
  created_at: number;
  attempts: number;
  last_error: string | null;
  next_attempt_at: number;
}

/** What the worker needs; null parts are skipped (no distractors, no clips). */
export interface QueueDeps {
  generate: DistractorGenerator | null;
  synth: Synthesizer | null;
  store: AudioStore | null;
}
export const NO_DEPS: QueueDeps = { generate: null, synth: null, store: null };

/** Entries worked on at the same time. */
export const PARALLEL = 8;
/** Retry after 30 s, 1 min, 2 min … at most 6 h. */
export const backoffMs = (attempts: number) => Math.min(6 * 3_600_000, 30_000 * 2 ** Math.max(0, attempts - 1));


const entryStmts = (db: D1Database, e: QueuedWord, tags: string[], distractors: string[]) => [
  db
    .prepare(
      `INSERT INTO vocab_queue (id, list_id, vocab_id, foreign_text, native_text, example, notes, position, created_by, created_at, attempts, last_error, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM users WHERE id = ?), ?, 0, NULL, ?)`,
    )
    .bind(e.id, e.list_id, e.vocab_id, e.foreign_text, e.native_text, e.example, e.notes, e.position, e.created_by, e.created_at, e.next_attempt_at),
  ...tags.map((tag) => db.prepare('INSERT OR IGNORE INTO vocab_queue_tags (queue_id, tag, tag_key) VALUES (?, ?, ?)').bind(e.id, tag, tagKey(tag))),
  ...cleanDistractors(distractors, e.foreign_text).map((text, i) =>
    db.prepare('INSERT INTO vocab_queue_distractors (queue_id, position, text) VALUES (?, ?, ?)').bind(e.id, i, text),
  ),
];

const chunked = async (db: D1Database, stmts: D1PreparedStatement[], size = 50) => {
  for (let i = 0; i < stmts.length; i += size) await db.batch(stmts.slice(i, i + size));
};

/** Queues new words for a list, skipping exact duplicates (of finished and of queued words). */
export const queueNewWords = async (db: D1Database, listId: string, items: QueueItem[], userId: string | null, t = Date.now()) => {
  const existing = (
    await db
      .prepare(
        `SELECT foreign_text, native_text, position FROM vocab WHERE list_id = ?1
         UNION ALL SELECT foreign_text, native_text, position FROM vocab_queue WHERE list_id = ?1 AND vocab_id IS NULL`,
      )
      .bind(listId)
      .all<{ foreign_text: string; native_text: string; position: number }>()
  ).results;
  const key = (f: string, n: string) => `${f.trim().toLowerCase()}\u0000${n.trim().toLowerCase()}`;
  const seen = new Set(existing.map((v) => key(v.foreign_text, v.native_text)));
  let position = existing.reduce((m, v) => Math.max(m, v.position), 0);
  const queued: (QueuedWord & { tags: string[] })[] = [];
  const skipped: QueueItem[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const it of items) {
    const foreign = it.foreign?.trim();
    const native = it.native?.trim();
    if (!foreign || !native) throw new Error('Jede Vokabel braucht Fremdwort und Übersetzung.');
    if (seen.has(key(foreign, native))) {
      skipped.push(it);
      continue;
    }
    seen.add(key(foreign, native));
    const e: QueuedWord = {
      id: newId(),
      list_id: listId,
      vocab_id: null,
      foreign_text: foreign,
      native_text: native,
      example: it.example?.trim() || null,
      notes: it.notes?.trim() || null,
      position: ++position,
      created_by: userId,
      created_at: t,
      attempts: 0,
      last_error: null,
      next_attempt_at: t,
    };
    const tags = cleanTags(it.tags);
    stmts.push(...entryStmts(db, e, tags, it.distractors ?? []));
    queued.push({ ...e, tags });
  }
  await chunked(db, stmts);
  return { queued, skipped };
};

/** Queues the change of a finished word (replaces an open change of it).
 * `distractors` undefined: kept when the word's texts stay, else made anew. */
export const queueWordChange = async (
  db: D1Database,
  v: { id: string; list_id: string; foreign_text: string; native_text: string; position: number },
  next: { foreign_text: string; native_text: string; example: string | null; notes: string | null },
  distractors: string[] | undefined,
  userId: string | null,
  t = Date.now(),
) => {
  let given = distractors;
  if (given === undefined && next.foreign_text === v.foreign_text && next.native_text === v.native_text)
    given = (await db.prepare('SELECT text FROM distractors WHERE vocab_id = ? ORDER BY position').bind(v.id).all<{ text: string }>()).results.map((r) => r.text);
  const e: QueuedWord = {
    id: newId(),
    list_id: v.list_id,
    vocab_id: v.id,
    ...next,
    position: v.position,
    created_by: userId,
    created_at: t,
    attempts: 0,
    last_error: null,
    next_attempt_at: t,
  };
  await db.batch([db.prepare('DELETE FROM vocab_queue WHERE vocab_id = ?').bind(v.id), ...entryStmts(db, e, [], given ?? [])]);
  return e;
};

/** The open entries of a list („wird vorbereitet“), in list order. */
export const queuedWords = async (db: D1Database, listId: string) =>
  (await db.prepare('SELECT * FROM vocab_queue WHERE list_id = ? ORDER BY position, created_at').bind(listId).all<QueuedWord>()).results;

/** Open entries of several lists (counts for overviews). */
export const queuedCount = async (db: D1Database, listId: string) =>
  (await db.prepare('SELECT COUNT(*) AS n FROM vocab_queue WHERE list_id = ?').bind(listId).first<{ n: number }>())?.n ?? 0;

// ─────────────────────────────── clips ───────────────────────────────

interface ClipToMake {
  side: 'foreign' | 'native' | 'option';
  /** Index into the options for side option. */
  option?: number;
  lang: string;
  text: string;
}
interface MadeClip extends ClipToMake {
  voice: string;
  spoken: string;
  r2Key: string;
}

/** Makes sure the clips exist in R2 (synthesizes the missing ones). */
const makeClips = async (deps: QueueDeps, clips: ClipToMake[], log: (c: ClipToMake & { spoken: string }, e: unknown) => Promise<unknown>): Promise<MadeClip[]> => {
  const { synth, store } = deps;
  if (!synth || !store) return [];
  const out: MadeClip[] = [];
  for (const c of clips) {
    const voice = voiceFor(c.lang);
    const spoken = speechText(c.text, c.lang);
    if (!voice || !spoken) continue;
    const r2Key = await speechCacheKey(synth.id, voice, spoken);
    try {
      if (!(await store.head(r2Key))) {
        const audio = await synth.synthesize(spoken, voice);
        await store.put(r2Key, audio, { httpMetadata: { contentType: synth.contentType } });
      }
    } catch (e) {
      await log({ ...c, spoken }, e);
      throw e;
    }
    out.push({ ...c, voice: clipVoiceId(synth.id, voice), spoken, r2Key });
  }
  return out;
};

const clipInsert = (db: D1Database, c: MadeClip, ref: { vocabId: string | null; distractorId: string | null }, t: number, guard = '1') =>
  db
    .prepare(
      `INSERT OR REPLACE INTO audio_clips (id, vocab_id, distractor_id, side, voice, spoken, r2_key, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`,
    )
    .bind(newId(), ref.vocabId, ref.distractorId, c.side, c.voice, c.spoken, c.r2Key, t);

// ─────────────────────────────── the worker ───────────────────────────────

interface ListLangs {
  foreign_lang: string;
  native_lang: string;
}

/** Works on one entry; throws on an error (the caller books the retry). */
const adopt = async (db: D1Database, deps: QueueDeps, e: QueuedWord, t: number) => {
  const list = await db.prepare('SELECT foreign_lang, native_lang FROM lists WHERE id = ?').bind(e.list_id).first<ListLangs>();
  if (!list) return 'gone' as const;
  const given = (await db.prepare('SELECT text FROM vocab_queue_distractors WHERE queue_id = ? ORDER BY position').bind(e.id).all<{ text: string }>()).results.map((r) => r.text);
  let options = given;
  let model: string | null = null;
  if (!given.length && deps.generate) {
    const context = (
      await db
        .prepare('SELECT foreign_text, native_text FROM vocab WHERE list_id = ? AND id != ? ORDER BY position LIMIT 30')
        .bind(e.list_id, e.vocab_id ?? e.id)
        .all<{ foreign_text: string; native_text: string }>()
    ).results;
    const set = await deps.generate({
      foreign: e.foreign_text,
      native: e.native_text,
      foreignLang: list.foreign_lang,
      nativeLang: list.native_lang,
      example: e.example,
      notes: e.notes,
      context,
    });
    options = set.toForeign;
    model = set.model;
  }
  options = cleanDistractors(options, e.foreign_text);
  const vocabId = e.vocab_id ?? e.id;
  const clips = await makeClips(
    deps,
    [
      { side: 'foreign', lang: list.foreign_lang, text: e.foreign_text },
      { side: 'native', lang: list.native_lang, text: e.native_text },
      ...options.map((text, i) => ({ side: 'option' as const, option: i, lang: list.foreign_lang, text })),
    ],
    (c, err) =>
      logTtsFailure(db, {
        lang: c.lang,
        spoken: c.spoken,
        text: c.text,
        side: c.side === 'option' ? 'foreign' : c.side,
        vocabId: e.vocab_id,
        listId: e.list_id,
        source: 'queue',
        synthId: deps.synth?.id,
        ...failureDetail(err),
      }),
  );
  const optionIds = options.map(() => newId());
  // Every statement only while the entry is still there (a newer change replaces it).
  const live = `EXISTS (SELECT 1 FROM vocab_queue WHERE id = '${e.id.replace(/'/g, "''")}')`;
  const stmts: D1PreparedStatement[] = [];
  if (e.vocab_id) {
    stmts.push(
      db.prepare(`UPDATE vocab SET foreign_text = ?, native_text = ?, example = ?, notes = ? WHERE id = ? AND ${live}`).bind(e.foreign_text, e.native_text, e.example, e.notes, vocabId),
    );
  } else {
    stmts.push(
      db
        .prepare(`INSERT INTO vocab (id, list_id, foreign_text, native_text, example, notes, position, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${live}`)
        .bind(vocabId, e.list_id, e.foreign_text, e.native_text, e.example, e.notes, e.position, e.created_at),
      db.prepare(`INSERT OR IGNORE INTO vocab_tags (vocab_id, tag, tag_key) SELECT ?, tag, tag_key FROM vocab_queue_tags WHERE queue_id = ? AND ${live}`).bind(vocabId, e.id),
    );
  }
  stmts.push(
    db.prepare(`DELETE FROM distractors WHERE vocab_id = ? AND ${live}`).bind(vocabId),
    db.prepare(`DELETE FROM audio_clips WHERE vocab_id = ? AND ${live}`).bind(vocabId),
    ...options.map((text, i) =>
      db.prepare(`INSERT INTO distractors (id, vocab_id, position, text, model) SELECT ?, ?, ?, ?, ? WHERE ${live}`).bind(optionIds[i], vocabId, i, text, model),
    ),
    ...clips.map((c) => clipInsert(db, c, c.side === 'option' ? { vocabId: null, distractorId: optionIds[c.option!] } : { vocabId, distractorId: null }, t, live)),
    // Verb forms entered with a new verb (add_conjugation).
    db
      .prepare(
        `INSERT OR IGNORE INTO verb_forms (vocab_id, tense, row, position, text, cue, source, verified_at, notes, created_at)
         SELECT ?, tense, row, position, text, cue, source, verified_at, notes, created_at FROM vocab_queue_verb_forms WHERE queue_id = ? AND ${live}`,
      )
      .bind(vocabId, e.id),
    db.prepare('DELETE FROM vocab_queue WHERE id = ?').bind(e.id),
  );
  await db.batch(stmts);
  return 'adopted' as const;
};

/** One run of the worker: the due entries, PARALLEL at a time. */
export const processVocabQueue = async (db: D1Database, deps: QueueDeps, t = Date.now(), limit = 40) => {
  const due = (
    await db.prepare('SELECT * FROM vocab_queue WHERE next_attempt_at <= ? ORDER BY next_attempt_at, created_at LIMIT ?').bind(t, limit).all<QueuedWord>()
  ).results;
  const stats = { adopted: 0, failed: 0, gone: 0 };
  for (let i = 0; i < due.length; i += PARALLEL) {
    await Promise.all(
      due.slice(i, i + PARALLEL).map(async (e) => {
        try {
          stats[await adopt(db, deps, e, t)]++;
        } catch (err) {
          stats.failed++;
          console.error('vocab queue: failed', e.id, e.foreign_text, err);
          const msg = (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 500);
          await db
            .prepare('UPDATE vocab_queue SET attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE id = ?')
            .bind(msg, t + backoffMs(e.attempts + 1), e.id)
            .run();
        }
      }),
    );
  }
  return stats;
};

// ─────────────────────────────── clips of finished words ───────────────────────────────

/** SQL: the clip voice id (clipVoiceId) of a language column, for the current voices. */
const voiceIdSql = (synthId: string, langCol: string) => {
  const base = `lower(substr(${langCol}, 1, instr(${langCol} || '-', '-') - 1))`;
  const cases = Object.entries(VOICES)
    .map(([lang, v]) => `WHEN '${lang}' THEN '${clipVoiceId(synthId, v).replace(/'/g, "''")}'`)
    .join(' ');
  return `CASE ${base} ${cases} END`;
};

/**
 * Backfill and voice change (cron, every 5 minutes – so right after a deploy
 * too): finished words whose side or option has no clip of the current voice
 * get their clips and their audio_clips rows replaced. A clip already in R2
 * (same voice and spoken text → same key) is only checked (head), not made
 * again. Left alone: languages without a voice and texts with nothing to read
 * (empty spoken text) – decided here, so such a word is not picked again and
 * again. Up to `limit` words per run, 8 at a time.
 */
export const refreshClips = async (db: D1Database, deps: QueueDeps, t = Date.now(), limit = 200) => {
  const { synth } = deps;
  if (!synth || !deps.store) return 0;
  const fv = voiceIdSql(synth.id, 'l.foreign_lang');
  const nv = voiceIdSql(synth.id, 'l.native_lang');
  type Candidate = { id: string; list_id: string; foreign_text: string; native_text: string; fm: number; nm: number; om: number } & ListLangs;
  const candidates = (
    await db
      .prepare(
        `SELECT * FROM (
           SELECT v.id, v.list_id, v.foreign_text, v.native_text, l.foreign_lang, l.native_lang,
             (${fv} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audio_clips c WHERE c.vocab_id = v.id AND c.side = 'foreign' AND c.voice = ${fv})) AS fm,
             (${nv} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audio_clips c WHERE c.vocab_id = v.id AND c.side = 'native' AND c.voice = ${nv})) AS nm,
             (${fv} IS NOT NULL AND EXISTS (SELECT 1 FROM distractors d WHERE d.vocab_id = v.id
                AND NOT EXISTS (SELECT 1 FROM audio_clips c WHERE c.distractor_id = d.id AND c.voice = ${fv}))) AS om
           FROM vocab v JOIN lists l ON l.id = v.list_id
           WHERE NOT EXISTS (SELECT 1 FROM vocab_queue q WHERE q.vocab_id = v.id))
         WHERE fm OR nm OR om ORDER BY id`,
      )
      .all<Candidate>()
  ).results;
  const words: Candidate[] = [];
  for (const w of candidates) {
    if (words.length >= limit) break;
    let needed = (!!w.fm && !!speechText(w.foreign_text, w.foreign_lang)) || (!!w.nm && !!speechText(w.native_text, w.native_lang));
    if (!needed && w.om) {
      const missing = (
        await db
          .prepare(`SELECT d.text FROM distractors d JOIN vocab v ON v.id = d.vocab_id JOIN lists l ON l.id = v.list_id
                    WHERE d.vocab_id = ? AND NOT EXISTS (SELECT 1 FROM audio_clips c WHERE c.distractor_id = d.id AND c.voice = ${fv})`)
          .bind(w.id)
          .all<{ text: string }>()
      ).results;
      needed = missing.some((o) => !!speechText(o.text, w.foreign_lang));
    }
    if (needed) words.push(w);
  }
  let n = 0;
  for (let i = 0; i < words.length; i += PARALLEL) {
    await Promise.all(
      words.slice(i, i + PARALLEL).map(async (w) => {
        const options = (await db.prepare('SELECT id, text FROM distractors WHERE vocab_id = ? ORDER BY position').bind(w.id).all<{ id: string; text: string }>()).results;
        try {
          const clips = await makeClips(
            deps,
            [
              { side: 'foreign', lang: w.foreign_lang, text: w.foreign_text },
              { side: 'native', lang: w.native_lang, text: w.native_text },
              ...options.map((o, j) => ({ side: 'option' as const, option: j, lang: w.foreign_lang, text: o.text })),
            ],
            (c, err) =>
              logTtsFailure(db, {
                lang: c.lang,
                spoken: c.spoken,
                text: c.text,
                side: c.side === 'option' ? 'foreign' : c.side,
                vocabId: w.id,
                distractorId: c.side === 'option' ? options[c.option!].id : null,
                listId: w.list_id,
                source: 'queue',
                synthId: synth.id,
                ...failureDetail(err),
              }),
          );
          await db.batch([
            db.prepare('DELETE FROM audio_clips WHERE vocab_id = ? OR distractor_id IN (SELECT id FROM distractors WHERE vocab_id = ?)').bind(w.id, w.id),
            ...clips.map((c) => clipInsert(db, c, c.side === 'option' ? { vocabId: null, distractorId: options[c.option!].id } : { vocabId: w.id, distractorId: null }, t)),
          ]);
          n++;
        } catch (err) {
          console.error('refresh clips: failed', w.id, err);
        }
      }),
    );
  }
  return n;
};

/** The stored clip of a word side or option for the current voice, if its spoken text still fits. */
export const storedClip = async (
  db: D1Database,
  ref: ClipRef,
  voice: string,
  spoken: string,
) =>
  'distractorId' in ref
    ? db.prepare('SELECT r2_key FROM audio_clips WHERE distractor_id = ? AND voice = ? AND spoken = ?').bind(ref.distractorId, voice, spoken).first<{ r2_key: string }>()
    : db.prepare('SELECT r2_key FROM audio_clips WHERE vocab_id = ? AND side = ? AND voice = ? AND spoken = ?').bind(ref.vocabId, ref.side, voice, spoken).first<{ r2_key: string }>();
