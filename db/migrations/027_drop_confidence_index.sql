-- Migration 027: drop the catalog index migration 026 replaced
--
-- idx_documents_confidence_id (migration 018) served the API's /documents
-- listing and the site's samples while the catalog was status = 'uploaded'
-- AND document_type IS NOT NULL. Since 026, the catalog also requires
-- visibility = 'public', and idx_documents_public_catalog serves both queries.
-- 026 kept the old index so the API deployed before it could still use it.
-- Apply this only once the API and site that read CATALOG with visibility are
-- deployed.
--
-- DROP INDEX CONCURRENTLY doesn't block reads or writes and can't run in a
-- transaction. Rerunning this file is safe.
--
-- Undo: rebuild it as migration 018 does.

DROP INDEX CONCURRENTLY IF EXISTS idx_documents_confidence_id;
