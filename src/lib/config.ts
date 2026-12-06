import { env } from 'cloudflare:workers';
import { randomToken } from './crypto';

/** Typed access to the Worker's bindings and settings. */
export const db = (): D1Database => env.DB;

let cachedSecret: Promise<string> | null = null;

/** Key that signs session cookies. Generated once and kept in D1, so the
 * deployment needs no manually set secret. SESSION_SECRET overrides it. */
export const sessionSecret = (): Promise<string> => {
  const override = (env as unknown as { SESSION_SECRET?: string }).SESSION_SECRET;
  if (override) return Promise.resolve(override);
  cachedSecret ??= (async () => {
    await db()
      .prepare('INSERT OR IGNORE INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)')
      .bind('session', randomToken(32), Date.now())
      .run();
    const row = await db().prepare("SELECT value FROM app_secrets WHERE name = 'session'").first<{ value: string }>();
    return row!.value;
  })();
  cachedSecret.catch(() => (cachedSecret = null));
  return cachedSecret;
};

export const oidcConfig = (origin: string) => ({
  issuer: env.OIDC_ISSUER,
  clientId: env.OIDC_CLIENT_ID,
  // Only for a confidential client; the Zitadel app is a public PKCE client.
  clientSecret: (env as unknown as { OIDC_CLIENT_SECRET?: string }).OIDC_CLIENT_SECRET || undefined,
  redirectUri: `${origin}/auth/callback`,
});

/** Optional allow-list (var or secret ALLOWED_EMAILS); unset = everyone. */
export const allowedEmails = (): string[] =>
  ((env as unknown as { ALLOWED_EMAILS?: string }).ALLOWED_EMAILS ?? '')
    .split(',')
    .map((s: string) => s.trim().toLowerCase())
    .filter(Boolean);

/** /auth/dev-login only works with DEV_LOGIN=1 *and* on localhost. */
export const devLoginEnabled = (url: URL): boolean =>
  (env as unknown as { DEV_LOGIN?: string }).DEV_LOGIN === '1' &&
  (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
