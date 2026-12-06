import type { APIRoute } from 'astro';
import { db } from '../../lib/config';
import { OAuthError, registerClient } from '../../lib/mcp/oauth';

export const POST: APIRoute = async ({ request }) => {
  try {
    const body = await request.json().catch(() => null);
    return Response.json(await registerClient(db(), body), { status: 201 });
  } catch (e) {
    if (e instanceof OAuthError) return e.toResponse();
    throw e;
  }
};
