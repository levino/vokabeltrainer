/** Azure AI Speech: which voice reads a language aloud and which locale the
 * recogniser listens in. Shared by server and browser (no secrets here).
 * Languages without an entry (e.g. Latin) get no speaker button and are
 * checked by the kid herself in oral mode. */

export interface Voice {
  /** BCP-47 locale for TTS and speech recognition. */
  locale: string;
  /** Azure voice: a standard (monolingual) neural voice. They take
   * <prosody rate>, so they read slower for kids (SPEAK_RATE in speech.ts);
   * the DragonHD voices used before ignore <prosody> and could not be slowed
   * down. A lone French word that is also an English loanword („porter“) gets
   * its verb pronunciation from a <phoneme> hint (FR_PHONEMES in speech.ts). */
  voice: string;
}

export const VOICES: Record<string, Voice> = {
  de: { locale: 'de-DE', voice: 'de-DE-KatjaNeural' },
  en: { locale: 'en-GB', voice: 'en-GB-SoniaNeural' },
  fr: { locale: 'fr-FR', voice: 'fr-FR-DeniseNeural' },
  es: { locale: 'es-ES', voice: 'es-ES-ElviraNeural' },
  it: { locale: 'it-IT', voice: 'it-IT-ElsaNeural' },
  nl: { locale: 'nl-NL', voice: 'nl-NL-FennaNeural' },
  pt: { locale: 'pt-PT', voice: 'pt-PT-RaquelNeural' },
  ru: { locale: 'ru-RU', voice: 'ru-RU-SvetlanaNeural' },
  pl: { locale: 'pl-PL', voice: 'pl-PL-ZofiaNeural' },
  tr: { locale: 'tr-TR', voice: 'tr-TR-EmelNeural' },
  zh: { locale: 'zh-CN', voice: 'zh-CN-XiaoxiaoNeural' },
  ja: { locale: 'ja-JP', voice: 'ja-JP-NanamiNeural' },
  el: { locale: 'el-GR', voice: 'el-GR-AthinaNeural' },
  sv: { locale: 'sv-SE', voice: 'sv-SE-SofieNeural' },
  da: { locale: 'da-DK', voice: 'da-DK-ChristelNeural' },
};

/** Base language of a code: "de", "de-DE", "de_at", " DE " → "de". */
export const baseLang = (lang: string): string => (lang ?? '').trim().toLowerCase().split(/[-_]/)[0];

/** The voice for a language code. Region variants map to the base language
 * ("de-de" → German), never to another language's voice. */
export const voiceFor = (lang: string): Voice | null => {
  const b = baseLang(lang);
  return Object.prototype.hasOwnProperty.call(VOICES, b) ? VOICES[b] : null;
};

/** Locales with Azure pronunciation assessment (learn.microsoft.com, language
 * support → pronunciation assessment). Others are only recognised. */
const PRONUNCIATION = new Set([
  'da-DK', 'de-DE', 'en-GB', 'es-ES', 'fr-FR', 'it-IT', 'ja-JP', 'nl-NL', 'pl-PL', 'pt-PT', 'ru-RU', 'sv-SE', 'zh-CN',
]);
export const hasPronunciation = (lang: string): boolean => PRONUNCIATION.has(voiceFor(lang)?.locale ?? '');


/** Version of how clips are made (voice choice, SSML, normalisation). Part
 * of the R2 key and of the clip hash in the clip URL (speech.ts#clipHash).
 * v3: standard neural voices, slower; "?" kept (before, "What's the
 * matter?" was read as "What's the matter 3F"). */
export const TTS_VERSION = 'v3';

/** Prefix of the clip route (src/pages/api/audio/[vocabId]/[side].ts). */
export const AUDIO_PREFIX = '/api/audio/';

/** What a clip reads: one side of a word (vocab.foreign_text / native_text)
 * or one multiple-choice option (a row of the table distractors). The spoken
 * text is computed from it on the fly (speech-texts.ts). */
export type ClipRef = { vocabId: string; side: 'foreign' | 'native' } | { distractorId: string };

export const isDistractorRef = (r: ClipRef): r is { distractorId: string } => 'distractorId' in r;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Path of a clip: /api/audio/<vocabId>/<side> or /api/audio/d/<distractorId>. */
export const clipPath = (r: ClipRef): string =>
  isDistractorRef(r) ? `${AUDIO_PREFIX}d/${encodeURIComponent(r.distractorId)}` : `${AUDIO_PREFIX}${encodeURIComponent(r.vocabId)}/${r.side}`;

/** Short label of a clip for logs and reports: "<vocabId>/foreign" or "d/<distractorId>". */
export const clipLabel = (r: ClipRef): string => clipPath(r).slice(AUDIO_PREFIX.length);

/** URL of a clip: clipPath + ?v=<hash>. No text in the URL: the route reads
 * the card text from D1. `hash` (speech.ts#clipHash, made from voice, version
 * and spoken text) changes with the text, so a browser or the service worker
 * never plays an old clip after a word was corrected. */
export const clipUrl = (r: ClipRef, hash: string): string => `${clipPath(r)}?v=${encodeURIComponent(hash)}`;

/** The word and side (or the distractor) of a clip path (null if it is none). */
export const parseClipPath = (pathname: string): ClipRef | null => {
  if (!pathname.startsWith(AUDIO_PREFIX)) return null;
  const [a, b, ...rest] = pathname.slice(AUDIO_PREFIX.length).split('/');
  if (rest.length || !a || !b) return null;
  if (a === 'd') return ID.test(b) ? { distractorId: b } : null;
  if (!ID.test(a) || (b !== 'foreign' && b !== 'native')) return null;
  return { vocabId: a, side: b };
};
