-- Offline mode: every answer from the tablet carries an id made on the
-- tablet (src/scripts/learn.ts). An answer sent twice (the reply to the first
-- try got lost, a sync after being offline) is stored once: the second insert
-- fails on this index and the server answers "duplicate". Older answers and
-- older clients have no id (NULL, not unique-checked).
ALTER TABLE reviews ADD COLUMN client_id TEXT;
CREATE UNIQUE INDEX reviews_client_id ON reviews (kid_id, client_id) WHERE client_id IS NOT NULL;
