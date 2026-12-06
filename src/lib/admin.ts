import type { User } from './db';

/**
 * App admins (operators of the whole app, not of one family): they see the
 * problem reports of all families and the full audit log (MCP audit_log).
 * Var ADMIN_EMAILS (comma-separated); falls back to the older
 * REPORT_ADMIN_EMAILS when ADMIN_EMAILS is unset or empty.
 */
export interface AdminVars {
  ADMIN_EMAILS?: string;
  REPORT_ADMIN_EMAILS?: string;
}

/** Comma-separated e-mails → normalised list. */
export const parseEmailList = (s: string | undefined | null): string[] =>
  (s ?? '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

export const adminEmailsFrom = (vars: AdminVars): string[] => {
  const emails = parseEmailList(vars.ADMIN_EMAILS);
  return emails.length ? emails : parseEmailList(vars.REPORT_ADMIN_EMAILS);
};

export const isAppAdmin = (user: Pick<User, 'email'>, adminEmails: string[]): boolean =>
  !!user.email && adminEmails.includes(user.email.trim().toLowerCase());
