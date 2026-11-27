-- Keep existing lease, response, retry and nonce references intact.
ALTER TABLE jobs RENAME TO prev_jobs;
ALTER TABLE job_signing_rounds RENAME TO prev_job_signing_rounds;
ALTER TABLE job_ecdh_replies RENAME TO prev_job_ecdh_replies;
ALTER TABLE job_push_attempts RENAME TO prev_job_push_attempts;
DROP INDEX jobs_push;
DROP INDEX jobs_lease_owner;
DROP INDEX jobs_deadline;
DROP INDEX jobs_closed;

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
    CHECK (state IN ('queued', 'leased', 'awaiting_approval', 'completed', 'expired', 'cancelled', 'expired_with_response')),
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
  built_in_relay TEXT,
  shared INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)),
  response_fence INTEGER,
  approval_deadline INTEGER,
  CHECK ((request IS NULL) = (outbound_device IS NOT NULL)),
  CHECK ((state IN ('leased', 'completed')) = (lease_id IS NOT NULL)),
  CHECK ((lease_id IS NULL) = (device_key IS NULL)),
  CHECK ((lease_id IS NULL) = (signer_pair IS NULL)),
  CHECK ((lease_id IS NULL) = (lease_expires_at IS NULL)),
  CHECK ((lease_id IS NULL) = (client_generation IS NULL)),
  CHECK ((lease_id IS NULL) = (sync_head IS NULL)),
  CHECK ((state IN ('completed', 'expired_with_response')) = (response_id IS NOT NULL)),
  CHECK ((state = 'completed') = (completion_hash IS NOT NULL)),
  CHECK ((state IN ('completed', 'expired', 'cancelled', 'expired_with_response')) = (closed_at IS NOT NULL))
) STRICT;
CREATE INDEX jobs_push ON jobs (next_push_at) WHERE next_push_at IS NOT NULL;
CREATE INDEX jobs_lease_owner ON jobs (account_id, device_key) WHERE state = 'leased';
CREATE INDEX jobs_deadline ON jobs (deadline) WHERE state IN ('queued', 'leased', 'awaiting_approval');
CREATE INDEX jobs_closed ON jobs (closed_at) WHERE closed_at IS NOT NULL;
CREATE INDEX jobs_shared_response ON jobs(response_id) WHERE shared AND response_id IS NOT NULL;

INSERT INTO jobs (id, account_id, signer_key, client_key, request, outbound_device, deadline, next_push_at, state, fence, lease_id, device_key, user_pair, signer_pair, lease_expires_at, client_generation, sync_head, user_signature, ecdh_peer, completion_hash, response_id, session_applied, closed_at, built_in_relay)
SELECT id, account_id, signer_key, client_key, request, outbound_device, deadline, next_push_at, state, fence, lease_id, device_key, user_pair, signer_pair, lease_expires_at, client_generation, sync_head, user_signature, ecdh_peer, completion_hash, response_id, session_applied, closed_at, built_in_relay FROM prev_jobs;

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

INSERT INTO job_signing_rounds SELECT * FROM prev_job_signing_rounds;
DROP TABLE prev_job_signing_rounds;

-- Partial points and their public proofs are fixed for a lease. A lease
-- replacement or release removes them. No secret material is stored here.
CREATE TABLE job_ecdh_replies (
  lease_id BLOB NOT NULL REFERENCES jobs(lease_id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('user', 'response')),
  partial BLOB NOT NULL,
  PRIMARY KEY (lease_id, purpose)
) STRICT;
INSERT INTO job_ecdh_replies SELECT * FROM prev_job_ecdh_replies;
DROP TABLE prev_job_ecdh_replies;

CREATE TABLE job_push_attempts (
  job_id BLOB NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, device_key)
) STRICT;

INSERT INTO job_push_attempts SELECT * FROM prev_job_push_attempts;
DROP TABLE prev_job_push_attempts;

DROP TABLE prev_jobs;

CREATE TABLE shared_job_accounts (
  account_id BLOB PRIMARY KEY NOT NULL
) STRICT;

CREATE TABLE job_request_bindings (
  account_id BLOB NOT NULL,
  signer_key BLOB NOT NULL,
  client_key BLOB NOT NULL,
  request_key BLOB NOT NULL,
  request_digest BLOB NOT NULL,
  owner_job_id BLOB NOT NULL UNIQUE,
  operation BLOB NOT NULL UNIQUE,
  PRIMARY KEY (account_id, signer_key, client_key, request_key)
) STRICT;

CREATE TABLE job_binding_replies (
  job_id BLOB NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  lease_id BLOB NOT NULL,
  fence INTEGER NOT NULL,
  device_key BLOB NOT NULL,
  request_key BLOB NOT NULL,
  request_digest BLOB NOT NULL,
  owner_job_id BLOB NOT NULL,
  replay_event_id BLOB,
  republish_hash BLOB,
  PRIMARY KEY (job_id, lease_id)
) STRICT;

CREATE TABLE job_approval_waits (
  job_id BLOB PRIMARY KEY NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  lease_id BLOB NOT NULL,
  fence INTEGER NOT NULL,
  device_key BLOB NOT NULL,
  started_at INTEGER NOT NULL,
  body_hash BLOB NOT NULL,
  event BLOB NOT NULL
) STRICT;

CREATE TABLE job_approval_pushes (
  job_id BLOB NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  version INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, device_key)
) STRICT;
CREATE INDEX job_approval_pushes_due ON job_approval_pushes(next_attempt_at);

CREATE TABLE job_authorizations (
  job_id BLOB PRIMARY KEY NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  lease_id BLOB NOT NULL,
  head_seq INTEGER NOT NULL,
  head_hash BLOB NOT NULL,
  member_version INTEGER NOT NULL,
  valid_before INTEGER
) STRICT;

CREATE TABLE job_terminal_choices (
  job_id BLOB PRIMARY KEY NOT NULL,
  operation BLOB NOT NULL UNIQUE
) STRICT;
