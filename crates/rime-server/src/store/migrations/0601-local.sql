CREATE TABLE audit_cursors (
  account_id BLOB PRIMARY KEY NOT NULL,
  issued_through INTEGER NOT NULL CHECK (issued_through > 0)
) STRICT;

CREATE TABLE audit_outbox (
  account_id BLOB NOT NULL,
  seq INTEGER NOT NULL,
  operation BLOB,
  source_id BLOB NOT NULL,
  kind TEXT,
  occurred_at INTEGER NOT NULL,
  actor BLOB,
  target BLOB,
  state TEXT NOT NULL CHECK (state IN ('pending', 'fact', 'aborted', 'gap', 'retention')),
  PRIMARY KEY (account_id, seq),
  CHECK ((state IN ('pending', 'fact', 'gap')) = (kind IS NOT NULL AND target IS NOT NULL))
) STRICT;
CREATE INDEX audit_operation ON audit_outbox (operation) WHERE operation IS NOT NULL;
CREATE UNIQUE INDEX audit_source ON audit_outbox (account_id, source_id)
  WHERE state IN ('pending', 'fact', 'retention');
CREATE INDEX audit_retention ON audit_outbox (occurred_at) WHERE state = 'fact';

CREATE TABLE shared_log_intents (
  operation BLOB PRIMARY KEY NOT NULL,
  account_id BLOB NOT NULL
) STRICT;
