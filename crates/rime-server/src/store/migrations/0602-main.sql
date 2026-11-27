-- Lease authorizations are temporary. Clients re-authorize any surviving
-- lease so each authorization has an identity that a signing ticket can pin.
DROP TABLE job_authorizations;
CREATE TABLE job_authorizations (
  job_id BLOB PRIMARY KEY NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  lease_id BLOB NOT NULL,
  head_seq INTEGER NOT NULL,
  head_hash BLOB NOT NULL,
  member_version INTEGER NOT NULL,
  valid_before INTEGER,
  authorization_id BLOB NOT NULL CHECK (length(authorization_id) = 32)
) STRICT;
