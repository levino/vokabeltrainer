import Anthropic from '@anthropic-ai/sdk';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as data from '../src/lib/db';
import { handleMcp } from '../src/lib/mcp/handler';
import {
  claudeSummarizer,
  isReportAdmin,
  LATER,
  MODEL,
  parseEmailList,
  parseReport,
  recognizerTranscriber,
  type ReportAudioStore,
  type ReportDeps,
  ReportError,
  sanitizeContext,
  stubSummarizer,
  submitReport,
  summaryPrompt,
  type Summarizer,
  type VoiceTranscriber,
} from '../src/lib/reports';
import { encodeWav, silentWav } from '../src/lib/wav';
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

/** A Map-backed R2 stand-in. */
const memStore = () => {
  const m = new Map<string, ArrayBuffer>();
  const store: ReportAudioStore = {
    put: async (k, v) => void m.set(k, v),
    get: async (k) => (m.has(k) ? { arrayBuffer: async () => m.get(k)! } : null),
  };
  return { m, store };
};

const deps = (over: Partial<ReportDeps> = {}): ReportDeps & { seen: { transcribe: number; summarize: unknown[] } } => {
  const seen = { transcribe: 0, summarize: [] as unknown[] };
  const transcribe: VoiceTranscriber = async () => (seen.transcribe++, 'Das Wort wurde falsch vorgelesen');
  const summarize: Summarizer = async (i) => (seen.summarize.push(i), { summary: 'TTS liest porter falsch', category: 'tts', repro: 'porter vorlesen' });
  return { db, transcribe, summarize, store: memStore().store, ...over, seen };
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
    const c = sanitizeContext({ prompt: 'x'.repeat(900), secret: 1, clips: [{ url: '/a', nested: { deep: { deeper: 1 } } }] })!;
    expect(c.secret).toBeUndefined();
    expect((c.prompt as string).length).toBe(500);
    expect(c.clips).toEqual([{ url: '/a', nested: null }]);
    expect(sanitizeContext('nope')).toBeNull();
  });
});

describe('submitReport', () => {
  it('with consent: stores context (enriched from the DB), transcript, summary and the voice note', async () => {
    const { family, kid, vocab, user, list } = await setup();
    const { m, store } = memStore();
    const d = deps({ store });
    const input = parseReport({ id: 'report-consent-1', kidId: kid.id, category: 'tts', text: 'klingt komisch', consent: true, context: context(kid.id, vocab.id) });
    const r = await submitReport(d, { familyId: family.id, userId: user.id }, input, silentWav(1500));
    expect(r).toMatchObject({ id: 'report-consent-1', duplicate: false, transcript: 'Das Wort wurde falsch vorgelesen', summary: 'TTS liest porter falsch' });
    const saved = (await row('report-consent-1'))!;
    expect(saved).toMatchObject({
      family_id: family.id,
      kid_id: kid.id,
      user_id: user.id,
      category: 'tts',
      text: 'klingt komisch',
      status: 'open',
      suggested_category: 'tts',
      repro_hint: 'porter vorlesen',
      audio_key: 'reports/report-consent-1.wav',
    });
    const ctx = JSON.parse(saved.context_json as string);
    expect(ctx).toMatchObject({
      vocabId: vocab.id,
      answerGiven: 'tragen',
      appBuild: 'abc1234',
      vocab: { foreign: 'porter', native: 'tragen' },
      list: { id: list.id, foreignLang: 'fr' },
    });
    expect(ctx.secret).toBeUndefined();
    expect(m.has('reports/report-consent-1.wav')).toBe(true);
    // Claude saw the context.
    expect(d.seen.summarize[0]).toMatchObject({ category: 'tts', transcript: 'Das Wort wurde falsch vorgelesen', context: { vocabId: vocab.id } });
  });

  it('without consent: no context and no audio, but the transcript and summary are kept', async () => {
    const { family, kid, vocab, user } = await setup();
    const { m, store } = memStore();
    const d = deps({ store });
    const input = parseReport({ id: 'report-noconsent', kidId: kid.id, category: 'grading', consent: false, context: context(kid.id, vocab.id) });
    await submitReport(d, { familyId: family.id, userId: user.id }, input, silentWav(1000));
    const saved = (await row('report-noconsent'))!;
    expect(saved.context_json).toBeNull();
    expect(saved.audio_key).toBeNull();
    expect(saved.transcript).toBe('Das Wort wurde falsch vorgelesen');
    expect(m.size).toBe(0);
    expect(d.seen.summarize[0]).toMatchObject({ context: null });
  });

  it('rejects a kid of another family', async () => {
    const a = await setup();
    const b = await setup();
    const input = parseReport({ kidId: b.kid.id, category: 'tech' });
    await expect(submitReport(deps(), { familyId: a.family.id, userId: a.user.id }, input, null)).rejects.toMatchObject({ status: 404 });
  });

  it('does not enrich a vocab of another family', async () => {
    const a = await setup();
    const b = await setup();
    const input = parseReport({ id: 'report-foreign-vocab', kidId: a.kid.id, category: 'vocab', consent: true, context: context(a.kid.id, b.vocab.id) });
    await submitReport(deps(), { familyId: a.family.id, userId: a.user.id }, input, null);
    const ctx = JSON.parse((await row('report-foreign-vocab'))!.context_json as string);
    expect(ctx.vocab).toBeUndefined();
    expect(ctx.vocabMissing).toBe(true);
  });

  it('refuses with 503 (try later) when speech recognition, Claude or R2 fail – nothing half-saved', async () => {
    const { family, kid, user } = await setup();
    const down = (what: string) => async () => {
      throw new Error(`${what} down`);
    };
    const who = { familyId: family.id, userId: user.id };
    const input = parseReport({ id: 'report-failures', kidId: kid.id, category: 'tech', text: 'Mikro geht nicht', consent: true });
    await expect(submitReport(deps({ transcribe: down('azure') }), who, input, silentWav(500))).rejects.toMatchObject({ status: 503, message: LATER });
    await expect(submitReport(deps({ summarize: down('claude') }), who, input, silentWav(500))).rejects.toMatchObject({ status: 503 });
    const broken: ReportAudioStore = { put: down('r2'), get: async () => null };
    await expect(submitReport(deps({ store: broken }), who, input, silentWav(500))).rejects.toMatchObject({ status: 503 });
    expect(await row('report-failures')).toBeNull();
    // Later, with the services back, the same report goes through.
    expect((await submitReport(deps(), who, input, silentWav(500))).duplicate).toBe(false);
  });

  it('stores a retried report once and refuses broken or too long audio', async () => {
    const { family, kid, user } = await setup();
    const input = parseReport({ id: 'report-twice', kidId: kid.id, category: 'other', text: 'x' });
    await submitReport(deps(), { familyId: family.id, userId: user.id }, input, null);
    expect((await submitReport(deps(), { familyId: family.id, userId: user.id }, input, null)).duplicate).toBe(true);
    const other = await setup();
    await expect(
      submitReport(deps(), { familyId: other.family.id, userId: other.user.id }, { ...input, kidId: other.kid.id }, null),
    ).rejects.toMatchObject({ status: 400 });
    const fresh = (id: string) => parseReport({ id, kidId: kid.id, category: 'tech' });
    await expect(submitReport(deps(), { familyId: family.id, userId: user.id }, fresh('report-broken'), new ArrayBuffer(10))).rejects.toMatchObject({ status: 400 });
    const long = encodeWav(new Float32Array(16000 * 61));
    await expect(submitReport(deps(), { familyId: family.id, userId: user.id }, fresh('report-long'), long)).rejects.toMatchObject({ status: 413 });
  });
});

describe('voice note and Claude summary', () => {
  it('transcribes in German without pronunciation assessment', async () => {
    const calls: unknown[] = [];
    const t = recognizerTranscriber(async (_w, lang, opts) => (calls.push({ lang, opts }), { texts: ['hallo'], display: 'Hallo.', pronunciation: null }));
    expect(await t(silentWav())).toBe('Hallo.');
    expect(calls[0]).toEqual({ lang: 'de', opts: { reference: '', assess: false } });
  });

  const fakeClient = (reply: Record<string, unknown> | Error) => {
    const calls: Record<string, unknown>[] = [];
    const client = {
      beta: {
        messages: {
          create: async (p: Record<string, unknown>) => {
            calls.push(p);
            if (reply instanceof Error) throw reply;
            return reply;
          },
        },
      },
    };
    return { calls, client: client as never };
  };
  const INPUT = { category: 'grading' as const, text: 'Ich habe tragen gesagt', transcript: null, context: { vocab: { foreign: 'porter', native: 'tragen' } } };

  it('asks Haiku 5.5 (thinking off, effort low) for structured output and returns summary, category and repro hint', async () => {
    const { calls, client } = fakeClient({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({ summary: 'Richtige Antwort als falsch bewertet', category: 'grading', repro: 'porter → tragen, mündlich' }) }],
    });
    expect(await claudeSummarizer('k', { client })(INPUT)).toEqual({ summary: 'Richtige Antwort als falsch bewertet', category: 'grading', repro: 'porter → tragen, mündlich' });
    expect(MODEL).toBe('claude-haiku-5-5');
    expect(calls[0]).toMatchObject({ model: MODEL, thinking: { type: 'disabled' }, output_config: { effort: 'low' } });
    expect(calls[0]).not.toHaveProperty('fallbacks');
    expect(calls[0]).not.toHaveProperty('betas');
    expect((calls[0].output_config as { format: { type: string } }).format.type).toBe('json_schema');
    expect(summaryPrompt(INPUT)).toContain('<meldung>');
    expect(summaryPrompt(INPUT)).toContain('porter');
  });

  it('throws on API errors, refusals and garbage (no fallback)', async () => {
    const err = new Anthropic.APIError(529, undefined, 'overloaded', new Headers());
    await expect(claudeSummarizer('k', { client: fakeClient(err).client })(INPUT)).rejects.toThrow();
    await expect(claudeSummarizer('k', { client: fakeClient({ stop_reason: 'refusal', content: [] }).client })(INPUT)).rejects.toThrow();
    await expect(claudeSummarizer('k', { client: fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'kein json' }] }).client })(INPUT)).rejects.toThrow();
  });

  it('stub summarizer mentions the word when there is context', async () => {
    expect((await stubSummarizer(INPUT))!.repro).toContain('porter');
  });
});

describe('services and admins', () => {
  it('uses stubs only on localhost with SPEECH_STUB or TRANSCRIBE_STUB', async () => {
    const { reportServices, reportAdminEmails } = await import('../src/lib/config');
    const local = new URL('http://localhost:4321/api/reports');
    const prod = new URL('https://vokabeltrainer.example.test/api/reports');
    expect(reportServices({ SPEECH_STUB: '1' }, local).summarize).toBe(stubSummarizer);
    expect(reportServices({ TRANSCRIBE_STUB: '1' }, local).summarize).toBe(stubSummarizer);
    expect(reportServices({ SPEECH_STUB: '1' }, prod)).toEqual({ transcribe: null, summarize: null });
    const real = reportServices({ AZURE_SPEECH_KEY: 'k', ANTHROPIC_API_KEY: 'a' }, prod);
    expect(real.transcribe).toBeTypeOf('function');
    expect(real.summarize).toBeTypeOf('function');
    expect(reportAdminEmails({ REPORT_ADMIN_EMAILS: ' Admin@Example.test , x@y.z' })).toEqual([ADMIN, 'x@y.z']);
    // ADMIN_EMAILS wins; REPORT_ADMIN_EMAILS only as fallback.
    expect(reportAdminEmails({ ADMIN_EMAILS: 'a@b.c', REPORT_ADMIN_EMAILS: ADMIN })).toEqual(['a@b.c']);
    expect(reportAdminEmails({ ADMIN_EMAILS: ' ', REPORT_ADMIN_EMAILS: ADMIN })).toEqual([ADMIN]);
  });

  it('recognises admins by e-mail, case-insensitively', () => {
    const admins = parseEmailList(ADMIN);
    expect(isReportAdmin({ email: ADMIN.toUpperCase() }, admins)).toBe(true);
    expect(isReportAdmin({ email: null }, admins)).toBe(false);
    expect(isReportAdmin({ email: 'other@example.test' }, admins)).toBe(false);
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
      { reportAdminEmails: admins },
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
        deps(),
        { familyId: s.family.id, userId: s.user.id },
        parseReport({ id: rid, kidId: s.kid.id, category: 'vocab', text: `Meldung ${rid}`, consent, context: context(s.kid.id, s.vocab.id) }),
        null,
      );
    await send(a, 'mcp-report-a1', true);
    await send(b, 'mcp-report-b1', false);

    const listA = await call(a.user.id, 'list_problem_reports');
    expect(listA.text).toContain('mcp-report-a1');
    expect(listA.text).toContain('TTS liest porter falsch');
    expect(listA.text).toContain('"vocab":{');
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
