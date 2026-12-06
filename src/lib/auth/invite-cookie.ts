import type { AstroCookies } from 'astro';
import { INVITE_COOKIE } from '../invites';

/** An invite link opened while logged out: the token waits in a cookie while
 * the person logs in (the login's `next` also points back to the link; the
 * cookie covers a login that loses it, e.g. a detour via /login). */
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

export const inviteTokenFromPath = (path: string) => {
  const m = path.match(/^\/einladung\/([^/]+)\/?$/);
  return m && TOKEN_RE.test(m[1]) ? m[1] : null;
};

export const rememberInvite = (cookies: AstroCookies, url: URL, token: string) =>
  cookies.set(INVITE_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:', maxAge: 3600 });

export const pendingInvite = (cookies: AstroCookies) => {
  const t = cookies.get(INVITE_COOKIE)?.value;
  return t && TOKEN_RE.test(t) ? t : null;
};

export const forgetInvite = (cookies: AstroCookies) => cookies.delete(INVITE_COOKIE, { path: '/' });

/** Where to go after a successful login: a pending invite wins over `next`. */
export const afterLogin = (cookies: AstroCookies, next: string) => {
  const t = pendingInvite(cookies);
  return t ? `/einladung/${t}` : next;
};
