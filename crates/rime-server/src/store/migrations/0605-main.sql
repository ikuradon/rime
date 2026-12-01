ALTER TABLE enrollments ADD COLUMN activation_seq INTEGER;
ALTER TABLE enrollments ADD COLUMN activation_hash BLOB;
ALTER TABLE enrollments ADD COLUMN activation_member_version INTEGER;
ALTER TABLE enrollments ADD COLUMN member_activation_seq INTEGER;
ALTER TABLE enrollments ADD COLUMN member_activation_hash BLOB;
ALTER TABLE enrollments ADD COLUMN member_activation_version INTEGER;
ALTER TABLE enrollments ADD COLUMN log_repair_id BLOB;

-- Unknown pre-migration registration evidence can only affect a range starting
-- at or before this recorded head. Time and device creation do not establish
-- whether a registration took effect inside a range.
CREATE TABLE log_repair_evidence_floor (
  account_id BLOB PRIMARY KEY REFERENCES accounts(id),
  seq INTEGER NOT NULL
) STRICT;
INSERT INTO log_repair_evidence_floor
  SELECT subject, version FROM counters WHERE kind = 5;

CREATE INDEX repair_enrollment_evidence
  ON enrollments(account_id, member_activation_seq, member_activation_version)
  WHERE kind = 'reshare';
CREATE INDEX repair_enrollment_binding ON enrollments(log_repair_id)
  WHERE log_repair_id IS NOT NULL;

CREATE TABLE log_repair_publications (
  account_id BLOB NOT NULL REFERENCES accounts(id),
  repair_id BLOB NOT NULL,
  seq INTEGER NOT NULL,
  evidence BLOB NOT NULL,
  PRIMARY KEY (account_id, repair_id),
  UNIQUE (account_id, seq)
) STRICT;

ALTER TABLE devices_changed ADD COLUMN repair_target_count INTEGER;
CREATE TABLE repair_push_snapshots (
  source INTEGER NOT NULL REFERENCES devices_changed(id) ON DELETE CASCADE,
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  version INTEGER NOT NULL,
  snapshot_id BLOB NOT NULL UNIQUE,
  PRIMARY KEY (source, device_key)
) STRICT;
