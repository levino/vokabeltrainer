import { ttsText } from './tts-text';
import { audioUrl, voiceFor } from './voices';

/**
 * Offline mode, the pure parts (the browser side: src/scripts/offline.ts).
 * Like Duolingo's downloaded lessons / Anki's offline-first: today's rounds
 * are made and downloaded when the kid page is opened online, played
 * offline, and what was done is sent later; the server is the source of
 * truth, resends are ignored by id.
 */

/** Same shape as db.ts RoundProgress / learn.ts. */
export interface RoundProgress {
  pos: number;
  attempts: number;
  firstTryGood: number;
  missed: number[];
  elapsedMs: number;
}

/** Where to go on in a round: the server's state (in the page, maybe a copy
 * from the cache) or what this tablet stored with its last answer – whichever
 * got further (answers only move a round forward). */
export const mergeProgress = (server: RoundProgress | null, local: RoundProgress | null | undefined): RoundProgress | null => {
  if (!local) return server;
  if (!server) return local.pos > 0 || local.attempts > 0 ? local : null;
  return local.pos > server.pos || (local.pos === server.pos && local.attempts > server.attempts) ? local : server;
};

/** Clip URLs (/api/audio/…) of everything a round may read aloud: prompt,
 * answer, multiple-choice options – as in tts-queue.ts#cardJobs, only texts
 * with an Azure voice. */
export const roundAudioUrls = (
  cards: readonly { prompt: string; promptLang: string; answer: string; answerLang: string; mc?: readonly string[] | null }[],
): string[] => {
  const urls = new Set<string>();
  const add = (text: string, lang: string) => {
    if (voiceFor(lang) && ttsText(text, lang)) urls.add(audioUrl(text, lang));
  };
  for (const c of cards) {
    add(c.prompt, c.promptLang);
    add(c.answer, c.answerLang);
    for (const o of c.mc ?? []) add(o, c.answerLang);
  }
  return [...urls];
};

export interface Pending {
  answers: number;
  rounds: number;
  photos: number;
}

/** "3 Antworten warten auf Upload", "2 Antworten und 1 Foto warten auf Upload"; null when nothing waits. */
export const syncStatusText = (p: Pending): string | null => {
  const parts: [number, string, string][] = [
    [p.answers, 'Antwort', 'Antworten'],
    [p.rounds, 'Runde', 'Runden'],
    [p.photos, 'Foto', 'Fotos'],
  ];
  const words = parts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  if (!words.length) return null;
  const list = words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} und ${words[words.length - 1]}`;
  const one = words.length === 1 && p.answers + p.rounds + p.photos === 1;
  return `${list} ${one ? 'wartet' : 'warten'} auf Upload`;
};

/** What to do with a photo taken offline after trying to send it (status of
 * /api/tests/<id>/read or /finish; 0 = no connection): try again later,
 * done (drop it), or failed (drop it, tell the kid on the test page). */
export const photoOutcome = (status: number): 'retry' | 'done' | 'failed' => {
  if (status === 0 || status === 401 || status >= 500) return 'retry';
  // Finished meanwhile (409) or the test is gone (404): nothing left to do.
  if (status === 409 || status === 404 || (status >= 200 && status < 300)) return 'done';
  return 'failed';
};
