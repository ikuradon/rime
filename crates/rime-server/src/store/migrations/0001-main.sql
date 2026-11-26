CREATE TABLE store_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  id BLOB NOT NULL CHECK (length(id) = 32)
) STRICT;
CREATE TABLE store_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  commit_seq INTEGER NOT NULL DEFAULT 0 CHECK (commit_seq >= 0),
  nonce_epoch BLOB CHECK (length(nonce_epoch) = 32),
  restored_run BLOB CHECK (length(restored_run) = 32),
  restored_evidence BLOB CHECK (length(restored_evidence) = 32)
) STRICT;
INSERT INTO store_state (singleton) VALUES (1);

CREATE TABLE accounts (
  id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 32)
) STRICT;
CREATE TABLE devices (
  device_key BLOB PRIMARY KEY NOT NULL CHECK (length(device_key) = 32),
  account_id BLOB NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  initial_creator INTEGER NOT NULL CHECK (initial_creator IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('enrolling', 'active', 'revocation_pending', 'revoked')),
  revocation_at INTEGER
) STRICT;
CREATE TABLE invites (
  code_hash BLOB PRIMARY KEY NOT NULL CHECK (length(code_hash) = 32),
  expires_at INTEGER NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1))
) STRICT;
CREATE TABLE operations (
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  op_id BLOB NOT NULL CHECK (length(op_id) = 32),
  method TEXT NOT NULL,
  target TEXT NOT NULL,
  body_hash BLOB NOT NULL CHECK (length(body_hash) = 32),
  result BLOB NOT NULL,
  PRIMARY KEY (device_key, op_id)
) STRICT;

CREATE TABLE applied_ops (
  op_uuid BLOB PRIMARY KEY NOT NULL CHECK (length(op_uuid) = 32),
  seq INTEGER NOT NULL UNIQUE
) STRICT;
CREATE TABLE counters (
  subject BLOB NOT NULL CHECK (length(subject) = 32),
  kind INTEGER NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 0),
  value BLOB NOT NULL DEFAULT X'',
  PRIMARY KEY (subject, kind)
) STRICT;
CREATE TABLE tombstones (
  op_uuid BLOB PRIMARY KEY NOT NULL,
  account_id BLOB NOT NULL,
  device_key BLOB NOT NULL,
  pair_id BLOB NOT NULL,
  revoked_at INTEGER NOT NULL
) STRICT;
CREATE TABLE snapshot (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  store_id BLOB NOT NULL,
  snapshot_id BLOB NOT NULL,
  commit_seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE restore_progress (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  run_id BLOB NOT NULL,
  evidence BLOB NOT NULL,
  repaired INTEGER NOT NULL DEFAULT 0 CHECK (repaired IN (0, 1))
) STRICT;
CREATE TABLE nonce_refs (
  target BLOB NOT NULL CHECK (length(target) = 32),
  purpose TEXT NOT NULL,
  nonce_id BLOB NOT NULL UNIQUE CHECK (length(nonce_id) = 32),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
  PRIMARY KEY (target, purpose)
) STRICT;
CREATE TABLE sealed_records (
  id BLOB NOT NULL CHECK (length(id) = 32),
  purpose TEXT NOT NULL,
  envelope BLOB NOT NULL,
  PRIMARY KEY (id, purpose)
) STRICT;
