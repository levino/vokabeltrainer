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

/** Spoken text is short: a word or a phrase (examples are not read). */
export const MAX_SPEAK_CHARS = 200;

/** Version of how clips are made (voice choice, SSML, normalisation). Part
 * of the R2 key (speech.ts) and of the clip URL: browsers and the service
 * worker keep clips forever (immutable), so a new version needs a new URL.
 * v3: standard neural voices, slower; exact decoding of the clip URL (before,
 * "What's the matter?" was read as "What's the matter 3F"). */
export const TTS_VERSION = 'v3';

/** Prefix of the clip route (src/pages/api/audio/[lang]/[...text].ts). */
export const AUDIO_PREFIX = '/api/audio/';

/** The text as it goes into the clip URL (and comes out of audioText). */
const urlText = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim();

/** URL of the read-aloud clip (served by src/pages/api/audio/[lang]/[...text].ts).
 * The text is one path segment, encoded with encodeURIComponent ("?" → %3F,
 * "/" → %2F); read it back with audioText, not with Astro's params. */
export const audioUrl = (text: string, lang: string): string =>
  `${AUDIO_PREFIX}${encodeURIComponent(lang)}/${encodeURIComponent(urlText(text))}?v=${TTS_VERSION}`;

/** Language and text of a clip URL's path (the raw, still encoded
 * `url.pathname`). Astro's route params are decoded with decodeURI, which
 * leaves reserved characters encoded (%3F, %23, %26, %2F, %2B, %24, %2C, %3A,
 * %3B, %3D, %40) and decodes repeatedly, so a "?" arrived as "%3F" and the
 * normaliser turned it into "3F". null when the path is not a clip URL or
 * its encoding is broken. */
export const audioText = (pathname: string): { lang: string; text: string } | null => {
  if (!pathname.startsWith(AUDIO_PREFIX)) return null;
  const rest = pathname.slice(AUDIO_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  try {
    return { lang: decodeURIComponent(rest.slice(0, slash)), text: decodeURIComponent(rest.slice(slash + 1)) };
  } catch {
    return null;
  }
};
