ALTER TABLE devices ADD COLUMN kit_generation INTEGER CHECK (kit_generation > 0);
CREATE INDEX devices_account ON devices (account_id);
CREATE INDEX kit_revocations_due ON devices (revocation_at) WHERE state = 'revocation_pending';
ALTER TABLE enrollments ADD COLUMN recovery_source INTEGER NOT NULL DEFAULT 0
  CHECK (recovery_source IN (0, 1));

CREATE TABLE transfers (
  id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 32),
  enrollment_id BLOB UNIQUE NOT NULL REFERENCES enrollments(id),
  old_account BLOB NOT NULL REFERENCES accounts(id),
  new_account BLOB NOT NULL REFERENCES accounts(id),
  user_key BLOB NOT NULL CHECK (length(user_key) = 32),
  ownership_version INTEGER NOT NULL CHECK (ownership_version > 0),
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'cancelled', 'expired')),
  requested_at INTEGER NOT NULL,
  effective_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL
) STRICT;
CREATE INDEX transfer_outgoing ON transfers (old_account, requested_at);
CREATE INDEX transfer_incoming ON transfers (new_account, requested_at);
CREATE INDEX transfer_due ON transfers (next_attempt_at) WHERE state = 'pending';

CREATE TABLE devices_changed (
  id INTEGER PRIMARY KEY,
  account_id BLOB NOT NULL REFERENCES accounts(id),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE batched_tombstones (
  intent_id BLOB NOT NULL,
  tombstone_id BLOB PRIMARY KEY NOT NULL REFERENCES tombstones(op_uuid)
) STRICT;
CREATE INDEX batched_tombstones_by_intent ON batched_tombstones (intent_id);
