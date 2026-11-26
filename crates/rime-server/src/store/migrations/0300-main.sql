CREATE TABLE jobs (
  id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 32),
  account_id BLOB NOT NULL REFERENCES accounts(id),
  signer_key BLOB NOT NULL CHECK (length(signer_key) = 32),
  client_key BLOB NOT NULL CHECK (length(client_key) = 32),
  request BLOB,
  outbound_device BLOB REFERENCES devices(device_key),
  deadline INTEGER NOT NULL,
  next_push_at INTEGER,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'leased', 'completed', 'expired', 'cancelled')),
  fence INTEGER NOT NULL DEFAULT 0 CHECK (fence >= 0),
  lease_id BLOB UNIQUE,
  device_key BLOB REFERENCES devices(device_key),
  user_pair BLOB,
  signer_pair BLOB,
  lease_expires_at INTEGER,
  client_generation INTEGER,
  sync_head INTEGER,
  user_signature BLOB,
  ecdh_peer BLOB,
  completion_hash BLOB,
  response_id BLOB,
  session_applied INTEGER NOT NULL DEFAULT 0 CHECK (session_applied IN (0, 1)),
  closed_at INTEGER,
  CHECK ((request IS NULL) = (outbound_device IS NOT NULL)),
  CHECK ((state IN ('leased', 'completed')) = (lease_id IS NOT NULL)),
  CHECK ((lease_id IS NULL) = (device_key IS NULL)),
  CHECK ((lease_id IS NULL) = (signer_pair IS NULL)),
  CHECK ((lease_id IS NULL) = (lease_expires_at IS NULL)),
  CHECK ((lease_id IS NULL) = (client_generation IS NULL)),
  CHECK ((lease_id IS NULL) = (sync_head IS NULL)),
  CHECK ((state = 'completed') = (response_id IS NOT NULL)),
  CHECK ((state = 'completed') = (completion_hash IS NOT NULL)),
  CHECK ((state IN ('completed', 'expired', 'cancelled')) = (closed_at IS NOT NULL))
) STRICT;
CREATE INDEX jobs_push ON jobs (next_push_at) WHERE next_push_at IS NOT NULL;
CREATE INDEX jobs_lease_owner ON jobs (account_id, device_key) WHERE state = 'leased';
CREATE INDEX jobs_deadline ON jobs (deadline) WHERE state IN ('queued', 'leased');
CREATE INDEX jobs_closed ON jobs (closed_at) WHERE closed_at IS NOT NULL;

-- Secret material is in the existing local.db nonce table. Clearing a lease
-- deletes its nonce_refs first, which makes any leftover envelope unreachable.
CREATE TABLE job_signing_rounds (
  lease_id BLOB NOT NULL REFERENCES jobs(lease_id),
  purpose TEXT NOT NULL CHECK (purpose IN ('user', 'response')),
  nonce_id BLOB NOT NULL UNIQUE CHECK (length(nonce_id) = 32),
  commitment BLOB NOT NULL,
  message_id BLOB,
  request_hash BLOB,
  PRIMARY KEY (lease_id, purpose),
  CHECK ((message_id IS NULL) = (request_hash IS NULL))
) STRICT;

CREATE TABLE job_responses (
  event_id BLOB PRIMARY KEY NOT NULL CHECK (length(event_id) = 32),
  account_id BLOB NOT NULL REFERENCES accounts(id),
  event BLOB NOT NULL,
  retain_until INTEGER NOT NULL
) STRICT;
CREATE INDEX job_responses_retention ON job_responses (retain_until);
CREATE TABLE job_outbox (
  event_id BLOB NOT NULL REFERENCES job_responses(event_id),
  relay TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  delivery_id BLOB NOT NULL CHECK (length(delivery_id) = 32),
  PRIMARY KEY (event_id, relay)
) STRICT;
CREATE INDEX job_outbox_expiry ON job_outbox (expires_at);

CREATE TABLE job_client_sessions (
  signer_key BLOB NOT NULL CHECK (length(signer_key) = 32),
  client_key BLOB NOT NULL CHECK (length(client_key) = 32),
  generation INTEGER NOT NULL CHECK (generation > 0),
  state TEXT NOT NULL CHECK (state IN ('known', 'logged_out', 'blocked')),
  relays BLOB,
  changed_by BLOB NOT NULL REFERENCES devices(device_key),
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (signer_key, client_key)
) STRICT;

CREATE TABLE job_ecdh_uses (
  id INTEGER PRIMARY KEY,
  account_id BLOB NOT NULL REFERENCES accounts(id),
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  pair_id BLOB NOT NULL,
  job_id BLOB NOT NULL,
  fence INTEGER NOT NULL,
  peer BLOB NOT NULL,
  used_at INTEGER NOT NULL
) STRICT;
CREATE INDEX job_ecdh_usage ON job_ecdh_uses (account_id, used_at);
CREATE INDEX job_ecdh_expiry ON job_ecdh_uses (used_at);
