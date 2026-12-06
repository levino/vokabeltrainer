import { ttsText } from '../lib/tts-text';
import { audioUrl, baseLang, voiceFor } from '../lib/voices';

/** Read-aloud in the browser: clips from /api/audio/<lang>/<text> (Azure neural voices,
 * cached in R2 and by the browser). If that fails – previews have no Azure
 * key, or the network is gone – the browser's own voice reads instead
 * (speechSynthesis, only as this fallback). Languages without an Azure
 * voice (Latin) have no speaker button at all. */

export const canSpeak = (lang: string): boolean => !!voiceFor(lang);

let player: HTMLAudioElement | null = null;
/** Set when the server said "nicht eingerichtet": skip straight to the fallback. */
let serverVoices = true;

export const configureSpeech = (opts: { serverVoices: boolean }) => {
  serverVoices = opts.serverVoices;
};

/** The browser voice for a locale: exact locale first ("de-DE"), then any of
 * the language ("de-AT"); local voices before network ones. null: none known
 * yet – then only u.lang decides, never a voice of another language. */
export const pickBrowserVoice = <V extends { lang: string; localService?: boolean; default?: boolean }>(
  voices: readonly V[],
  locale: string,
): V | null => {
  const norm = (l: string) => l.replace('_', '-').toLowerCase();
  const want = norm(locale);
  const base = baseLang(locale);
  const rank = (v: V) => (norm(v.lang) === want ? 0 : 2) + (v.localService === false ? 1 : 0);
  const same = voices.filter((v) => baseLang(norm(v.lang)) === base);
  return same.sort((a, b) => rank(a) - rank(b))[0] ?? null;
};

/** Voices load asynchronously (Chrome, Safari): wait briefly for them. */
const browserVoices = (): Promise<SpeechSynthesisVoice[]> =>
  new Promise((resolve) => {
    const done = () => {
      speechSynthesis.removeEventListener('voiceschanged', done);
      resolve(speechSynthesis.getVoices());
    };
    speechSynthesis.addEventListener('voiceschanged', done);
    setTimeout(done, 700);
  });

const browserVoice = (text: string, lang: string): Promise<void> => {
  if (!('speechSynthesis' in window)) return Promise.resolve();
  const spoken = ttsText(text, lang);
  if (!spoken) return Promise.resolve();
  const locale = voiceFor(lang)?.locale ?? lang;
  const say = (voices: SpeechSynthesisVoice[]) =>
    new Promise<void>((resolve) => {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(spoken);
      const voice = pickBrowserVoice(voices, locale);
      // The locale always; the voice only when it speaks that language.
      u.lang = voice?.lang.replace('_', '-') ?? locale;
      if (voice) u.voice = voice;
      u.rate = 0.9;
      u.onend = () => resolve();
      u.onerror = () => resolve();
      speechSynthesis.speak(u);
    });
  // Synchronously when the voices are there (iOS: still inside the tap).
  const now = speechSynthesis.getVoices();
  return now.length ? say(now) : browserVoices().then(say);
};

export const stopSpeaking = () => {
  player?.pause();
  if ('speechSynthesis' in window) speechSynthesis.cancel();
};

/** Plays `text` in `lang`; resolves when it has finished (or failed). Call
 * it from a tap so iPad Safari allows the playback. */
export const speak = (text: string, lang: string): Promise<void> => {
  if (!canSpeak(lang) || !ttsText(text, lang)) return Promise.resolve();
  stopSpeaking();
  if (!serverVoices) return browserVoice(text, lang);
  // One reused element: once unlocked by a tap, iOS lets it play again.
  player ??= new Audio();
  const audio = player;
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (fallback: boolean) => {
      if (settled) return;
      settled = true;
      audio.onended = audio.onerror = null;
      if (fallback) void browserVoice(text, lang).then(resolve);
      else resolve();
    };
    audio.onended = () => finish(false);
    audio.onerror = () => finish(true);
    audio.src = audioUrl(text, lang);
    audio.play().catch((e: DOMException) => finish(e?.name !== 'NotAllowedError' && e?.name !== 'AbortError'));
  });
};
