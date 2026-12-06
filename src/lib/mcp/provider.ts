import type { OAuthProviderOptions } from '@cloudflare/workers-oauth-provider';

/**
 * Configuration of Cloudflare's OAuth 2.1 provider, which guards /mcp. It
 * serves discovery, dynamic client registration, Client ID Metadata
 * Documents, the token endpoint (with refresh-token rotation) and
 * revocation; tokens live hashed in the OAUTH_KV namespace. The consent
 * page at /oauth/authorize is ours (src/pages/oauth/authorize.astro): it
 * requires the normal web login against id.fws-maschsee-test.de.
 *
 * Built per origin because the resource URL must be absolute and the same
 * Worker also answers on localhost during development.
 */
export const MCP_SCOPE = 'vokabeln';

export const providerOptions = (
  origin: string,
  // getOAuthApi() (consent page) needs handlers only to pass validation.
  handlers: Pick<OAuthProviderOptions, 'apiHandler' | 'defaultHandler'> = {
    apiHandler: { fetch: () => new Response('not used', { status: 500 }) },
    defaultHandler: { fetch: () => new Response('not used', { status: 500 }) },
  },
): OAuthProviderOptions => ({
  ...handlers,
  apiRoute: '/mcp',
  authorizeEndpoint: '/oauth/authorize',
  tokenEndpoint: '/oauth/token',
  clientRegistrationEndpoint: '/oauth/register',
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: [MCP_SCOPE, 'offline_access'],
  // A parent connects Claude once; the grant lives while it is in use.
  refreshTokenTTL: 90 * 24 * 3600,
  refreshTokenIdleTTL: 90 * 24 * 3600,
  resourceMetadata: {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    resource_name: 'Vokabeltrainer',
  },
});

/** What a grant carries into the MCP handler. */
export interface McpProps extends Record<string, unknown> {
  userId: string;
}
