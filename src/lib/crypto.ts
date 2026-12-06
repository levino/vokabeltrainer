const enc = new TextEncoder();

export const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const b64urlDecode = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

export const randomToken = (bytes = 32): string => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

export const newId = (): string => crypto.randomUUID();

export const sha256b64url = async (s: string): Promise<string> =>
  b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));

const keyCache = new Map<string, Promise<CryptoKey>>();
const hmacKey = (secret: string) => {
  let k = keyCache.get(secret);
  if (!k) {
    k = crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ]);
    keyCache.set(secret, k);
  }
  return k;
};

export const hmacSign = async (secret: string, data: string): Promise<string> =>
  b64url(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data)));

export const hmacVerify = async (secret: string, data: string, sig: string): Promise<boolean> => {
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(secret), b64urlDecode(sig), enc.encode(data));
  } catch {
    return false;
  }
};

/** Compact HS256 JWT. Used for session cookies and MCP access tokens. */
export const signJwt = async (secret: string, claims: Record<string, unknown>): Promise<string> => {
  const head = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify(claims)));
  return `${head}.${body}.${await hmacSign(secret, `${head}.${body}`)}`;
};

export type JwtClaims = Record<string, unknown> & { exp?: number; aud?: string; sub?: string; typ?: string };

export const verifyJwt = async (
  secret: string,
  token: string,
  expect: { aud?: string; typ?: string } = {},
  nowSec = Math.floor(Date.now() / 1000),
): Promise<JwtClaims | null> => {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts;
  if (!(await hmacVerify(secret, `${head}.${body}`, sig))) return null;
  try {
    const h = JSON.parse(new TextDecoder().decode(b64urlDecode(head)));
    if (h.alg !== 'HS256') return null;
    const c = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as JwtClaims;
    if (typeof c.exp !== 'number' || c.exp < nowSec) return null;
    if (expect.aud !== undefined && c.aud !== expect.aud) return null;
    if (expect.typ !== undefined && c.typ !== expect.typ) return null;
    return c;
  } catch {
    return null;
  }
};
