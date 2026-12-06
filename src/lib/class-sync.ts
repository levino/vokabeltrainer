import { newId } from './crypto';
import { kidsWhere, pruneTodaysPlan } from './db';

/**
 * Classes managed in Zitadel (the school login). Each school class is a
 * Zitadel project named `klasse-<name>` (prefix: ZITADEL_CLASS_PROJECT_PREFIX)
 * with the roles `mitglied` and `admin`; parents get user grants on these
 * projects. This module mirrors a user's grants into the app:
 *
 * - every granted class project becomes a class with `idp_project_id` set
 *   (created on first sight, renamed when the project is renamed);
 * - the user's grants are stored in `user_class_grants`;
 * - a family is a member of a synced class iff ANY of its parents has a grant
 *   on it (admin if any of them has the role `admin`). Families whose parents
 *   lost all grants leave the class (their kids leave it and stop learning
 *   its lists; progress stays stored), like leave_class.
 *
 * Classes created in the app (`idp_project_id IS NULL`) are never touched.
 * If Zitadel cannot be reached the current state is kept (a warning is
 * logged) – a sync never blocks the login.
 *
 * Runs on every login (src/pages/auth/callback.ts) and at most every
 * SYNC_INTERVAL per user on authenticated requests (src/middleware.ts) and
 * MCP calls (src/lib/mcp/handler.ts); `sync_classes` forces one via MCP.
 */

export const SYNC_INTERVAL = 15 * 60 * 1000;
export const DEFAULT_CLASS_PROJECT_PREFIX = 'klasse-';
/** Org "FWS Maschsee" in https://id.fws-maschsee-test.de. */
export const DEFAULT_ZITADEL_ORG_ID = '384786281864888351';
export const SYNCED_CLASS_MESSAGE = 'Klassen werden im Schul-Login (Zitadel) verwaltet.';

export interface ClassSyncConfig {
  /** Zitadel base URL (the OIDC issuer). */
  issuer: string;
  /** PAT of a read-only service user (secret ZITADEL_SYNC_TOKEN). Never logged. */
  token: string;
  prefix: string;
  orgId?: string;
  /** For tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface ClassSyncVars {
  OIDC_ISSUER?: string;
  ZITADEL_SYNC_TOKEN?: string;
  ZITADEL_CLASS_PROJECT_PREFIX?: string;
  ZITADEL_ORG_ID?: string;
}

/** The sync is configured iff the token is set (production). */
export const classSyncConfigFrom = (vars: ClassSyncVars): ClassSyncConfig | null => {
  const token = vars.ZITADEL_SYNC_TOKEN?.trim();
  if (!token || !vars.OIDC_ISSUER) return null;
  return {
    issuer: vars.OIDC_ISSUER.replace(/\/+$/, ''),
    token,
    prefix: vars.ZITADEL_CLASS_PROJECT_PREFIX?.trim() || DEFAULT_CLASS_PROJECT_PREFIX,
    orgId: vars.ZITADEL_ORG_ID?.trim() || DEFAULT_ZITADEL_ORG_ID,
  };
};

const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

/** "klasse-wiesen" → "Klasse Wiesen". A project name that is not a plain
 * lower-case slug (spaces, capitals) is a display name and is kept as is. */
export const classNameFromProject = (projectName: string) => {
  const n = projectName.trim();
  if (/^[\p{Ll}\p{N}_-]+$/u.test(n)) return n.split(/[-_]+/).filter(Boolean).map(cap).join(' ');
  return n;
};

export const isClassProject = (projectName: string, prefix: string) =>
  projectName.trim().toLowerCase().startsWith(prefix.toLowerCase());

interface ZitadelGrant {
  projectId?: string;
  projectName?: string;
  roleKeys?: string[];
  state?: string;
}

export interface GrantedClass {
  projectId: string;
  projectName: string;
  role: 'admin' | 'member';
}

class ZitadelError extends Error {}

const zitadel = async (cfg: ClassSyncConfig, path: string, init: { method: string; body?: unknown }) => {
  const res = await (cfg.fetch ?? fetch)(`${cfg.issuer}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${cfg.token}`,
      accept: 'application/json',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cfg.orgId ? { 'x-zitadel-orgid': cfg.orgId } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(cfg.timeoutMs ?? 5000),
  });
  if (!res.ok) throw new ZitadelError(`${init.method} ${path}: HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
};

/** The class projects the Zitadel user `sub` has (active) grants on. */
export const fetchGrantedClasses = async (cfg: ClassSyncConfig, sub: string): Promise<GrantedClass[]> => {
  const body = await zitadel(cfg, '/management/v1/users/grants/_search', {
    method: 'POST',
    body: { query: { limit: 1000 }, queries: [{ userIdQuery: { userId: sub } }] },
  });
  const grants = (Array.isArray(body.result) ? body.result : []) as ZitadelGrant[];
  const byProject = new Map<string, GrantedClass>();
  const names = new Map<string, string>();
  for (const g of grants) {
    if (!g.projectId) continue;
    if (g.state && g.state !== 'USER_GRANT_STATE_ACTIVE') continue;
    let name = g.projectName ?? names.get(g.projectId);
    if (!name) {
      // Older API versions omit the project name in grants: look it up.
      const p = await zitadel(cfg, `/management/v1/projects/${encodeURIComponent(g.projectId)}`, { method: 'GET' });
      name = (p.project as { name?: string } | undefined)?.name ?? '';
      names.set(g.projectId, name);
    }
    if (!isClassProject(name, cfg.prefix)) continue;
    const admin = (g.roleKeys ?? []).some((r) => r.toLowerCase() === 'admin');
    const prev = byProject.get(g.projectId);
    byProject.set(g.projectId, { projectId: g.projectId, projectName: name, role: admin || prev?.role === 'admin' ? 'admin' : 'member' });
  }
  return [...byProject.values()];
};

export interface SyncedClass {
  id: string;
  name: string;
  role: 'admin' | 'member';
}
export type ClassSyncResult =
  | { ok: true; classes: SyncedClass[]; joined: string[]; left: string[] }
  | { ok: false; error: string };

/** Makes the families of `userId` members of exactly the synced classes
 * granted to any of their parents. Returns the names of classes joined/left. */
export const reconcileFamilies = async (db: D1Database, userId: string, t = Date.now()) => {
  const families = (
    await db.prepare('SELECT family_id FROM family_members WHERE user_id = ?').bind(userId).all<{ family_id: string }>()
  ).results.map((r) => r.family_id);
  const joined: string[] = [];
  const left: string[] = [];
  for (const fid of families) {
    const desired = (
      await db
        .prepare(
          `SELECT g.class_id, c.name, MAX(g.role = 'admin') AS admin
           FROM user_class_grants g JOIN family_members fm ON fm.user_id = g.user_id JOIN classes c ON c.id = g.class_id
           WHERE fm.family_id = ? GROUP BY g.class_id, c.name`,
        )
        .bind(fid)
        .all<{ class_id: string; name: string; admin: number }>()
    ).results;
    const current = (
      await db
        .prepare(
          `SELECT m.class_id, c.name, m.role FROM class_members m JOIN classes c ON c.id = m.class_id
           WHERE m.family_id = ? AND c.idp_project_id IS NOT NULL`,
        )
        .bind(fid)
        .all<{ class_id: string; name: string; role: string }>()
    ).results;
    const stmts: D1PreparedStatement[] = [];
    for (const d of desired) {
      const role = d.admin ? 'admin' : 'member';
      const cur = current.find((c) => c.class_id === d.class_id);
      if (!cur) {
        stmts.push(
          db.prepare('INSERT OR IGNORE INTO class_members (class_id, family_id, role, created_at) VALUES (?, ?, ?, ?)').bind(d.class_id, fid, role, t),
        );
        joined.push(d.name);
      } else if (cur.role !== role) {
        stmts.push(db.prepare('UPDATE class_members SET role = ? WHERE class_id = ? AND family_id = ?').bind(role, d.class_id, fid));
      }
    }
    for (const c of current) {
      if (desired.some((d) => d.class_id === c.class_id)) continue;
      // Same as leaveClass: the kids leave the class and stop learning its
      // lists (progress stays stored); lists the family made stay with the class.
      stmts.push(
        db
          .prepare(
            `DELETE FROM kid_lists WHERE kid_id IN (SELECT id FROM kids WHERE family_id = ?1)
             AND list_id IN (SELECT id FROM lists WHERE class_id = ?2)`,
          )
          .bind(fid, c.class_id),
        db.prepare('DELETE FROM class_kids WHERE class_id = ?2 AND kid_id IN (SELECT id FROM kids WHERE family_id = ?1)').bind(fid, c.class_id),
        db.prepare('DELETE FROM class_members WHERE class_id = ? AND family_id = ?').bind(c.class_id, fid),
      );
      left.push(c.name);
    }
    if (stmts.length) await db.batch(stmts);
    // Kids who stopped learning class lists: today's plan loses their open to-dos.
    if (current.some((c) => !desired.some((d) => d.class_id === c.class_id)))
      for (const kid of await kidsWhere(db, 'family_id = ?1', fid)) await pruneTodaysPlan(db, kid, t);
  }
  return { joined, left };
};

/** Stores the user's granted classes (creating/renaming synced classes) and
 * reconciles the memberships of the user's families. */
export const applyGrantedClasses = async (db: D1Database, userId: string, granted: GrantedClass[], t = Date.now()) => {
  const classes: SyncedClass[] = [];
  if (granted.length)
    await db.batch(
      granted.map((g) =>
        db
          .prepare(
            `INSERT INTO classes (id, name, school, created_by, created_at, idp_project_id) VALUES (?, ?, NULL, NULL, ?, ?)
             ON CONFLICT(idp_project_id) DO UPDATE SET name = excluded.name`,
          )
          .bind(newId(), classNameFromProject(g.projectName), t, g.projectId),
      ),
    );
  for (const g of granted) {
    const row = await db.prepare('SELECT id, name FROM classes WHERE idp_project_id = ?').bind(g.projectId).first<{ id: string; name: string }>();
    if (row) classes.push({ ...row, role: g.role });
  }
  await db.batch([
    db.prepare('DELETE FROM user_class_grants WHERE user_id = ?').bind(userId),
    ...classes.map((c) =>
      db.prepare('INSERT INTO user_class_grants (user_id, class_id, role, synced_at) VALUES (?, ?, ?, ?)').bind(userId, c.id, c.role, t),
    ),
    db.prepare('UPDATE users SET classes_synced_at = ? WHERE id = ?').bind(t, userId),
  ]);
  const { joined, left } = await reconcileFamilies(db, userId, t);
  return { classes, joined, left };
};

/** Fetches the user's grants from Zitadel and mirrors them. Never throws:
 * on any error the current state is kept and a warning is logged. */
export const syncUserClasses = async (
  db: D1Database,
  user: { id: string; oidc_sub: string },
  cfg: ClassSyncConfig,
  t = Date.now(),
): Promise<ClassSyncResult> => {
  try {
    const granted = await fetchGrantedClasses(cfg, user.oidc_sub);
    return { ok: true, ...(await applyGrantedClasses(db, user.id, granted, t)) };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.warn('zitadel class sync failed; keeping current classes', user.id, error);
    return { ok: false, error };
  }
};

/** Syncs if the last attempt is older than SYNC_INTERVAL (claimed atomically,
 * so parallel requests do not all call Zitadel). Never throws. */
export const maybeSyncUserClasses = async (
  db: D1Database,
  user: { id: string; oidc_sub: string },
  cfg: ClassSyncConfig | null,
  t = Date.now(),
): Promise<ClassSyncResult | null> => {
  if (!cfg) return null;
  try {
    const claim = await db
      .prepare('UPDATE users SET classes_synced_at = ?1 WHERE id = ?2 AND (classes_synced_at IS NULL OR classes_synced_at <= ?3)')
      .bind(t, user.id, t - SYNC_INTERVAL)
      .run();
    if (!claim.meta.changes) return null;
  } catch (e) {
    console.warn('zitadel class sync: throttle check failed', user.id, e instanceof Error ? e.message : String(e));
    return null;
  }
  return syncUserClasses(db, user, cfg, t);
};
