ALTER TABLE sync_push_outbox ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
UPDATE sync_push_outbox SET created_at = unixepoch();

-- Delivery progress only. The source rows own the payload and any sealed snapshot.
CREATE TABLE push_deliveries (
  kind TEXT NOT NULL CHECK (kind IN ('revocation', 'devices', 'sync')),
  account_id BLOB NOT NULL REFERENCES accounts(id),
  source INTEGER NOT NULL,
  device_key BLOB NOT NULL REFERENCES devices(device_key),
  expires_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  PRIMARY KEY (kind, account_id, source, device_key)
) STRICT;
CREATE INDEX push_deliveries_due ON push_deliveries (next_attempt_at);

CREATE VIEW push_sources AS
  SELECT 'revocation' AS kind, d.account_id, 0 AS source, r.device_key, d.revocation_at AS created_at
    FROM revocation_push r JOIN devices d USING (device_key)
  UNION ALL
  SELECT 'devices', account_id, id, NULL, created_at FROM devices_changed
  UNION ALL
  SELECT 'sync', account_id, seq, NULL, created_at FROM sync_push_outbox;
