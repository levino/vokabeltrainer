import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256b64url } from '../src/lib/crypto';
import * as data from '../src/lib/db';
import { exchangeToken, issueCode, parseAuthorizeRequest, registerClient, verifyAccessToken } from '../src/lib/mcp/oauth';
import { handleRpc } from '../src/lib/mcp/server';
import type { ToolContext } from '../src/lib/mcp/tools';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
let ctx: ToolContext;
beforeAll(async () => {
  ({ db, dispose } = await freshDb());
  const user = await data.upsertUserFromOidc(db, { sub: 'mcp-parent', email: 'mcp@example.test', name: 'Levin' });
  ctx = { db, user, family: (await data.familyOf(db, user.id))!, origin: 'https://vokabeln.test' };
});
afterAll(() => dispose());

let id = 0;
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await handleRpc({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }, ctx)) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return { text: r.result.content[0].text, isError: !!r.result.isError };
};

describe('mcp protocol', () => {
  it('initializes and lists tools', async () => {
    const init = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, ctx)) as {
      result: { protocolVersion: string; capabilities: object };
    };
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx)).toBeNull();
    const list = (await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx)) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toContain('add_vocab');
  });

  it('runs the typical parent workflow', async () => {
    expect((await call('create_kid', { name: 'Mia', emoji: '🐱' })).text).toContain('Mia');
    expect((await call('create_list', { name: 'English Unit 3', foreign_lang: 'en' })).text).toContain('angelegt');
    const add = await call('add_vocab', {
      list: 'english unit 3',
      items: [
        { foreign: 'the dog', native: 'der Hund' },
        { foreign: 'to run', native: 'rennen', notes: 'ran, run' },
      ],
    });
    expect(add.text).toBe('2 Wörter zu „English Unit 3“ hinzugefügt.');
    expect((await call('assign_list', { kid: 'mia', list: 'English Unit 3', direction: 'to_native' })).text).toContain('Mia lernt');
    const overview = await call('overview');
    expect(overview.text).toContain('lernt „English Unit 3“ (Fremdsprache → Deutsch)');
    expect((await call('kid_progress', { kid: 'Mia' })).text).toContain('0/2 Karten gesehen');
  });

  it('previews before deleting', async () => {
    const vocab = await call('list_vocab', { list: 'English Unit 3' });
    const vid = vocab.text.match(/\[id ([^\]]+)\]/)![1];
    expect((await call('delete_vocab', { ids: [vid] })).text).toContain('Vorschau');
    expect((await call('delete_vocab', { ids: [vid], confirm: true })).text).toBe('1 Wörter gelöscht.');
  });

  it('reports user errors as tool errors', async () => {
    const r = await call('assign_list', { kid: 'Nobody', list: 'English Unit 3' });
    expect(r).toEqual({ text: 'Kein Kind „Nobody“ in dieser Familie.', isError: true });
  });
});

describe('oauth', () => {
  it('registers, authorizes with PKCE and issues verifiable tokens', async () => {
    const origin = 'https://vokabeln.test';
    const secret = 'test-secret-0123456789abcdef0123456789';
    const client = await registerClient(db, { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    const verifier = 'v'.repeat(64);
    const params = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: await sha256b64url(verifier),
      code_challenge_method: 'S256',
      state: 'xyz',
    });
    const req = await parseAuthorizeRequest(db, params);
    const redirect = new URL(await issueCode(db, req, ctx.user.id));
    expect(redirect.searchParams.get('state')).toBe('xyz');
    const code = redirect.searchParams.get('code')!;

    const bad = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: 'wrong', client_id: client.client_id });
    await expect(exchangeToken(db, secret, origin, bad)).rejects.toThrow('PKCE');
    // The code is single-use: the failed attempt consumed it.
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id });
    await expect(exchangeToken(db, secret, origin, form)).rejects.toThrow('invalid or expired');

    const code2 = new URL(await issueCode(db, req, ctx.user.id)).searchParams.get('code')!;
    form.set('code', code2);
    const tokens = await exchangeToken(db, secret, origin, form);
    expect(await verifyAccessToken(secret, origin, `Bearer ${tokens.access_token}`)).toBe(ctx.user.id);
    expect(await verifyAccessToken(secret, 'https://other.test', `Bearer ${tokens.access_token}`)).toBeNull();
    expect(await verifyAccessToken(secret, origin, `Bearer ${tokens.refresh_token}`)).toBeNull();

    const refreshed = await exchangeToken(db, secret, origin, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }));
    expect(await verifyAccessToken(secret, origin, `Bearer ${refreshed.access_token}`)).toBe(ctx.user.id);
  });

  it('rejects unregistered redirect URIs and non-https redirects', async () => {
    await expect(registerClient(db, { redirect_uris: ['http://evil.example/cb'] })).rejects.toThrow();
    const c = await registerClient(db, { redirect_uris: ['https://ok.example/cb'] });
    await expect(
      parseAuthorizeRequest(db, new URLSearchParams({ client_id: c.client_id, redirect_uri: 'https://evil.example/cb', response_type: 'code' })),
    ).rejects.toThrow('redirect_uri');
  });
});
