import type { APIRoute } from 'astro';
import { db, sessionSecret } from '../../lib/config';
import { exchangeToken, OAuthError } from '../../lib/mcp/oauth';

export const POST: APIRoute = async ({ request, url }) => {
  try {
    const form = new URLSearchParams(await request.text());
    const tokens = await exchangeToken(db(), sessionSecret(), url.origin, form);
    return Response.json(tokens, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    if (e instanceof OAuthError) return e.toResponse();
    throw e;
  }
};
