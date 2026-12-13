-- Migration 021_b: require served_sha256 on every stored file and index it
--
-- Run it after `corpus db backfill-served-sha256 --apply` has finished. It
-- refuses, changing nothing, while any row's served_sha256 differs from what
-- the backfill sets, or while a correction is stored but not yet served
-- (status 'corrected', served_at NULL): such a document could still start
-- serving other bytes.
--
-- A row whose id is a 64-hex SHA-256 must then have a served_sha256. Rows
-- with a dup-/failed-/removed- id have no file, so the column itself stays
-- nullable. The check is added NOT VALID and then validated, so the table lock
-- is held only briefly. The index is built CONCURRENTLY, outside a
-- transaction, so it blocks no writes; an invalid one left by an interrupted
-- build is dropped and rebuilt. The build waits for every older transaction in
-- the database to finish, so lock_timeout is reset before it: the timeout
-- would cancel the build whenever any transaction ran longer than 5 seconds.
-- Rerunning this file is safe.

SET lock_timeout = '5s';

DO $$
DECLARE
  unserved bigint;
  stale bigint;
BEGIN
  -- A later migration drops document_corrections; replaying this file after it skips the checks.
  IF to_regclass('document_corrections') IS NOT NULL THEN
    SELECT count(*) INTO unserved FROM document_corrections
    WHERE status = 'corrected' AND served_at IS NULL;
    IF unserved > 0 THEN
      RAISE EXCEPTION '% corrections are stored but not served; serve or skip them first', unserved;
    END IF;

    SELECT count(*) INTO stale
    FROM documents d
    LEFT JOIN document_corrections c
      ON c.raw_id = d.id AND c.status = 'corrected' AND c.served_at IS NOT NULL
    WHERE d.served_sha256 IS DISTINCT FROM
          CASE WHEN d.id ~ '^[0-9a-f]{64}$' THEN COALESCE(c.corrected_id, d.id) END;
    IF stale > 0 THEN
      RAISE EXCEPTION '% documents lack the right served_sha256; run corpus db backfill-served-sha256 --apply first', stale;
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'served_sha256_recorded'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT served_sha256_recorded
      CHECK (served_sha256 IS NOT NULL OR id !~ '^[0-9a-f]{64}$') NOT VALID;
  END IF;
END
$$;

ALTER TABLE documents VALIDATE CONSTRAINT served_sha256_recorded;

RESET lock_timeout;

SELECT EXISTS (
  SELECT FROM pg_index
  WHERE indexrelid = to_regclass('idx_documents_served_sha256') AND NOT indisvalid
) AS invalid_index \gset
\if :invalid_index
DROP INDEX CONCURRENTLY idx_documents_served_sha256;
\endif

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_served_sha256
  ON documents (served_sha256) WHERE served_sha256 IS NOT NULL;
