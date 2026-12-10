import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as cls from '../src/lib/classes';
import * as sync from '../src/lib/class-sync';
import * as data from '../src/lib/db';
import { handleMcp } from '../src/lib/mcp/handler';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

type Grant = { projectId: string; projectName?: string; roleKeys: string[]; state?: string };
/** Zitadel stub: grants per user id (= OIDC sub); `down` makes every call fail. */
const zitadel = () => {
  const grants = new Map<string, Grant[]>();
  const projects = new Map<string, string>();
  const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  const state = { down: false };
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (state.down) return new Response('unavailable', { status: 503 });
    const p = url.match(/\/management\/v1\/projects\/([^/]+)$/);
    if (p) return Response.json({ project: { id: p[1], name: projects.get(p[1]) } });
    const body = JSON.parse(String(init?.body)) as { queries: { userIdQuery: { userId: string } }[] };
    return Response.json({ details: {}, result: grants.get(body.queries[0].userIdQuery.userId) ?? [] });
  }) as typeof fetch;
  const cfg: sync.ClassSyncConfig = { issuer: 'https://id.example.test', token: 'secret-pat', prefix: 'klasse-', orgId: '42', fetch: fetchStub };
  return { grants, projects, calls, state, cfg };
};

const parent = async (sub: string) => {
  const user = await data.upsertUserFromOidc(db, { sub, email: `${sub}@example.test`, name: `${sub} Test` });
  return { user, family: (await data.familyOf(db, user.id))! };
};

describe('class names', () => {
  it('derives a display name from the project slug and keeps real display names', () => {
    expect(sync.classNameFromProject('klasse-wiesen')).toBe('Klasse Wiesen');
    expect(sync.classNameFromProject('klasse-christophers')).toBe('Klasse Christophers');
    expect(sync.classNameFromProject('klasse-5a-englisch')).toBe('Klasse 5a Englisch');
    expect(sync.classNameFromProject('Klasse-Wiesen (Frau Sonne)')).toBe('Klasse-Wiesen (Frau Sonne)');
    expect(sync.isClassProject('Klasse-Wiesen', 'klasse-')).toBe(true);
    expect(sync.isClassProject('vokabeltrainer', 'klasse-')).toBe(false);
  });

  it('reads the config only when the token is set', () => {
    expect(sync.classSyncConfigFrom({ OIDC_ISSUER: 'https://id.example.test' })).toBeNull();
    expect(sync.classSyncConfigFrom({ OIDC_ISSUER: 'https://id.example.test/', ZITADEL_SYNC_TOKEN: 't' })).toMatchObject({
      issuer: 'https://id.example.test',
      prefix: 'klasse-',
      orgId: sync.DEFAULT_ZITADEL_ORG_ID,
    });
  });
});

describe('zitadel class sync', () => {
  it('creates synced classes from granted class projects and adds the family', async () => {
    const z = zitadel();
    const a = await parent('zs-create');
    z.grants.set('zs-create', [
      { projectId: 'p-wiesen', projectName: 'klasse-wiesen', roleKeys: ['mitglied'], state: 'USER_GRANT_STATE_ACTIVE' },
      { projectId: 'p-app', projectName: 'vokabeltrainer', roleKeys: ['user'] },
      { projectId: 'p-old', projectName: 'klasse-alt', roleKeys: ['mitglied'], state: 'USER_GRANT_STATE_INACTIVE' },
    ]);
    const r = await sync.syncUserClasses(db, a.user, z.cfg);
    expect(r).toMatchObject({ ok: true, joined: ['Klasse Wiesen'], left: [] });
    const mine = await cls.myClasses(db, a.family.id);
    expect(mine.map((c) => [c.name, c.role, c.idp_project_id])).toEqual([['Klasse Wiesen', 'member', 'p-wiesen']]);

    // The request: grants search for the OIDC sub, Bearer token, org header.
    expect(z.calls[0].url).toBe('https://id.example.test/management/v1/users/grants/_search');
    expect(z.calls[0].headers).toMatchObject({ authorization: 'Bearer secret-pat', 'x-zitadel-orgid': '42' });
    expect(z.calls[0].body).toMatchObject({ queries: [{ userIdQuery: { userId: 'zs-create' } }] });

    // A second parent of another family joins the same class (one class row).
    const b = await parent('zs-create-2');
    z.grants.set('zs-create-2', [{ projectId: 'p-wiesen', projectName: 'klasse-wiesen', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, b.user, z.cfg);
    const [cb] = await cls.myClasses(db, b.family.id);
    expect(cb.id).toBe(mine[0].id);
    expect(cb.family_count).toBe(2);
  });

  it('looks up the project name when the grant has none and follows renames', async () => {
    const z = zitadel();
    const a = await parent('zs-name');
    z.projects.set('p-chr', 'klasse-christophers');
    z.grants.set('zs-name', [{ projectId: 'p-chr', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, a.user, z.cfg);
    expect((await cls.myClasses(db, a.family.id)).map((c) => c.name)).toEqual(['Klasse Christophers']);
    z.grants.set('zs-name', [{ projectId: 'p-chr', projectName: 'klasse-christophers-5', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, a.user, z.cfg);
    expect((await cls.myClasses(db, a.family.id)).map((c) => c.name)).toEqual(['Klasse Christophers 5']);
  });

  it('makes the family admin when the grant has the role admin', async () => {
    const z = zitadel();
    const a = await parent('zs-admin');
    z.grants.set('zs-admin', [{ projectId: 'p-admin', projectName: 'klasse-admin', roleKeys: ['mitglied', 'admin'] }]);
    await sync.syncUserClasses(db, a.user, z.cfg);
    expect((await cls.myClasses(db, a.family.id))[0].role).toBe('admin');
    z.grants.set('zs-admin', [{ projectId: 'p-admin', projectName: 'klasse-admin', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, a.user, z.cfg);
    expect((await cls.myClasses(db, a.family.id))[0].role).toBe('member');
  });

  it('removes the family (and its kids and their class lists) when the grant is gone', async () => {
    const z = zitadel();
    const a = await parent('zs-remove');
    z.grants.set('zs-remove', [{ projectId: 'p-rm', projectName: 'klasse-rm', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, a.user, z.cfg);
    const c = (await cls.myClasses(db, a.family.id))[0];
    const kid = await data.createKid(db, a.family.id, { name: 'Mia' });
    const list = await cls.createClassList(db, a.family.id, c, { name: 'Unit 1', foreign_lang: 'en' });
    await cls.addKidToClass(db, kid, c, { assignLists: true });

    z.grants.set('zs-remove', []);
    const r = await sync.syncUserClasses(db, a.user, z.cfg);
    expect(r).toMatchObject({ ok: true, left: ['Klasse Rm'] });
    expect(await cls.myClasses(db, a.family.id)).toEqual([]);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM class_students WHERE student_id = ?').bind(kid.id).first('n')).toBe(0);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM student_lists WHERE student_id = ?').bind(kid.id).first('n')).toBe(0);
    // The synced class and its lists stay (it still exists in Zitadel).
    expect(await db.prepare('SELECT COUNT(*) AS n FROM lists WHERE id = ?').bind(list.id).first('n')).toBe(1);
  });

  it('keeps the family in a class while any of its parents is granted', async () => {
    const z = zitadel();
    const mum = await parent('zs-mum');
    const dad = await data.upsertUserFromOidc(db, { sub: 'zs-dad', email: 'zs-dad@example.test', name: 'Dad' });
    // Dad joins mum's family (he got a family of his own on first login).
    await db.prepare('DELETE FROM family_members WHERE user_id = ?').bind(dad.id).run();
    await db.prepare('INSERT INTO family_members (family_id, user_id, created_at) VALUES (?, ?, 0)').bind(mum.family.id, dad.id).run();

    z.grants.set('zs-mum', [{ projectId: 'p-fam', projectName: 'klasse-fam', roleKeys: ['mitglied'] }]);
    z.grants.set('zs-dad', [{ projectId: 'p-fam', projectName: 'klasse-fam', roleKeys: ['admin'] }]);
    await sync.syncUserClasses(db, mum.user, z.cfg);
    expect((await cls.myClasses(db, mum.family.id))[0].role).toBe('member');
    await sync.syncUserClasses(db, dad, z.cfg);
    expect((await cls.myClasses(db, mum.family.id))[0].role).toBe('admin');

    // Mum loses her grant: dad's grant keeps the family in (as admin).
    z.grants.set('zs-mum', []);
    expect(await sync.syncUserClasses(db, mum.user, z.cfg)).toMatchObject({ ok: true, left: [] });
    expect((await cls.myClasses(db, mum.family.id)).map((c) => c.role)).toEqual(['admin']);
    // Dad's admin role is taken away, then his grant: the family leaves.
    z.grants.set('zs-dad', [{ projectId: 'p-fam', projectName: 'klasse-fam', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, dad, z.cfg);
    expect((await cls.myClasses(db, mum.family.id)).map((c) => c.role)).toEqual(['member']);
    z.grants.set('zs-dad', []);
    await sync.syncUserClasses(db, dad, z.cfg);
    expect(await cls.myClasses(db, mum.family.id)).toEqual([]);
  });

  it('keeps the current state when Zitadel fails and never logs the token', async () => {
    const z = zitadel();
    const a = await parent('zs-fail');
    z.grants.set('zs-fail', [{ projectId: 'p-fail', projectName: 'klasse-fail', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, a.user, z.cfg);
    z.state.down = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await sync.syncUserClasses(db, a.user, z.cfg);
    expect(r.ok).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-pat');
    warn.mockRestore();
    expect((await cls.myClasses(db, a.family.id)).map((c) => c.name)).toEqual(['Klasse Fail']);

    // A throwing fetch (network error) is tolerated as well.
    const broken = { ...z.cfg, fetch: (async () => { throw new TypeError('network down'); }) as typeof fetch };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await sync.syncUserClasses(db, a.user, broken)).ok).toBe(false);
    vi.restoreAllMocks();
    expect((await cls.myClasses(db, a.family.id)).map((c) => c.name)).toEqual(['Klasse Fail']);
  });

  it('never touches classes created in the app', async () => {
    const z = zitadel();
    const a = await parent('zs-manual');
    const manual = await cls.createClass(db, a.user, a.family, { name: 'Latein AG' });
    z.grants.set('zs-manual', [{ projectId: 'p-man', projectName: 'klasse-man', roleKeys: ['mitglied'] }]);
    await sync.syncUserClasses(db, a.user, z.cfg);
    z.grants.set('zs-manual', []);
    await sync.syncUserClasses(db, a.user, z.cfg);
    const mine = await cls.myClasses(db, a.family.id);
    expect(mine.map((c) => [c.id, c.role, c.idp_project_id])).toEqual([[manual.id, 'admin', null]]);
  });

  it('syncs at most every 15 minutes per user', async () => {
    const z = zitadel();
    const a = await parent('zs-throttle');
    const t = 1_000_000_000_000;
    expect(await sync.maybeSyncUserClasses(db, a.user, null, t)).toBeNull();
    expect(await sync.maybeSyncUserClasses(db, a.user, z.cfg, t)).toMatchObject({ ok: true });
    expect(await sync.maybeSyncUserClasses(db, a.user, z.cfg, t + 60_000)).toBeNull();
    expect(z.calls).toHaveLength(1);
    expect(await sync.maybeSyncUserClasses(db, a.user, z.cfg, t + sync.SYNC_INTERVAL + 1)).toMatchObject({ ok: true });
    expect(z.calls).toHaveLength(2);
  });
});

describe('mcp with zitadel classes', () => {
  it('syncs on MCP calls, marks synced classes and disables in-app class management', async () => {
    const z = zitadel();
    const a = await parent('zs-mcp');
    const manual = await cls.createClass(db, a.user, a.family, { name: 'Latein AG' });
    z.grants.set('zs-mcp', [{ projectId: 'p-mcp', projectName: 'klasse-wiesen-mcp', roleKeys: ['admin'] }]);
    let id = 0;
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await handleMcp(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        }),
        db,
        a.user.id,
        null,
        { classSync: z.cfg },
      );
      return ((await res.json()) as { result: any }).result;
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await rpc('tools/call', { name, arguments: args });
      return { text: r.content[0].text as string, isError: !!r.isError };
    };

    const tools = ((await rpc('tools/list')).tools as { name: string }[]).map((t) => t.name);
    expect(tools).toContain('sync_classes');
    expect(tools).not.toContain('create_class');
    expect(tools).toContain('add_kid_to_class');

    // The first MCP call already synced (throttled sync).
    const list = await call('list_classes');
    expect(list.text).toContain('Klasse Wiesen Mcp (id');
    expect(list.text).toContain('aus dem Schul-Login (Zitadel)');
    expect(list.text).toMatch(/Latein AG \(id [^)]+\)\n/);

    const synced = (await cls.myClasses(db, a.family.id)).find((c) => c.idp_project_id)!;
    for (const [name, args] of [
      ['create_invite', { kind: 'class', class: synced.id }],
      ['create_invite', { kind: 'class', class: manual.id }],
      ['leave_class', { class: synced.id, confirm: true }],
      ['update_class', { class: synced.id, name: 'Anders' }],
    ] as const) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('Klassen werden im Schul-Login (Zitadel) verwaltet.');
    }
    expect((await call('create_invite', { kind: 'family' })).isError).toBe(false);
    expect((await call('leave_class', { class: manual.id })).text).toContain('Vorschau');

    const kid = await data.createKid(db, a.family.id, { name: 'Ole' });
    expect((await call('add_kid_to_class', { kid: kid.id, class: synced.id })).text).toContain('Ole ist jetzt in der Klasse');

    z.grants.set('zs-mcp', []);
    const r = await call('sync_classes');
    expect(r.text).toContain('Verlassen: Klasse Wiesen Mcp');
    z.state.down = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await call('sync_classes')).isError).toBe(true);
    vi.restoreAllMocks();
  });
});
