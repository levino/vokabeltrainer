import type { APIRoute } from 'astro';
import { authorizeUrl } from '../../lib/auth/oidc';
import { OIDC_STATE_COOKIE, safeNext } from '../../lib/auth/session';
import { oidcConfig, sessionSecret } from '../../lib/config';
import { randomToken, sha256b64url, signJwt } from '../../lib/crypto';

export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  const state = randomToken();
  const verifier = randomToken(48);
  const next = safeNext(url.searchParams.get('next'));
  const exp = Math.floor(Date.now() / 1000) + 600;
  cookies.set(OIDC_STATE_COOKIE, await signJwt(await sessionSecret(), { typ: 'oidc', state, verifier, next, exp }), {
    path: '/auth',
    httpOnly: true,
    sameSite: 'lax',
    secure: url.protocol === 'https:',
    maxAge: 600,
  });
  const target = await authorizeUrl(oidcConfig(url.origin), {
    state,
    nonce: randomToken(16),
    codeChallenge: await sha256b64url(verifier),
  });
  return redirect(target, 302);
};
