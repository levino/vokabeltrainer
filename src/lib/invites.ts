import { newId, randomToken, sha256b64url } from './crypto';
import { canLeaveFamily, type Family, familyOf, moveUserToFamily, type User, UserError } from './db';
import { DAY } from './srs';

/**
 * Invite links into a family: https://<origin>/einladung/<token>. Whoever
 * opens one (and logs in) becomes a parent of the family; any parent may
 * create one. The only way to invite a second parent. Classes come from the
 * school login (src/lib/class-sync.ts) and have no invites.
 * The token is random (24 bytes) and stored only as SHA-256. Links expire
 * after 30 days unless set otherwise, may be limited in uses and can be
 * revoked. (invite_links.kind and class_id are from the former class
 * invites: always 'family' and NULL.)
 */

export interface InviteLink {
  id: string;
  family_id: string;
  created_at: number;
  expires_at: number | null;
  max_uses: number | null;
  uses: number;
  revoked_at: number | null;
}
export interface InviteInfo extends InviteLink {
  family_name: string;
}
export type InviteStatus = 'aktiv' | 'abgelaufen' | 'aufgebraucht' | 'widerrufen';

/** Cookie that keeps an invite token across the login. */
export const INVITE_COOKIE = 'vt_invite';
export const DEFAULT_INVITE_DAYS = 30;

const now = () => Date.now();
export const inviteUrl = (origin: string, token: string) => `${origin}/einladung/${token}`;

export const inviteStatus = (i: InviteLink, t = now()): InviteStatus =>
  i.revoked_at
    ? 'widerrufen'
    : i.expires_at !== null && i.expires_at <= t
      ? 'abgelaufen'
      : i.max_uses !== null && i.uses >= i.max_uses
        ? 'aufgebraucht'
        : 'aktiv';

export const createInvite = async (
  db: D1Database,
  ctx: { user: User; family: Family },
  input: { expiresInDays?: number; maxUses?: number } = {},
  t = now(),
) => {
  const days = input.expiresInDays ?? DEFAULT_INVITE_DAYS;
  if (!Number.isInteger(days) || days < 0 || days > 365)
    throw new UserError('Gültigkeit in Tagen: 1 bis 365 (0 = unbegrenzt).');
  if (input.maxUses !== undefined && (!Number.isInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > 1000))
    throw new UserError('Maximale Nutzungen: 1 bis 1000.');
  const token = randomToken(24);
  const invite: InviteLink = {
    id: newId(),
    family_id: ctx.family.id,
    created_at: t,
    expires_at: days ? t + days * DAY : null,
    max_uses: input.maxUses ?? null,
    uses: 0,
    revoked_at: null,
  };
  await db
    .prepare(
      `INSERT INTO invite_links (id, token_hash, kind, family_id, created_by, created_at, expires_at, max_uses)
       VALUES (?, ?, 'family', ?, ?, ?, ?, ?)`,
    )
    .bind(invite.id, await sha256b64url(token), invite.family_id, ctx.user.id, t, invite.expires_at, invite.max_uses)
    .run();
  return { invite, token };
};

const INFO_SELECT = `SELECT i.id, i.family_id, i.created_at, i.expires_at, i.max_uses, i.uses, i.revoked_at, f.name AS family_name
  FROM invite_links i JOIN families f ON f.id = i.family_id`;

/** The family's invite links (to see and revoke). */
export const listInvites = async (db: D1Database, familyId: string) =>
  (await db.prepare(`${INFO_SELECT} WHERE i.family_id = ? ORDER BY i.created_at DESC`).bind(familyId).all<InviteInfo>()).results;

export const revokeInvite = async (db: D1Database, familyId: string, id: string, t = now()) => {
  const inv = (await listInvites(db, familyId)).find((i) => i.id === id.trim());
  if (!inv) throw new UserError(`Keine Einladung mit der ID ${id}.`);
  await db.prepare('UPDATE invite_links SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(t, inv.id).run();
  return inv;
};

const lookupInvite = async (db: D1Database, token: string) =>
  db.prepare(`${INFO_SELECT} WHERE i.token_hash = ?`).bind(await sha256b64url(token)).first<InviteInfo>();

export type RedeemResult =
  | { ok: false; reason: 'unknown' | Exclude<InviteStatus, 'aktiv'>; invite: InviteInfo | null }
  | { ok: false; reason: 'family_not_empty'; invite: InviteInfo; current: Family }
  | { ok: true; already: boolean; invite: InviteInfo; family: Family };

/** Counts one use if the link is still usable (atomic against races). */
const claimUse = async (db: D1Database, id: string, t: number) =>
  (
    await db
      .prepare(
        `UPDATE invite_links SET uses = uses + 1 WHERE id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR uses < max_uses)`,
      )
      .bind(id, t)
      .run()
  ).meta.changes > 0;

/**
 * Applies an invite link for a logged-in user: the user joins the family.
 * Their own auto-created family is dropped if it is empty (only parent, no
 * kids, no own lists); otherwise nothing changes and the result says so.
 * Opening a link again (already a member) is fine and uses nothing.
 */
export const redeemInvite = async (db: D1Database, token: string, user: User, t = now()): Promise<RedeemResult> => {
  const invite = await lookupInvite(db, token);
  if (!invite) return { ok: false, reason: 'unknown', invite: null };
  const target: Family = { id: invite.family_id, name: invite.family_name };
  const member = await db.prepare('SELECT 1 FROM family_members WHERE family_id = ? AND user_id = ?').bind(target.id, user.id).first();
  if (member) return { ok: true, already: true, invite, family: target };
  const status = inviteStatus(invite, t);
  if (status !== 'aktiv') return { ok: false, reason: status, invite };
  const current = await familyOf(db, user.id);
  if (current && !(await canLeaveFamily(db, user.id))) return { ok: false, reason: 'family_not_empty', invite, current };
  if (!(await claimUse(db, invite.id, t))) return { ok: false, reason: 'aufgebraucht', invite };
  await moveUserToFamily(db, user.id, target.id, t);
  return { ok: true, already: false, invite, family: target };
};
