CREATE TABLE sync_entries (
  account_id BLOB NOT NULL REFERENCES accounts(id),
  seq INTEGER NOT NULL CHECK (seq > 0),
  entry BLOB NOT NULL,
  PRIMARY KEY (account_id, seq)
) STRICT;

CREATE TABLE sync_epochs (
  account_id BLOB NOT NULL,
  seq INTEGER NOT NULL,
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  member_version INTEGER NOT NULL CHECK (member_version >= 0),
  anchor BLOB NOT NULL,
  PRIMARY KEY (account_id, seq),
  UNIQUE (account_id, epoch),
  FOREIGN KEY (account_id, seq) REFERENCES sync_entries(account_id, seq)
) STRICT;

CREATE TABLE sync_tags (
  account_id BLOB NOT NULL,
  tag TEXT NOT NULL CHECK (length(tag) = 64),
  seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, tag),
  FOREIGN KEY (account_id, seq) REFERENCES sync_entries(account_id, seq)
) STRICT;

CREATE TABLE sync_candidates (
  account_id BLOB NOT NULL REFERENCES accounts(id),
  author BLOB NOT NULL REFERENCES devices(device_key),
  candidate BLOB NOT NULL CHECK (length(candidate) = 32),
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  member_version INTEGER NOT NULL CHECK (member_version >= 0),
  base_seq INTEGER NOT NULL CHECK (base_seq >= 0),
  base_hash BLOB NOT NULL CHECK (length(base_hash) = 32),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, author, candidate)
) STRICT;
CREATE INDEX sync_candidate_expiry ON sync_candidates(expires_at);

CREATE TABLE sync_staged_parts (
  account_id BLOB NOT NULL,
  author BLOB NOT NULL,
  candidate BLOB NOT NULL,
  part_index INTEGER NOT NULL,
  total INTEGER NOT NULL,
  data_bytes INTEGER NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (account_id, author, candidate, part_index),
  FOREIGN KEY (account_id, author, candidate)
    REFERENCES sync_candidates(account_id, author, candidate) ON DELETE CASCADE
) STRICT;

CREATE TABLE sync_staged_wraps (
  account_id BLOB NOT NULL,
  author BLOB NOT NULL,
  candidate BLOB NOT NULL,
  recipient BLOB NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (account_id, author, candidate, recipient),
  FOREIGN KEY (account_id, author, candidate)
    REFERENCES sync_candidates(account_id, author, candidate) ON DELETE CASCADE
) STRICT;

CREATE TABLE sync_parts (
  account_id BLOB NOT NULL,
  seq INTEGER NOT NULL,
  part_index INTEGER NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (account_id, seq, part_index),
  FOREIGN KEY (account_id, seq) REFERENCES sync_epochs(account_id, seq)
) STRICT;

CREATE TABLE sync_wraps (
  account_id BLOB NOT NULL,
  seq INTEGER NOT NULL,
  recipient BLOB NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (account_id, seq, recipient),
  FOREIGN KEY (account_id, seq) REFERENCES sync_epochs(account_id, seq)
) STRICT;
CREATE INDEX sync_wrap_recipient ON sync_wraps(account_id, recipient, seq);

CREATE TABLE sync_push_outbox (
  account_id BLOB NOT NULL,
  seq INTEGER NOT NULL,
  message BLOB NOT NULL,
  PRIMARY KEY (account_id, seq),
  FOREIGN KEY (account_id, seq) REFERENCES sync_entries(account_id, seq)
) STRICT;
