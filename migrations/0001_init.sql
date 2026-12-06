-- Parents log in via id.levinkeller.de (Zitadel). Kids have no login of their
-- own: they are profiles inside a family, picked on the (logged-in) tablet.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  oidc_sub TEXT NOT NULL UNIQUE,
  email TEXT,
  name TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE families (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Optional 4–8 digit PIN guarding the parent area on the kids' tablet.
  parent_pin TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE family_members (
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (family_id, user_id)
);

-- Invitation of another parent by e-mail; accepted automatically on login.
CREATE TABLE family_invites (
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (family_id, email)
);

CREATE TABLE kids (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '🦊',
  color TEXT NOT NULL DEFAULT '#f59e0b',
  -- leitner | sm2 | fsrs
  algorithm TEXT NOT NULL DEFAULT 'leitner',
  daily_new_limit INTEGER NOT NULL DEFAULT 10,
  session_size INTEGER NOT NULL DEFAULT 20,
  created_at INTEGER NOT NULL
);
CREATE INDEX kids_family ON kids(family_id);

-- A vocabulary list ("Englisch – Unit 3"). foreign_lang/native_lang are
-- BCP-47 codes, used for speech output and recognition.
CREATE TABLE lists (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  foreign_lang TEXT NOT NULL,
  native_lang TEXT NOT NULL DEFAULT 'de',
  created_at INTEGER NOT NULL
);
CREATE INDEX lists_family ON lists(family_id);

CREATE TABLE vocab (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  foreign_text TEXT NOT NULL,
  native_text TEXT NOT NULL,
  example TEXT,
  notes TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX vocab_list ON vocab(list_id, position);

-- Which lists a kid learns, and in which direction.
-- direction: to_native (show foreign, answer native) | to_foreign | both
CREATE TABLE kid_lists (
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  direction TEXT NOT NULL DEFAULT 'both',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kid_id, list_id)
);

-- Scheduling state per kid, word and direction. `state` is the algorithm's
-- own JSON; due_at is epoch milliseconds.
CREATE TABLE card_state (
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  algorithm TEXT NOT NULL,
  state TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  last_grade TEXT,
  last_reviewed_at INTEGER,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (kid_id, vocab_id, direction)
);
CREATE INDEX card_state_due ON card_state(kid_id, due_at);

CREATE TABLE reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  grade TEXT NOT NULL,
  -- learn: counts for the schedule; practice: repeat inside a session or cram
  mode TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL
);
CREATE INDEX reviews_kid ON reviews(kid_id, reviewed_at);

-- OAuth 2.1 authorization server for MCP clients (Claude.ai etc.).
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE oauth_codes (
  code TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT,
  expires_at INTEGER NOT NULL
);
