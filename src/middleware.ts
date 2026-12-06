import { defineMiddleware } from 'astro:middleware';
import { readSession } from './lib/auth/session';
import { classSync, db, sessionSecret } from './lib/config';
import { maybeSyncUserClasses } from './lib/class-sync';
import { familyOf, getUser } from './lib/db';
import { inviteTokenFromPath, rememberInvite } from './lib/auth/invite-cookie';

// /mcp, /oauth/token, /oauth/register and /.well-known/* never reach Astro:
// src/worker.ts hands them to the OAuth provider.
const PUBLIC = [/^\/login$/, /^\/auth\//, /^\/manifest\.webmanifest$/];

export const onRequest = defineMiddleware(async (ctx, next) => {
  const path = ctx.url.pathname;
  ctx.locals.user = null;
  ctx.locals.family = null;
  if (PUBLIC.some((r) => r.test(path))) return next();

  // CSRF: state-changing requests must come from our own pages.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(ctx.request.method)) {
    const origin = ctx.request.headers.get('origin');
    const site = ctx.request.headers.get('sec-fetch-site');
    if ((origin && origin !== ctx.url.origin) || (!origin && site && site !== 'same-origin'))
      return new Response('Cross-site request blocked', { status: 403 });
  }

  const uid = await readSession(ctx.cookies, await sessionSecret());
  const user = uid ? await getUser(db(), uid) : null;
  const family = user ? await familyOf(db(), user.id) : null;
  if (!user || !family) {
    if (path.startsWith('/api/')) return new Response('Nicht angemeldet', { status: 401 });
    // Invite link opened while logged out: keep the token across the login.
    const invite = inviteTokenFromPath(path);
    if (invite) rememberInvite(ctx.cookies, ctx.url, invite);
    return ctx.redirect(`/login?next=${encodeURIComponent(path + ctx.url.search)}`);
  }
  ctx.locals.user = user;
  ctx.locals.family = family;
  // Classes from Zitadel: at most every ~15 min per user; never throws.
  await maybeSyncUserClasses(db(), user, classSync());

  const res = await next();
  res.headers.set('x-frame-options', 'DENY');
  res.headers.set('referrer-policy', 'same-origin');
  return res;
});
