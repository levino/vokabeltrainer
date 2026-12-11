import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as data from '../src/lib/db';
import { handleMcp } from '../src/lib/mcp/handler';
import { parseReport, ReportError, sanitizeContext, submitReport } from '../src/lib/reports';
import { freshDb } from './helpers';

const vars: Record<string, string | undefined> = {};
vi.mock('cloudflare:workers', () => ({ env: vars }));

const ADMIN = 'admin@example.test';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

let n = 0;
const setup = async (email?: string) => {
  const user = await data.upsertUserFromOidc(db, { sub: `rep${++n}`, email: email ?? `p${n}@example.test`, name: 'Eltern' });
  const family = (await data.familyOf(db, user.id))!;
  const kid = await data.createKid(db, family.id, { name: `Kid${n}` });
  const list = await data.createList(db, family.id, { name: `Französisch ${n}`, foreign_lang: 'fr' });
  const { added } = await data.addVocab(db, list, [{ foreign: 'porter', native: 'tragen' }]);
  return { user, family, kid, list, vocab: added[0] };
};

const context = (kidId: string, vocabId: string) => ({
  phase: 'answered',
  kidId,
  vocabId,
  direction: 'to_native',
  prompt: 'porter',
  promptLang: 'fr',
  answer: 'tragen',
  answerLang: 'de',
  style: 'oral',
  answerGiven: 'tragen',
  grade: 'again',
  pageUrl: 'http://localhost/k/x/lernen',
  appBuild: 'abc1234',
  userAgent: 'test',
  secret: 'must be dropped',
});

const row = (id: string) => db.prepare('SELECT * FROM problem_reports WHERE id = ?').bind(id).first<Record<string, unknown>>();

describe('parseReport', () => {
  it('requires kid and a known category', () => {
    expect(() => parseReport(null)).toThrow(ReportError);
    expect(() => parseReport({ category: 'tts' })).toThrow('Für wen');
    expect(() => parseReport({ kidId: 'k', category: 'nope' })).toThrow('was los ist');
    expect(() => parseReport({ kidId: 'k', category: 'tts', id: 'bad id!' })).toThrow('Ungültige');
    expect(() => parseReport({ kidId: 'k', category: 'tts', text: 'x'.repeat(2001) })).toThrow('zu lang');
  });

  it('normalises the fields; consent only when exactly true', () => {
    const r = parseReport({ kidId: 'k', category: 'grading', text: '  falsch  ', consent: 'yes', id: 'abcdefgh-1234' });
    expect(r).toMatchObject({ id: 'abcdefgh-1234', kidId: 'k', category: 'grading', text: 'falsch', consent: false });
    expect(parseReport({ kidId: 'k', category: 'other' }).id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps only known context fields, bounded', () => {
    const c = sanitizeContext({ prompt: 'x'.repeat(900), secret: 1, pronunciation: { score: 80, nested: { deep: { deeper: 1 } } } })!;
    expect(c.secret).toBeUndefined();
    expect((c.prompt as string).length).toBe(500);
    expect(c.pronunciation).toEqual({ score: 80, nested: { deep: null } });
    expect(sanitizeContext('nope')).toBeNull();
  });
});

describe('submitReport', () => {
  it('with consent: stores the text and the card context as columns (no JSON)', async () => {
    const { family, kid, vocab, user } = await setup();
    const input = parseReport({ id: 'report-consent-1', kidId: kid.id, category: 'tts', text: 'klingt komisch', consent: true, context: context(kid.id, vocab.id) });
    expect(await submitReport(db, { familyId: family.id, userId: user.id }, input)).toEqual({ id: 'report-consent-1', duplicate: false });
    const saved = (await row('report-consent-1'))!;
    expect(saved).toMatchObject({ family_id: family.id, student_id: kid.id, user_id: user.id, category: 'tts', text: 'klingt komisch', status: 'open' });
    expect(saved).toMatchObject({ vocab_id: vocab.id, given: 'tragen', app_version: 'abc1234', prompt: 'porter', expected: 'tragen', format: 'oral', grade: 'again' });
    expect(saved.secret).toBeUndefined();
    for (const gone of ['transcript', 'summary', 'suggested_category', 'repro_hint', 'audio_key']) expect(saved).not.toHaveProperty(gone);
  });

  it('without consent: only the free text, no context', async () => {
    const { family, kid, vocab, user } = await setup();
    const input = parseReport({ id: 'report-noconsent', kidId: kid.id, category: 'grading', text: 'falsch', consent: false, context: context(kid.id, vocab.id) });
    await submitReport(db, { familyId: family.id, userId: user.id }, input);
    const saved = (await row('report-noconsent'))!;
    expect([saved.vocab_id, saved.prompt, saved.url]).toEqual([null, null, null]);
    expect(saved.text).toBe('falsch');
  });

  it('rejects a kid of another family', async () => {
    const a = await setup();
    const b = await setup();
    const input = parseReport({ kidId: b.kid.id, category: 'tech' });
    await expect(submitReport(db, { familyId: a.family.id, userId: a.user.id }, input)).rejects.toMatchObject({ status: 404 });
  });

  it('does not link a vocab of another family', async () => {
    const a = await setup();
    const b = await setup();
    const input = parseReport({ id: 'report-foreign-vocab', kidId: a.kid.id, category: 'vocab', consent: true, context: context(a.kid.id, b.vocab.id) });
    await submitReport(db, { familyId: a.family.id, userId: a.user.id }, input);
    const saved = (await row('report-foreign-vocab'))!;
    expect(saved.vocab_id).toBeNull();
    expect(saved.prompt).toBe('porter');
  });

  it('stores a retried report once; another family cannot reuse the id', async () => {
    const { family, kid, user } = await setup();
    const input = parseReport({ id: 'report-twice', kidId: kid.id, category: 'other', text: 'x' });
    await submitReport(db, { familyId: family.id, userId: user.id }, input);
    expect((await submitReport(db, { familyId: family.id, userId: user.id }, input)).duplicate).toBe(true);
    const other = await setup();
    await expect(submitReport(db, { familyId: other.family.id, userId: other.user.id }, { ...input, kidId: other.kid.id })).rejects.toMatchObject({ status: 400 });
  });
});

describe('MCP tools', () => {
  let id = 0;
  const call = async (userId: string, name: string, args: Record<string, unknown> = {}, admins: string[] = []) => {
    const res = await handleMcp(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      }),
      db,
      userId,
      null,
      { adminEmails: admins },
    );
    const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: body.result.content[0].text, isError: !!body.result.isError };
  };

  it('lists the family’s open reports, resolves them, and keeps other families out', async () => {
    const a = await setup();
    const b = await setup();
    const admin = await setup(ADMIN);
    const send = (s: Awaited<ReturnType<typeof setup>>, rid: string, consent: boolean) =>
      submitReport(
        db,
        { familyId: s.family.id, userId: s.user.id },
        parseReport({ id: rid, kidId: s.kid.id, category: 'vocab', text: `Meldung ${rid}`, consent, context: context(s.kid.id, s.vocab.id) }),
      );
    await send(a, 'mcp-report-a1', true);
    await send(b, 'mcp-report-b1', false);

    const listA = await call(a.user.id, 'list_problem_reports');
    expect(listA.text).toContain('mcp-report-a1');
    expect(listA.text).toContain('Text: Meldung mcp-report-a1');
    expect(listA.text).toContain('Kontext: Wort porter → tragen');
    expect(listA.text).not.toContain('mcp-report-b1');
    const listB = await call(b.user.id, 'list_problem_reports');
    expect(listB.text).toContain('Kontext: nicht mitgeschickt');

    expect((await call(a.user.id, 'list_problem_reports', { all: true })).isError).toBe(true);
    expect((await call(a.user.id, 'resolve_problem_report', { id: 'mcp-report-b1' })).isError).toBe(true);

    expect((await call(a.user.id, 'resolve_problem_report', { id: 'mcp-report-a1', note: 'Übersetzung korrigiert' })).text).toContain('erledigt');
    expect((await call(a.user.id, 'list_problem_reports')).text).toContain('Keine offenen');
    const resolved = await call(a.user.id, 'list_problem_reports', { status: 'resolved' });
    expect(resolved.text).toContain('Übersetzung korrigiert');
    expect(await row('mcp-report-a1')).toMatchObject({ status: 'resolved', resolved_by: a.user.id });

    const all = await call(admin.user.id, 'list_problem_reports', { all: true, status: 'all' }, [ADMIN]);
    expect(all.text).toContain('mcp-report-a1');
    expect(all.text).toContain('mcp-report-b1');
    expect(all.text).toContain('Familie:');
    expect((await call(admin.user.id, 'resolve_problem_report', { id: 'mcp-report-b1' }, [ADMIN])).isError).toBe(false);
    // Without the admin list the same user is a normal parent.
    expect((await call(admin.user.id, 'list_problem_reports', { all: true })).isError).toBe(true);
  });
});
