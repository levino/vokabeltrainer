/** Authorization-code flow with PKCE against Zitadel (id.fws-maschsee-test.de). */

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  end_session_endpoint?: string;
}

const discoveryCache = new Map<string, Promise<Discovery>>();

export const discover = (issuer: string): Promise<Discovery> => {
  let d = discoveryCache.get(issuer);
  if (!d) {
    d = fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`).then(async (r) => {
      if (!r.ok) throw new Error(`OIDC discovery failed: ${r.status}`);
      return (await r.json()) as Discovery;
    });
    d.catch(() => discoveryCache.delete(issuer));
    discoveryCache.set(issuer, d);
  }
  return d;
};

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

export const authorizeUrl = async (cfg: OidcConfig, p: { state: string; codeChallenge: string; nonce: string }) => {
  const d = await discover(cfg.issuer);
  const u = new URL(d.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: 'openid profile email',
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
};

export interface OidcUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  given_name?: string;
}

export const exchangeCode = async (cfg: OidcConfig, code: string, codeVerifier: string): Promise<OidcUser> => {
  const d = await discover(cfg.issuer);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: codeVerifier,
    client_id: cfg.clientId,
  });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (cfg.clientSecret) headers.authorization = `Basic ${btoa(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`)}`;
  const tr = await fetch(d.token_endpoint, { method: 'POST', headers, body });
  if (!tr.ok) throw new Error(`Token exchange failed: ${tr.status} ${await tr.text()}`);
  const tokens = (await tr.json()) as { access_token: string };
  const ur = await fetch(d.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  if (!ur.ok) throw new Error(`Userinfo failed: ${ur.status}`);
  const user = (await ur.json()) as OidcUser;
  if (!user.sub) throw new Error('Userinfo without sub');
  return user;
};
