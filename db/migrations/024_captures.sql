-- Migration 024: record each crawl's captures of a URL in their own table
--
-- Today every outcome of the scraper is a documents row, and the rows without
-- a stored file carry synthetic dup-/failed-/failed-infra-/removed- ids, with
-- the document they duplicate written as prose in error_message. This file
-- adds what replaces them, next to them. Nothing reads or writes the new
-- tables or columns yet: `corpus captures backfill --apply` fills them from
-- documents, and a later change moves the scraper, takedown and status over.
--
-- captures holds one row per crawl, URL and stored document: a URL whose
-- crawl stored two files has a stored row for each. Every other outcome
-- (seen_url, failed, interrupted, and a removed or duplicate whose document is
-- gone) has document_id NULL, so there is at most one of those per crawl and
-- URL. UNIQUE NULLS NOT DISTINCT needs PostgreSQL 15 or later. url_hash is
-- md5(source_url), the hash the scraper keeps in memory.
--
-- removed_urls holds every URL a takedown named, which the scraper refuses in
-- any later crawl.
--
-- documents gains:
--   quarantine_reason  why a stored file left the catalog (the stored_* codes
--                      of migration 014's messages)
--   canonical_id       for a retired copy, the document whose ID was kept
--   statuses quarantined and retired, which those two columns explain. Until
--   the scraper and classifier move over, they keep writing failed and
--   duplicate, so both stay allowed.
--
-- Locks: the new tables are empty, so their constraints and indexes are made
-- with them. On documents, adding two nullable columns without a default
-- rewrites nothing, and its constraints are added NOT VALID, so the ACCESS
-- EXCLUSIVE lock is held only briefly, waiting at most 5 seconds for it.
-- Each VALIDATE then scans documents under a lock that lets reads and writes
-- continue. idx_documents_canonical_id is built CONCURRENTLY before the
-- foreign key on canonical_id is added: without it, every delete from
-- documents would scan the table to check canonical_id.
--
-- Rerun db/worker-roles.sql afterwards: the Worker roles get nothing on the
-- new tables, and it takes back anything default privileges gave them.
-- Rerunning this file is safe.
--
-- Undo:
--   DROP TABLE captures, removed_urls;
--   DROP INDEX CONCURRENTLY idx_documents_canonical_id;
--   ALTER TABLE documents DROP COLUMN quarantine_reason, DROP COLUMN canonical_id;
--   and restore valid_status as in migration 012.

SET lock_timeout = '5s';

BEGIN;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS quarantine_reason TEXT,
  ADD COLUMN IF NOT EXISTS canonical_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'valid_status'
      AND pg_get_constraintdef(oid) LIKE '%retired%'
  ) THEN
    ALTER TABLE documents
      DROP CONSTRAINT IF EXISTS valid_status,
      ADD CONSTRAINT valid_status CHECK (
        status IN ('uploaded', 'failed', 'duplicate', 'removed', 'quarantined', 'retired')
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'quarantine_recorded'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT quarantine_recorded
      CHECK (status <> 'quarantined' OR quarantine_reason IS NOT NULL) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'retirement_recorded'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT retirement_recorded
      CHECK (status <> 'retired' OR canonical_id IS NOT NULL) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'canonical_is_another_document'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT canonical_is_another_document
      CHECK (canonical_id <> id) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'documents_quarantine_reason_fkey'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT documents_quarantine_reason_fkey
      FOREIGN KEY (quarantine_reason) REFERENCES failure_reasons(code) NOT VALID;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS captures (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    crawl_id TEXT NOT NULL,
    source_url TEXT NOT NULL,
    url_hash BYTEA NOT NULL GENERATED ALWAYS AS (decode(md5(source_url), 'hex')) STORED,
    outcome TEXT NOT NULL,
    failure_reason TEXT CONSTRAINT captures_failure_reason_fkey REFERENCES failure_reasons(code),
    error_detail TEXT,
    document_id TEXT CONSTRAINT captures_document_id_fkey REFERENCES documents(id),
    sha256 TEXT,
    original_filename TEXT,
    file_size_bytes BIGINT,
    warc_filename TEXT,
    warc_offset BIGINT,
    warc_length BIGINT,
    cdx_digest TEXT,
    mime TEXT,
    mime_detected TEXT,
    captured_at TIMESTAMPTZ,
    first_attempted_at TIMESTAMPTZ,
    last_attempted_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT one_capture_per_document UNIQUE NULLS NOT DISTINCT (crawl_id, url_hash, document_id),
    CONSTRAINT valid_capture_outcome CHECK (outcome IN (
      'seen_url', 'failed', 'interrupted', 'stored', 'duplicate', 'digest_match', 'removed'
    )),
    CONSTRAINT failure_has_reason CHECK (
      (outcome IN ('failed', 'interrupted')) = (failure_reason IS NOT NULL)
    ),
    CONSTRAINT stored_has_document CHECK (
      outcome NOT IN ('stored', 'digest_match') OR document_id IS NOT NULL
    ),
    CONSTRAINT unsettled_has_no_document CHECK (
      outcome IN ('stored', 'duplicate', 'digest_match', 'removed') OR document_id IS NULL
    ),
    CONSTRAINT capture_of_a_stored_id CHECK (document_id ~ '^[0-9a-f]{64}$'),
    CONSTRAINT valid_capture_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT valid_cdx_digest CHECK (cdx_digest ~ '^[A-Z2-7]{32}$'),
    CONSTRAINT whole_warc_locator CHECK (num_nulls(warc_filename, warc_offset, warc_length) IN (0, 3)),
    CONSTRAINT valid_capture_counts CHECK (
      LEAST(file_size_bytes, warc_offset, warc_length, attempts) >= 0
    )
);

CREATE INDEX IF NOT EXISTS idx_captures_url_hash ON captures (url_hash);
CREATE INDEX IF NOT EXISTS idx_captures_document_id
  ON captures USING hash (document_id) WHERE document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_captures_cdx_digest
  ON captures USING hash (cdx_digest) WHERE cdx_digest IS NOT NULL;

CREATE TABLE IF NOT EXISTS removed_urls (
    source_url TEXT PRIMARY KEY,
    url_hash BYTEA NOT NULL GENERATED ALWAYS AS (decode(md5(source_url), 'hex')) STORED,
    reason TEXT NOT NULL,
    removed_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT short_removed_url_reason CHECK (char_length(reason) <= 200)
);

COMMIT;

-- CREATE INDEX CONCURRENTLY waits for every older transaction in the database,
-- which lock_timeout would cancel. It comes before the canonical_id foreign key,
-- so no delete from documents checks that key without the index.
RESET lock_timeout;

SELECT EXISTS (
  SELECT FROM pg_index
  WHERE indexrelid = to_regclass('idx_documents_canonical_id') AND NOT indisvalid
) AS invalid_index \gset
\if :invalid_index
DROP INDEX CONCURRENTLY idx_documents_canonical_id;
\endif

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_canonical_id
  ON documents (canonical_id) WHERE canonical_id IS NOT NULL;

SET lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'documents_canonical_id_fkey'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT documents_canonical_id_fkey
      FOREIGN KEY (canonical_id) REFERENCES documents(id) NOT VALID;
  END IF;
END
$$;

ALTER TABLE documents VALIDATE CONSTRAINT valid_status;
ALTER TABLE documents VALIDATE CONSTRAINT quarantine_recorded;
ALTER TABLE documents VALIDATE CONSTRAINT retirement_recorded;
ALTER TABLE documents VALIDATE CONSTRAINT canonical_is_another_document;
ALTER TABLE documents VALIDATE CONSTRAINT documents_quarantine_reason_fkey;
ALTER TABLE documents VALIDATE CONSTRAINT documents_canonical_id_fkey;

RESET lock_timeout;
