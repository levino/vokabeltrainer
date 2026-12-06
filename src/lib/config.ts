import { env } from 'cloudflare:workers';

/** Typed access to the Worker's bindings and settings. */
export const db = (): D1Database => env.DB;

export const sessionSecret = (): string => {
  const s = (env as unknown as { SESSION_SECRET?: string }).SESSION_SECRET;
  if (!s || s.length < 32) throw new Error('SESSION_SECRET is missing or shorter than 32 characters');
  return s;
};

export const oidcConfig = (origin: string) => ({
  issuer: env.OIDC_ISSUER,
  clientId: env.OIDC_CLIENT_ID,
  clientSecret: (env as unknown as { OIDC_CLIENT_SECRET?: string }).OIDC_CLIENT_SECRET || undefined,
  redirectUri: `${origin}/auth/callback`,
});

export const allowedEmails = (): string[] =>
  (env.ALLOWED_EMAILS ?? '')
    .split(',')
    .map((s: string) => s.trim().toLowerCase())
    .filter(Boolean);

/** /auth/dev-login only works with DEV_LOGIN=1 *and* on localhost. */
export const devLoginEnabled = (url: URL): boolean =>
  (env as unknown as { DEV_LOGIN?: string }).DEV_LOGIN === '1' &&
  (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
