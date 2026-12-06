import { describe, expect, it } from 'vitest';
import { azureRecognizer, azureSynthesizer, judgeSpoken } from '../src/lib/speech';
import { voiceFor } from '../src/lib/voices';

// Opt-in live check against the real Azure Speech resource (costs a fraction
// of a cent). Skipped unless AZURE_SPEECH_KEY is set:
//   AZURE_SPEECH_KEY=… npx vitest run tests/azure-live.test.ts
// The recognition input is a TTS clip converted to 16 kHz mono WAV with
// ffmpeg (path in AZURE_LIVE_WAV, text in AZURE_LIVE_TEXT); without it only TTS runs.
const key = process.env.AZURE_SPEECH_KEY;
const region = process.env.AZURE_SPEECH_REGION || 'germanywestcentral';

describe.skipIf(!key)('Azure Speech (live)', () => {
  it('synthesizes mp3 with the chosen voices', async () => {
    for (const [lang, text] of [['en', 'the house'], ['fr', 'la grenouille']] as const) {
      const t0 = performance.now();
      const audio = await azureSynthesizer(key!, region).synthesize(text, voiceFor(lang)!);
      console.log(`TTS ${lang} "${text}": ${Math.round(performance.now() - t0)} ms, ${audio.byteLength} bytes`);
      const b = new Uint8Array(audio);
      expect(b.byteLength).toBeGreaterThan(2000);
      expect(b[0] === 0xff || (b[0] === 0x49 && b[1] === 0x44)).toBe(true); // MPEG frame or ID3
    }
  });

  it.skipIf(!process.env.AZURE_LIVE_WAV)('recognises and assesses a clip', async () => {
    const { readFileSync } = await import('node:fs');
    const wav = readFileSync(process.env.AZURE_LIVE_WAV!).buffer as ArrayBuffer;
    const text = process.env.AZURE_LIVE_TEXT ?? 'the house';
    const t0 = performance.now();
    const heard = await azureRecognizer(key!, region)(wav, 'en', { reference: text, assess: true });
    console.log(`STT+PA en: ${Math.round(performance.now() - t0)} ms`, JSON.stringify(heard));
    const v = judgeSpoken(heard, text);
    expect(v.correct).toBe(true);
    expect(v.pronunciation?.score).toBeGreaterThan(70);
    // The same clip against a different word must be wrong (the reference must not bias the decision).
    const wrong = judgeSpoken(await azureRecognizer(key!, region)(wav, 'en', { reference: 'the mouse', assess: true }), 'the mouse');
    expect(wrong.correct).toBe(false);
  });
});
