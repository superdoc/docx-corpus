-- Migration 027: drop idx_documents_confidence_id
--
-- CATALOG now requires visibility = 'public' (migration 026), so the API's
-- /documents listing and the site's sample documents use
-- idx_documents_public_catalog, whose predicate says so too.
-- idx_documents_confidence_id, the same index without visibility, has no
-- reader left. Run this once the API Worker and the site run with the new
-- CATALOG: before then they still need it. `corpus db migrate` only sees this
-- file after the change to CATALOG is on main, and merging it deploys both.
--
-- DROP INDEX CONCURRENTLY waits for transactions that may be using the index
-- but blocks only other DDL and vacuum meanwhile, so it may wait longer than
-- other statements. Rerunning this file is safe.
--
-- Undo:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_confidence_id
--     ON documents (classification_confidence DESC NULLS LAST, id)
--     WHERE status = 'uploaded' AND document_type IS NOT NULL;

SET lock_timeout = '15min';

DROP INDEX CONCURRENTLY IF EXISTS idx_documents_confidence_id;

RESET lock_timeout;
