/** 16 kHz mono 16-bit PCM WAV – the format Azure's short-audio recognition
 * accepts. The browser records float samples at its own rate (usually 44.1
 * or 48 kHz); these pure helpers convert them. Shared by browser and server. */

export const WAV_RATE = 16000;
const HEADER = 44;

/** Averages the input samples falling into each output sample (a box
 * low-pass filter, enough for speech) – also handles non-integer ratios. */
export const downsample = (input: Float32Array, fromRate: number, toRate = WAV_RATE): Float32Array => {
  if (fromRate === toRate) return input;
  if (fromRate < toRate) throw new Error('Upsampling is not supported');
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
};

export const encodeWav = (samples: Float32Array, rate = WAV_RATE): ArrayBuffer => {
  const buf = new ArrayBuffer(HEADER + samples.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(HEADER + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
};

/** Checks the header of an uploaded clip: RIFF/WAVE, PCM, mono, 16 kHz, 16 bit.
 * Returns the duration in milliseconds, or null if it is not such a file. */
export const pcmWavDuration = (buf: ArrayBuffer): number | null => {
  if (buf.byteLength < HEADER) return null;
  const v = new DataView(buf);
  const str = (o: number) => String.fromCharCode(...new Uint8Array(buf, o, 4));
  if (str(0) !== 'RIFF' || str(8) !== 'WAVE' || str(12) !== 'fmt ' || str(36) !== 'data') return null;
  if (v.getUint16(20, true) !== 1 || v.getUint16(22, true) !== 1 || v.getUint32(24, true) !== WAV_RATE || v.getUint16(34, true) !== 16)
    return null;
  return ((buf.byteLength - HEADER) / 2 / WAV_RATE) * 1000;
};

/** A short silent clip – what the TTS stub returns in development. */
export const silentWav = (ms = 300): ArrayBuffer => encodeWav(new Float32Array(Math.round((WAV_RATE * ms) / 1000)));
