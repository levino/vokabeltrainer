import { describe, expect, it, vi } from 'vitest';

const vars: Record<string, string | undefined> = {};
vi.mock('cloudflare:workers', () => ({ env: vars }));

const { backgroundSynthesizer, devLoginAllowed, devLoginEnabled, speechServices } = await import('../src/lib/config');
const { stubRecognizer, stubSynthesizer } = await import('../src/lib/speech');

const u = (s: string) => new URL(s);
const PROD = 'https://vokabeltrainer.fws-maschsee-test.de/login';
const PREVIEW = 'https://feature-x-vokabeltrainer.levinkeller.workers.dev/login';
const LOCAL = 'http://localhost:4321/login';

describe('devLoginAllowed', () => {
  it('is off in production (no DEV_LOGIN, no PREVIEW)', () => {
    expect(devLoginAllowed({}, u(PROD))).toBe(false);
    expect(devLoginAllowed({}, u(PREVIEW))).toBe(false);
    expect(devLoginAllowed({}, u(LOCAL))).toBe(false);
  });

  it('works locally only with DEV_LOGIN=1 on localhost', () => {
    expect(devLoginAllowed({ DEV_LOGIN: '1' }, u(LOCAL))).toBe(true);
    expect(devLoginAllowed({ DEV_LOGIN: '1' }, u('http://127.0.0.1:8787/'))).toBe(true);
    expect(devLoginAllowed({ DEV_LOGIN: '1' }, u(PROD))).toBe(false);
    expect(devLoginAllowed({ DEV_LOGIN: '1' }, u(PREVIEW))).toBe(false);
  });

  it('works on previews only with PREVIEW=1 on a workers.dev host', () => {
    expect(devLoginAllowed({ PREVIEW: '1' }, u(PREVIEW))).toBe(true);
    expect(devLoginAllowed({ PREVIEW: '1' }, u(PROD))).toBe(false);
    expect(devLoginAllowed({ PREVIEW: 'true' }, u(PREVIEW))).toBe(false);
    expect(devLoginAllowed({ PREVIEW: '1' }, u('https://workers.dev.evil.example/'))).toBe(false);
  });
});

describe('devLoginEnabled (reads the Worker env)', () => {
  it('follows the PREVIEW var', () => {
    delete vars.PREVIEW;
    expect(devLoginEnabled(u(PREVIEW))).toBe(false);
    vars.PREVIEW = '1';
    expect(devLoginEnabled(u(PREVIEW))).toBe(true);
    expect(devLoginEnabled(u(PROD))).toBe(false);
    delete vars.PREVIEW;
  });
});

describe('speechServices', () => {
  it('uses the stubs only with SPEECH_STUB=1 on localhost', () => {
    const local = speechServices({ SPEECH_STUB: '1' }, u(LOCAL));
    expect(local.synth).toBe(stubSynthesizer);
    expect(local.recognize).toBe(stubRecognizer);
    expect(local.comment).not.toBeNull();
    const prod = speechServices({ SPEECH_STUB: '1' }, u(PROD));
    expect(prod).toEqual({ synth: null, recognize: null, comment: null });
  });

  it('uses Azure and Claude when their keys are set, nothing otherwise (previews: "nicht eingerichtet")', () => {
    const prod = speechServices({ AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'germanywestcentral', ANTHROPIC_API_KEY: 'a' }, u(PROD));
    expect(prod.synth?.id).toBe('azure');
    expect(prod.recognize).toBeTypeOf('function');
    expect(prod.comment).toBeTypeOf('function');
    expect(speechServices({}, u(PREVIEW))).toEqual({ synth: null, recognize: null, comment: null });
  });

  it('gives the queue consumer Azure, the stub in development, or nothing', () => {
    expect(backgroundSynthesizer({ AZURE_SPEECH_KEY: 'k' })?.id).toBe('azure');
    expect(backgroundSynthesizer({ SPEECH_STUB: '1' })).toBe(stubSynthesizer);
    expect(backgroundSynthesizer({})).toBeNull();
  });
});
