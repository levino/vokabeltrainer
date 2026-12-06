-- Classes managed in Zitadel (src/lib/class-sync.ts). Each school class is a
-- Zitadel project named `klasse-<name>` (ZITADEL_CLASS_PROJECT_PREFIX) with
-- the roles `mitglied` and `admin`; parents get user grants on it. On login
-- and at most every ~15 minutes the app mirrors a user's grants:
--   classes.idp_project_id   the Zitadel project id of a synced class
--                            (NULL = class created in the app, never touched
--                            by the sync)
--   user_class_grants        the user's grants on synced classes as of the
--                            last sync; a family is a member of a synced
--                            class iff any of its parents has a grant there
--                            (admin if any of them has the role `admin`)
--   users.classes_synced_at  last sync attempt (throttle)
ALTER TABLE classes ADD COLUMN idp_project_id TEXT;
CREATE UNIQUE INDEX classes_idp_project ON classes(idp_project_id);

CREATE TABLE user_class_grants (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, class_id)
);
CREATE INDEX user_class_grants_class ON user_class_grants(class_id);

ALTER TABLE users ADD COLUMN classes_synced_at INTEGER;
