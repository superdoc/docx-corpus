-- Migration 018: make documents.status NOT NULL, vacuum the large tables
-- sooner, and index the catalog's listing order
--
-- 1. documents.status becomes NOT NULL. No row has a NULL status today. A
--    NOT VALID check is added, validated, and then lets SET NOT NULL skip its
--    table scan; the check is dropped afterwards. Only ADD, SET NOT NULL and
--    DROP take an ACCESS EXCLUSIVE lock, each briefly. VALIDATE scans the
--    table under a lock that lets reads and writes continue.
-- 2. Autovacuum and autoanalyze start once 2% (vacuum) and 1% (analyze) of
--    documents or document_corrections changed, not the default 20% and 10%.
-- 3. idx_documents_confidence_id serves the API's /documents listing and the
--    site's sample documents, which sort uploaded, classified documents by
--    classification_confidence DESC NULLS LAST, id. It is built
--    CONCURRENTLY, so writes continue while it builds.
--
-- `corpus db migrate` runs this file with psql, which runs each statement in
-- its own transaction; the \if lines are psql commands. Rerunning it is safe:
-- each step checks whether it is done. A failed concurrent build leaves an
-- invalid index, which a rerun drops and builds again.
--
-- Undo:
--   ALTER TABLE documents ALTER COLUMN status DROP NOT NULL;
--   ALTER TABLE documents RESET (autovacuum_vacuum_scale_factor, autovacuum_analyze_scale_factor);
--   ALTER TABLE document_corrections RESET (autovacuum_vacuum_scale_factor, autovacuum_analyze_scale_factor);
--   DROP INDEX CONCURRENTLY IF EXISTS idx_documents_confidence_id;

SET lock_timeout = '5s';

SELECT NOT attnotnull AS status_nullable
FROM pg_attribute
WHERE attrelid = 'documents'::regclass AND attname = 'status' \gset

\if :status_nullable
  ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_status_not_null;
  ALTER TABLE documents
    ADD CONSTRAINT documents_status_not_null CHECK (status IS NOT NULL) NOT VALID;
  ALTER TABLE documents VALIDATE CONSTRAINT documents_status_not_null;
  ALTER TABLE documents ALTER COLUMN status SET NOT NULL;
\endif
ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_status_not_null;

ALTER TABLE documents SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);
ALTER TABLE document_corrections SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

SELECT EXISTS (
  SELECT FROM pg_index i
  WHERE i.indexrelid = to_regclass('idx_documents_confidence_id') AND NOT i.indisvalid
) AS listing_index_invalid \gset

\if :listing_index_invalid
  DROP INDEX CONCURRENTLY idx_documents_confidence_id;
\endif

-- The build waits for transactions already running, such as an export, but
-- blocks only other DDL and vacuum meanwhile, so it may wait longer.
SET lock_timeout = '15min';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_confidence_id
  ON documents (classification_confidence DESC NULLS LAST, id)
  WHERE status = 'uploaded' AND document_type IS NOT NULL;

RESET lock_timeout;
