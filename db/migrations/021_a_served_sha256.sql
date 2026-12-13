-- Migration 021_a: store the SHA-256 of the bytes each document serves
--
-- documents.id is the published ID, the R2 key and the Hugging Face id, and
-- never changes. For a document fixed for the pre-477d1b9 WARC trailing-bytes
-- bug, documents/{id}.docx serves the corrected bytes, so the SHA-256 of what
-- it serves is document_corrections.corrected_id, not id. served_sha256 holds
-- that hash on the row: corrected_id where a served correction exists, else
-- id. Rows with a dup-/failed-/removed- id have no stored file and keep NULL.
-- Several raw IDs can share one corrected_id (migration 010), so it is not
-- unique.
--
-- The column starts NULL. New rows get it from the scraper when they are
-- inserted; existing rows get it from
--   corpus db backfill-served-sha256 --apply
-- which migration 021_b then requires before it adds the index.
--
-- Adding a nullable column without a default rewrites nothing. The check is
-- added NOT VALID, which holds the table lock only briefly, then validated,
-- which scans the table without blocking reads or writes. Rerunning this file
-- is safe.

SET lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS served_sha256 TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'valid_served_sha256'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT valid_served_sha256
      CHECK (served_sha256 ~ '^[0-9a-f]{64}$') NOT VALID;
  END IF;
END
$$;

ALTER TABLE documents VALIDATE CONSTRAINT valid_served_sha256;

RESET lock_timeout;
