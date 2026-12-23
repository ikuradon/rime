-- An intent carries the run ID of the last restore before it, or X'00' if there was none. If the store
-- was restored since, the intent may describe a write that the restore undid. An older version wrote
-- no mark, and could send a response before local.db had confirmed the write.
CREATE TABLE intent_restore_marks (
  operation BLOB PRIMARY KEY NOT NULL,
  run BLOB NOT NULL
) STRICT;
