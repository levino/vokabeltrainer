import { newId } from './crypto';
import type { Family, User } from './db';

/**
 * Audit trail (migrations/0019_audit_log.sql): who changed what, when and
 * how (MCP or web). Written by src/lib/manage.ts – shared by the MCP tools
 * and the parent web forms – and by the MCP-only tools; read by the MCP tool
 * `audit_log`. Not for the kids' practice answers.
 *
 * Visibility: a family sees its own entries and the entries of its classes
 * (class lists, their words, class tests – class_id set). Entries about a
 * family's kids and assignments never carry a class_id, so other families of
 * a class do not learn who learns what.
 */
export type AuditVia = 'mcp' | 'web';
export interface AuditActor {
  userId: string;
  name: string | null;
  email: string | null;
  via: AuditVia;
}
export const actorOf = (user: User, via: AuditVia): AuditActor => ({ userId: user.id, name: user.name, email: user.email, via });

export interface AuditEntry {
  /** e.g. create_list, update_vocab, delete_exam, hide_exam */
  action: string;
  target: { type: 'kid' | 'list' | 'vocab' | 'exam' | 'class' | 'family' | 'invite' | 'report' | 'conjugation'; id?: string | null; label?: string | null };
  /** The class when class content changes (class list, its words, class test). */
  classId?: string | null;
  kidId?: string | null;
  listId?: string | null;
  examId?: string | null;
  summary?: Record<string, unknown>;
}

export interface AuditCtx {
  db: D1Database;
  family: Family;
  /** Who acts; without one (internal calls, some tests) nothing is logged. */
  actor?: AuditActor | null;
}

const MAX_SUMMARY = 4000;

/** Writes one entry. Never fails the change it records (errors are only logged). */
export const audit = async (ctx: AuditCtx, e: AuditEntry, t = Date.now()) => {
  const a = ctx.actor;
  if (!a) return;
  let summary = e.summary ? JSON.stringify(e.summary) : null;
  if (summary && summary.length > MAX_SUMMARY) summary = `${summary.slice(0, MAX_SUMMARY - 1)}…`;
  try {
    await ctx.db
      .prepare(
        `INSERT INTO audit_log (id, at, actor_user_id, actor_name, actor_email, family_id, via, action, target_type, target_id, target_label, class_id, kid_id, list_id, exam_id, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        t,
        a.userId,
        a.name,
        a.email,
        ctx.family.id,
        a.via,
        e.action,
        e.target.type,
        e.target.id ?? null,
        e.target.label ?? null,
        e.classId ?? null,
        e.kidId ?? null,
        e.listId ?? null,
        e.examId ?? null,
        summary,
      )
      .run();
  } catch (err) {
    console.error('audit failed', e.action, err);
  }
};

/** The fields that changed, as { field: [before, after] } (undefined when nothing changed). */
export const changes = <T extends object>(before: T, after: T, keys: (keyof T)[]) => {
  const out: Record<string, [unknown, unknown]> = {};
  for (const k of keys) {
    const b = before[k] ?? null;
    const n = after[k] ?? null;
    if (JSON.stringify(b) !== JSON.stringify(n)) out[String(k)] = [b, n];
  }
  return Object.keys(out).length ? out : undefined;
};

export interface AuditRow {
  id: string;
  at: number;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  family_id: string;
  via: AuditVia;
  action: string;
  target_type: string;
  target_id: string | null;
  target_label: string | null;
  class_id: string | null;
  kid_id: string | null;
  list_id: string | null;
  exam_id: string | null;
  summary: string | null;
  class_name: string | null;
  family_name: string | null;
}

export interface AuditFilter {
  /** Only entries of this family (admin view). */
  familyId?: string;
  classId?: string;
  listId?: string;
  examId?: string;
  kidId?: string;
  /** Name, e-mail (part, case-insensitive) or user id of the acting parent. */
  actor?: string;
  /** Epoch ms. */
  since?: number;
  /** Default 50, at most 500. */
  limit?: number;
}

export const AUDIT_DEFAULT_LIMIT = 50;

/** The entries the family may see (own and its classes'), newest first.
 * familyId null = all entries of all families (app admins, src/lib/admin.ts). */
export const listAudit = async (db: D1Database, familyId: string | null, f: AuditFilter = {}) => {
  const limit = Math.min(Math.max(1, Math.trunc(f.limit ?? AUDIT_DEFAULT_LIMIT)), 500);
  const actor = f.actor?.trim().toLowerCase() || null;
  return (
    await db
      .prepare(
        `SELECT a.*, c.name AS class_name, f.name AS family_name FROM audit_log a
           LEFT JOIN classes c ON c.id = a.class_id LEFT JOIN families f ON f.id = a.family_id
         WHERE (?1 IS NULL OR a.family_id = ?1 OR a.class_id IN (SELECT cm.class_id FROM class_members cm WHERE cm.family_id = ?1))
           AND (?9 IS NULL OR a.family_id = ?9)
           AND (?2 IS NULL OR a.class_id = ?2)
           AND (?3 IS NULL OR a.list_id = ?3)
           AND (?4 IS NULL OR a.exam_id = ?4)
           AND (?5 IS NULL OR a.kid_id = ?5)
           AND (?6 IS NULL OR a.actor_user_id = ?6 OR instr(lower(coalesce(a.actor_name, '')), ?6) > 0 OR instr(lower(coalesce(a.actor_email, '')), ?6) > 0)
           AND (?7 IS NULL OR a.at >= ?7)
         ORDER BY a.at DESC, a.rowid DESC LIMIT ?8`,
      )
      .bind(familyId, f.classId ?? null, f.listId ?? null, f.examId ?? null, f.kidId ?? null, actor, f.since ?? null, limit, f.familyId ?? null)
      .all<AuditRow>()
  ).results;
};

const fmt = new Intl.DateTimeFormat('de-DE', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Berlin' });

/** One entry as a text line (MCP audit_log). Other families appear as „andere Familie“ plus the actor;
 * with familyId null (admin view) every line names its family. */
export const formatAudit = (r: AuditRow, familyId: string | null) => {
  const who = [r.actor_name, r.actor_email ? `<${r.actor_email}>` : null].filter(Boolean).join(' ') || r.actor_user_id || '?';
  const fam =
    familyId === null
      ? ` · Familie „${r.family_name ?? '?'}“ [id ${r.family_id ?? '?'}]`
      : r.family_id === familyId
        ? ''
        : ' (andere Familie der Klasse)';
  const target = `${r.target_type}${r.target_label ? ` „${r.target_label}“` : ''}${r.target_id ? ` [id ${r.target_id}]` : ''}`;
  const scope = r.class_name ? ` · Klasse „${r.class_name}“` : '';
  return `- ${fmt.format(r.at)} · ${who}${fam} · via ${r.via} · ${r.action} · ${target}${scope}${r.summary ? ` · ${r.summary}` : ''}`;
};
