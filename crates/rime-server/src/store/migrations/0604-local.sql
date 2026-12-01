CREATE TABLE log_repair_rounds (
  account_id BLOB NOT NULL,
  generation INTEGER NOT NULL,
  repair_id BLOB NOT NULL UNIQUE,
  kit BLOB NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  expired INTEGER NOT NULL DEFAULT 0 CHECK (expired IN (0, 1)),
  ended INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0, 1)),
  target_count INTEGER NOT NULL,
  displaced_kit BLOB,
  begin_op BLOB NOT NULL,
  begin_hash BLOB NOT NULL,
  revoke_op BLOB,
  revoke_hash BLOB,
  cancel_actor BLOB,
  cancel_op BLOB,
  cancel_hash BLOB,
  round BLOB NOT NULL,
  PRIMARY KEY (account_id, generation)
) STRICT;

CREATE TABLE log_repair_kit_deadlines (
  account_id BLOB NOT NULL,
  device_key BLOB NOT NULL,
  expired_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, device_key)
) STRICT;

CREATE TABLE log_repair_publish_intents (
  account_id BLOB PRIMARY KEY,
  operation BLOB NOT NULL,
  payload BLOB NOT NULL
) STRICT;

CREATE TABLE log_repair_tombstone_ops (
  op_uuid BLOB PRIMARY KEY REFERENCES tombstones(op_uuid)
) STRICT;
