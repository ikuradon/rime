-- Repeated notices to the device whose saved approval was not carried out.
ALTER TABLE job_approval_waits ADD COLUMN repeats INTEGER NOT NULL DEFAULT 0;
ALTER TABLE job_approval_waits ADD COLUMN pushed_at INTEGER;
