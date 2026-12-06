import type { APIRoute } from 'astro';
import { exchangeCode } from '../../lib/auth/oidc';
import { OIDC_STATE_COOKIE, readSession, safeNext, setSession } from '../../lib/auth/session';
import { allowedEmails, classSync, db, oidcConfig, sessionSecret } from '../../lib/config';
import { syncUserClasses } from '../../lib/class-sync';
import { verifyJwt } from '../../lib/crypto';
import { upsertUserFromOidc } from '../../lib/db';
import { afterLogin } from '../../lib/auth/invite-cookie';


const fail = (msg: string, status = 400) =>
  new Response(`Anmeldung fehlgeschlagen: ${msg}\n\nZurück: /login`, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  const raw = cookies.get(OIDC_STATE_COOKIE)?.value;
  cookies.delete(OIDC_STATE_COOKIE, { path: '/auth' });
  const st = raw ? await verifyJwt(await sessionSecret(), raw, { typ: 'oidc' }) : null;
  if (!st) {
    // The duplicate of a callback that already logged in arrives without the
    // (already deleted) state cookie: just continue into the app.
    if (await readSession(cookies, await sessionSecret())) return redirect('/', 302);
    return fail('Sitzung abgelaufen, bitte noch einmal versuchen.');
  }
  if (url.searchParams.get('error')) return fail(url.searchParams.get('error_description') ?? url.searchParams.get('error')!);
  if (url.searchParams.get('state') !== st.state) return fail('Ungültiger state.');
  const code = url.searchParams.get('code');
  if (!code) return fail('Kein code.');

  let info;
  try {
    info = await exchangeCode(oidcConfig(url.origin), code, String(st.verifier));
  } catch (e) {
    // A duplicate callback (the same one-time code sent twice) fails at the
    // token endpoint although the first one already logged the user in.
    if (await readSession(cookies, await sessionSecret())) return redirect(safeNext(String(st.next)), 302);
    console.error(e);
    return fail('Der Anmeldeserver hat den Code nicht angenommen. Bitte noch einmal anmelden.', 502);
  }
  const allow = allowedEmails();
  if (allow.length && !(info.email && allow.includes(info.email.toLowerCase())))
    return fail(`${info.email ?? 'Dieses Konto'} ist für den Vokabeltrainer nicht freigeschaltet.`, 403);

  const user = await upsertUserFromOidc(db(), {
    sub: info.sub,
    // Only a verified address may claim invites addressed to it.
    email: info.email_verified ? info.email : null,
    name: info.name ?? info.given_name ?? null,
  });
  // Classes are managed in Zitadel: mirror the user's grants (never blocks the login).
  const sync = classSync();
  if (sync) await syncUserClasses(db(), user, sync);
  await setSession(cookies, url, await sessionSecret(), user.id);
  return redirect(afterLogin(cookies, safeNext(String(st.next))), 302);
};
