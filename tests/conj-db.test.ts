import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildConjRound, conjLanguages, recordConjReview } from '../src/lib/conj-db';
import * as data from '../src/lib/db';
import { totalPoints } from '../src/lib/gamification/store';
import { handleMcp } from '../src/lib/mcp/handler';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
let userId: string;
let familyId: string;
beforeAll(async () => {
  ({ db, dispose } = await freshDb());
  const user = await data.upsertUserFromOidc(db, { sub: 'conj-parent', email: 'conj@example.test', name: 'Levin Keller' });
  userId = user.id;
  familyId = (await data.familyOf(db, user.id))!.id;
});
afterAll(() => dispose());

let id = 0;
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res = await handleMcp(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    }),
    db,
    userId,
  );
  const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  return { text: body.result.content[0].text, isError: !!body.result.isError };
};

const ETRE = [
  { text: 'je suis' },
  { text: 'tu es' },
  { text: 'il/elle/on est' },
  { text: 'nous sommes' },
  { text: 'vous êtes' },
  { text: 'ils/elles sont' },
];

describe('verb forms via MCP', () => {
  it('adds forms from a photo, creating the verb as a vocab entry, with warnings', async () => {
    await call('create_list', { name: 'Französisch 5', foreign_lang: 'fr' });
    const r = await call('add_conjugation', {
      list: 'Französisch 5',
      source: 'photo',
      items: [
        { verb: 'être', native: 'sein', tense: 'Präsens', rows: ETRE },
        { verb: 'manger', native: 'essen', tense: 'present', rows: [{ text: 'je mange' }, { text: 'nous mangons' }] },
      ],
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('„être“ – sein · Präsens (present):');
    expect(r.text).toContain('1p: nous sommes  [Aufgabe: nous]');
    expect(r.text).toContain('„nous mangons“? Die Regel ergibt „…mangeons“.');
    const vocab = await data.listVocab(db, (await data.findList(db, familyId, 'Französisch 5')).id);
    expect(vocab.map((v) => `${v.foreign_text}=${v.native_text}`)).toEqual(['être=sein', 'manger=essen']);
    // Same verb × tense again: left alone.
    expect((await call('add_conjugation', { list: 'Französisch 5', source: 'parent', items: [{ verb: 'être', tense: 'present', rows: ETRE }] })).text).toContain(
      'gibt es schon',
    );
  });

  it('needs native for an unknown verb', async () => {
    const r = await call('add_conjugation', { list: 'Französisch 5', source: 'photo', items: [{ verb: 'avoir', tense: 'present', rows: [{ text: "j'ai" }] }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('native');
  });

  it('stores AI-supplied forms only with confirm=true', async () => {
    const item = { verb: 'avoir', native: 'haben', tense: 'present', rows: [{ text: "j'ai" }, { text: 'tu as' }, { text: 'il a' }] };
    const preview = await call('add_conjugation', { list: 'Französisch 5', source: 'ai', items: [item] });
    expect(preview.text).toContain('Vorschau – noch nichts gespeichert');
    expect((await call('list_conjugations', { list: 'Französisch 5', verb: 'être' })).text).not.toContain('avoir');
    expect((await call('list_conjugations', { list: 'Französisch 5', verb: 'avoir' })).isError).toBe(true);
    const saved = await call('add_conjugation', { list: 'Französisch 5', source: 'ai', items: [item], confirm: true });
    expect(saved.text).toContain('eingetragen');
    expect((await call('list_conjugations', { list: 'Französisch 5', verb: 'avoir' })).text).toContain("1s: j'ai  [Aufgabe: je] · ai");
  });

  it('updates and deletes (preview first)', async () => {
    const u = await call('update_conjugation', { list: 'Französisch 5', verb: 'manger', tense: 'present', rows: [{ row: '1p', text: 'nous mangeons' }] });
    expect(u.text).toContain('1p: nous mangeons');
    expect(u.text).not.toContain('⚠️');
    const preview = await call('delete_conjugation', { list: 'Französisch 5', verb: 'manger' });
    expect(preview.text).toContain('Vorschau');
    expect((await call('list_conjugations', { list: 'Französisch 5', verb: 'manger' })).text).toContain('mangeons');
    expect((await call('delete_conjugation', { list: 'Französisch 5', verb: 'manger', confirm: true })).text).toContain('Gelöscht');
    expect((await call('list_conjugations', { list: 'Französisch 5', verb: 'manger' })).text).toContain('noch keine Verbformen');
  });
});

describe('verb practice for kids', () => {
  it('shows verbs only for assigned lists, builds rounds and records answers without points', async () => {
    const kid = await data.createKid(db, familyId, { name: 'Lotta', session_size: 10, daily_new_limit: 10 });
    expect(await conjLanguages(db, kid.id)).toEqual([]);
    const list = await data.findList(db, familyId, 'Französisch 5');
    await data.assignList(db, kid, list, 'both');
    expect(await conjLanguages(db, kid.id)).toEqual(['fr']);

    const t = Date.UTC(2026, 11, 7, 10);
    const round = await buildConjRound(db, kid, { t });
    expect(round.lang).toBe('fr');
    expect(round.tasks.map((x) => `${x.type}:${x.tense}`)).toEqual(['intro:present', 'intro:present', 'table:present', 'table:present']);
    expect(round.total).toBe(8);

    const table = round.tasks.find((x) => x.type === 'table' && x.infinitive === 'être')!;
    if (table.type !== 'table') throw new Error('table expected');
    for (const f of table.forms) await recordConjReview(db, kid, { vocabId: table.vocabId, key: f.key, grade: f.row === '2p' ? 'again' : 'good', mode: f.mode }, t);

    // No points, vocab statistics untouched, new-word budget of vocab rounds untouched.
    expect(await totalPoints(db, kid)).toBe(0);
    const progress = await data.kidProgress(db, kid, t);
    expect(progress.hardest).toEqual([]);
    expect(progress.reviewsToday).toBe(0);
    // Multiple choice needs at least 4 words of the language.
    await data.addVocab(db, list, [{ foreign: 'la maison', native: 'das Haus' }, { foreign: 'le chat', native: 'die Katze' }]);
    const vocabRound = await data.buildPackage(db, kid, { mode: 'mc' }, t);
    expect(vocabRound.cards.filter((c) => c.intro).length).toBeGreaterThan(0);

    // Same day: être started today (1 of 2 new pairs), only avoir may still be new.
    const again = await buildConjRound(db, kid, { t: t + 60_000 });
    expect(again.newToday).toBe(1);
    expect(again.tasks.filter((x) => x.type === 'intro').map((x) => x.infinitive)).toEqual(['avoir']);

    // Unknown or deleted forms are rejected.
    await expect(recordConjReview(db, kid, { vocabId: table.vocabId, key: 'conj:present:9x', grade: 'good', mode: 'learn' }, t)).rejects.toThrow();
  });
});
