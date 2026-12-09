import { clipVersion, speakableText } from './speech';
import { type ClipRef, clipUrl, voiceFor } from './voices';

/** The spoken text of every word, stored in D1 (migration 0026): what the
 * clip route GET /api/audio/<vocabId>/<side> and the TTS queue read aloud.
 *   vocab.foreign_speech / native_speech        – the two sides of the word
 *   vocab_distractors.to_foreign_speech / …     – JSON arrays, one per stored
 *                                                 multiple-choice distractor
 * Written with the word (db.ts addVocab, updateVocab, saveDistractors) and
 * again when a list's languages change (normalising depends on the language).
 * '' = nothing to read. NULL = not filled yet (rows from before migration
 * 0026): fillSpeechTexts fills them (queue job per word, daily cron); at play
 * time a NULL is an error („Kein Ton verfügbar“), never the card text instead. */

/** The spoken text of a card text in `lang` ('' = nothing to read). */
export const speechText = (text: string, lang: string): string => speakableText(text ?? '', lang);

const parseArray = (json: string | null | undefined): unknown[] => {
  try {
    const a = JSON.parse(json ?? '[]');
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
};

/** Spoken texts of a stored distractor array (same order, same length). */
export const distractorSpeech = (json: string | null | undefined, lang: string): string =>
  JSON.stringify(parseArray(json).map((x) => (typeof x === 'string' ? speechText(x, lang) : '')));

interface SpeechRow {
  id: string;
  foreign_text: string;
  native_text: string;
  foreign_speech: string | null;
  native_speech: string | null;
  foreign_lang: string;
  native_lang: string;
  d_id: string | null;
  to_foreign: string | null;
  to_native: string | null;
  to_foreign_speech: string | null;
  to_native_speech: string | null;
}

const MISSING = `(v.foreign_speech IS NULL OR v.native_speech IS NULL
  OR (d.vocab_id IS NOT NULL AND (d.to_foreign_speech IS NULL OR d.to_native_speech IS NULL)))`;

/**
 * (Re)computes the stored spoken texts of words: of a list (`listId`, after its
 * languages changed), of some words (`vocabIds`) or – with `missingOnly` – of
 * the words that have none yet (backfill). Only changed rows are written, and
 * only if the word (or its distractors) did not change meanwhile. Returns the
 * number of rows written.
 */
export const fillSpeechTexts = async (
  db: D1Database,
  opts: { listId?: string; vocabIds?: readonly string[]; missingOnly?: boolean; limit?: number } = {},
): Promise<number> => {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.listId) {
    where.push('v.list_id = ?');
    args.push(opts.listId);
  }
  if (opts.vocabIds) {
    if (!opts.vocabIds.length) return 0;
    where.push('v.id IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify([...new Set(opts.vocabIds)]));
  }
  if (opts.missingOnly) where.push(MISSING);
  const limit = Math.max(1, Math.min(5000, opts.limit ?? 1000));
  const rows = (
    await db
      .prepare(
        `SELECT v.id, v.foreign_text, v.native_text, v.foreign_speech, v.native_speech, l.foreign_lang, l.native_lang,
                d.vocab_id AS d_id, d.to_foreign, d.to_native, d.to_foreign_speech, d.to_native_speech
         FROM vocab v JOIN lists l ON l.id = v.list_id LEFT JOIN vocab_distractors d ON d.vocab_id = v.id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} LIMIT ${limit}`,
      )
      .bind(...args)
      .all<SpeechRow>()
  ).results;
  const vocabStmt = db.prepare('UPDATE vocab SET foreign_speech = ?, native_speech = ? WHERE id = ? AND foreign_text = ? AND native_text = ?');
  const dStmt = db.prepare(
    'UPDATE vocab_distractors SET to_foreign_speech = ?, to_native_speech = ? WHERE vocab_id = ? AND to_foreign = ? AND to_native = ?',
  );
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    const f = speechText(r.foreign_text, r.foreign_lang);
    const n = speechText(r.native_text, r.native_lang);
    if (f !== r.foreign_speech || n !== r.native_speech) stmts.push(vocabStmt.bind(f, n, r.id, r.foreign_text, r.native_text));
    if (r.d_id != null) {
      const df = distractorSpeech(r.to_foreign, r.foreign_lang);
      const dn = distractorSpeech(r.to_native, r.native_lang);
      if (df !== r.to_foreign_speech || dn !== r.to_native_speech) stmts.push(dStmt.bind(df, dn, r.id, r.to_foreign, r.to_native));
    }
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return stmts.length;
};

/** Backfill until nothing is missing (bounded): daily cron. */
export const fillMissingSpeechTexts = async (db: D1Database, rounds = 20): Promise<number> => {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    const n = await fillSpeechTexts(db, { missingOnly: true, limit: 1000 });
    total += n;
    if (n === 0) break;
  }
  return total;
};

// ─────────────────────────────── reading a clip ───────────────────────────────

interface ClipRow {
  id: string;
  list_id: string;
  foreign_text: string;
  native_text: string;
  foreign_speech: string | null;
  native_speech: string | null;
  foreign_lang: string;
  native_lang: string;
  to_foreign: string | null;
  to_native: string | null;
  to_foreign_speech: string | null;
  to_native_speech: string | null;
}

const CLIP_SELECT = `SELECT v.id, v.list_id, v.foreign_text, v.native_text, v.foreign_speech, v.native_speech, l.foreign_lang, l.native_lang,
         d.to_foreign, d.to_native, d.to_foreign_speech, d.to_native_speech
  FROM vocab v JOIN lists l ON l.id = v.list_id LEFT JOIN vocab_distractors d ON d.vocab_id = v.id`;

/** One clip of a word as stored: language, spoken text (null = not filled
 * yet: an error) and the card text (for logs). */
export interface Clip {
  ref: ClipRef;
  listId: string;
  lang: string;
  spoken: string | null;
  text: string;
}

const clipOf = (r: ClipRow, ref: ClipRef): Clip | null => {
  const lang = ref.side === 'foreign' ? r.foreign_lang : r.native_lang;
  if (ref.mc == null) {
    const spoken = ref.side === 'foreign' ? r.foreign_speech : r.native_speech;
    return { ref, listId: r.list_id, lang, spoken, text: ref.side === 'foreign' ? r.foreign_text : r.native_text };
  }
  const texts = parseArray(ref.side === 'foreign' ? r.to_foreign : r.to_native);
  if (ref.mc >= texts.length || typeof texts[ref.mc] !== 'string') return null;
  const spokenJson = ref.side === 'foreign' ? r.to_foreign_speech : r.to_native_speech;
  const spoken = spokenJson == null ? null : parseArray(spokenJson)[ref.mc];
  return { ref, listId: r.list_id, lang, spoken: typeof spoken === 'string' ? spoken : null, text: texts[ref.mc] as string };
};

/** visibleToFamilySql (db.ts), inlined to keep this module free of db.ts. */
const visibleSql = `((l.class_id IS NULL AND l.family_id = ?1)
  OR l.class_id IN (SELECT cm.class_id FROM class_members cm WHERE cm.family_id = ?1))`;

/** A clip the family may hear: the word must be in one of its lists or a list
 * of its classes – the words its kids learn (same rule as getVocabInFamily).
 * null: no such word or clip, or not visible. */
export const clipForFamily = async (db: D1Database, familyId: string, ref: ClipRef): Promise<Clip | null> => {
  const r = await db.prepare(`${CLIP_SELECT} WHERE v.id = ?2 AND ${visibleSql}`).bind(familyId, ref.vocabId).first<ClipRow>();
  return r ? clipOf(r, ref) : null;
};

/** Every clip of a word (both sides and its stored distractors) – queue
 * consumer. null: no such word. */
export const clipsOfWord = async (db: D1Database, vocabId: string): Promise<Clip[] | null> => {
  const r = await db.prepare(`${CLIP_SELECT} WHERE v.id = ?`).bind(vocabId).first<ClipRow>();
  if (!r) return null;
  const refs: ClipRef[] = [
    { vocabId, side: 'foreign' },
    { vocabId, side: 'native' },
    ...parseArray(r.to_foreign).map((_, mc) => ({ vocabId, side: 'foreign' as const, mc })),
    ...parseArray(r.to_native).map((_, mc) => ({ vocabId, side: 'native' as const, mc })),
  ];
  return refs.map((ref) => clipOf(r, ref)).filter((c): c is Clip => !!c);
};

// ─────────────────────────────── clip URLs of a round ───────────────────────────────

/** What a learning card needs to say where its clips are. */
export interface AudioCard {
  vocabId: string;
  direction: 'to_native' | 'to_foreign';
  mc?: string[];
  /** Where each multiple-choice option's spoken text is stored (same order as mc). */
  mcRefs?: (ClipRef | null)[];
}
/** Clip URLs of a card: '' = nothing to read (no voice, or the text has
 * nothing speakable); null = error, the spoken text is missing (not filled
 * yet, or an option without a stored source) – „Kein Ton verfügbar“. */
export interface CardAudio {
  prompt: string | null;
  answer: string | null;
  mc?: (string | null)[];
}

export const promptRef = (c: Pick<AudioCard, 'vocabId' | 'direction'>): ClipRef => ({ vocabId: c.vocabId, side: c.direction === 'to_native' ? 'foreign' : 'native' });
export const answerRef = (c: Pick<AudioCard, 'vocabId' | 'direction'>): ClipRef => ({ vocabId: c.vocabId, side: c.direction === 'to_native' ? 'native' : 'foreign' });

/**
 * The clip URLs of the cards of a round, from the stored spoken texts as they
 * are now (a word corrected since the round was made gets its new clip).
 * `missing`: words whose spoken text is not filled yet – an error, logged here;
 * the caller queues them (the queue job fills it).
 */
export const withAudio = async <C extends AudioCard>(db: D1Database, cards: readonly C[]): Promise<{ cards: (C & { audio: CardAudio })[]; missing: string[] }> => {
  const ids = [...new Set(cards.flatMap((c) => [c.vocabId, ...(c.mcRefs ?? []).flatMap((r) => (r ? [r.vocabId] : []))]))];
  const rows = ids.length
    ? (await db.prepare(`${CLIP_SELECT} WHERE v.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<ClipRow>()).results
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = new Set<string>();
  const url = async (ref: ClipRef | null | undefined): Promise<string | null> => {
    const r = ref && byId.get(ref.vocabId);
    if (!ref || !r) return null;
    const clip = clipOf(r, ref);
    if (!clip) return null;
    const voice = voiceFor(clip.lang);
    if (!voice) return '';
    if (clip.spoken == null) {
      missing.add(ref.vocabId);
      return null;
    }
    return clip.spoken ? clipUrl(ref, await clipVersion(voice, clip.spoken)) : '';
  };
  const out = await Promise.all(
    cards.map(async (c) => {
      const audio: CardAudio = { prompt: await url(promptRef(c)), answer: await url(answerRef(c)) };
      if (c.mc) audio.mc = await Promise.all(c.mc.map((_, i) => url(c.mcRefs?.[i])));
      return { ...c, audio };
    }),
  );
  if (missing.size) console.error('tts: spoken text missing (not filled yet)', [...missing].join(','));
  return { cards: out, missing: [...missing] };
};
