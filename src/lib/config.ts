import { env } from 'cloudflare:workers';
import { randomToken } from './crypto';
import type { TestItem } from './db';
import { claudeTranscriber, stubTranscriber, type Transcriber } from './transcribe';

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

type DevLoginVars = { DEV_LOGIN?: string; PREVIEW?: string };

const isLocalhost = (url: URL) => url.hostname === 'localhost' || url.hostname === '127.0.0.1';

/** Preview deployment (`wrangler preview`): PREVIEW=1 is set only in the
 * `previews` block of wrangler.jsonc, and previews live on *.workers.dev. */
export const isPreviewDeployment = (vars: DevLoginVars, url: URL): boolean =>
  vars.PREVIEW === '1' && url.hostname.endsWith('.workers.dev');

/** /auth/dev-login (log in as a fixed test parent without Zitadel) works
 * - locally: DEV_LOGIN=1 *and* localhost, or
 * - on preview deployments (own D1/KV with demo data): PREVIEW=1 *and* a
 *   *.workers.dev host.
 * Production has neither var and runs on a custom domain, so never there. */
export const devLoginAllowed = (vars: DevLoginVars, url: URL): boolean =>
  (vars.DEV_LOGIN === '1' && isLocalhost(url)) || isPreviewDeployment(vars, url);

export const devLoginEnabled = (url: URL): boolean => devLoginAllowed(env as unknown as DevLoginVars, url);

export const isPreview = (url: URL): boolean => isPreviewDeployment(env as unknown as DevLoginVars, url);

/** Who reads the photographed test sheet. TRANSCRIBE_STUB=1 (local .dev.vars
 * only) swaps Claude for a stub – like DEV_LOGIN it is ignored unless the
 * request goes to localhost, so it can never answer in production. */
export const transcriberFor = (url: URL, test: { items: TestItem[] }): Transcriber | null => {
  const e = env as unknown as { TRANSCRIBE_STUB?: string; ANTHROPIC_API_KEY?: string };
  if (e.TRANSCRIBE_STUB === '1' && isLocalhost(url)) return stubTranscriber(test);
  return e.ANTHROPIC_API_KEY ? claudeTranscriber(e.ANTHROPIC_API_KEY) : null;
};
