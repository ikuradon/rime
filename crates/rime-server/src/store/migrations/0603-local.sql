-- Keep only the sequence and state of a gap once its proof material is gone.
ALTER TABLE audit_outbox RENAME TO audit_outbox_previous;
CREATE TABLE audit_outbox (
  account_id BLOB NOT NULL,
  seq INTEGER NOT NULL,
  operation BLOB,
  source_id BLOB,
  kind TEXT,
  occurred_at INTEGER,
  actor BLOB,
  target BLOB,
  state TEXT NOT NULL CHECK (state IN ('pending', 'fact', 'aborted', 'gap', 'retention')),
  PRIMARY KEY (account_id, seq),
  CHECK (
    CASE WHEN state = 'gap' AND operation IS NULL
      THEN source_id IS NULL AND occurred_at IS NULL
      ELSE source_id IS NOT NULL AND occurred_at IS NOT NULL END
  ),
  CHECK (
    (state IN ('pending', 'fact') OR (state = 'gap' AND operation IS NOT NULL)) =
    (kind IS NOT NULL AND target IS NOT NULL)
  )
) STRICT;
INSERT INTO audit_outbox
SELECT account_id, seq, operation,
  CASE WHEN state <> 'gap' OR operation IS NOT NULL THEN source_id END,
  CASE WHEN state <> 'gap' OR operation IS NOT NULL THEN kind END,
  CASE WHEN state <> 'gap' OR operation IS NOT NULL THEN occurred_at END,
  CASE WHEN state <> 'gap' OR operation IS NOT NULL THEN actor END,
  CASE WHEN state <> 'gap' OR operation IS NOT NULL THEN target END,
  state
FROM audit_outbox_previous;
DROP TABLE audit_outbox_previous;
CREATE INDEX audit_operation ON audit_outbox (operation) WHERE operation IS NOT NULL;
CREATE UNIQUE INDEX audit_source ON audit_outbox (account_id, source_id)
  WHERE state IN ('pending', 'fact', 'retention');
CREATE INDEX audit_retention ON audit_outbox (occurred_at) WHERE state = 'fact';
CREATE INDEX audit_gap_expiry ON audit_outbox (occurred_at)
  WHERE state = 'gap' AND operation IS NOT NULL;
CREATE INDEX audit_feed_state ON audit_outbox (account_id, state, seq)
  WHERE state IN ('pending', 'fact');

CREATE TABLE audit_cursor_keys (
  id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 32),
  purpose TEXT NOT NULL CHECK (purpose = 'audit-cursor-v1'),
  envelope BLOB NOT NULL
) STRICT;
