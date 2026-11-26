CREATE TABLE store_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  id BLOB NOT NULL CHECK (length(id) = 32),
  initialized INTEGER NOT NULL DEFAULT 0 CHECK (initialized IN (0, 1))
) STRICT;
CREATE TABLE auth_replays (
  device_key BLOB NOT NULL CHECK (length(device_key) = 32),
  nonce BLOB NOT NULL CHECK (length(nonce) = 32),
  expires_at BLOB NOT NULL CHECK (length(expires_at) = 8),
  PRIMARY KEY (device_key, nonce)
) STRICT;
CREATE INDEX auth_replays_expiry ON auth_replays(expires_at);
CREATE TABLE secret_nonces (
  id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 32),
  purpose TEXT NOT NULL,
  envelope BLOB NOT NULL,
  burning INTEGER NOT NULL DEFAULT 0 CHECK (burning IN (0, 1))
) STRICT;
CREATE TABLE ratchet (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  commit_seq INTEGER NOT NULL DEFAULT 0 CHECK (commit_seq >= 0)
) STRICT;
INSERT INTO ratchet (singleton) VALUES (1);
CREATE TABLE counters (
  subject BLOB NOT NULL CHECK (length(subject) = 32),
  kind INTEGER NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 0),
  value BLOB NOT NULL DEFAULT X'',
  PRIMARY KEY (subject, kind)
) STRICT;
CREATE TABLE intent (
  op_uuid BLOB PRIMARY KEY NOT NULL CHECK (length(op_uuid) = 32),
  base_seq INTEGER NOT NULL
) STRICT;
CREATE TABLE intent_targets (
  op_uuid BLOB NOT NULL REFERENCES intent(op_uuid) ON DELETE CASCADE,
  subject BLOB NOT NULL CHECK (length(subject) = 32),
  kind INTEGER NOT NULL,
  old_version INTEGER,
  old_value BLOB,
  new_version INTEGER NOT NULL,
  new_value BLOB NOT NULL,
  PRIMARY KEY (op_uuid, subject, kind)
) STRICT;
CREATE INDEX intent_targets_scope ON intent_targets(subject, kind);
CREATE TABLE tombstones (
  op_uuid BLOB PRIMARY KEY NOT NULL,
  account_id BLOB NOT NULL,
  device_key BLOB NOT NULL,
  pair_id BLOB NOT NULL,
  revoked_at INTEGER NOT NULL,
  UNIQUE (account_id, device_key, pair_id)
) STRICT;
CREATE INDEX tombstones_device ON tombstones(device_key);
CREATE INDEX tombstones_pair ON tombstones(pair_id);
CREATE TABLE isolation (
  account_id BLOB NOT NULL,
  kind INTEGER NOT NULL,
  PRIMARY KEY (account_id, kind)
) STRICT;
CREATE TABLE restore_receipt (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  run_id BLOB NOT NULL,
  evidence BLOB NOT NULL,
  commit_seq INTEGER NOT NULL
) STRICT;
