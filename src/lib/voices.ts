/** Azure AI Speech: which voice reads a language aloud and which locale the
 * recogniser listens in. Shared by server and browser (no secrets here).
 * Languages without an entry (e.g. Latin) get no speaker button and are
 * checked by the kid herself in oral mode. */

export interface Voice {
  /** BCP-47 locale for TTS and speech recognition. */
  locale: string;
  /** Azure neural voice (standard neural: clear, fast, cheap; picked for slow, clear single words). */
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

export const voiceFor = (lang: string): Voice | null => VOICES[lang] ?? null;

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
