import { newId, randomToken, sha256b64url, signJwt, verifyJwt } from '../crypto';

/**
 * A small OAuth 2.1 authorization server for MCP clients (Claude.ai, Claude
 * Code, …). Zitadel offers no dynamic client registration, which MCP clients
 * need, so the app issues its own tokens; the person behind them is
 * identified by the normal web login against id.levinkeller.de.
 */

export const ACCESS_TTL_S = 24 * 3600;
export const REFRESH_TTL_S = 90 * 24 * 3600;
const CODE_TTL_MS = 5 * 60 * 1000;

export const resourceUrl = (origin: string) => `${origin}/mcp`;

export const protectedResourceMetadata = (origin: string) => ({
  resource: resourceUrl(origin),
  authorization_servers: [origin],
  bearer_methods_supported: ['header'],
  resource_name: 'Vokabeltrainer',
});

export const authorizationServerMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  scopes_supported: ['vokabeln'],
});

export class OAuthError extends Error {
  constructor(
    readonly error: string,
    description: string,
    readonly status = 400,
  ) {
    super(description);
  }
  toResponse() {
    return Response.json({ error: this.error, error_description: this.message }, { status: this.status });
  }
}

const isAllowedRedirect = (u: string) => {
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === 'https:') return true;
    // Loopback redirects for local MCP clients (Claude Code, MCP Inspector).
    if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    // Private-use schemes of native apps (e.g. cursor://).
    return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !['javascript:', 'data:', 'file:'].includes(url.protocol);
  } catch {
    return false;
  }
};

/** RFC 7591 dynamic client registration. Only public clients (PKCE). */
export const registerClient = async (db: D1Database, body: unknown) => {
  const b = (body ?? {}) as { redirect_uris?: unknown; client_name?: unknown };
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
  if (!uris.length || uris.length > 10 || !uris.every(isAllowedRedirect))
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https (or loopback) URLs');
  const name = typeof b.client_name === 'string' ? b.client_name.slice(0, 100) : null;
  const clientId = newId();
  const t = Date.now();
  await db
    .prepare('INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)')
    .bind(clientId, name, JSON.stringify(uris), t)
    .run();
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(t / 1000),
    client_name: name ?? undefined,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
};

export interface AuthorizeRequest {
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string | null;
}

/** Validates an /oauth/authorize request. Errors that concern the client or
 * redirect URI must not redirect (RFC 6749 §4.1.2.1), so they throw. */
export const parseAuthorizeRequest = async (db: D1Database, p: URLSearchParams): Promise<AuthorizeRequest> => {
  const clientId = p.get('client_id') ?? '';
  const client = await db
    .prepare('SELECT client_name, redirect_uris FROM oauth_clients WHERE client_id = ?')
    .bind(clientId)
    .first<{ client_name: string | null; redirect_uris: string }>();
  if (!client) throw new OAuthError('invalid_client', 'Unknown client_id');
  const uris = JSON.parse(client.redirect_uris) as string[];
  const redirectUri = p.get('redirect_uri') ?? (uris.length === 1 ? uris[0] : '');
  if (!uris.includes(redirectUri)) throw new OAuthError('invalid_request', 'redirect_uri not registered');
  if (p.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type', 'response_type must be code');
  const codeChallenge = p.get('code_challenge') ?? '';
  if (p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge))
    throw new OAuthError('invalid_request', 'PKCE with S256 is required');
  return {
    clientId,
    clientName: client.client_name,
    redirectUri,
    state: p.get('state'),
    codeChallenge,
    resource: p.get('resource'),
  };
};

export const issueCode = async (db: D1Database, req: AuthorizeRequest, userId: string) => {
  const code = randomToken();
  await db
    .prepare(
      'INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, code_challenge, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(code, req.clientId, userId, req.redirectUri, req.codeChallenge, req.resource, Date.now() + CODE_TTL_MS)
    .run();
  const u = new URL(req.redirectUri);
  u.searchParams.set('code', code);
  if (req.state !== null) u.searchParams.set('state', req.state);
  return u.toString();
};

const tokenPair = async (secret: string, origin: string, userId: string, clientId: string) => {
  const nowS = Math.floor(Date.now() / 1000);
  const aud = resourceUrl(origin);
  return {
    access_token: await signJwt(secret, { typ: 'mcp', sub: userId, aud, cid: clientId, iat: nowS, exp: nowS + ACCESS_TTL_S }),
    refresh_token: await signJwt(secret, {
      typ: 'mcp-refresh',
      sub: userId,
      aud,
      cid: clientId,
      jti: randomToken(12),
      exp: nowS + REFRESH_TTL_S,
    }),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    scope: 'vokabeln',
  };
};

export const exchangeToken = async (db: D1Database, secret: string, origin: string, form: URLSearchParams) => {
  const grant = form.get('grant_type');
  const clientId = form.get('client_id') ?? '';
  if (grant === 'authorization_code') {
    const code = form.get('code') ?? '';
    const row = await db
      .prepare('DELETE FROM oauth_codes WHERE code = ? RETURNING client_id, user_id, redirect_uri, code_challenge, expires_at')
      .bind(code)
      .first<{ client_id: string; user_id: string; redirect_uri: string; code_challenge: string; expires_at: number }>();
    if (!row || row.expires_at < Date.now()) throw new OAuthError('invalid_grant', 'Code invalid or expired');
    if (clientId && row.client_id !== clientId) throw new OAuthError('invalid_grant', 'Code was issued to another client');
    if ((form.get('redirect_uri') ?? row.redirect_uri) !== row.redirect_uri)
      throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
    const verifier = form.get('code_verifier') ?? '';
    if (!verifier || (await sha256b64url(verifier)) !== row.code_challenge)
      throw new OAuthError('invalid_grant', 'PKCE verification failed');
    return tokenPair(secret, origin, row.user_id, row.client_id);
  }
  if (grant === 'refresh_token') {
    const c = await verifyJwt(secret, form.get('refresh_token') ?? '', { typ: 'mcp-refresh', aud: resourceUrl(origin) });
    if (!c || typeof c.sub !== 'string') throw new OAuthError('invalid_grant', 'Refresh token invalid or expired');
    if (clientId && c.cid !== clientId) throw new OAuthError('invalid_grant', 'Refresh token was issued to another client');
    return tokenPair(secret, origin, c.sub, String(c.cid));
  }
  throw new OAuthError('unsupported_grant_type', 'Only authorization_code and refresh_token are supported');
};

/** Returns the user id of a valid MCP access token, else null. */
export const verifyAccessToken = async (secret: string, origin: string, header: string | null) => {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const c = await verifyJwt(secret, m[1], { typ: 'mcp', aud: resourceUrl(origin) });
  return typeof c?.sub === 'string' ? c.sub : null;
};
