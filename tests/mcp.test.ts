import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { handleMcp } from '../src/lib/mcp/handler';
import { clipsOfWord } from '../src/lib/speech-texts';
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

/** Records what the MCP tools enqueue for read-aloud pre-generation. */
const enqueued: { kind: string; vocabId: string }[] = [];
const speechQueue = { sendBatch: async (m: Iterable<{ body: { kind: string; vocabId: string } }>) => void enqueued.push(...[...m].map((x) => x.body)) };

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
    speechQueue,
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
    // The audit log is for app admins only (ADMIN_EMAILS): not listed for regular families.
    expect(tools.map((t) => t.name)).not.toContain('audit_log');
  });

  it('runs the typical parent workflow', async () => {
    expect((await call('create_kid', { name: 'Mia', emoji: '🐱' })).text).toContain('Mia');
    // Settings of "Heute zu tun" (defaults: all languages, all task types).
    expect((await call('update_kid', { kid: 'Mia', languages: ['en'], task_types: ['mc', 'oral'], daily_new_limit: 6 })).text).toContain('Sprachen: Englisch · Aufgaben: neue Wörter, mündlich');
    expect((await call('update_kid', { kid: 'Mia', languages: [], task_types: [] })).text).toContain('6 pro Tag und Sprache · Sprachen: alle · Aufgaben: alle');
    expect((await call('create_list', { name: 'English Unit 3', foreign_lang: 'en' })).text).toContain('angelegt');
    const add = await call('add_vocab', {
      list: 'english unit 3',
      items: [
        { foreign: 'the dog', native: 'der Hund' },
        { foreign: 'to run', native: 'rennen', notes: 'ran, run' },
      ],
    });
    expect(add.text).toBe('2 Wörter zu „English Unit 3“ hinzugefügt.');
    expect((await call('assign_list', { kid: 'mia', list: 'English Unit 3' })).text).toContain('Mia lernt');
    const overview = await call('overview');
    expect(overview.text).toContain('lernt „English Unit 3“');
    expect((await call('kid_progress', { kid: 'Mia' })).text).toContain('2 Wörter: Sitzt: 0, Fast sicher: 0, Wird geübt: 0, Noch nicht dran: 2');
  });

  it('tags words and manages exams', async () => {
    expect((await call('create_list', { name: 'Englisch 5a', foreign_lang: 'en' })).isError).toBe(false);
    await call('add_vocab', {
      list: 'Englisch 5a',
      items: [
        { foreign: 'school', native: 'die Schule', tags: ['Seite 5'] },
        { foreign: 'teacher', native: 'der Lehrer', tags: ['Seite 5'] },
        { foreign: 'pencil', native: 'der Bleistift', tags: ['Seite 6'] },
        { foreign: 'break', native: 'die Pause' },
      ],
    });
    expect((await call('tag_vocab', { list: 'Englisch 5a', words: ['break', 'der Bleistift'], add: ['schwierig'] })).text).toBe(
      '2 Wörter in „Englisch 5a“: + schwierig.',
    );
    expect((await call('tag_vocab', { list: 'Englisch 5a', from_position: 4, to_position: 4, add: ['Seite 6'] })).isError).toBe(false);
    expect((await call('list_tags', { list: 'Englisch 5a' })).text).toBe('Tags in „Englisch 5a“:\n- Seite 5: 2 Wörter\n- Seite 6: 2 Wörter\n- schwierig: 2 Wörter');
    const page6 = await call('list_vocab', { list: 'Englisch 5a', tag: 'seite 6' });
    expect(page6.text).toContain('„Englisch 5a“, Tag „seite 6“ (2 von 4 Wörtern):');
    expect(page6.text).toContain('3. pencil = der Bleistift · Tags: Seite 6, schwierig');

    const created = await call('create_exam', {
      kid: 'Mia',
      name: 'Test Seite 5',
      date: '2099-03-06',
      list: 'Englisch 5a',
      tags: ['Seite 5'],
      words: ['pencil'],
    });
    expect(created.isError).toBe(false);
    expect(created.text).toContain('3 Wörter aus „Englisch 5a“.');
    expect(created.text).toContain('Mia lernt „Englisch 5a“ sonst nicht');
    expect((await call('create_exam', { kid: 'Mia', name: 'X', date: 'nächsten Freitag', list: 'Englisch 5a' })).isError).toBe(true);

    const listed = await call('list_exams', { kid: 'Mia', show_words: true });
    expect(listed.text).toContain('„Test Seite 5“');
    expect(listed.text).toContain('3 Wörter aus „Englisch 5a“ · Sitzt: 0, Fast sicher: 0, Wird geübt: 0, Noch nicht dran: 3');
    expect(listed.text).toContain('pencil = der Bleistift');
    expect((await call('overview')).text).toContain('Vokabeltest „Test Seite 5“');
    expect((await call('kid_progress', { kid: 'Mia' })).text).toContain('Vokabeltests:\n- „Test Seite 5“');

    expect((await call('update_exam', { exam: 'test seite 5', date: '2099-03-07', list: 'Englisch 5a', tags: ['Seite 6'], add: true })).text).toBe(
      'Gespeichert: „Test Seite 5“ am Samstag, 7.3.2099 · 4 Wörter.',
    );
    expect((await call('delete_exam', { exam: 'Test Seite 5' })).text).toContain('Vorschau');
    expect((await call('delete_exam', { exam: 'Test Seite 5', confirm: true })).text).toBe('Vokabeltest „Test Seite 5“ wurde gelöscht.');
    expect((await call('list_exams', {})).text).toContain('Keine Vokabeltests');
  });

  it('has no method choice any more (FSRS only)', async () => {
    const { tools } = (await rpc('tools/list')) as { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] };
    expect(Object.keys(tools.find((t) => t.name === 'create_kid')!.inputSchema.properties)).not.toContain('algorithm');
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['create_exam', 'update_exam', 'delete_exam', 'list_exams', 'tag_vocab', 'list_tags']));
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

describe('read-aloud pre-generation', () => {
  const clipTexts = async (vid: string) => (await clipsOfWord(db, vid))!.map((c) => c.spoken);
  it('add_vocab, update_vocab and a language change enqueue the word (and the MC distractors); spoken texts follow the card text', async () => {
    await call('create_list', { name: 'Queue-Liste', foreign_lang: 'fr' });
    enqueued.length = 0;
    await call('add_vocab', { list: 'Queue-Liste', items: [{ foreign: 'le chien (m)', native: 'der Hund' }] });
    const listed = (await call('list_vocab', { list: 'Queue-Liste' })).text;
    const vid = /\[id ([^\]]+)\]/.exec(listed)![1];
    expect(enqueued).toEqual([
      { kind: 'clips', vocabId: vid },
      { kind: 'distractors', vocabId: vid },
    ]);
    expect(await clipTexts(vid)).toEqual(['le chien', 'der Hund']);
    enqueued.length = 0;
    await call('update_vocab', { id: vid, foreign: 'le chat / la chatte' });
    expect(enqueued).toEqual([
      { kind: 'distractors', vocabId: vid },
      { kind: 'clips', vocabId: vid },
    ]);
    expect((await clipTexts(vid))[0]).toBe('le chat ou la chatte');
    // Distractors given by the parents are stored as rows (model NULL = by hand); no distractor job.
    enqueued.length = 0;
    await call('update_vocab', { id: vid, foreign: 'le loup', distractors: { to_foreign: ['le loup-garou', 'la louve', 'le lourd'], to_native: ['der Fuchs', 'der Hund', 'der Bär'] } });
    expect(enqueued).not.toContainEqual({ kind: 'distractors', vocabId: vid });
    expect(enqueued).toContainEqual({ kind: 'clips', vocabId: vid });
    const stored = (
      await db.prepare('SELECT direction, position, text, model FROM distractors WHERE vocab_id = ? ORDER BY direction, position').bind(vid).all<{ direction: string; position: number; text: string; model: string | null }>()
    ).results;
    expect(stored.map((r) => `${r.direction}.${r.position}=${r.text}`)).toEqual([
      'to_foreign.0=le loup-garou',
      'to_foreign.1=la louve',
      'to_foreign.2=le lourd',
      'to_native.0=der Fuchs',
      'to_native.1=der Bär',
    ]);
    expect(stored.every((r) => r.model === null)).toBe(true);
    expect(await clipTexts(vid)).toEqual(['le loup', 'der Hund', 'le loup-garou', 'la louve', 'le lourd', 'der Fuchs', 'der Bär']);
    enqueued.length = 0;
    await call('update_vocab', { id: vid, notes: 'nur Notiz' });
    expect(enqueued).toEqual([]);
    // Normalising depends on the language: after a language change the clips read differently.
    await call('update_vocab', { id: vid, foreign: 'algo / alg.' });
    expect((await clipTexts(vid))[0]).toBe('algo ou alg.');
    enqueued.length = 0;
    await call('update_list', { list: 'Queue-Liste', foreign_lang: 'es' });
    expect(enqueued).toContainEqual({ kind: 'clips', vocabId: vid });
    expect((await clipTexts(vid))[0]).toBe('algo o alguien');
  });
});
