-- Migration 012: record documents taken down on request
--
-- `corpus takedown` sets status 'removed', removed_at, and a short
-- removal_reason, and deletes the document's files. A removed row stays so the
-- scraper can refuse the same bytes or URL later (see processRecord in
-- packages/scraper/scraper.ts). The reason says why, never who asked.
--
-- The new columns are nullable without a default, so adding them rewrites
-- nothing. The constraints are added NOT VALID under a short lock and then
-- validated, which scans the table without blocking reads or writes. Rerunning
-- this file is safe.

SET lock_timeout = '5s';

BEGIN;
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS removed_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS removal_reason TEXT,
  DROP CONSTRAINT IF EXISTS valid_status,
  DROP CONSTRAINT IF EXISTS removal_recorded,
  DROP CONSTRAINT IF EXISTS short_removal_reason,
  ADD CONSTRAINT valid_status CHECK (
    status IN ('uploaded', 'failed', 'duplicate', 'removed')
  ) NOT VALID,
  ADD CONSTRAINT removal_recorded CHECK (
    status <> 'removed' OR (removed_at IS NOT NULL AND removal_reason IS NOT NULL)
  ) NOT VALID,
  ADD CONSTRAINT short_removal_reason CHECK (char_length(removal_reason) <= 200) NOT VALID;
COMMIT;

ALTER TABLE documents VALIDATE CONSTRAINT valid_status;
ALTER TABLE documents VALIDATE CONSTRAINT removal_recorded;
ALTER TABLE documents VALIDATE CONSTRAINT short_removal_reason;

RESET lock_timeout;
