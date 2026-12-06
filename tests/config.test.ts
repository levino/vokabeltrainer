import { describe, expect, it, vi } from 'vitest';

const vars: Record<string, string | undefined> = {};
vi.mock('cloudflare:workers', () => ({ env: vars }));

const { devLoginAllowed, devLoginEnabled } = await import('../src/lib/config');

const u = (s: string) => new URL(s);
const PROD = 'https://vokabeltrainer.levinkeller.de/login';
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
