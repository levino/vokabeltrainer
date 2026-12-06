-- Audit trail (src/lib/audit.ts): every change parents make – through the MCP
-- tools or the parent web area – to kids, lists, words, assignments, tests,
-- classes and invites. Not the kids' practice answers. No foreign keys on
-- purpose: the entry of a deletion must outlive what was deleted.
-- family_id = the acting family; class_id = the class when the change
-- concerns class content (a class list, its words, a class test), so every
-- family of the class sees it. summary is a short JSON (before/after for updates).
-- Additive: nothing existing changes.
CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  actor_user_id TEXT,
  actor_name TEXT,
  actor_email TEXT,
  family_id TEXT NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('mcp', 'web')),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  target_label TEXT,
  class_id TEXT,
  kid_id TEXT,
  list_id TEXT,
  exam_id TEXT,
  summary TEXT
);
CREATE INDEX audit_log_family ON audit_log(family_id, at);
CREATE INDEX audit_log_class ON audit_log(class_id, at);
