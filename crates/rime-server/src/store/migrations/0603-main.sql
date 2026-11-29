CREATE TABLE push_probes (
  source INTEGER PRIMARY KEY AUTOINCREMENT,
  device_key BLOB NOT NULL UNIQUE REFERENCES devices(device_key),
  reservation_id TEXT NOT NULL,
  variant TEXT NOT NULL,
  reserved_at INTEGER NOT NULL,
  send_at INTEGER NOT NULL
) STRICT;

-- Use the same delivery lease, expiry and retry path as the other push sources.
ALTER TABLE push_deliveries RENAME TO previous_push_deliveries;
DROP INDEX push_deliveries_due;
CREATE TABLE push_deliveries (
  kind TEXT NOT NULL CHECK (kind IN ('revocation', 'devices', 'sync', 'probe')),
  account_id BLOB NOT NULL REFERENCES accounts(id),
  source INTEGER NOT NULL,
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  expires_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  PRIMARY KEY (kind, account_id, source, device_key)
) STRICT;
INSERT INTO push_deliveries SELECT * FROM previous_push_deliveries;
DROP TABLE previous_push_deliveries;
CREATE INDEX push_deliveries_due ON push_deliveries (next_attempt_at);
