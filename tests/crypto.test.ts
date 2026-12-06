import { describe, expect, it } from 'vitest';
import { signJwt, verifyJwt } from '../src/lib/crypto';

const secret = 'test-secret-0123456789abcdef0123456789';

describe('jwt', () => {
  it('round-trips and checks type, audience and expiry', async () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    const t = await signJwt(secret, { typ: 'mcp', aud: 'https://x/mcp', sub: 'u1', exp });
    expect((await verifyJwt(secret, t, { typ: 'mcp', aud: 'https://x/mcp' }))?.sub).toBe('u1');
    expect(await verifyJwt(secret, t, { typ: 'session' })).toBeNull();
    expect(await verifyJwt(secret, t, { aud: 'https://y/mcp' })).toBeNull();
    expect(await verifyJwt(`${secret}x`, t)).toBeNull();
    expect(await verifyJwt(secret, t, {}, exp + 1)).toBeNull();
  });

  it('rejects tampered payloads', async () => {
    const t = await signJwt(secret, { sub: 'u1', exp: Math.floor(Date.now() / 1000) + 60 });
    const [h, , s] = t.split('.');
    const forged = `${h}.${btoa(JSON.stringify({ sub: 'admin', exp: 9e9 })).replace(/=+$/, '')}.${s}`;
    expect(await verifyJwt(secret, forged)).toBeNull();
  });
});
