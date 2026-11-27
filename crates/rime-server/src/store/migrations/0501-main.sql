CREATE TABLE job_push_attempts (
  job_id BLOB NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, device_key)
) STRICT;

CREATE INDEX signer_key_lookup ON account_keys(public_key) WHERE purpose = 'signer';

ALTER TABLE jobs ADD COLUMN built_in_relay TEXT;
ALTER TABLE job_outbox ADD COLUMN built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1));
ALTER TABLE job_outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX job_outbox_attempt ON job_outbox(next_attempt_at, expires_at);
