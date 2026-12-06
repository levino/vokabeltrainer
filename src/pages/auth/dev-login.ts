import type { APIRoute } from 'astro';
import { safeNext, setSession } from '../../lib/auth/session';
import { db, devLoginEnabled, sessionSecret } from '../../lib/config';
import { upsertUserFromOidc } from '../../lib/db';
import { afterLogin } from '../../lib/auth/invite-cookie';

/** Local development and preview deployments only (see devLoginEnabled): log
 * in as a fixed test parent without Zitadel. On previews, `dev-parent` is the
 * seeded demo parent (scripts/seed-preview.sql). */
export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  if (!devLoginEnabled(url)) return new Response('Not found', { status: 404 });
  const user = await upsertUserFromOidc(db(), {
    sub: `dev-${url.searchParams.get('as') ?? 'parent'}`,
    email: `${url.searchParams.get('as') ?? 'parent'}@example.test`,
    name: 'Test Elternteil',
  });
  await setSession(cookies, url, await sessionSecret(), user.id);
  return redirect(afterLogin(cookies, safeNext(url.searchParams.get('next'))), 302);
};
