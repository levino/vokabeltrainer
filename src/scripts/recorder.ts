import { downsample, encodeWav, WAV_RATE } from '../lib/wav';

/** Microphone → 16 kHz mono WAV for /api/speech. Azure's short-audio
 * endpoint does not take MediaRecorder's webm/mp4, so the raw samples are
 * collected with Web Audio and encoded here (src/lib/wav.ts). Recording
 * stops on its own after a pause following speech, after MAX_MS, or when
 * the kid taps again. */

export class MicError extends Error {
  constructor(readonly reason: 'denied' | 'unsupported' | 'failed') {
    super(reason);
  }
}

const MAX_MS = 8000;
/** Stop this long after the kid stopped talking. */
const PAUSE_MS = 1300;
/** Give up waiting for speech after this long (the server would hear nothing anyway). */
const NO_SPEECH_MS = 5000;
/** RMS level that counts as talking. */
const SPEECH_LEVEL = 0.02;

const AudioCtx: typeof AudioContext | undefined =
  typeof window === 'undefined' ? undefined : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);

export const micSupported = (): boolean => !!navigator.mediaDevices?.getUserMedia && !!AudioCtx;

let ctx: AudioContext | null = null;
let stream: MediaStream | null = null;

export interface Recording {
  /** Stop now (the tap on "fertig"). */
  stop(): void;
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

/** Starts recording. Call it directly from a tap: the AudioContext must be
 * created or resumed inside the user gesture (iPad Safari). */
export const startRecording = async (onLevel?: (level: number) => void, limits: RecordingLimits = {}): Promise<Recording> => {
  const maxMs = limits.maxMs ?? MAX_MS;
  const pauseMs = limits.pauseMs ?? PAUSE_MS;
  const noSpeechMs = limits.noSpeechMs ?? NO_SPEECH_MS;
  if (!micSupported()) throw new MicError('unsupported');
  ctx ??= new AudioCtx!();
  const resumed = ctx.resume();
  if (!stream || stream.getAudioTracks().every((t) => t.readyState === 'ended')) {
    try {
      // Kept open for the session so the browser asks only once.
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      const name = (e as DOMException)?.name;
      throw new MicError(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed');
    }
  }
  await resumed;
  const ac = ctx;
  const source = ac.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but works everywhere (incl. older iPads)
  // without a separate worklet module; 4096 samples ≈ 85 ms at 48 kHz.
  const proc = ac.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  const started = performance.now();
  let lastLoud = 0;
  let spoke = false;
  let stopped = false;
  let finish!: () => void;
  const done = new Promise<{ wav: Blob; ms: number } | null>((resolve) => {
    finish = () => {
      if (stopped) return;
      stopped = true;
      proc.onaudioprocess = null;
      source.disconnect();
      proc.disconnect();
      const length = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Float32Array(length);
      let o = 0;
      for (const c of chunks) {
        all.set(c, o);
        o += c.length;
      }
      if (!spoke || !length) return resolve(null);
      const samples = downsample(all, ac.sampleRate, WAV_RATE);
      resolve({ wav: new Blob([encodeWav(samples)], { type: 'audio/wav' }), ms: (samples.length / WAV_RATE) * 1000 });
    };
  });
  proc.onaudioprocess = (e) => {
    const data = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(data);
    let sum = 0;
    for (const x of data) sum += x * x;
    const level = Math.sqrt(sum / data.length);
    onLevel?.(level);
    const now = performance.now();
    if (level > SPEECH_LEVEL) {
      spoke = true;
      lastLoud = now;
    }
    if (now - started > maxMs || (spoke && now - lastLoud > pauseMs) || (!spoke && now - started > noSpeechMs)) finish();
  };
  source.connect(proc);
  // The processor only runs while connected to an output; it writes silence.
  proc.connect(ac.destination);
  return { stop: () => finish(), done };
};

/** Gives the microphone back to the system (the browser's "in use" marker
 * goes away). Called whenever the page is left or hidden, so an installed
 * PWA never keeps the mic blocked; the next recording asks for it again. */
export const releaseMic = (): void => {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  void ctx?.close().catch(() => {});
  ctx = null;
};

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', releaseMic);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releaseMic();
  });
}
