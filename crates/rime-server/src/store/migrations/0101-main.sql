-- A reshare closed at startup can still supply the deadline for its
-- recipient's already-active pair of the other purpose.
ALTER TABLE enrollments ADD COLUMN interrupted_counterpart_expires_at INTEGER;
