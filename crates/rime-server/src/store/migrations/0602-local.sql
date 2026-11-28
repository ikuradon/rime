-- SAS v1 relay mailboxes confer no account or enrollment rights.
CREATE TABLE pairings (
  sid BLOB PRIMARY KEY NOT NULL CHECK (length(sid) = 16),
  sid_hash BLOB NOT NULL CHECK (length(sid_hash) = 32),
  d2 BLOB NOT NULL CHECK (length(d2) = 32),
  d1 BLOB CHECK (length(d1) = 32 AND d1 <> d2),
  peer TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  messages TEXT NOT NULL
) STRICT;

CREATE INDEX pairings_expiry ON pairings(expires_at);

CREATE TABLE pairing_sid_tombstones (
  sid_hash BLOB PRIMARY KEY NOT NULL CHECK (length(sid_hash) = 32),
  delete_at INTEGER NOT NULL
) STRICT;
