-- NULL means unknown (pre-migration); X'' means no restore receipt existed.
ALTER TABLE log_repair_publish_intents ADD COLUMN restore_run BLOB;
ALTER TABLE log_repair_publish_intents ADD COLUMN rolled_back_operation BLOB;
ALTER TABLE log_repair_publish_intents ADD COLUMN repair_id BLOB;
ALTER TABLE log_repair_publish_intents ADD COLUMN author BLOB;
CREATE INDEX log_repair_publish_operation ON log_repair_publish_intents (operation);

CREATE TABLE log_repair_attempts (
  account_id BLOB PRIMARY KEY REFERENCES log_repair_publish_intents(account_id) ON DELETE CASCADE,
  structural INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  classification TEXT NOT NULL,
  stage TEXT NOT NULL
) STRICT;

CREATE TABLE log_repair_holds (
  account_id BLOB PRIMARY KEY REFERENCES log_repair_publish_intents(account_id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('held', 'releasing')),
  stage TEXT NOT NULL,
  classification TEXT NOT NULL,
  held_at INTEGER NOT NULL
) STRICT;
