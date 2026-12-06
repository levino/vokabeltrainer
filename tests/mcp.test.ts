import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { handleMcp } from '../src/lib/mcp/handler';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
let userId: string;
beforeAll(async () => {
  ({ db, dispose } = await freshDb());
  const user = await data.upsertUserFromOidc(db, { sub: 'mcp-parent', email: 'mcp@example.test', name: 'Levin' });
  userId = user.id;
});
afterAll(() => dispose());

let id = 0;
const post = (method: string, params: Record<string, unknown> = {}, asUser = userId) =>
  handleMcp(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }),
    db,
    asUser,
  );

const rpc = async (method: string, params?: Record<string, unknown>): Promise<any> => {
  const res = await post(method, params);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: unknown; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.result;
};

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await rpc('tools/call', { name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0].text, isError: !!r.isError };
};

describe('mcp protocol', () => {
  it('initializes with server info and instructions', async () => {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    expect(init.protocolVersion).toBe('2025-06-18');
    expect(init.serverInfo).toMatchObject({ name: 'vokabeltrainer', title: 'Vokabeltrainer' });
    expect(init.instructions).toContain('Vokabeltrainer für Kinder');
    expect(init.capabilities.tools).toBeDefined();
  });

  it('lists tools with input schemas', async () => {
    const { tools } = (await rpc('tools/list')) as { tools: { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }[] };
    const add = tools.find((t) => t.name === 'add_vocab')!;
    expect(add).toBeDefined();
    expect(Object.keys(add.inputSchema.properties)).toEqual(['list', 'items']);
    expect(add.inputSchema.required).toEqual(['list', 'items']);
    expect(tools.map((t) => t.name)).toContain('kid_progress');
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

  it('invites a parent without doubling "Familie"', async () => {
    const r = await call('invite_parent', { email: 'oma@example.test' });
    expect(r.text).toBe('oma@example.test ist eingeladen und wird beim ersten Login automatisch „Familie Levin“ zugeordnet.');
    expect((await call('overview')).text.split('\n')[0]).toBe('Familie Levin');
  });

  it('reports user errors as tool errors', async () => {
    const r = await call('assign_list', { kid: 'Nobody', list: 'English Unit 3' });
    expect(r).toEqual({ text: 'Kein Kind „Nobody“ in dieser Familie.', isError: true });
  });

  it('rejects invalid arguments as tool errors', async () => {
    const r = await call('delete_vocab', { ids: [42] });
    expect(r.isError).toBe(true);
    expect((await call('create_kid', { name: '  ' })).isError).toBe(true);
  });

  it('rejects unknown users', async () => {
    const res = await post('tools/list', {}, 'no-such-user');
    expect(res.status).toBe(403);
  });
});
