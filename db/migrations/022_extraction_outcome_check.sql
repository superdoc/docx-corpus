-- Migration 022: forbid a document that both extracted and failed extraction
--
-- A document has a successful extraction (extracted_at), has failed every
-- extraction it had (extraction_error), or has had none; never both columns
-- set. recordExtraction clears extraction_error when it sets extracted_at, and
-- recordExtractionError sets extraction_error only while extracted_at is NULL.
-- This check makes the database refuse any other writer that would break that.
--
-- The check is added NOT VALID and then validated, so the ACCESS EXCLUSIVE
-- lock is held only briefly; VALIDATE scans the table under a lock that lets
-- reads and writes continue. It fails, leaving the check NOT VALID but
-- enforced on new writes, while any row has both. Clear extraction_error on
-- those rows, as a failed extraction after a successful one does, and run
-- this file again:
--   UPDATE documents SET extraction_error = NULL
--   WHERE extracted_at IS NOT NULL AND extraction_error IS NOT NULL;
-- Rerunning this file is safe.
--
-- Undo:
--   ALTER TABLE documents DROP CONSTRAINT extracted_or_failed;

SET lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'extracted_or_failed'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT extracted_or_failed
      CHECK (extracted_at IS NULL OR extraction_error IS NULL) NOT VALID;
  END IF;
END
$$;

ALTER TABLE documents VALIDATE CONSTRAINT extracted_or_failed;

RESET lock_timeout;
