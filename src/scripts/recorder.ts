import { downsample, encodeWav, WAV_RATE } from '../lib/wav';

/** Microphone → 16 kHz mono WAV for /api/speech. Azure's short-audio
 * endpoint does not take MediaRecorder's webm/mp4, so the raw samples are
 * collected with Web Audio and encoded here (src/lib/wav.ts).
 *
 * The stream is opened once per round (the first time from a tap – iOS
 * Safari needs the user gesture – see openMic) and released as soon as the
 * round ends or the page is left or hidden (releaseMic), so the system's
 * "mic in use" marker never stays on. Written and photo modes never call
 * anything here.
 *
 * Two recording styles:
 *  - auto (default): stops after a pause following speech, after MAX_MS, or
 *    when the kid taps again (pronunciation practice);
 *  - manual: starts by itself when a card is shown and runs until the kid taps
 *    "Prüfen"; only the part from shortly before the first sound is kept and
 *    at most CLIP_MS of it (the server takes up to 10 s). */

export class MicError extends Error {
  constructor(readonly reason: 'denied' | 'unsupported' | 'failed') {
    super(reason);
  }
}

const MAX_MS = 8000;
/** Stop this long after the kid stopped talking (auto mode). */
const PAUSE_MS = 1300;
/** Give up waiting for speech after this long (auto mode). */
const NO_SPEECH_MS = 5000;
/** Manual mode: longest clip kept (from just before the first sound) … */
const CLIP_MS = 9000;
/** … and how much silence before the first sound is kept. */
const PRE_ROLL_MS = 300;
/** Manual mode: stop listening after this long without a tap. */
const MANUAL_MAX_MS = 60_000;
/** RMS level that counts as talking. */
const SPEECH_LEVEL = 0.02;

const AudioCtx: typeof AudioContext | undefined =
  typeof window === 'undefined' ? undefined : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);

export const micSupported = (): boolean => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && !!AudioCtx;

let ctx: AudioContext | null = null;
let stream: MediaStream | null = null;
let current: { stop(): void; cancel(): void } | null = null;
/** Every track this page ever opened (debug hook for e2e: all must end). */
const allTracks: MediaStreamTrack[] = [];

export interface Recording {
  /** Stop now (the tap on "Prüfen" / "fertig"). */
  stop(): void;
  /** Drop the recording (card skipped, page left). */
  cancel(): void;
  /** The clip, or null if nothing louder than silence was recorded. */
  done: Promise<{ wav: Blob; ms: number } | null>;
}

/** Limits of one recording; the defaults fit a one-word answer. A longer
 * voice note ("Problem melden") passes its own. */
export interface RecordingLimits {
  maxMs?: number;
  pauseMs?: number;
  noSpeechMs?: number;
}

export const micOpen = () => !!stream && stream.getAudioTracks().some((t) => t.readyState === 'live');

/** Opens the microphone (and the AudioContext). Call it directly from a tap
 * the first time: the AudioContext must be created or resumed inside the
 * user gesture (iPad Safari). Later calls reuse the open stream. */
export const openMic = async () => {
  if (!micSupported()) throw new MicError('unsupported');
  ctx ??= new AudioCtx!();
  const resumed = ctx.resume();
  if (!micOpen()) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      allTracks.push(...stream.getTracks());
    } catch (e) {
      const name = (e as DOMException)?.name;
      throw new MicError(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed');
    }
  }
  await resumed;
};

/** Starts recording (opens the microphone if needed). */
export const startRecording = async (
  onLevel?: (level: number) => void,
  opts: { manual?: boolean } & RecordingLimits = {},
): Promise<Recording> => {
  const maxMs = opts.maxMs ?? MAX_MS;
  const pauseMs = opts.pauseMs ?? PAUSE_MS;
  const noSpeechMs = opts.noSpeechMs ?? NO_SPEECH_MS;
  current?.cancel();
  await openMic();
  const ac = ctx!;
  const source = ac.createMediaStreamSource(stream!);
  // ScriptProcessor is deprecated but works everywhere (incl. older iPads)
  // without a separate worklet module; 4096 samples ≈ 85 ms at 48 kHz.
  const proc = ac.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  const started = performance.now();
  let firstLoud = 0;
  let lastLoud = 0;
  let spoke = false;
  let stopped = false;
  let cancelled = false;
  let finish!: () => void;
  const done = new Promise<{ wav: Blob; ms: number } | null>((resolve) => {
    finish = () => {
      if (stopped) return;
      stopped = true;
      if (current === rec) current = null;
      proc.onaudioprocess = null;
      try {
        source.disconnect();
        proc.disconnect();
      } catch {
        /* context already closed */
      }
      const length = chunks.reduce((n, c) => n + c.length, 0);
      if (cancelled || !spoke || !length) return resolve(null);
      const all = new Float32Array(length);
      let o = 0;
      for (const c of chunks) {
        all.set(c, o);
        o += c.length;
      }
      const samples = downsample(all, ac.sampleRate, WAV_RATE);
      resolve({ wav: new Blob([encodeWav(samples)], { type: 'audio/wav' }), ms: (samples.length / WAV_RATE) * 1000 });
    };
  });
  const msOf = (n: number) => (n / ac.sampleRate) * 1000;
  proc.onaudioprocess = (e) => {
    const data = new Float32Array(e.inputBuffer.getChannelData(0));
    let sum = 0;
    for (const x of data) sum += x * x;
    const level = Math.sqrt(sum / data.length);
    onLevel?.(level);
    const now = performance.now();
    if (level > SPEECH_LEVEL) {
      if (!spoke) firstLoud = now;
      spoke = true;
      lastLoud = now;
    }
    chunks.push(data);
    if (opts.manual) {
      // Keep only a short pre-roll while silent; stop CLIP_MS after the first sound.
      if (!spoke) while (chunks.length > 1 && msOf(chunks.slice(1).reduce((n, c) => n + c.length, 0)) > PRE_ROLL_MS) chunks.shift();
      if ((spoke && now - firstLoud > CLIP_MS) || now - started > MANUAL_MAX_MS) finish();
    } else if (now - started > maxMs || (spoke && now - lastLoud > pauseMs) || (!spoke && now - started > noSpeechMs)) finish();
  };
  source.connect(proc);
  // The processor only runs while connected to an output; it writes silence.
  proc.connect(ac.destination);
  const rec: Recording = {
    stop: () => finish(),
    cancel: () => {
      cancelled = true;
      finish();
    },
    done,
  };
  current = rec;
  return rec;
};

/** Gives the microphone back to the system (the browser's "in use" marker
 * goes away): stops every track and closes the AudioContext. Called at the
 * end of a round and whenever the page is left or hidden, so an installed
 * PWA never keeps the mic blocked; the next round asks for it again. */
export const releaseMic = (): void => {
  current?.cancel();
  current = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  void ctx?.close().catch(() => {});
  ctx = null;
};

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', releaseMic);
  window.addEventListener('beforeunload', releaseMic);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releaseMic();
  });
  // Client-side navigation (ClientRouter): the learning page goes away.
  document.addEventListener('astro:before-swap', releaseMic);
  // Debug hook (e2e): ready states of all tracks this page opened, and whether an AudioContext is alive.
  (window as unknown as { __vtMic?: () => { tracks: string[]; context: boolean } }).__vtMic = () => ({
    tracks: allTracks.map((t) => t.readyState),
    context: !!ctx,
  });
}
