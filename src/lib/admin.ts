import type { User } from './db';

/**
 * App admins (operators of the whole app, not of one family): they see the
 * problem reports of all families and the full audit log (MCP audit_log).
 * Var ADMIN_EMAILS (comma-separated).
 */
export interface AdminVars {
  ADMIN_EMAILS?: string;
}

/** Comma-separated e-mails → normalised list. */
const parseEmailList = (s: string | undefined | null): string[] =>
  (s ?? '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

export const adminEmailsFrom = (vars: AdminVars): string[] => parseEmailList(vars.ADMIN_EMAILS);

export const isAppAdmin = (user: Pick<User, 'email'>, adminEmails: string[]): boolean =>
  !!user.email && adminEmails.includes(user.email.trim().toLowerCase());
