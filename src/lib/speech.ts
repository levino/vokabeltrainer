import { judgeAnswer } from './match';
import { ttsText } from './tts-text';
import { baseLang, hasPronunciation, TTS_VERSION, type Voice, voiceFor } from './voices';
import { silentWav } from './wav';

/** Azure AI Speech over REST: neural text-to-speech (cached in R2) and
 * short-audio recognition with pronunciation assessment. The key stays on
 * the server; the browser talks to /api/audio/<vocabId>/<side> and /api/speech. Everything is
 * injectable so tests and local development run without Azure. */

export class SpeechError extends Error {
  constructor(
    message: string,
    readonly reason: 'nothing' | 'unavailable',
    /** What went wrong underneath (Azure HTTP status and body, network error), for the failure log. */
    readonly detail?: { status?: number; error?: string; attempts?: number },
  ) {
    super(message);
  }
}

/** Azure answers worth a second try: overloaded, throttled or a server error. */
export const isTransientStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const TIMEOUT_MS = 15_000;

// ─────────────────────────────── text to speech ───────────────────────────────

export interface Synthesizer {
  /** Part of the cache key: stub clips never mix with real ones. */
  readonly id: string;
  readonly contentType: string;
  synthesize(text: string, voice: Voice): Promise<ArrayBuffer>;
}

/** Clearly slower than normal: the listeners are kids learning the word.
 * Standard neural voices honour it; DragonHD voices ignore <prosody> (Azure
 * lists it as unsupported for them), which is why VOICES has none of them. */
export const SPEAK_RATE = '-20%';

/** Bumped when the voices, the SSML or the text normalisation change: new R2
 * keys (and new clip URLs, see TTS_VERSION), so clips made the old way are
 * never served again. v2: <lang> for DragonHD, ttsText normalisation.
 * v3: standard neural voices at SPEAK_RATE, phoneme hints, "?" kept. */
const SSML_VERSION = TTS_VERSION;

/** What gets read: the card text, normalised for speech in `lang` (tts-text.ts).
 * Computed on the fly from the card text in D1 (speech-texts.ts) by the play
 * route, the queue and the page that makes clip URLs – never text from a URL. */
export const speakableText = (text: string, lang: string): string => ttsText(text, lang);

/** DragonHD (and other HD) voices are multilingual and guess the language of
 * the text unless told; they take <lang> but not <prosody>. */
export const isHdVoice = (voice: Voice): boolean => voice.voice.includes(':');

export const escapeXml = (s: string): string =>
  s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);

/** French words that are also English loanwords: the standard voice reads
 * a lone „porter“ as the beer (/pɔʁtɛʁ/). Outside a noun phrase („le porter“)
 * they are the verb, so the voice gets its IPA. */
export const FR_PHONEMES: Record<string, string> = {
  porter: 'pɔʁte',
  reporter: 'ʁəpɔʁte',
  supporter: 'sypɔʁte',
  poster: 'pɔste',
  tester: 'tɛste',
};
const FR_WORD = new RegExp(
  `(?<!(?<![\\p{L}])(?:le|un|du|au|ce|cet|mon|ton|son|notre|votre|leur)\\s+)(?<![\\p{L}])(${Object.keys(FR_PHONEMES).join('|')})(?![\\p{L}])`,
  'giu',
);

/** Pronunciation hints (<phoneme>) for the escaped text. */
export const phonemeHints = (escaped: string, voice: Voice): string =>
  baseLang(voice.locale) === 'fr'
    ? escaped.replace(FR_WORD, (w: string) => `<phoneme alphabet="ipa" ph="${FR_PHONEMES[w.toLowerCase()]}">${w}</phoneme>`)
    : escaped;

/** SSML for one clip. Standard voices: slower (<prosody rate>); a "?" stays in
 * the text and gives the question its rising intonation. */
export const ssml = (text: string, voice: Voice): string =>
  `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${voice.locale}">` +
  `<voice name="${voice.voice}">` +
  (isHdVoice(voice)
    ? `<lang xml:lang="${voice.locale}">${escapeXml(text)}</lang>`
    : `<prosody rate="${SPEAK_RATE}">${phonemeHints(escapeXml(text), voice)}</prosody>`) +
  `</voice></speak>`;

/** Tries per clip: a transient Azure error (5xx, 429, timeout, network) gets
 * one more try after a short pause; a 4xx (bad SSML, wrong key) does not. */
export const SYNTH_TRIES = 2;

export const azureSynthesizer = (
  key: string,
  region: string,
  fetcher: typeof fetch = fetch,
  opts: { tries?: number; pauseMs?: number } = {},
): Synthesizer => ({
  id: 'azure',
  contentType: 'audio/mpeg',
  async synthesize(text, voice) {
    const tries = opts.tries ?? SYNTH_TRIES;
    let last: { status?: number; error: string } = { error: 'no attempt' };
    let attempt = 0;
    while (attempt < tries) {
      attempt++;
      if (attempt > 1) await new Promise((r) => setTimeout(r, opts.pauseMs ?? 400));
      try {
        const res = await fetcher(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
          method: 'POST',
          headers: {
            'Ocp-Apim-Subscription-Key': key,
            'Content-Type': 'application/ssml+xml',
            'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
            'User-Agent': 'vokabeltrainer',
          },
          body: ssml(text, voice),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.ok) {
          const audio = await res.arrayBuffer();
          if (audio.byteLength > 0) return audio;
          last = { status: res.status, error: 'empty audio' };
          continue;
        }
        last = { status: res.status, error: (await res.text().catch(() => '')).slice(0, 300) || res.statusText };
        console.error('tts: azure', res.status, last.error, `try ${attempt}/${tries}`);
        if (!isTransientStatus(res.status)) break;
      } catch (e) {
        last = { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
        console.error('tts: azure request failed', last.error, `try ${attempt}/${tries}`);
      }
    }
    return fail(last, attempt);
  },
});

const fail = (last: { status?: number; error: string }, attempts: number): never => {
  throw new SpeechError('Vorlesen klappt gerade nicht.', 'unavailable', { ...last, attempts });
};

/** Development and e2e: a short silent WAV (see speechFor in config.ts). */
export const stubSynthesizer: Synthesizer = {
  id: 'stub',
  contentType: 'audio/wav',
  synthesize: async () => silentWav(),
};

const sha256Hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

/** Hash of a clip: version, voice, speaking rate and spoken text. A changed
 * voice, speaking rate, SSML or normalisation gives a new hash, so stale clips
 * are never served. Part of the R2 key and (shortened) of the clip URL. */
export const clipHash = (voice: Voice, spoken: string): Promise<string> =>
  sha256Hex(`${SSML_VERSION}\n${voice.voice}\n${SPEAK_RATE}\n${spoken}`);

/** The `v` of a clip URL (voices.ts#clipUrl): short, changes with the text. */
export const clipVersion = async (voice: Voice, spoken: string): Promise<string> => (await clipHash(voice, spoken)).slice(0, 16);

/** R2 key of a clip: synthesizer / voice / clipHash. `spoken` is the stored
 * spoken text (speakableText). */
export const speechCacheKey = async (synthId: string, voice: Voice, spoken: string): Promise<string> =>
  `tts/${synthId}/${voice.voice}/${await clipHash(voice, spoken)}`;

/** The voice of a stored clip (audio_clips.voice): synthesizer, voice,
 * speaking rate and SSML version. A new voice or rate gives a new id, so the
 * rows of the old one no longer match (refreshClips makes the new ones). */
export const clipVoiceId = (synthId: string, voice: Voice): string => `${synthId}/${voice.voice}/${SPEAK_RATE}/${SSML_VERSION}`;

/** The part of R2Bucket the cache needs (a Map-backed fake in tests). */
export interface AudioStore {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  head(key: string): Promise<unknown>;
  put(key: string, value: ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

/** The clip of a stored spoken text in `lang`: from the store, else
 * synthesized and stored. Same text and voice → same key (shared by words). */
export const cachedSpeech = async (store: AudioStore | null, synth: Synthesizer, spoken: string, lang: string) => {
  const voice = voiceFor(lang);
  if (!voice) throw new SpeechError('Für diese Sprache gibt es keine Stimme.', 'nothing');
  if (!spoken) throw new SpeechError('Hier gibt es nichts vorzulesen.', 'nothing');
  const key = await speechCacheKey(synth.id, voice, spoken);
  const hit = await store?.get(key);
  if (hit) return { audio: await hit.arrayBuffer(), cached: true };
  const audio = await synth.synthesize(spoken, voice);
  await store?.put(key, audio, { httpMetadata: { contentType: synth.contentType } });
  return { audio, cached: false };
};

/** Pre-generation (queue consumer): makes sure the clip of a stored spoken
 * text exists, without downloading it. Returns false when it was already there. */
export const ensureSpeech = async (store: AudioStore, synth: Synthesizer, spoken: string, lang: string) => {
  const voice = voiceFor(lang);
  if (!voice || !spoken) return false;
  const key = await speechCacheKey(synth.id, voice, spoken);
  if (await store.head(key)) return false;
  const audio = await synth.synthesize(spoken, voice);
  await store.put(key, audio, { httpMetadata: { contentType: synth.contentType } });
  return true;
};

// ─────────────────────────────── speech to text ───────────────────────────────

export interface WordScore {
  word: string;
  accuracy: number;
  /** None | Mispronunciation | Omission | Insertion (Azure ErrorType). */
  error: string;
  /** Sounds of the word with their accuracy (Azure phoneme granularity; may be missing). */
  phonemes?: { phoneme: string; accuracy: number }[];
}
export interface Pronunciation {
  /** Overall PronScore 0..100 (accuracy, fluency and completeness combined). */
  score: number;
  accuracy: number;
  fluency: number;
  completeness: number;
  words: WordScore[];
}
export interface Heard {
  /** Recognised alternatives (lexical and display forms), best first; empty = nothing understood. */
  texts: string[];
  display: string | null;
  pronunciation: Pronunciation | null;
}
export interface RecognizeOptions {
  /** The expected answer: reference text for the pronunciation assessment. */
  reference: string;
  /** Run the pronunciation assessment (foreign-language answers only). */
  assess: boolean;
  /** Stub only: 'wrong' | 'weak' | 'silent' (e2e). */
  variant?: string | null;
}
export type Recognizer = (wav: ArrayBuffer, lang: string, opts: RecognizeOptions) => Promise<Heard>;

/** Base64 JSON for the Pronunciation-Assessment header. */
export const pronunciationHeader = (reference: string): string => {
  const json = JSON.stringify({
    ReferenceText: reference,
    GradingSystem: 'HundredMark',
    Granularity: 'Phoneme',
    Dimension: 'Comprehensive',
    EnableMiscue: 'True',
  });
  return btoa(String.fromCharCode(...new TextEncoder().encode(json)));
};

interface AzureNBest {
  Lexical?: string;
  Display?: string;
  AccuracyScore?: number;
  FluencyScore?: number;
  CompletenessScore?: number;
  PronScore?: number;
  Words?: { Word?: string; AccuracyScore?: number; ErrorType?: string; Phonemes?: { Phoneme?: string; AccuracyScore?: number }[] }[];
}
interface AzureResult {
  RecognitionStatus?: string;
  DisplayText?: string;
  NBest?: AzureNBest[];
}

/** Recognised text from a `format=detailed` response; [] for NoMatch,
 * InitialSilenceTimeout and BabbleTimeout. */
export const parseRecognition = (json: unknown): { status: string; texts: string[]; display: string | null } => {
  const r = (json ?? {}) as AzureResult;
  const status = r.RecognitionStatus ?? 'Error';
  if (status !== 'Success') return { status, texts: [], display: null };
  const texts = [...new Set((r.NBest ?? []).flatMap((n) => [n.Lexical, n.Display]).concat(r.DisplayText).filter((t): t is string => !!t?.trim()))];
  return { status, texts, display: r.DisplayText ?? r.NBest?.[0]?.Display ?? texts[0] ?? null };
};

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : 0);

/** Scores of the best result of a response with pronunciation assessment. */
export const parsePronunciation = (json: unknown): Pronunciation | null => {
  const r = (json ?? {}) as AzureResult;
  const best = r.RecognitionStatus === 'Success' ? r.NBest?.[0] : undefined;
  if (!best || typeof best.PronScore !== 'number') return null;
  return {
    score: num(best.PronScore),
    accuracy: num(best.AccuracyScore),
    fluency: num(best.FluencyScore),
    completeness: num(best.CompletenessScore),
    words: (best.Words ?? []).map((w) => ({
      word: w.Word ?? '',
      accuracy: num(w.AccuracyScore),
      error: w.ErrorType ?? 'None',
      ...(w.Phonemes?.length
        ? { phonemes: w.Phonemes.filter((p) => p.Phoneme).map((p) => ({ phoneme: p.Phoneme!, accuracy: num(p.AccuracyScore) })) }
        : {}),
    })),
  };
};

/**
 * Two requests in parallel: a plain recognition decides *what* was said,
 * the pronunciation assessment says *how well*. One request with a
 * reference text is not enough: the reference biases the recogniser (a clip
 * of "the house" assessed against "the mouse" comes back as "the mouse",
 * 88/100), so it cannot tell a wrong word from a right one.
 */
export const azureRecognizer =
  (key: string, region: string, fetcher: typeof fetch = fetch): Recognizer =>
  async (wav, lang, opts) => {
    const voice = voiceFor(lang);
    if (!voice) throw new SpeechError('Diese Sprache kann ich nicht verstehen.', 'unavailable');
    const url = `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${voice.locale}&format=detailed`;
    const call = async (extra: Record<string, string>) => {
      const res = await fetcher(url, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': key,
          'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
          Accept: 'application/json',
          ...extra,
        },
        body: wav,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        console.error('stt: azure', res.status, extra['Pronunciation-Assessment'] ? 'assessment' : 'recognition', lang, await res.text().catch(() => ''));
        throw new SpeechError('Die Spracherkennung klappt gerade nicht.', 'unavailable');
      }
      return res.json();
    };
    const assess = opts.assess && hasPronunciation(lang) && opts.reference.trim().length > 0;
    // Both must work: a failed assessment is an error (502), not an answer without scores.
    const [plain, scored] = await Promise.all([call({}), assess ? call({ 'Pronunciation-Assessment': pronunciationHeader(opts.reference) }) : null]);
    const { texts, display } = parseRecognition(plain);
    return { texts, display, pronunciation: texts.length ? parsePronunciation(scored) : null };
  };

/** Development and e2e: "hears" the expected answer with word-level
 * scores; variants for the other paths: wrong | silent | weak (last word red,
 * mispronounced) | yellow (last word 70). */
export const stubRecognizer: Recognizer = async (_wav, _lang, opts) => {
  if (opts.variant === 'silent') return { texts: [], display: null, pronunciation: null };
  const said = opts.variant === 'wrong' ? 'keine Ahnung' : opts.reference;
  const words = opts.reference.split(/\s+/).filter(Boolean);
  const weak = opts.variant === 'weak';
  const yellow = opts.variant === 'yellow';
  const last = (i: number) => i === words.length - 1;
  return {
    texts: [said],
    display: said,
    pronunciation:
      opts.assess && opts.variant !== 'wrong'
        ? {
            score: weak ? 58 : yellow ? 74 : 92,
            accuracy: weak ? 55 : yellow ? 76 : 93,
            fluency: 90,
            completeness: 100,
            words: words.map((w, i) => ({
              word: w,
              accuracy: weak && last(i) ? 41 : yellow && last(i) ? 70 : 94,
              error: weak && last(i) ? 'Mispronunciation' : 'None',
              phonemes: [...w.replace(/[^\p{L}]/gu, '').slice(0, 4)].map((ch, j) => ({
                phoneme: ch.toLowerCase(),
                accuracy: weak && last(i) && j === 0 ? 35 : yellow && last(i) && j === 0 ? 62 : 95,
              })),
            })),
          }
        : null,
  };
};

// ───────────────────────────── pronunciation levels ─────────────────────────────

/** Traffic light of Azure's HundredMark accuracy: green ≥ 80, yellow 60–79,
 * red < 60. Omitted words are red, mispronounced words at most yellow. */
export const GREEN_FROM = 80;
export const YELLOW_FROM = 60;
export type PronLevel = 'green' | 'yellow' | 'red';

export const wordLevel = (w: Pick<WordScore, 'accuracy' | 'error'>): PronLevel => {
  if (w.error === 'Omission') return 'red';
  const byScore: PronLevel = w.accuracy >= GREEN_FROM ? 'green' : w.accuracy >= YELLOW_FROM ? 'yellow' : 'red';
  return w.error === 'Mispronunciation' && byScore === 'green' ? 'yellow' : byScore;
};

/** Overall light: red if the score or any word is red, green if the score
 * and every word are green, yellow otherwise. Insertions (extra words) are ignored. */
export const pronunciationLevel = (p: Pronunciation): PronLevel => {
  const words = p.words.filter((w) => w.error !== 'Insertion');
  const levels = words.map(wordLevel);
  if (p.score < YELLOW_FROM || levels.includes('red')) return 'red';
  if (p.score >= GREEN_FROM && levels.every((l) => l === 'green')) return 'green';
  return 'yellow';
};

/** Sounds below green, for the tip ("v 55, ʁ 48"). */
export const weakPhonemes = (p: Pronunciation) =>
  p.words.flatMap((w) => (w.phonemes ?? []).filter((x) => x.accuracy < GREEN_FROM).map((x) => ({ word: w.word, ...x })));

// ─────────────────────────────────── decision ───────────────────────────────────

/** Below this the pronunciation counts as weak (Azure HundredMark scale). */
export const WEAK_OVERALL = 70;

export interface SpokenVerdict {
  heard: string | null;
  correct: boolean;
  exact: boolean;
  /** Why "fast richtig" or wrong (match.ts), e.g. "Der Artikel ist „la“." */
  note?: string | null;
  /** Only when the answer was right: scores of a wrong word against the reference mean nothing. */
  pronunciation: Pronunciation | null;
  weakWords: string[];
  pronunciationWeak: boolean;
  /** Traffic light of the pronunciation (null: not assessed, e.g. German answers). */
  level: PronLevel | null;
  /** Ask Claude for a short tip: wrong answer or pronunciation not green (saves latency and cost otherwise). */
  wantComment: boolean;
}

export const judgeSpoken = (heard: Heard, expected: string, lang?: string): SpokenVerdict => {
  if (!heard.texts.length)
    return { heard: null, correct: false, exact: false, pronunciation: null, weakWords: [], pronunciationWeak: false, level: null, wantComment: false };
  const { correct, exact, note } = judgeAnswer(heard.texts, expected, { spoken: true, lang });
  const pronunciation = correct ? heard.pronunciation : null;
  const weakWords = (pronunciation?.words ?? []).filter((w) => w.error !== 'Insertion' && wordLevel(w) !== 'green').map((w) => w.word);
  const level = pronunciation ? pronunciationLevel(pronunciation) : null;
  const pronunciationWeak = !!pronunciation && (pronunciation.score < WEAK_OVERALL || level === 'red');
  return {
    heard: heard.display ?? heard.texts[0],
    correct,
    exact,
    note: note ?? null,
    pronunciation,
    weakWords,
    pronunciationWeak,
    level,
    wantComment: !correct || (!!level && level !== 'green'),
  };
};
