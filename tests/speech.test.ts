import { describe, expect, it } from 'vitest';
import {
  type AudioStore,
  azureRecognizer,
  azureSynthesizer,
  cachedSpeech,
  ensureSpeech,
  judgeSpoken,
  parsePronunciation,
  parseRecognition,
  pronunciationHeader,
  isHdVoice,
  speakableText,
  speechCacheKey,
  SpeechError,
  ssml,
  stubRecognizer,
  type Synthesizer,
} from '../src/lib/speech';
import { clipUrl, hasPronunciation, parseClipPath, voiceFor, VOICES } from '../src/lib/voices';
import { downsample, encodeWav, pcmWavDuration, silentWav } from '../src/lib/wav';

// Real responses (Azure germanywestcentral, 2026-12), shortened.
const PLAIN = {
  RecognitionStatus: 'Success',
  Offset: 1500000,
  Duration: 11600000,
  DisplayText: 'The house.',
  NBest: [{ Confidence: 0.7, Lexical: 'the house', ITN: 'the house', MaskedITN: 'the house', Display: 'The house.' }],
};
const ASSESSED = {
  RecognitionStatus: 'Success',
  DisplayText: 'The house.',
  SNR: 50.49,
  NBest: [
    {
      Confidence: 0.975,
      Lexical: 'the house',
      Display: 'The house.',
      AccuracyScore: 100.0,
      FluencyScore: 100.0,
      CompletenessScore: 100.0,
      PronScore: 96.4,
      Words: [
        { Word: 'the', AccuracyScore: 100.0, ErrorType: 'None' },
        { Word: 'house', AccuracyScore: 92.6, ErrorType: 'None' },
      ],
    },
  ],
};

const en = voiceFor('en')!;

describe('voices', () => {
  it('has a neural voice per language, none for Latin', () => {
    expect(en).toEqual({ locale: 'en-GB', voice: 'en-GB-SoniaNeural' });
    expect(voiceFor('fr')?.voice).toBe('fr-FR-DeniseNeural');
    // Standard neural voices only: DragonHD ignores <prosody>, so it cannot read slower.
    for (const v of Object.values(VOICES)) expect(isHdVoice(v)).toBe(false);
    expect(voiceFor('la')).toBeNull();
    for (const v of Object.values(VOICES)) expect(v.voice.startsWith(v.locale)).toBe(true);
  });
  it('gives each clip a URL by word and side, never with text (cached by the service worker)', () => {
    expect(clipUrl({ vocabId: 'abc-1', side: 'foreign' }, 'h1')).toBe('/api/audio/abc-1/foreign?v=h1');
    expect(clipUrl({ vocabId: 'abc-1', side: 'native', mc: 2 }, 'h2')).toBe('/api/audio/abc-1/native.2?v=h2');
    expect(parseClipPath('/api/audio/abc-1/foreign')).toEqual({ vocabId: 'abc-1', side: 'foreign' });
    expect(parseClipPath('/api/audio/abc-1/native.2')).toEqual({ vocabId: 'abc-1', side: 'native', mc: 2 });
    for (const p of ['/api/audio/en/the%20dog', '/api/audio/abc', '/api/audio/abc/foreign/x', '/api/audio/a%20b/foreign', '/api/speech', '/api/audio/abc/foreign.x'])
      expect(parseClipPath(p)).toBeNull();
  });
  it('knows where pronunciation assessment exists', () => {
    expect(hasPronunciation('en')).toBe(true);
    expect(hasPronunciation('tr')).toBe(false);
    expect(hasPronunciation('la')).toBe(false);
  });
});

describe('Azure response parsing', () => {
  it('reads the recognised alternatives', () => {
    expect(parseRecognition(PLAIN)).toEqual({ status: 'Success', texts: ['the house', 'The house.'], display: 'The house.' });
  });
  it('treats silence and NoMatch as nothing heard', () => {
    expect(parseRecognition({ RecognitionStatus: 'InitialSilenceTimeout', Offset: 0 }).texts).toEqual([]);
    expect(parseRecognition({ RecognitionStatus: 'NoMatch' }).texts).toEqual([]);
    expect(parseRecognition(null).status).toBe('Error');
  });
  it('reads overall and per-word pronunciation scores', () => {
    expect(parsePronunciation(ASSESSED)).toEqual({
      score: 96,
      accuracy: 100,
      fluency: 100,
      completeness: 100,
      words: [
        { word: 'the', accuracy: 100, error: 'None' },
        { word: 'house', accuracy: 93, error: 'None' },
      ],
    });
    expect(parsePronunciation(PLAIN)).toBeNull();
    expect(parsePronunciation({ RecognitionStatus: 'NoMatch' })).toBeNull();
  });
  it('encodes the assessment parameters as base64 JSON (UTF-8)', () => {
    const decoded = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(pronunciationHeader('la forêt')), (c) => c.charCodeAt(0))));
    expect(decoded).toEqual({
      ReferenceText: 'la forêt',
      GradingSystem: 'HundredMark',
      Granularity: 'Phoneme',
      Dimension: 'Comprehensive',
      EnableMiscue: 'True',
    });
  });
});

/** A fetch that records requests and answers from a function. */
const fakeFetch = (answer: (url: string, init: RequestInit) => Response) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer(url, init);
  }) as unknown as typeof fetch;
  return { f, calls };
};
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

describe('azureRecognizer', () => {
  const wav = silentWav(500);
  it('sends a plain and an assessed request in parallel and combines them', async () => {
    const { f, calls } = fakeFetch((_u, init) => Response.json(header(init, 'Pronunciation-Assessment') ? ASSESSED : PLAIN));
    const heard = await azureRecognizer('KEY', 'germanywestcentral', f)(wav, 'en', { reference: 'the house', assess: true });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.url).toBe(
        'https://germanywestcentral.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-GB&format=detailed',
      );
      expect(c.init.method).toBe('POST');
      expect(header(c.init, 'Ocp-Apim-Subscription-Key')).toBe('KEY');
      expect(header(c.init, 'Content-Type')).toBe('audio/wav; codecs=audio/pcm; samplerate=16000');
      expect(c.init.body).toBe(wav);
    }
    expect(calls.filter((c) => header(c.init, 'Pronunciation-Assessment'))).toHaveLength(1);
    expect(heard.texts).toEqual(['the house', 'The house.']);
    expect(heard.pronunciation?.score).toBe(96);
  });
  it('skips the assessment for the native language and unsupported locales', async () => {
    const { f, calls } = fakeFetch(() => Response.json(PLAIN));
    await azureRecognizer('KEY', 'germanywestcentral', f)(wav, 'de', { reference: 'das Haus', assess: false });
    await azureRecognizer('KEY', 'germanywestcentral', f)(wav, 'tr', { reference: 'ev', assess: true });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => !header(c.init, 'Pronunciation-Assessment'))).toBe(true);
    expect(calls[1].url).toContain('language=tr-TR');
  });
  it('fails when the assessment fails (no silent answer without scores), and on a failed recognition', async () => {
    const { f } = fakeFetch((_u, init) => (header(init, 'Pronunciation-Assessment') ? new Response('boom', { status: 500 }) : Response.json(PLAIN)));
    await expect(azureRecognizer('KEY', 'r', f)(wav, 'en', { reference: 'the house', assess: true })).rejects.toBeInstanceOf(SpeechError);
    const down = fakeFetch(() => new Response('unauthorized', { status: 401 }));
    await expect(azureRecognizer('KEY', 'r', down.f)(wav, 'en', { reference: 'x', assess: false })).rejects.toBeInstanceOf(SpeechError);
  });
});

describe('judging a spoken answer', () => {
  const heard = (texts: string[], pron: ReturnType<typeof parsePronunciation> = null) => ({ texts, display: texts[0] ?? null, pronunciation: pron });
  it('right and well pronounced: no comment needed', () => {
    const v = judgeSpoken(heard(['the house'], parsePronunciation(ASSESSED)), 'the house');
    expect(v).toMatchObject({ heard: 'the house', correct: true, exact: true, pronunciationWeak: false, weakWords: [], wantComment: false });
    expect(v.pronunciation?.score).toBe(96);
  });
  it('right but a weak word: highlight it and ask for a tip', () => {
    const p = { score: 64, accuracy: 60, fluency: 80, completeness: 100, words: [{ word: 'the', accuracy: 95, error: 'None' }, { word: 'house', accuracy: 42, error: 'Mispronunciation' }] };
    const v = judgeSpoken(heard(['the house'], p), 'the house');
    expect(v).toMatchObject({ correct: true, pronunciationWeak: true, weakWords: ['house'], wantComment: true });
  });
  it('wrong: no pronunciation scores (they would rate the wrong word) and a comment', () => {
    const v = judgeSpoken(heard(['the mouse'], parsePronunciation(ASSESSED)), 'the house');
    expect(v).toMatchObject({ correct: false, pronunciation: null, wantComment: true });
  });
  it('nothing heard', () => {
    expect(judgeSpoken(heard([]), 'the house')).toMatchObject({ heard: null, correct: false, wantComment: false });
  });
  it('the dev stub covers every path', async () => {
    const opts = { reference: 'the house', assess: true };
    expect(judgeSpoken(await stubRecognizer(silentWav(), 'en', opts), 'the house').correct).toBe(true);
    expect(judgeSpoken(await stubRecognizer(silentWav(), 'en', { ...opts, variant: 'wrong' }), 'the house').correct).toBe(false);
    expect(judgeSpoken(await stubRecognizer(silentWav(), 'en', { ...opts, variant: 'weak' }), 'the house').weakWords).toEqual(['house']);
    expect((await stubRecognizer(silentWav(), 'en', { ...opts, variant: 'silent' })).texts).toEqual([]);
  });
});

describe('text to speech', () => {
  it('reads slower (<prosody rate>) and escapes the text', () => {
    expect(ssml('rock & roll <3', en)).toBe(
      '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-GB"><voice name="en-GB-SoniaNeural"><prosody rate="-20%">rock &amp; roll &lt;3</prosody></voice></speak>',
    );
    expect(ssml('laufen, rennen', voiceFor('de')!)).toContain('<voice name="de-DE-KatjaNeural"><prosody rate="-20%">laufen, rennen</prosody>');
    expect(ssml('hallo', voiceFor('nl')!)).toContain('<prosody rate="-20%">hallo</prosody>');
  });
  it('keeps the question mark (question intonation)', () => {
    expect(ssml(speakableText("What's the matter?", 'en'), en)).toContain('What&apos;s the matter?</prosody>');
  });
  it('gives French loanword-verbs their verb pronunciation, not inside a noun phrase', () => {
    const fr = voiceFor('fr')!;
    expect(ssml('porter', fr)).toContain('<prosody rate="-20%"><phoneme alphabet="ipa" ph="pɔʁte">porter</phoneme></prosody>');
    expect(ssml('porter qc', fr)).toContain('<phoneme alphabet="ipa" ph="pɔʁte">porter</phoneme> qc');
    expect(ssml('Porter', fr)).toContain('ph="pɔʁte">Porter</phoneme>');
    expect(ssml('le porter', fr)).not.toContain('phoneme');
    expect(ssml('un poster', fr)).not.toContain('phoneme');
    expect(ssml('apporter', fr)).not.toContain('phoneme');
    expect(ssml('porter', en)).not.toContain('phoneme');
  });
  it('calls the Azure TTS endpoint for mp3', async () => {
    const { f, calls } = fakeFetch(() => new Response(new Uint8Array([1, 2, 3])));
    const audio = await azureSynthesizer('KEY', 'germanywestcentral', f).synthesize("l'arbre", voiceFor('fr')!);
    expect(new Uint8Array(audio)).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls[0].url).toBe('https://germanywestcentral.tts.speech.microsoft.com/cognitiveservices/v1');
    expect(header(calls[0].init, 'X-Microsoft-OutputFormat')).toBe('audio-24khz-48kbitrate-mono-mp3');
    expect(header(calls[0].init, 'Content-Type')).toBe('application/ssml+xml');
    expect(calls[0].init.body).toContain('fr-FR-DeniseNeural');
    expect(calls[0].init.body).toContain('l&apos;arbre');
  });

  it('tries a transient Azure error once more, a 4xx not', async () => {
    let n = 0;
    const flaky = fakeFetch(() => (++n === 1 ? new Response('busy', { status: 503 }) : new Response(new Uint8Array([7]))));
    const audio = await azureSynthesizer('KEY', 'r', flaky.f, { pauseMs: 0 }).synthesize('hello', en);
    expect(new Uint8Array(audio)).toEqual(new Uint8Array([7]));
    expect(flaky.calls).toHaveLength(2);

    const down = fakeFetch(() => new Response('down', { status: 500 }));
    const e = await azureSynthesizer('KEY', 'r', down.f, { pauseMs: 0 }).synthesize('hello', en).catch((x) => x);
    expect(e).toBeInstanceOf(SpeechError);
    expect(e.detail).toMatchObject({ status: 500, error: 'down', attempts: 2 });
    expect(down.calls).toHaveLength(2);

    const bad = fakeFetch(() => new Response('bad ssml', { status: 400 }));
    const e2 = await azureSynthesizer('KEY', 'r', bad.f, { pauseMs: 0 }).synthesize('hello', en).catch((x) => x);
    expect(e2.detail).toMatchObject({ status: 400, attempts: 1 });
    expect(bad.calls).toHaveLength(1);

    let m = 0;
    const net: typeof fetch = async () => {
      if (++m === 1) throw new TypeError('network down');
      return new Response(new Uint8Array([9]));
    };
    expect(new Uint8Array(await azureSynthesizer('KEY', 'r', net, { pauseMs: 0 }).synthesize('hello', en))).toEqual(new Uint8Array([9]));
  });

  it('keys the cache by synthesizer, voice and spoken text', async () => {
    const k = await speechCacheKey('azure', en, 'the dog');
    expect(k).toMatch(/^tts\/azure\/en-GB-SoniaNeural\/[0-9a-f]{64}$/);
    expect(await speechCacheKey('azure', en, speakableText('  the   dog ', 'en'))).toBe(k);
    expect(await speechCacheKey('azure', en, 'the Dog')).not.toBe(k);
    expect(await speechCacheKey('stub', en, 'the dog')).not.toBe(k);
    expect(await speechCacheKey('azure', voiceFor('de')!, 'the dog')).not.toBe(k);
  });

  const memoryStore = () => {
    const m = new Map<string, ArrayBuffer>();
    const store: AudioStore & { m: typeof m; puts: number } = {
      m,
      puts: 0,
      get: async (k) => (m.has(k) ? { arrayBuffer: async () => m.get(k)! } : null),
      head: async (k) => (m.has(k) ? {} : null),
      put: async (k, v) => {
        store.puts++;
        m.set(k, v);
      },
    };
    return store;
  };
  const countingSynth = () => {
    const s: Synthesizer & { calls: string[] } = {
      id: 'test',
      contentType: 'audio/mpeg',
      calls: [],
      synthesize: async (text) => {
        s.calls.push(text);
        return new TextEncoder().encode(text).buffer as ArrayBuffer;
      },
    };
    return s;
  };

  it('synthesizes once, then serves from the store', async () => {
    const store = memoryStore();
    const synth = countingSynth();
    const a = await cachedSpeech(store, synth, 'the dog', 'en');
    const b = await cachedSpeech(store, synth, 'the dog', 'en');
    expect([a.cached, b.cached]).toEqual([false, true]);
    expect(synth.calls).toEqual(['the dog']);
    expect(new TextDecoder().decode(b.audio)).toBe('the dog');
    await expect(cachedSpeech(store, synth, 'amo', 'la')).rejects.toBeInstanceOf(SpeechError);
    await expect(cachedSpeech(store, synth, '', 'en')).rejects.toBeInstanceOf(SpeechError);
  });
  it('pre-generation skips existing clips and shares keys with the play route', async () => {
    const store = memoryStore();
    const synth = countingSynth();
    expect(await ensureSpeech(store, synth, 'le chien', 'fr')).toBe(true);
    expect(await ensureSpeech(store, synth, 'le chien', 'fr')).toBe(false);
    expect((await cachedSpeech(store, synth, 'le chien', 'fr')).cached).toBe(true);
    expect(synth.calls).toEqual(['le chien']);
  });
});

describe('WAV', () => {
  it('encodes 16 kHz mono 16-bit PCM that the server accepts', () => {
    const wav = encodeWav(new Float32Array(16000).fill(0.5));
    expect(wav.byteLength).toBe(44 + 32000);
    expect(pcmWavDuration(wav)).toBe(1000);
    expect(new DataView(wav).getInt16(44, true)).toBe(Math.round(0.5 * 0x7fff - 0.5));
    expect(pcmWavDuration(new ArrayBuffer(10))).toBeNull();
    const stereo = encodeWav(new Float32Array(100));
    new DataView(stereo).setUint16(22, 2, true);
    expect(pcmWavDuration(stereo)).toBeNull();
  });
  it('downsamples 48 kHz to 16 kHz by averaging', () => {
    const out = downsample(Float32Array.from([0, 0.3, 0.6, 1, 1, 1]), 48000);
    expect(Array.from(out).map((x) => +x.toFixed(2))).toEqual([0.3, 1]);
    expect(downsample(Float32Array.from({ length: 441 }, () => 1), 44100).length).toBe(160);
  });
});
