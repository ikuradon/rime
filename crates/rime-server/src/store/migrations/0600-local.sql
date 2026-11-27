CREATE TABLE shared_job_accounts (
  account_id BLOB PRIMARY KEY NOT NULL
) STRICT;

CREATE TABLE job_binding_intents (
  account_id BLOB NOT NULL,
  signer_key BLOB NOT NULL,
  client_key BLOB NOT NULL,
  request_key BLOB NOT NULL,
  request_digest BLOB NOT NULL,
  owner_job_id BLOB NOT NULL UNIQUE,
  operation BLOB NOT NULL UNIQUE,
  PRIMARY KEY (account_id, signer_key, client_key, request_key)
) STRICT;

CREATE TABLE job_terminal_intents (
  job_id BLOB PRIMARY KEY NOT NULL,
  account_id BLOB NOT NULL,
  signer_key BLOB NOT NULL,
  client_key BLOB NOT NULL,
  request_key BLOB,
  state TEXT NOT NULL,
  event_id BLOB,
  response_fence INTEGER,
  operation BLOB NOT NULL UNIQUE,
  CHECK ((event_id IS NULL) = (response_fence IS NULL))
) STRICT;
