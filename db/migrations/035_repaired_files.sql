-- Migration 035: record how a fetched file was repaired before it was stored
--
-- Some websites serve a complete .docx with a fault around its end, which the
-- validator in packages/scraper/src/validation.ts now repairs when the
-- repaired file passes every check, structure and every part's CRC:
--
--   trimmed_appended_bytes: bytes followed the zip archive (a newline, NULs,
--     a PHP warning, an HTML page). They are cut at the end of the archive.
--   padded_end_record: the file stops 1 or 2 bytes short, inside the end
--     record's comment length, which must be 0. Those bytes are added as 0.
--
-- The stored file, its SHA-256 id, its size and the duplicate check are the
-- repaired bytes', so a copy served intact elsewhere is the same document.
--
-- This records each repair on the capture that made it: repair is its kind,
-- repair_bytes how many bytes it cut or added, and fetched_sha256 the SHA-256
-- of the bytes as fetched. The size as fetched is file_size_bytes plus
-- repair_bytes for a trim, minus them for padding. All three are NULL for a
-- capture stored as fetched, and for every row before this file.
--
--   captures: the source runner (corpus run) writes them.
--   documents: corpus scrape records Common Crawl captures as documents rows
--     and writes them on its uploaded and dup- rows. `corpus captures
--     backfill` copies them to the captures it writes for those rows.
--
-- Adding a nullable column without a default rewrites nothing. The checks are
-- added NOT VALID, which holds each table lock only briefly, then validated
-- each in its own statement, outside the block that added them, which scans
-- the table without blocking reads or writes. Every statement
-- waits at most 5 seconds for a lock. Rerunning this file is safe.
--
-- Apply it before deploying the scraper that writes the columns: until then,
-- its inserts name columns the tables do not have.
--
-- Undo (after reverting that scraper):
--   ALTER TABLE captures DROP COLUMN repair, DROP COLUMN repair_bytes,
--     DROP COLUMN fetched_sha256;
--   ALTER TABLE documents DROP COLUMN repair, DROP COLUMN repair_bytes,
--     DROP COLUMN fetched_sha256;

SET lock_timeout = '5s';

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS repair TEXT,
  ADD COLUMN IF NOT EXISTS repair_bytes INTEGER,
  ADD COLUMN IF NOT EXISTS fetched_sha256 TEXT;

ALTER TABLE captures
  ADD COLUMN IF NOT EXISTS repair TEXT,
  ADD COLUMN IF NOT EXISTS repair_bytes BIGINT,
  ADD COLUMN IF NOT EXISTS fetched_sha256 TEXT;

DO $$
DECLARE
  wanted CONSTANT text[][] := ARRAY[
    ['documents', 'valid_repair',
     'CHECK (repair IN (''trimmed_appended_bytes'', ''padded_end_record''))'],
    ['documents', 'valid_fetched_sha256', 'CHECK (fetched_sha256 ~ ''^[0-9a-f]{64}$'')'],
    ['documents', 'document_repair_recorded',
     'CHECK ((repair IS NULL) = (repair_bytes IS NULL) AND (repair IS NULL) = (fetched_sha256 IS NULL)
        AND COALESCE(repair_bytes > 0 AND (repair <> ''padded_end_record'' OR repair_bytes <= 2), true))'],
    ['captures', 'valid_capture_repair',
     'CHECK (repair IN (''trimmed_appended_bytes'', ''padded_end_record''))'],
    ['captures', 'valid_capture_fetched_sha256', 'CHECK (fetched_sha256 ~ ''^[0-9a-f]{64}$'')'],
    ['captures', 'capture_repair_recorded',
     'CHECK ((repair IS NULL) = (repair_bytes IS NULL) AND (repair IS NULL) = (fetched_sha256 IS NULL)
        AND COALESCE(repair_bytes > 0 AND (repair <> ''padded_end_record'' OR repair_bytes <= 2), true))']
  ];
  i int;
BEGIN
  FOR i IN 1 .. array_length(wanted, 1) LOOP
    IF NOT EXISTS (
      SELECT FROM pg_constraint
      WHERE conrelid = wanted[i][1]::regclass AND conname = wanted[i][2]
    ) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s NOT VALID',
                     wanted[i][1], wanted[i][2], wanted[i][3]);
    END IF;
  END LOOP;
END
$$;

ALTER TABLE documents VALIDATE CONSTRAINT valid_repair;
ALTER TABLE documents VALIDATE CONSTRAINT valid_fetched_sha256;
ALTER TABLE documents VALIDATE CONSTRAINT document_repair_recorded;
ALTER TABLE captures VALIDATE CONSTRAINT valid_capture_repair;
ALTER TABLE captures VALIDATE CONSTRAINT valid_capture_fetched_sha256;
ALTER TABLE captures VALIDATE CONSTRAINT capture_repair_recorded;

RESET lock_timeout;
