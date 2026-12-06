import { defineMiddleware } from 'astro:middleware';
import { isParentUnlocked, readSession } from './lib/auth/session';
import { db, sessionSecret } from './lib/config';
import { familyOf, getUser } from './lib/db';

const PUBLIC = [/^\/login$/, /^\/auth\//, /^\/oauth\/(register|token)$/, /^\/\.well-known\//, /^\/mcp$/, /^\/manifest\.webmanifest$/];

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

  const uid = await readSession(ctx.cookies, sessionSecret());
  const user = uid ? await getUser(db(), uid) : null;
  const family = user ? await familyOf(db(), user.id) : null;
  if (!user || !family) {
    if (path.startsWith('/api/')) return new Response('Nicht angemeldet', { status: 401 });
    return ctx.redirect(`/login?next=${encodeURIComponent(path + ctx.url.search)}`);
  }
  ctx.locals.user = user;
  ctx.locals.family = family;

  if (path.startsWith('/eltern') && path !== '/eltern/pin' && family.parent_pin) {
    if (!(await isParentUnlocked(ctx.cookies, sessionSecret(), family.id)))
      return ctx.redirect(`/eltern/pin?next=${encodeURIComponent(path + ctx.url.search)}`);
  }
  const res = await next();
  res.headers.set('x-frame-options', 'DENY');
  res.headers.set('referrer-policy', 'same-origin');
  return res;
});
