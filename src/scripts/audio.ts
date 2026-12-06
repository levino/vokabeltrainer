import { audioUrl, voiceFor } from '../lib/voices';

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

const browserVoice = (text: string, lang: string): Promise<void> =>
  new Promise((resolve) => {
    if (!('speechSynthesis' in window)) return resolve();
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = voiceFor(lang)?.locale ?? lang;
    const voice = speechSynthesis.getVoices().find((v) => v.lang.replace('_', '-').startsWith(u.lang.slice(0, 2)));
    if (voice) u.voice = voice;
    u.rate = 0.9;
    u.onend = () => resolve();
    u.onerror = () => resolve();
    speechSynthesis.speak(u);
  });

export const stopSpeaking = () => {
  player?.pause();
  if ('speechSynthesis' in window) speechSynthesis.cancel();
};

/** Plays `text` in `lang`; resolves when it has finished (or failed). Call
 * it from a tap so iPad Safari allows the playback. */
export const speak = (text: string, lang: string): Promise<void> => {
  if (!canSpeak(lang) || !text.trim()) return Promise.resolve();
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
