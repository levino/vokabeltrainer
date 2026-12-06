/** Azure AI Speech: which voice reads a language aloud and which locale the
 * recogniser listens in. Shared by server and browser (no secrets here).
 * Languages without an entry (e.g. Latin) get no speaker button and are
 * checked by the kid herself in oral mode. */

export interface Voice {
  /** BCP-47 locale for TTS and speech recognition. */
  locale: string;
  /** Azure voice. Where available a DragonHD voice: these LLM-based voices
   * read a lone word in its most likely meaning (French „porter“ = tragen,
   * /pɔʁte/), while the standard neural voices guessed the loanword
   * „le porter“ (/pɔʁtɛʁ/). Checked with Azure pronunciation assessment. */
  voice: string;
}

export const VOICES: Record<string, Voice> = {
  de: { locale: 'de-DE', voice: 'de-DE-Seraphina:DragonHDLatestNeural' },
  en: { locale: 'en-GB', voice: 'en-GB-Sonia:DragonHDLatestNeural' },
  fr: { locale: 'fr-FR', voice: 'fr-FR-Vivienne:DragonHDLatestNeural' },
  es: { locale: 'es-ES', voice: 'es-ES-Ximena:DragonHDLatestNeural' },
  it: { locale: 'it-IT', voice: 'it-IT-Isabella:DragonHDLatestNeural' },
  nl: { locale: 'nl-NL', voice: 'nl-NL-FennaNeural' },
  pt: { locale: 'pt-PT', voice: 'pt-PT-RaquelNeural' },
  ru: { locale: 'ru-RU', voice: 'ru-RU-SvetlanaNeural' },
  pl: { locale: 'pl-PL', voice: 'pl-PL-ZofiaNeural' },
  tr: { locale: 'tr-TR', voice: 'tr-TR-EmelNeural' },
  zh: { locale: 'zh-CN', voice: 'zh-CN-Xiaochen:DragonHDLatestNeural' },
  ja: { locale: 'ja-JP', voice: 'ja-JP-Nanami:DragonHDLatestNeural' },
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

/** Spoken text is short: a word or a phrase (examples are not read). */
export const MAX_SPEAK_CHARS = 200;

/** URL of the read-aloud clip (served by src/pages/api/audio/[lang]/[...text].ts). */
export const audioUrl = (text: string, lang: string): string =>
  `/api/audio/${encodeURIComponent(lang)}/${encodeURIComponent(text.normalize('NFC').replace(/\s+/g, ' ').trim())}`;
