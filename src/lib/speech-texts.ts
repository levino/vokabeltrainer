import { clipVersion } from './speech';
import { ttsText } from './tts-text';
import { type ClipRef, clipUrl, isDistractorRef, voiceFor } from './voices';

/** What a clip reads, computed on the fly – nothing of it is stored: the
 * card text as stored in D1 (vocab.foreign_text / native_text, or
 * distractors.text for a multiple-choice option) normalised for the list's
 * language with ttsText (tts-text.ts). Used alike by the clip route
 * GET /api/audio/…, the TTS queue and the page that makes the clip URLs; the
 * text never comes from the URL. '' = nothing to read (no clip, no speaker
 * button, no error). */

/** The spoken text of a card text in `lang` ('' = nothing to read). */
export const speechText = (text: string, lang: string): string => ttsText(text ?? '', lang);

// ─────────────────────────────── reading a clip ───────────────────────────────

interface WordRow {
  id: string;
  list_id: string;
  foreign_text: string;
  native_text: string;
  foreign_lang: string;
  native_lang: string;
}
interface OptionRow extends WordRow {
  d_id: string;
  direction: 'to_foreign' | 'to_native';
  d_text: string;
}

const WORD_SELECT = `SELECT v.id, v.list_id, v.foreign_text, v.native_text, l.foreign_lang, l.native_lang
  FROM vocab v JOIN lists l ON l.id = v.list_id`;
const OPTION_SELECT = `SELECT d.id AS d_id, d.direction, d.text AS d_text, v.id, v.list_id, v.foreign_text, v.native_text, l.foreign_lang, l.native_lang
  FROM distractors d JOIN vocab v ON v.id = d.vocab_id JOIN lists l ON l.id = v.list_id`;

/** One clip: what it reads (ref), the word it belongs to, the language side,
 * the spoken text (computed from the card text; '' = nothing to read) and the
 * card text (for logs). */
export interface Clip {
  ref: ClipRef;
  vocabId: string;
  distractorId: string | null;
  side: 'foreign' | 'native';
  listId: string;
  lang: string;
  spoken: string;
  text: string;
}

const wordClip = (r: WordRow, side: 'foreign' | 'native'): Clip => {
  const lang = side === 'foreign' ? r.foreign_lang : r.native_lang;
  const text = side === 'foreign' ? r.foreign_text : r.native_text;
  return { ref: { vocabId: r.id, side }, vocabId: r.id, distractorId: null, side, listId: r.list_id, lang, spoken: speechText(text, lang), text };
};

const optionClip = (r: OptionRow): Clip => {
  const side = r.direction === 'to_foreign' ? 'foreign' : 'native';
  const lang = side === 'foreign' ? r.foreign_lang : r.native_lang;
  return { ref: { distractorId: r.d_id }, vocabId: r.id, distractorId: r.d_id, side, listId: r.list_id, lang, spoken: speechText(r.d_text, lang), text: r.d_text };
};

/** visibleToFamilySql (db.ts), inlined to keep this module free of db.ts. */
const visibleSql = `((l.class_id IS NULL AND l.family_id = ?1)
  OR l.class_id IN (SELECT cm.class_id FROM class_members cm WHERE cm.family_id = ?1))`;

/** A clip the family may hear: the word must be in one of its lists or a list
 * of its classes – the words its kids learn (same rule as getVocabInFamily).
 * null: no such word or option, or not visible. */
export const clipForFamily = async (db: D1Database, familyId: string, ref: ClipRef): Promise<Clip | null> => {
  if (isDistractorRef(ref)) {
    const r = await db.prepare(`${OPTION_SELECT} WHERE d.id = ?2 AND ${visibleSql}`).bind(familyId, ref.distractorId).first<OptionRow>();
    return r ? optionClip(r) : null;
  }
  const r = await db.prepare(`${WORD_SELECT} WHERE v.id = ?2 AND ${visibleSql}`).bind(familyId, ref.vocabId).first<WordRow>();
  return r ? wordClip(r, ref.side) : null;
};

/** Every clip of a word (both sides and its distractors) – queue consumer.
 * null: no such word. */
export const clipsOfWord = async (db: D1Database, vocabId: string): Promise<Clip[] | null> => {
  const r = await db.prepare(`${WORD_SELECT} WHERE v.id = ?`).bind(vocabId).first<WordRow>();
  if (!r) return null;
  const options = (await db.prepare(`${OPTION_SELECT} WHERE d.vocab_id = ? ORDER BY d.direction, d.position`).bind(vocabId).all<OptionRow>()).results;
  return [wordClip(r, 'foreign'), wordClip(r, 'native'), ...options.map(optionClip)];
};

// ─────────────────────────────── clip URLs of a round ───────────────────────────────

/** What a learning card needs to say where its clips are. */
export interface AudioCard {
  vocabId: string;
  direction: 'to_native' | 'to_foreign';
  mc?: string[];
  /** What each multiple-choice option is (same order as mc): a word's side or a distractor. */
  mcRefs?: (ClipRef | null)[];
}
/** Clip URLs of a card: '' = nothing to read (no voice, or the text has
 * nothing speakable – no speaker button); null = error, an option without a
 * stored source – „Kein Ton verfügbar“. */
export interface CardAudio {
  prompt: string | null;
  answer: string | null;
  mc?: (string | null)[];
}

export const promptRef = (c: Pick<AudioCard, 'vocabId' | 'direction'>): ClipRef => ({ vocabId: c.vocabId, side: c.direction === 'to_native' ? 'foreign' : 'native' });
export const answerRef = (c: Pick<AudioCard, 'vocabId' | 'direction'>): ClipRef => ({ vocabId: c.vocabId, side: c.direction === 'to_native' ? 'native' : 'foreign' });

/** The words whose clips a round plays (the queue makes them, clipsOfWord). */
export const wordsOfCards = (cards: readonly AudioCard[]): string[] => [
  ...new Set(cards.flatMap((c) => [c.vocabId, ...(c.mcRefs ?? []).flatMap((r) => (r && !isDistractorRef(r) ? [r.vocabId] : []))])),
];

/**
 * The clip URLs of the cards of a round, from the card texts as they are now
 * (a word corrected since the round was made gets its new clip). `?v=` is a
 * hash of version, voice and the computed spoken text.
 */
export const withAudio = async <C extends AudioCard>(db: D1Database, cards: readonly C[]): Promise<(C & { audio: CardAudio })[]> => {
  const wordIds = wordsOfCards(cards);
  const optionIds = [...new Set(cards.flatMap((c) => (c.mcRefs ?? []).flatMap((r) => (r && isDistractorRef(r) ? [r.distractorId] : []))))];
  const [words, options] = await Promise.all([
    wordIds.length ? db.prepare(`${WORD_SELECT} WHERE v.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(wordIds)).all<WordRow>() : { results: [] as WordRow[] },
    optionIds.length ? db.prepare(`${OPTION_SELECT} WHERE d.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(optionIds)).all<OptionRow>() : { results: [] as OptionRow[] },
  ]);
  const wordById = new Map(words.results.map((r) => [r.id, r]));
  const optionById = new Map(options.results.map((r) => [r.d_id, r]));
  const url = async (ref: ClipRef | null | undefined): Promise<string | null> => {
    if (!ref) return null;
    let clip: Clip | null = null;
    if (isDistractorRef(ref)) {
      const r = optionById.get(ref.distractorId);
      clip = r ? optionClip(r) : null;
    } else {
      const r = wordById.get(ref.vocabId);
      clip = r ? wordClip(r, ref.side) : null;
    }
    if (!clip) return null;
    const voice = voiceFor(clip.lang);
    if (!voice) return '';
    return clip.spoken ? clipUrl(ref, await clipVersion(voice, clip.spoken)) : '';
  };
  return Promise.all(
    cards.map(async (c) => {
      const audio: CardAudio = { prompt: await url(promptRef(c)), answer: await url(answerRef(c)) };
      if (c.mc) audio.mc = await Promise.all(c.mc.map((_, i) => url(c.mcRefs?.[i])));
      return { ...c, audio };
    }),
  );
};
