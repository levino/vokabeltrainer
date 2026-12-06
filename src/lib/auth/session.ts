import type { AstroCookies } from 'astro';
import { signJwt, verifyJwt } from '../crypto';

export const SESSION_COOKIE = 'vt_session';
export const PARENT_COOKIE = 'vt_parent';
export const OIDC_STATE_COOKIE = 'vt_oidc';
/** The tablet stays logged in for a long time: a parent signs in once. */
const SESSION_TTL_S = 180 * 24 * 3600;
/** After entering the parent PIN, the parent area stays open this long. */
const PARENT_TTL_S = 15 * 60;

const cookieOpts = (url: URL, maxAge: number) => ({
  path: '/',
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: url.protocol === 'https:',
  maxAge,
});

export const setSession = async (cookies: AstroCookies, url: URL, secret: string, userId: string) => {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_S;
  cookies.set(SESSION_COOKIE, await signJwt(secret, { typ: 'session', sub: userId, exp }), cookieOpts(url, SESSION_TTL_S));
};

export const readSession = async (cookies: AstroCookies, secret: string): Promise<string | null> => {
  const raw = cookies.get(SESSION_COOKIE)?.value;
  if (!raw) return null;
  const c = await verifyJwt(secret, raw, { typ: 'session' });
  return typeof c?.sub === 'string' ? c.sub : null;
};

export const clearSession = (cookies: AstroCookies) => {
  cookies.delete(SESSION_COOKIE, { path: '/' });
  cookies.delete(PARENT_COOKIE, { path: '/' });
};

export const unlockParent = async (cookies: AstroCookies, url: URL, secret: string, familyId: string) => {
  const exp = Math.floor(Date.now() / 1000) + PARENT_TTL_S;
  cookies.set(PARENT_COOKIE, await signJwt(secret, { typ: 'parent', sub: familyId, exp }), cookieOpts(url, PARENT_TTL_S));
};

export const isParentUnlocked = async (cookies: AstroCookies, secret: string, familyId: string) => {
  const raw = cookies.get(PARENT_COOKIE)?.value;
  if (!raw) return false;
  const c = await verifyJwt(secret, raw, { typ: 'parent' });
  return c?.sub === familyId;
};

export const lockParent = (cookies: AstroCookies) => cookies.delete(PARENT_COOKIE, { path: '/' });

/** Only same-site relative paths are allowed as post-login targets. */
export const safeNext = (next: string | null | undefined): string =>
  next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
