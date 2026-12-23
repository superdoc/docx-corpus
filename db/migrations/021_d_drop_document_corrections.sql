-- Migration 021_d: drop document_corrections
--
-- Run it only after archiving the table and checking the archive:
--   uv run --project ml --no-default-groups python -I ml/archive-table.py \
--       document_corrections archive/document_corrections.parquet
--   uv run --project ml --no-default-groups python -I ml/archive-table.py \
--       document_corrections archive/document_corrections.parquet --verify
-- and after uploading the file somewhere other than the database.
--
-- Nothing reads the table since documents.served_sha256 (migrations 021_a and
-- 021_b) and nothing writes it since migration 021_c. As a last check it
-- refuses, changing nothing, while a correction is stored but not served or a
-- document's served_sha256 disagrees with the table. Dropping the table frees
-- its space at once and takes its indexes with it. Rerunning this file is
-- safe.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  unserved bigint;
  stale bigint;
BEGIN
  IF to_regclass('document_corrections') IS NOT NULL THEN
    SELECT count(*) INTO unserved FROM document_corrections
    WHERE status = 'corrected' AND served_at IS NULL;
    IF unserved > 0 THEN
      RAISE EXCEPTION '% corrections are stored but not served', unserved;
    END IF;

    SELECT count(*) INTO stale
    FROM documents d
    LEFT JOIN document_corrections c
      ON c.raw_id = d.id AND c.status = 'corrected' AND c.served_at IS NOT NULL
    WHERE d.served_sha256 IS DISTINCT FROM
          CASE WHEN d.id ~ '^[0-9a-f]{64}$' THEN COALESCE(c.corrected_id, d.id) END;
    IF stale > 0 THEN
      RAISE EXCEPTION '% documents have a served_sha256 that disagrees with document_corrections', stale;
    END IF;
  END IF;
END
$$;

DROP TABLE IF EXISTS document_corrections;

COMMIT;
