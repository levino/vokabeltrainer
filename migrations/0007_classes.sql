-- Classes ("Klassen/Gruppen"): several families share vocabulary lists, e.g.
-- "5a Englisch Gruppe A (Herr Kunschke)". Families are members (admin or
-- member); kids join per kid, so siblings can be in different classes.
-- Learning progress (card_state, reviews, tests) stays per kid and is never
-- shared with the class.

CREATE TABLE classes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  school TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE class_members (
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (class_id, family_id)
);
CREATE INDEX class_members_family ON class_members(family_id);

CREATE TABLE class_kids (
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (class_id, kid_id)
);
CREATE INDEX class_kids_kid ON class_kids(kid_id);

-- Owner model (generic, meant to be reused e.g. by exams):
--   class_id IS NULL      → owned by the family `family_id` (private)
--   class_id IS NOT NULL  → owned by the class; `family_id` is the family that
--                           created it (may change it together with the class
--                           admins). Visible to every member family.
-- Existing rows keep class_id NULL, i.e. they stay family lists unchanged.
-- (Added as a column rather than rebuilding `lists`: a table rebuild would
-- fire the ON DELETE CASCADE of vocab/kid_lists in D1.)
ALTER TABLE lists ADD COLUMN class_id TEXT REFERENCES classes(id) ON DELETE CASCADE;
CREATE INDEX lists_class ON lists(class_id);

-- Invite links (/einladung/<token>). Only the SHA-256 of the token is stored.
--   kind family: the person joins `family_id` as a parent
--   kind class:  the person's family joins `class_id` as a member;
--                `family_id` is the inviting (admin) family
CREATE TABLE invite_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('family', 'class')),
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  class_id TEXT REFERENCES classes(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  CHECK ((kind = 'family' AND class_id IS NULL) OR (kind = 'class' AND class_id IS NOT NULL))
);
CREATE INDEX invite_links_family ON invite_links(family_id);
CREATE INDEX invite_links_class ON invite_links(class_id);
