-- An intent written after a restore carries the run ID of that restore. If the store was ever
-- restored, an intent without the current run ID may describe a write that the restore undid.
CREATE TABLE intent_restore_marks (
  operation BLOB PRIMARY KEY NOT NULL,
  run BLOB NOT NULL
) STRICT;
