-- Partial points and their public proofs are fixed for a lease. A lease
-- replacement or release removes them. No secret material is stored here.
CREATE TABLE job_ecdh_replies (
  lease_id BLOB NOT NULL REFERENCES jobs(lease_id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('user', 'response')),
  partial BLOB NOT NULL,
  PRIMARY KEY (lease_id, purpose)
) STRICT;
