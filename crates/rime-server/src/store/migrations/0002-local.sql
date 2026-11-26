-- Older writers did not record whether their nonce operations ended cleanly.
ALTER TABLE ratchet ADD COLUMN nonce_writer_open INTEGER NOT NULL DEFAULT 1
  CHECK (nonce_writer_open IN (0, 1));
