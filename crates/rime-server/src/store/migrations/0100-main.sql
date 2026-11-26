CREATE TABLE enrollments (
  id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 32),
  account_id BLOB NOT NULL REFERENCES accounts(id),
  initiator BLOB NOT NULL REFERENCES devices(device_key),
  recipient BLOB NOT NULL REFERENCES devices(device_key),
  purpose TEXT NOT NULL CHECK (purpose IN ('user', 'signer')),
  kind TEXT NOT NULL CHECK (kind IN ('dkg', 'import', 'reshare')),
  phase TEXT NOT NULL CHECK (phase IN ('protocol', 'pending', 'active', 'closed')),
  expires_at INTEGER NOT NULL,
  source_pair BLOB,
  list_version INTEGER NOT NULL,
  pair_id BLOB UNIQUE,
  failures INTEGER NOT NULL DEFAULT 0,
  challenge_id BLOB,
  revoked_share BLOB,
  ticket BLOB NOT NULL,
  step_hash BLOB
) STRICT;
CREATE INDEX enrollments_account ON enrollments (account_id, purpose, phase);
CREATE INDEX enrollments_recipient ON enrollments (recipient, purpose, phase);
CREATE INDEX enrollments_source ON enrollments (source_pair, phase);
CREATE INDEX enrollments_expiring ON enrollments (expires_at)
  WHERE phase IN ('protocol', 'pending');
CREATE INDEX reshares_active_expiry ON enrollments (expires_at)
  WHERE kind = 'reshare' AND phase = 'active';

CREATE TABLE account_keys (
  account_id BLOB NOT NULL REFERENCES accounts(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('user', 'signer')),
  public_key BLOB NOT NULL CHECK (length(public_key) = 32),
  list_version INTEGER NOT NULL DEFAULT 0 CHECK (list_version >= 0),
  PRIMARY KEY (account_id, purpose)
) STRICT;
CREATE UNIQUE INDEX one_owner_of_user_key ON account_keys (public_key) WHERE purpose = 'user';

CREATE TABLE storage_attempts (
  id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 32),
  enrollment_id BLOB NOT NULL REFERENCES enrollments(id),
  nonce_id BLOB NOT NULL,
  epoch BLOB,
  challenge BLOB NOT NULL,
  answer_hash BLOB,
  decision TEXT
) STRICT;

CREATE TABLE push_subscriptions (
  device_key BLOB PRIMARY KEY NOT NULL REFERENCES devices(device_key),
  version INTEGER NOT NULL CHECK (version > 0)
) STRICT;
CREATE TABLE revocation_push (
  device_key BLOB PRIMARY KEY NOT NULL REFERENCES devices(device_key),
  version INTEGER NOT NULL
) STRICT;
