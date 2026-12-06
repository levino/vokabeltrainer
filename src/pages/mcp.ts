import type { APIRoute } from 'astro';
import { db, sessionSecret } from '../lib/config';
import { familyOf, getUser } from '../lib/db';
import { verifyAccessToken } from '../lib/mcp/oauth';
import { handleRpc } from '../lib/mcp/server';

const unauthorized = (origin: string) =>
  new Response(JSON.stringify({ error: 'invalid_token' }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    },
  });

export const POST: APIRoute = async ({ request, url }) => {
  const uid = await verifyAccessToken(sessionSecret(), url.origin, request.headers.get('authorization'));
  const user = uid ? await getUser(db(), uid) : null;
  const family = user ? await familyOf(db(), user.id) : null;
  if (!user || !family) return unauthorized(url.origin);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
  }
  const ctx = { db: db(), user, family, origin: url.origin };
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m, ctx)))).filter(Boolean);
    return out.length ? Response.json(out) : new Response(null, { status: 202 });
  }
  const out = await handleRpc(body, ctx);
  return out ? Response.json(out) : new Response(null, { status: 202 });
};

export const GET: APIRoute = () => new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
export const DELETE: APIRoute = () => new Response(null, { status: 405, headers: { allow: 'POST' } });
